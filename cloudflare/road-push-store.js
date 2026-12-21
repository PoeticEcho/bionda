import { branchSnapshot, branchTransition, branchPayload, branchStationIds } from './branch-push.js';
import { WEB_ALERT_CATEGORIES, groupBranchNotices } from '../public/rwis-scope.js';
import { ROAD_PUSH_POLICY, PUSH_FAILURE_GAP, PUSH_SECTIONS, roadPushObservation, roadPushTransition, roadPushPayload, warningPushEvent } from './road-push-policy.js';
import { loadVapid, sendWebPush, validatePushSubscription } from './web-push.js';

const pushDay = 86400000;
const pushMaxInstallations = 500;
const pushAttempts = 3;
const pushRetention = 30 * pushDay;
const pushDurationOptions = [8, 12, 24, 72, null];
const allPushCategories = WEB_ALERT_CATEGORIES.map(category => category.id);
const icePushEvent = event => ['raised', 'reduced', 'cleared'].includes(event.kind);
const pushApiHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const pushJson = (data, status = 200) => Response.json(data, { status, headers: pushApiHeaders });
const pushError = (code, status) => pushJson({ ok: false, code }, status);
const pushHash = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
  byte => byte.toString(16).padStart(2, '0')).join('');

function pushMode(env) {
  if (env.ROAD_WEB_PUSH === 'live' && env.ALERT_COLLECTION_READS === '1' && env.ROAD_WEB_PUSH_ORIGIN) return 'live';
  return ['shadow', 'live'].includes(env.ROAD_WEB_PUSH) ? 'shadow' : 'off';
}

async function readPushJson(request) {
  if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/json' || !request.body) throw new TypeError('JSON');
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) return JSON.parse(text + decoder.decode());
    size += value.length;
    if (size > 4096) {
      await reader.cancel();
      throw new RangeError('JSON');
    }
    text += decoder.decode(value, { stream: true });
  }
}

export class RoadPushStore {
  constructor(storage, env, getZones, transmit = sendWebPush, getContext = async () => ({})) {
    this.storage = storage;
    this.sql = storage.sql;
    this.mode = pushMode(env);
    this.recovery = env.ROAD_WEB_PUSH_RECOVERY === '1';
    this.env = env;
    this.getZones = getZones;
    this.transmit = transmit;
    this.getContext = getContext;
    this.baselineRevision = 0;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS road_push_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS road_push_installations (
        credential TEXT PRIMARY KEY, endpoint_hash TEXT UNIQUE, subscription TEXT, key_id TEXT,
        scopes TEXT, levels TEXT, categories TEXT, recovery INTEGER NOT NULL DEFAULT 0, duration INTEGER,
        started_at INTEGER, ends_at INTEGER, enabled INTEGER NOT NULL DEFAULT 0,
        changed_at INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 0, last_test INTEGER, last_write INTEGER
      );
      CREATE INDEX IF NOT EXISTS road_push_active ON road_push_installations(enabled, ends_at);
      CREATE TABLE IF NOT EXISTS road_push_baseline (section TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS road_push_events (
        id TEXT PRIMARY KEY, section TEXT, episode TEXT, kind TEXT NOT NULL, source_at INTEGER,
        detected_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS road_push_event_time ON road_push_events(detected_at);
      CREATE INDEX IF NOT EXISTS road_push_event_episode ON road_push_events(episode, kind);
      CREATE TABLE IF NOT EXISTS road_push_deliveries (
        credential TEXT NOT NULL, event TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, checked_at INTEGER, requested_at INTEGER,
        lease TEXT, lease_until INTEGER, code TEXT, PRIMARY KEY(credential, event)
      );
      CREATE INDEX IF NOT EXISTS road_push_due ON road_push_deliveries(next_at) WHERE state IN ('pending','retry_wait');
      CREATE INDEX IF NOT EXISTS road_push_sending_lease ON road_push_deliveries(lease_until) WHERE state = 'sending';
      CREATE INDEX IF NOT EXISTS road_push_delivery_event ON road_push_deliveries(event);
      CREATE TABLE IF NOT EXISTS road_push_limits (bucket TEXT PRIMARY KEY, resets_at INTEGER NOT NULL, count INTEGER NOT NULL);
    `);
    if (![...this.sql.exec('PRAGMA table_info(road_push_installations)')].some(column => column.name === 'categories')) {
      this.sql.exec('ALTER TABLE road_push_installations ADD COLUMN categories TEXT');
    }
    if (this.mode === 'live' && !this.row("SELECT 1 FROM road_push_meta WHERE key = 'branch-subscriptions-v1'")) {
      this.storage.transactionSync(() => {
        this.sql.exec(`UPDATE road_push_installations SET categories = '["ice"]'
          WHERE categories IS NULL AND scopes = ? AND levels = '[2,3]' AND recovery = 0`,
        JSON.stringify([...PUSH_SECTIONS.keys()].sort()));
        this.sql.exec("INSERT OR IGNORE INTO road_push_meta VALUES ('branch-subscriptions-v1', '1')");
      });
    }
  }

  row(query, ...params) {
    return [...this.sql.exec(query, ...params)][0];
  }

  syncMode(now) {
    const values = [this.mode, this.env.WEB_PUSH_VAPID_PUBLIC || '', this.recovery];
    const mark = JSON.stringify(values);
    if (this.row("SELECT value FROM road_push_meta WHERE key = 'mode'")?.value === mark) return;
    this.sql.exec("INSERT INTO road_push_meta VALUES ('mode', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", mark);
    this.sql.exec('DELETE FROM road_push_baseline');
    this.sql.exec("DELETE FROM road_push_meta WHERE key = 'branch'");
    this.baselineRevision++;
    this.sql.exec(`UPDATE road_push_deliveries SET state = 'cancelled', checked_at = ?, code = 'mode_change'
      WHERE state IN ('pending','retry_wait')`, now);
  }

  observe(now, zones) {
    this.syncMode(now);
    if (this.mode === 'off') return;
    if (this.mode === 'live') this.observeBranch(now, zones);
    for (const [section, zone] of Object.entries(zones)) {
      if (!PUSH_SECTIONS.has(section)) continue;
      const observation = roadPushObservation(zone, section, now);
      if (!observation) continue;
      const previous = this.row('SELECT data FROM road_push_baseline WHERE section = ?', section);
      const result = roadPushTransition(previous ? JSON.parse(previous.data) : null, observation, now);
      if (!result) continue;
      this.sql.exec(`INSERT INTO road_push_baseline VALUES (?, ?) ON CONFLICT(section) DO UPDATE SET data = excluded.data`,
        section, JSON.stringify(result.state));
      this.baselineRevision++;
      const event = result.event;
      if (!event) continue;
      this.recordEvent(event);
      if (this.mode !== 'live') continue;

      let audience = '0';
      const args = [];
      if (event.kind === 'raised') {
        audience = 'EXISTS (SELECT 1 FROM json_each(i.levels) WHERE value = ?)';
        args.push(event.level);
      } else if (event.kind === 'cleared' && this.recovery) {
        audience = `i.recovery = 1 AND EXISTS (SELECT 1 FROM road_push_deliveries d JOIN road_push_events e ON e.id = d.event
          WHERE d.credential = i.credential AND d.revision = i.revision AND d.state = 'accepted'
          AND e.episode = ? AND e.kind = 'raised')`;
        args.push(event.episodeId);
      }
      this.enqueue(event, now, `i.categories IS NULL AND EXISTS (SELECT 1 FROM json_each(i.scopes) WHERE value = ?) AND (${audience})`,
      section, ...args);
    }
  }

  observeBranch(now, zones) {
    const snapshot = branchSnapshot(zones, now);
    const saved = this.row("SELECT value FROM road_push_meta WHERE key = 'branch'")?.value;
    let previous = saved ? JSON.parse(saved) : null;
    if (!saved) {
      // Adopt the pre-hotfix baseline once, so unchanged live incidents are not replayed on deployment.
      const legacy = [...this.sql.exec('SELECT section, data FROM road_push_baseline')];
      const rows = legacy.map(row => JSON.parse(row.data)).filter(row => !row.uncertain && row.expiresAt > now);
      if (rows.length) previous = { ...branchTransition(null, { rows, peak: Math.max(...rows.map(row => row.level)) }), since: now };
    }
    // Drop the old branch peak only when all sections have fresh post-gap evidence.
    if (previous && !snapshot.missing.length && snapshot.rows.every(row => row.recoveryBaseline &&
        row.slot - (previous.grades[row.section]?.slot ?? 0) > PUSH_FAILURE_GAP)) previous = null;
    const { grades, peak, raised } = branchTransition(previous, snapshot);
    const since = peak === previous?.peak ? previous.since : now;
    const eventId = raised ? 'branch-' + snapshot.slot + '-' + peak : peak >= 2 ? previous?.eventId ?? null : null;
    const state = JSON.stringify({ grades, peak, since, eventId });
    if (state !== saved) this.sql.exec("INSERT OR REPLACE INTO road_push_meta VALUES ('branch', ?)", state);
    if (!raised || !previous) return;
    const audience = "EXISTS (SELECT 1 FROM json_each(i.categories) WHERE value = 'ice')";
    if (!this.row("SELECT 1 AS found FROM road_push_installations i WHERE i.enabled = 1 AND " + audience + " LIMIT 1")) return;
    const event = { id: eventId, kind: 'branch', from: previous.peak,
      level: peak, slot: snapshot.slot, detectedAt: now, expiresAt: Math.max(...snapshot.risk.map(row => row.expiresAt)) };
    this.recordEvent(event);
    this.enqueue(event, now, audience);
    // A new urgent event takes precedence over an undelivered welcome or briefing for the same recipient.
    this.sql.exec(`UPDATE road_push_deliveries AS d SET state = 'cancelled', checked_at = ?, code = 'superseded'
      WHERE state IN ('pending','retry_wait') AND event IN
      (SELECT id FROM road_push_events WHERE detected_at >= ? AND kind IN ('welcome','briefing'))
      AND EXISTS (SELECT 1 FROM road_push_deliveries newer WHERE newer.event = ? AND newer.credential = d.credential)`,
    now, now - 10 * 60000, event.id);
  }

  scheduleBriefing(now) {
    const kst = new Date(now + 9 * 3600000).toISOString();
    if (kst.slice(11, 13) !== '18') return;
    const id = 'briefing-' + kst.slice(0, 10);
    if (this.row('SELECT 1 AS found FROM road_push_events WHERE id = ?', id)) return;
    const cutoff = Date.parse(kst.slice(0, 10) + 'T18:00:00+09:00');
    const previous = JSON.parse(this.row("SELECT value FROM road_push_meta WHERE key = 'branch'")?.value || '{}');
    const event = { id, kind: 'briefing', slot: cutoff, detectedAt: now, expiresAt: cutoff + 3600000,
      ongoing: previous.peak >= 2 && previous.since < cutoff };
    this.recordEvent(event);
    this.enqueue(event, now, `EXISTS (SELECT 1 FROM json_each(i.categories) WHERE value = 'briefing')
      AND NOT EXISTS (SELECT 1 FROM road_push_events e JOIN road_push_deliveries d ON d.event = e.id
        WHERE e.detected_at >= ? AND d.credential = i.credential AND e.kind = 'branch'
        AND d.state IN ('pending','sending','accepted','retry_wait'))`, cutoff - 5 * 60000);
  }

  observeWarnings(notices, now) {
    if (this.mode === 'off') return;
    this.syncMode(now);
    for (const group of groupBranchNotices(notices)) {
      const event = warningPushEvent(group[0], now);
      if (!event) continue;
      event.notices = group;
      this.recordEvent(event);
      if (this.mode === 'live') this.enqueue(event, now, "EXISTS (SELECT 1 FROM json_each(i.categories) WHERE value = 'warning')");
    }
  }

  enqueue(event, now, audience, ...args) {
    this.sql.exec(`INSERT OR IGNORE INTO road_push_deliveries(credential,event,revision,state,next_at)
      SELECT i.credential, ?, i.revision, 'pending', ? FROM road_push_installations i
      WHERE i.enabled = 1 AND i.subscription IS NOT NULL AND i.key_id = ?
        AND i.started_at <= ? AND (i.ends_at IS NULL OR i.ends_at > ?) AND (${audience})`,
    event.id, now, this.env.WEB_PUSH_VAPID_PUBLIC || '', event.kind === 'branch' ? event.detectedAt : event.slot, now, ...args);
  }

  attachEventIds(zones) {
    if (this.mode !== 'live') return;
    for (const row of this.sql.exec('SELECT section, data FROM road_push_baseline')) {
      const zone = zones[row.section];
      const state = JSON.parse(row.data);
      if (zone?.level >= 2 && !zone.recoveryBaseline && zone.level === state.level && zone.source === state.source && state.lastEventId) {
        zone.eventId = state.lastEventId;
      }
    }
  }

  branchCurrent(event, now) {
    const state = JSON.parse(this.row("SELECT value FROM road_push_meta WHERE key = 'branch'")?.value || '{}');
    return state.eventId === event.id && branchSnapshot(this.getZones(now), now).peak === event.level;
  }

  currentEvent(section, id) {
    const row = this.row('SELECT data FROM road_push_baseline WHERE section = ?', section);
    return row ? JSON.parse(row.data).lastEventId === id : false;
  }

  recordEvent(event) {
    this.sql.exec('INSERT OR IGNORE INTO road_push_events VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      event.id, event.section ?? null, event.episodeId ?? null, event.kind,
      event.slot ?? null, event.detectedAt, event.expiresAt, JSON.stringify(event));
  }

  installation(credential) {
    return this.row('SELECT * FROM road_push_installations WHERE credential = ?', credential);
  }

  preferences(row, now, vapid) {
    const connected = Boolean(row.subscription && vapid && row.key_id === vapid.publicKey);
    const expired = row.ends_at !== null && row.ends_at <= now;
    return {
      enabled: Boolean(row.enabled && connected && this.mode === 'live' && !expired),
      stored: Boolean(row.subscription), connected, expired, endpointProof: connected ? row.endpoint_hash : null,
      categories: row.categories ? JSON.parse(row.categories) : row.scopes ? ['ice'] : ['ice', 'warning'],
      scopes: row.scopes ? JSON.parse(row.scopes) : [...PUSH_SECTIONS.keys()],
      levels: row.levels ? JSON.parse(row.levels) : [2, 3],
      recovery: this.recovery && Boolean(row.recovery), duration: row.scopes ? row.duration : null,
      startedAt: row.started_at, endsAt: row.ends_at, revision: row.revision
    };
  }

  rate(bucket, now, limit, interval) {
    const row = this.row('SELECT count, resets_at FROM road_push_limits WHERE bucket = ?', bucket);
    if (row?.resets_at > now && row.count >= limit) return false;
    this.sql.exec(`INSERT INTO road_push_limits VALUES (?, ?, 1) ON CONFLICT(bucket) DO UPDATE SET
      count = CASE WHEN resets_at <= ? THEN 1 ELSE count + 1 END,
      resets_at = CASE WHEN resets_at <= ? THEN excluded.resets_at ELSE resets_at END`, bucket, now + interval, now, now);
    return true;
  }

  async route(request, clientIp) {
    const { pathname } = new URL(request.url);
    const method = request.method;
    const now = Date.now();
    const vapid = await loadVapid(this.env);
    const live = this.mode === 'live' && Boolean(vapid);
    if (pathname === '/push/config' && method === 'GET') return pushJson({
      ok: true, available: live, vapidPublicKey: live ? vapid.publicKey : null, recovery: this.recovery,
      categories: WEB_ALERT_CATEGORIES,
      sections: [...PUSH_SECTIONS.values()].map(({ suffix, name }) => ({ id: suffix, name }))
    });
    if (pathname === '/push/installations' && method === 'POST') {
      if (!live) return pushError('PUSH_UNAVAILABLE', 503);
      const token = crypto.randomUUID() + '.' + crypto.randomUUID();
      const [credential, bucket] = await Promise.all([pushHash(token), pushHash('register:' + clientIp)]);
      return this.storage.transactionSync(() => {
        if (!this.rate(bucket, now, 10, 3600000)) return pushError('RATE_LIMITED', 429);
        if (this.row('SELECT COUNT(*) AS count FROM road_push_installations').count >= pushMaxInstallations) {
          return pushError('CAPACITY', 503);
        }
        this.sql.exec('INSERT INTO road_push_installations(credential, changed_at) VALUES (?, ?)', credential, now);
        return pushJson({ ok: true, token }, 201);
      });
    }

    const token = request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9-]{36}\.[a-f0-9-]{36})$/)?.[1];
    if (!token) return pushError('INSTALLATION_REQUIRED', 401);
    const credential = await pushHash(token);
    const row = this.installation(credential);
    if (!row) return pushError('INSTALLATION_REQUIRED', 401);
    if (pathname === '/push/preferences' && method === 'GET') {
      const preferences = this.preferences(row, now, vapid);
      const active = preferences.categories.includes('ice') ? Object.entries(this.getZones(now)).filter(
        ([section, zone]) => preferences.scopes.includes(section) && zone.level >= 2) : [];
      return pushJson({ ok: true, preferences,
        current: active.map(([section, zone]) => ({ section, level: zone.level, slot: zone.slot, held: zone.held })) });
    }
    if (pathname === '/push/history' && method === 'GET') {
      const events = [...this.sql.exec(`SELECT e.data, d.state, d.code, d.attempts, d.checked_at
        FROM road_push_deliveries d JOIN road_push_events e ON e.id = d.event
        WHERE d.credential = ? ORDER BY e.detected_at DESC LIMIT 25`, credential)];
      return pushJson({ ok: true, events: events.map(({ data, ...delivery }) => ({ ...JSON.parse(data), ...delivery })) });
    }
    if (pathname === '/push/preferences' && method === 'PUT') {
      if (!live) return pushError('PUSH_UNAVAILABLE', 503);
      return this.savePreferences(request, credential, now, vapid);
    }
    if (pathname === '/push/subscription' && method === 'DELETE') {
      const remove = new URL(request.url).searchParams.get('remove') === '1';
      return this.storage.transactionSync(() => {
        if (remove) {
          this.sql.exec('DELETE FROM road_push_deliveries WHERE credential = ?', credential);
          this.sql.exec('DELETE FROM road_push_installations WHERE credential = ?', credential);
        } else {
          this.sql.exec(`UPDATE road_push_installations SET enabled = 0, revision = revision + 1,
            changed_at = ? WHERE credential = ? AND enabled = 1`, now, credential);
          this.sql.exec(`UPDATE road_push_deliveries SET state = 'cancelled', checked_at = ?, code = 'paused'
            WHERE credential = ? AND state IN ('pending','retry_wait')`, now, credential);
        }
        return pushJson({ ok: true });
      });
    }
    if (pathname === '/push/test' && method === 'POST') {
      if (!live) return pushError('PUSH_UNAVAILABLE', 503);
      return this.testDelivery(credential, now, vapid);
    }
    return pushError('NOT_FOUND', 404);
  }

  async savePreferences(request, credential, now, vapid) {
    let input;
    try { input = await readPushJson(request); } catch { return pushError('INVALID_SETTINGS', 400); }
    if (!Number.isSafeInteger(input?.revision) || !pushDurationOptions.includes(input.duration)) {
      return pushError('INVALID_SETTINGS', 400);
    }
    const duration = input.duration;
    let categories = Array.isArray(input.categories) ? [...new Set(input.categories)].sort() : null;
    let scopes = [...PUSH_SECTIONS.keys()];
    let levels = [2, 3];
    let recovery = false;
    if (Object.hasOwn(input, 'categories')) {
      if (!categories?.length || !categories.every(category => allPushCategories.includes(category))) {
        return pushError('INVALID_SETTINGS', 400);
      }
    } else {
      scopes = Array.isArray(input.scopes) ? [...new Set(input.scopes)].sort() : [];
      levels = Array.isArray(input.levels) ? [...new Set(input.levels)].sort() : [];
      recovery = input.recovery;
      if (!scopes.length || !scopes.every(scope => PUSH_SECTIONS.has(scope)) ||
          !levels.length || !levels.every(level => level === 2 || level === 3) ||
          typeof recovery !== 'boolean' || (recovery && !this.recovery)) return pushError('INVALID_SETTINGS', 400);
    }
    if (!categories && scopes.length === PUSH_SECTIONS.size && levels.length === 2 && !recovery) categories = ['ice'];
    const subscription = await validatePushSubscription(input.subscription);
    if (!subscription) return pushError('INVALID_SUBSCRIPTION', 400);
    const endpointHash = await pushHash(subscription.endpoint);
    return this.storage.transactionSync(() => {
      const old = this.installation(credential);
      if (!old || old.revision !== input.revision) return pushError('SETTINGS_CHANGED', 409);
      if (old.last_write && now - old.last_write < 3000) return pushError('RATE_LIMITED', 429);
      const owner = this.row('SELECT credential FROM road_push_installations WHERE endpoint_hash = ?', endpointHash);
      if (owner && owner.credential !== credential) return pushError('SUBSCRIPTION_ALREADY_REGISTERED', 409);
      const welcome = categories && !this.preferences(old, now, vapid).enabled;
      if (welcome) {
        this.syncMode(now);
        this.observeBranch(now, this.getZones(now));
      }
      const endsAt = duration === null ? null : now + duration * 3600000;
      this.sql.exec(`UPDATE road_push_installations SET endpoint_hash = ?, subscription = ?, key_id = ?, scopes = ?, levels = ?, categories = ?,
        recovery = ?, duration = ?, started_at = ?, ends_at = ?, enabled = 1, changed_at = ?,
        revision = revision + 1, last_write = ? WHERE credential = ?`,
      endpointHash, JSON.stringify(subscription), vapid.publicKey, JSON.stringify(scopes), JSON.stringify(levels),
      categories ? JSON.stringify(categories) : null, Number(recovery), duration, now, endsAt, now, now, credential);
      this.sql.exec(`UPDATE road_push_deliveries SET state = 'cancelled', checked_at = ?, code = 'settings_changed'
        WHERE credential = ? AND state IN ('pending','retry_wait')`, now, credential);
      if (welcome) {
        const event = { id: crypto.randomUUID(), kind: 'welcome', slot: now, detectedAt: now, expiresAt: now + 10 * 60000 };
        this.recordEvent(event);
        this.enqueue(event, now, 'i.credential = ?', credential);
      }
      return pushJson({ ok: true, preferences: this.preferences(this.installation(credential), now, vapid) });
    });
  }

  async testDelivery(credential, now, vapid) {
    const event = this.storage.transactionSync(() => {
      this.syncMode(now);
      const row = this.installation(credential);
      if (!row || !this.preferences(row, now, vapid).enabled) return null;
      if (row.last_test && now - row.last_test < 60000) return false;
      this.sql.exec('UPDATE road_push_installations SET last_test = ? WHERE credential = ?', now, credential);
      const record = { id: crypto.randomUUID(), kind: 'test', detectedAt: now, expiresAt: now + 60000 };
      this.recordEvent(record);
      this.sql.exec("INSERT INTO road_push_deliveries(credential,event,revision,state,next_at) VALUES (?, ?, ?, 'pending', ?)",
        credential, record.id, row.revision, now);
      return record;
    });
    if (event === null) return pushError('SUBSCRIPTION_INACTIVE', 409);
    if (!event) return pushError('RATE_LIMITED', 429);
    await this.deliver(credential, event.id, vapid);
    const result = this.row('SELECT state, code FROM road_push_deliveries WHERE credential = ? AND event = ?', credential, event.id);
    return pushJson({ ok: true, state: result?.state || 'cancelled', code: result?.code || null }, 202);
  }

  claimDelivery(credential, id, now, vapid) {
    return this.storage.transactionSync(() => {
      const row = this.row(`SELECT d.state, d.next_at, d.revision AS delivery_revision, d.attempts, e.data, i.*
        FROM road_push_deliveries d JOIN road_push_installations i USING(credential)
        JOIN road_push_events e ON e.id = d.event WHERE d.credential = ? AND e.id = ?`, credential, id);
      if (!row || !['pending', 'retry_wait'].includes(row.state) || row.next_at > now) return null;
      const event = JSON.parse(row.data);
      const disabled = !this.preferences(row, now, vapid).enabled || row.revision !== row.delivery_revision;
      const observation = icePushEvent(event) ? roadPushObservation(this.getZones(now)[event.section], event.section, now) : null;
      const obsolete = (icePushEvent(event) && row.categories != null) ||
        (event.kind === 'branch' && !this.branchCurrent(event, now)) || icePushEvent(event) && (!this.currentEvent(event.section, id) ||
        (observation && (observation.level !== event.level || observation.source !== event.source || observation.slot < event.slot)));
      if (disabled || obsolete || event.expiresAt <= now) {
        this.sql.exec('UPDATE road_push_deliveries SET state = ?, checked_at = ?, code = ? WHERE credential = ? AND event = ?',
          disabled || obsolete ? 'cancelled' : 'expired', now, disabled ? 'subscription_changed' : obsolete ? 'superseded' : 'ttl', credential, id);
        return null;
      }
      if (icePushEvent(event) && !observation) return null;
      const lease = crypto.randomUUID();
      this.sql.exec(`UPDATE road_push_deliveries SET state = 'sending', attempts = attempts + 1, lease = ?, lease_until = ?
        WHERE credential = ? AND event = ?`, lease, now + 20000, credential, id);
      return { lease, event, row, expiresAt: Math.min(event.expiresAt, observation?.expiresAt ?? Infinity) };
    });
  }

  async deliver(credential, id, vapid, contexts = new Map()) {
    const now = Date.now();
    const claim = this.claimDelivery(credential, id, now, vapid);
    if (!claim) return;
    const { lease, event, row, expiresAt } = claim;
    let result;
    try {
      const canTransmit = () => {
        const current = this.installation(credential);
        const time = Date.now();
        if (!current || current.revision !== row.revision || !this.preferences(current, time, vapid).enabled) return false;
        if (time >= expiresAt || (event.kind === 'branch' && !this.branchCurrent(event, time))) return false;
        if (icePushEvent(event)) {
          const obs = roadPushObservation(this.getZones(time)[event.section], event.section, time);
          if (!this.currentEvent(event.section, id) || obs?.level !== event.level ||
              obs.source !== event.source || obs.slot < event.slot) return false;
        }
        this.sql.exec('UPDATE road_push_deliveries SET requested_at = COALESCE(requested_at, ?) WHERE credential = ? AND event = ? AND lease = ?',
          time, credential, id, lease);
        return true;
      };
      let payload;
      if (['test', 'welcome', 'briefing', 'branch', 'raised'].includes(event.kind)) {
        const sections = event.kind === 'raised' ? [event.section] : !row.categories && row.scopes ? JSON.parse(row.scopes) : undefined;
        const snapshot = branchSnapshot(this.getZones(now), now, sections);
        const ids = [...branchStationIds(snapshot)];
        const categories = this.preferences(row, now, vapid).categories;
        const includePrecipitation = snapshot.risk.length > 0 && event.kind !== 'test';
        const key = [ids.join(','), includePrecipitation].join('|');
        if (!contexts.has(key)) contexts.set(key, this.getContext(now, ids, includePrecipitation).catch(() => ({})));
        const context = await contexts.get(key);
        payload = branchPayload(event.kind === 'raised' ? { ...event, kind: 'branch' } : event, snapshot, categories, context, now);
      } else payload = roadPushPayload(event);
      result = await this.transmit(vapid, JSON.parse(row.subscription), payload, now, expiresAt,
        (await pushHash(id)).slice(0, 32), canTransmit);
    } catch {
      result = { state: 'permanent_failure', code: 'push_configuration' };
    }
    const checkedAt = Date.now();
    this.storage.transactionSync(() => {
      const existing = this.row('SELECT lease FROM road_push_deliveries WHERE credential = ? AND event = ?', credential, id);
      if (existing?.lease !== lease) return;
      const { code = null } = result;
      let state = result.state;
      const nextAt = Math.max(result.retryAt || 0, checkedAt + 15000 * 2 ** row.attempts + Math.floor(Math.random() * 5000));
      if (state === 'retry_wait' && (row.attempts + 1 >= pushAttempts || event.kind === 'test')) state = 'permanent_failure';
      if (state === 'retry_wait' && nextAt >= expiresAt) state = 'expired';
      this.sql.exec(`UPDATE road_push_deliveries SET state = ?, code = ?, next_at = ?, checked_at = ?,
        lease = NULL, lease_until = NULL WHERE credential = ? AND event = ?`, state, code, nextAt, checkedAt, credential, id);
      if (code === 'endpoint_gone') {
        this.sql.exec(`UPDATE road_push_installations SET enabled = 0, subscription = NULL, endpoint_hash = NULL,
          changed_at = ?, revision = revision + 1 WHERE credential = ? AND revision = ?`,
        checkedAt, credential, row.revision);
      }
    });
  }

  async tick(now) {
    this.storage.transactionSync(() => {
      this.observe(now, this.mode === 'off' ? {} : this.getZones(now));
      if (this.mode === 'live') this.scheduleBriefing(now);
      this.sql.exec(`UPDATE road_push_deliveries INDEXED BY road_push_sending_lease SET state = 'result_unknown', code = 'interrupted',
        checked_at = ?, lease = NULL, lease_until = NULL WHERE state = 'sending' AND lease_until <= ?`, now, now);
      this.sql.exec(`UPDATE road_push_deliveries SET state = 'expired', code = 'ttl', checked_at = ?
        WHERE state IN ('pending','retry_wait') AND EXISTS
        (SELECT 1 FROM road_push_events e WHERE e.id = event AND e.expires_at <= ?)`, now, now);
      if (!this.rate('daily-maintenance', now, 1, pushDay)) return;
      this.sql.exec('DELETE FROM road_push_limits WHERE resets_at <= ?', now);
      this.sql.exec('DELETE FROM road_push_deliveries WHERE event IN (SELECT id FROM road_push_events WHERE detected_at < ?)', now - pushRetention);
      this.sql.exec('DELETE FROM road_push_events WHERE detected_at < ?', now - pushRetention);
      this.sql.exec(`DELETE FROM road_push_installations WHERE (subscription IS NULL AND changed_at < ?)
        OR (enabled = 0 AND changed_at < ?) OR ends_at < ?`, now - pushDay, now - pushRetention, now - pushRetention);
    });
    if (this.mode !== 'live') return;
    const vapid = await loadVapid(this.env);
    if (!vapid) return;
    const requested = Number(this.env.ROAD_WEB_PUSH_BATCH || 30);
    const batchSize = Number.isInteger(requested) ? Math.max(1, Math.min(requested, 100)) : 30;
    const due = [...this.sql.exec(`SELECT d.credential, d.event FROM road_push_deliveries d JOIN road_push_events e ON e.id = d.event
      WHERE d.state IN ('pending','retry_wait') AND d.next_at <= ? AND e.expires_at > ?
      ORDER BY json_extract(e.data,'$.level') DESC, e.detected_at, d.event LIMIT ?`, now, now, batchSize)];
    const contexts = new Map(); // Share enrichment only within this scheduled request.
    for (let start = 0; start < due.length; start += 10) {
      await Promise.all(due.slice(start, start + 10).map(row => this.deliver(row.credential, row.event, vapid, contexts)));
    }
  }

  status(now) {
    const p95 = (query) => {
      const delay = [...this.sql.exec(query, now - pushDay)];
      return delay[0]?.ms ?? null;
    };
    const latencies = {
      publicationToReceiptMs: p95(`WITH delays AS (
          SELECT json_extract(data,'$.receivedAt') - source_at AS ms FROM road_push_events
          WHERE source_at IS NOT NULL AND detected_at >= ?
        ) SELECT ms FROM delays ORDER BY ms LIMIT 1 OFFSET (SELECT MAX(0, CAST((COUNT(*) * 95 + 99) / 100 AS INT) - 1) FROM delays)`),
      receiptToDetectionMs: p95(`WITH delays AS (
          SELECT detected_at - json_extract(data,'$.receivedAt') AS ms FROM road_push_events
          WHERE source_at IS NOT NULL AND detected_at >= ?
        ) SELECT ms FROM delays ORDER BY ms LIMIT 1 OFFSET (SELECT MAX(0, CAST((COUNT(*) * 95 + 99) / 100 AS INT) - 1) FROM delays)`),
      detectionToRequestMs: p95(`WITH delays AS (
          SELECT requested_at - detected_at AS ms FROM road_push_deliveries d
          JOIN road_push_events e ON e.id = d.event WHERE e.source_at IS NOT NULL AND e.detected_at >= ? AND requested_at IS NOT NULL
        ) SELECT ms FROM delays ORDER BY ms LIMIT 1 OFFSET (SELECT MAX(0, CAST((COUNT(*) * 95 + 99) / 100 AS INT) - 1) FROM delays)`),
      requestToAcceptanceMs: p95(`WITH delays AS (
          SELECT checked_at - requested_at AS ms FROM road_push_deliveries
          WHERE checked_at >= ? AND requested_at IS NOT NULL AND state = 'accepted'
        ) SELECT ms FROM delays ORDER BY ms LIMIT 1 OFFSET (SELECT MAX(0, CAST((COUNT(*) * 95 + 99) / 100 AS INT) - 1) FROM delays)`)
    };
    return {
      latencies,
      mode: this.mode, policyVersion: ROAD_PUSH_POLICY, retentionDays: pushRetention / pushDay,
      active: this.row(`SELECT COUNT(*) AS count FROM road_push_installations
        WHERE enabled = 1 AND key_id = ? AND (ends_at IS NULL OR ends_at > ?)`, this.env.WEB_PUSH_VAPID_PUBLIC || '', now).count,
      events: [...this.sql.exec(`SELECT kind, json_extract(data,'$.level') AS level, COUNT(*) AS count
        FROM road_push_events WHERE detected_at >= ? GROUP BY kind, level`, now - pushDay)],
      deliveries: [...this.sql.exec(`SELECT state, code, COUNT(*) AS count FROM road_push_deliveries
        JOIN road_push_events ON road_push_events.id = road_push_deliveries.event
        WHERE detected_at >= ? OR state IN ('pending','retry_wait','sending') GROUP BY state, code`, now - pushDay)],
      overdueSending: this.row("SELECT COUNT(*) AS count FROM road_push_deliveries WHERE state = 'sending' AND lease_until <= ?", now).count
    };
  }
}
