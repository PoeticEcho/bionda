import { isReplacedWarningNotice, matchWatchedWarningZone, ZONE_INTEGRATION_MAP } from '../public/rwis-scope.js';
import { ROAD_PUSH_POLICY, PUSH_FAILURE_GAP } from './road-push-policy.js';

export const WEATHER_ALERT_COLLECTION_NAME = 'goryeong-012';
const MINUTE = 60000;
const NOTICE_HISTORY_MS = 24 * 60 * MINUTE;
const NOTICE_WINDOW_MS = 30 * MINUTE;
const WARNING_NOTICE_SOURCE = 'official-warning-notices';
const FSM_RECOVERY_OFFSETS = [20, 30, 45, 60];
const FSM_RECOVERY_WINDOW = 120 * MINUTE;
const SCHEDULE = {
  warnings: { interval: 2, delay: 0, regularAttempts: 3 },
  fsm: { interval: 5, delay: 9, regularAttempts: 5, backfillAt: 14 },
  vir: { interval: 5, delay: 19, regularAttempts: 5, backfillAt: 29 },
  frg: { interval: 5, delay: 3, backfillAt: 16 }
};
const ZONES = Object.entries(ZONE_INTEGRATION_MAP);

function nextMinuteChange(now) {
  // Some freshness comparisons are inclusive at the minute boundary.
  return now % MINUTE === 0 ? now + 1 : (Math.floor(now / MINUTE) + 1) * MINUTE;
}

function currentSlot(source, now) {
  const { interval, delay } = SCHEDULE[source];
  return Math.floor((now - delay * MINUTE) / (interval * MINUTE)) * interval * MINUTE;
}

function grade(value) {
  return /^[0-3]$/.test(String(value)) ? Number(value) : null;
}

function normalize(source, data) {
  if (source === 'warnings') {
    const rows = {};
    for (const warning of data) {
      const region = matchWatchedWarningZone(warning);
      if (!region) continue;
      const key = `${warning.regId}|${warning.kind}`;
      if (!rows[key] || rows[key].tmFc <= warning.tmFc) rows[key] = { ...warning, region: region.name };
    }
    return { complete: true, rows, timing: data.warningTiming };
  }

  if (source === 'fsm' || source === 'vir') {
    const input = new Map(data.filter(row => !row.fromRoadRiskFallback).map(row => [
      `${row.suffix || String(row.id).slice(-3)}:${row.dir || String(row.id).match(/CZ([ES])/)?.[1]}`, row[source]
    ]));
    const rows = Object.fromEntries(ZONES.flatMap(([zone]) => ['E', 'S'].map(direction => {
      const key = `${zone}:${direction}`;
      const obs = input.get(key);
      const level = grade(obs?.level);
      const complete = level !== null && Number.isInteger(obs?.totalLinks)
        && obs.totalLinks > 0 && obs.knownLinks === obs.totalLinks;
      return [key, { zone, direction, level, complete }];
    })));
    return { complete: Object.values(rows).every(row => row.complete), rows };
  }

  const byStation = new Map(data.map(row => [String(row.stnId), grade(row.iceLevel)]));
  const rows = Object.fromEntries(ZONES.filter(([, zone]) => zone.stnIds.length).map(([zone, { stnIds }]) => {
    const stations = Object.fromEntries(stnIds.map(id => [id, byStation.get(id) ?? null]));
    const known = Object.values(stations).filter(Number.isFinite);
    return [zone, { zone, stations, level: known.length ? Math.max(...known) : null, complete: known.length === stnIds.length }];
  }));
  return { complete: Object.values(rows).every(row => row.complete), rows };
}

function reconcile(source, snapshot, head, slot, checkedAt) {
  const active = { ...head.active };
  const events = [];
  const firstSnapshot = head.lastReceivedAt == null;
  for (const [key, row] of Object.entries(snapshot.rows)) {
    const previous = active[key];
    if (source !== 'warnings') {
      // Partial snapshots can establish higher danger. A lower grade needs complete coverage.
      if (row.level === null || (!row.complete && row.level < Math.max(2, previous?.level ?? 0))) continue;
      if (source === 'vir' && row.level < previous?.level) {
        const opposite = snapshot.rows[`${row.zone}:${row.direction === 'E' ? 'S' : 'E'}`];
        if (!opposite?.complete) continue;
      }
    }
    const changed = !previous || row.level !== previous.level
      || (source === 'warnings' && (row.tmFc !== previous.tmFc || row.tmEf !== previous.tmEf));
    if (changed) {
      const discontinuity = source !== 'warnings' && previous &&
        (slot - previous.slot > PUSH_FAILURE_GAP || checkedAt - previous.checkedAt > PUSH_FAILURE_GAP);
      const kind = firstSnapshot || discontinuity ? 'baseline' : !previous ? 'first_seen'
        : source !== 'warnings' && row.level > previous.level ? 'escalated'
          : source !== 'warnings' && row.level < previous.level ? 'reduced' : 'changed';
      events.push({ key, kind, previous: previous ?? null, value: row });
    }
    active[key] = { ...row, slot, checkedAt };
  }

  if (source === 'warnings') {
    for (const [key, previous] of Object.entries(active)) {
      if (Object.hasOwn(snapshot.rows, key)) continue;
      if (previous.missingSlot !== slot - SCHEDULE.warnings.interval * MINUTE) {
        active[key] = { ...previous, missingSince: checkedAt, missingSlot: slot };
        continue;
      }
      events.push({ key, kind: 'no_longer_listed', previous, value: null,
        firstAbsentAt: previous.missingSince, endedAt: null });
      delete active[key];
    }
  }
  return { active, events };
}

function zoneRows(head, zone) {
  return Object.values(head.active).filter(row => row.zone === zone);
}

function updateIceEpisodes(head, previousActive, slot, checkedAt) {
  const episodes = { ...head.episodes };
  for (const [zone] of ZONES) {
    const rows = zoneRows(head, zone);
    if (!rows.length) continue;
    const level = Math.max(...rows.map(row => row.level));
    const previous = Object.values(previousActive).filter(row => row.zone === zone);
    // A gap breaks continuity even when the two observed grades are equal.
    // Never re-date a held high grade using only a newer, lower direction.
    if (!rows.some(row => row.slot === slot && row.level === level)) continue;
    const interrupted = previous.length && previous.every(row =>
      slot - row.slot > PUSH_FAILURE_GAP || checkedAt - row.checkedAt > PUSH_FAILURE_GAP);
    if (interrupted) {
      episodes[zone] = { level, since: slot, fromLevel: null, recoveryBaseline: true };
      continue;
    }
    if (episodes[zone]?.level === level) continue;
    const fromLevel = previous.length ? Math.max(...previous.map(row => row.level)) : null;
    episodes[zone] = { level, fromLevel, since: slot };
  }
  head.episodes = episodes;
}

// Grant the publication grace period only if the preceding slot was confirmed.
function warningIsDelayed(head, expected, now) {
  return !head.lastCompleteAt || (head.lastCompleteSlot !== expected &&
    (head.lastAttemptedSlot === expected || now >= expected + MINUTE ||
      head.lastCompleteSlot !== expected - SCHEDULE.warnings.interval * MINUTE));
}

function alertDashboard(heads, now) {
  const summaries = Object.fromEntries(Object.entries(heads).map(([source, head]) => {
    const slot = currentSlot(source, now);
    const grace = 60 * 1000;
    const due = slot + SCHEDULE[source].delay * MINUTE;
    const failed = head.lastAttemptedSlot === slot && head.status === 'failed';
    // FRG may arrive between the FSM slot boundary and its first result.
    // Keep the previous confirmed FSM baseline through this short race.
    const previousSlot = slot - SCHEDULE[source].interval * MINUTE;
    const beforeFirstResult = source === 'fsm' && now < due + grace &&
      head.lastAttemptedSlot === previousSlot && head.lastReceivedSlot === previousSlot &&
      head.status === 'complete';
    const awaitingPublication = (source === 'fsm' || source === 'vir') &&
      head.lastCompleteSlot === previousSlot &&
      (beforeFirstResult || (head.lastAttemptedSlot === slot && head.errorCode === 'RWIS_NOT_PUBLISHED' &&
        now < due + SCHEDULE[source].regularAttempts * MINUTE));
    const stale = source === 'warnings' ? warningIsDelayed(head, slot, now)
      : failed || (head.lastReceivedSlot !== slot && (now > due + grace || !head.lastReceivedAt));
    return [source, {
      lastReceivedAt: head.lastReceivedAt ?? null,
      lastCompleteAt: head.lastCompleteAt ?? null,
      lastReceivedSlot: head.lastReceivedSlot ?? null,
      expectedSlot: slot,
      awaitingPublication,
      status: head.status || 'pending',
      stale
    }];
  }));
  const select = (source, zone, direction) => {
    const head = heads[source];
    const row = head?.active[direction ? `${zone}:${direction}` : zone];
    if (!row) return null;
    const { delay, interval } = SCHEDULE[source];
    const maxAge = Math.max(source === 'vir' ? 30 : 12, delay + interval) * MINUTE;
    const current = row.slot === head.lastReceivedSlot && now - row.slot <= maxAge;
    // Explicitly distinguish one pending edition from a failed/partial feed.
    // Retain the previous complete directions for display, never as a new alert.
    const waiting = summaries[source].awaitingPublication && row.slot === head.lastCompleteSlot && row.complete;
    return current || waiting || row.level >= 2 ? { ...row, current } : null;
  };
  const describeZone = (source, zone, east, south, fallback = null) => {
    const rows = [east, south, fallback].filter(Boolean);
    if (!rows.length) return { E: null, S: null, level: null };
    const level = Math.max(...rows.map(row => row.level));
    const controlling = rows.filter(row => row.level === level);
    const latest = Math.max(...controlling.map(row => row.slot));
    const episode = heads[source].episodes?.[zone];
    const since = episode?.level === level ? episode.since : null;
    const recoveryBaseline = Boolean(since != null && episode.recoveryBaseline);
    const held = !controlling.some(row => row.current) || summaries[source].stale || summaries[source].awaitingPublication
      || (source === 'vir' && heads.vir.lastReceivedWasLate === true);
    return {
      E: east?.level ?? fallback?.level ?? null,
      S: south?.level ?? fallback?.level ?? null,
      level,
      source: source.toUpperCase(),
      slot: latest,
      since,
      fromLevel: episode?.level === level ? episode.fromLevel : null,
      episodeId: since == null ? null : `${source}:${zone}:${level}:${since}`,
      held,
      ...(recoveryBaseline ? { recoveryBaseline, eventId: episode.eventId ?? null } : {}),
      notifiable: level >= 2 && !held && !recoveryBaseline
    };
  };
  const zones = Object.fromEntries(ZONES.map(([zone]) => {
    const east = select('fsm', zone, 'E');
    const south = select('fsm', zone, 'S');
    const analysis = select('frg', zone);
    const useHigherAnalysis = summaries.fsm.awaitingPublication && analysis?.current && analysis.level >= 2 &&
      analysis.level > Math.max(east?.level ?? -1, south?.level ?? -1);
    const frg = useHigherAnalysis || (!east && !south) ? analysis : null;
    const state = frg ? describeZone('frg', zone, null, null, frg) : describeZone('fsm', zone, east, south);
    if (state.level === null) return [zone, state];
    const controlling = [east, south, frg].filter(row => row?.level === state.level && row.slot === state.slot);
    const receivedAt = Math.max(...controlling.map(row => row.checkedAt));
    const complete = frg ? Boolean(frg.current && frg.complete)
      : Boolean(east?.current && south?.current && east.complete && south.complete);
    const reason = frg ? 'fsm_both_unavailable' : 'fsm_preferred';
    // A projected FRG increase during the normal FSM publication wait is display-only.
    const referenceOnly = Boolean(frg && summaries.fsm.awaitingPublication);
    return [zone, { ...state, referenceOnly, notifiable: state.notifiable && !referenceOnly,
      complete, receivedAt, routeId: '012', directionScope: 'both',
      quality: state.held ? 'held' : complete ? 'complete' : 'partial', reason, sourceRevision: null,
      snapshotId: `${state.source}:${zone}:${state.slot}`, policyVersion: ROAD_PUSH_POLICY,
      frgLevel: analysis?.level ?? null, frgSlot: analysis?.slot ?? null }];
  }));
  const visibilityZones = Object.fromEntries(ZONES.map(([zone]) => {
    const east = select('vir', zone, 'E');
    const south = select('vir', zone, 'S');
    const state = describeZone('vir', zone, east, south);
    return [zone, { ...state, complete: Boolean(east?.current && south?.current && east.complete && south.complete) }];
  }));
  return { sources: summaries, zones, ...(heads.vir ? { visibilityZones } : {}), warnings: Object.values(heads.warnings.active) };
}

export class AlertCollection {
  constructor(ctx, sources) {
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.sources = sources;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS alert_heads (
        source TEXT PRIMARY KEY, data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS alert_slots (
        source TEXT NOT NULL, slot INTEGER NOT NULL, attempts INTEGER NOT NULL,
        token TEXT, lease_until INTEGER, attempt_minute INTEGER, status TEXT NOT NULL, checked_at INTEGER,
        data TEXT, error TEXT, PRIMARY KEY (source, slot)
      );
      CREATE INDEX IF NOT EXISTS alert_slots_unfinished ON alert_slots(source, slot) WHERE status <> 'complete';
      CREATE INDEX IF NOT EXISTS alert_slots_retry_order ON alert_slots(source, COALESCE(attempt_minute,-1), slot)
        WHERE status <> 'complete';
      CREATE INDEX IF NOT EXISTS warning_first_recovery ON alert_slots(slot)
        WHERE source = 'warnings' AND status <> 'complete' AND COALESCE(attempt_minute,-1) < slot/60000 + 2;
      CREATE TABLE IF NOT EXISTS alert_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, slot INTEGER NOT NULL,
        recorded_at INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS alert_history_source_slot ON alert_history(source, slot, kind);
      CREATE INDEX IF NOT EXISTS alert_history_source_id ON alert_history(source, id);
      CREATE INDEX IF NOT EXISTS alert_history_gaps ON alert_history(id)
        WHERE kind IN ('gap', 'gap_recovered');
      CREATE INDEX IF NOT EXISTS alert_history_ended ON alert_history(recorded_at, id)
        WHERE kind IN ('no_longer_listed', 'reduced');
      CREATE TABLE IF NOT EXISTS warning_notices (
        id INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL UNIQUE,
        announced_at INTEGER NOT NULL, received_at INTEGER NOT NULL, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS warning_notices_announced ON warning_notices(announced_at);
    `);
  }

  head(source) {
    const row = [...this.sql.exec('SELECT data FROM alert_heads WHERE source = ?', source)][0];
    return row ? JSON.parse(row.data) : { active: {} };
  }

  saveHead(source, head) {
    this.sql.exec('INSERT INTO alert_heads VALUES (?, ?) ON CONFLICT(source) DO UPDATE SET data = excluded.data',
      source, JSON.stringify(head));
    if (Object.hasOwn(SCHEDULE, source) || source === 'scheduler') this.dashboardCache = null;
    if (source === 'warnings' || source === WARNING_NOTICE_SOURCE) this.noticeCache = null;
  }

  history(source, slot, at, kind, data) {
    this.sql.exec('INSERT INTO alert_history(source, slot, recorded_at, kind, data) VALUES (?, ?, ?, ?, ?)',
      source, slot, at, kind, JSON.stringify(data));
    this.dashboardCache = null;
    if (kind === 'no_longer_listed' || kind === 'reduced') this.endedHistoryCache = null;
  }

  recordFsmTransition(slot, recordedAt, head) {
    const previousSlot = slot - SCHEDULE.fsm.interval * MINUTE;
    const pair = [...this.sql.exec(`SELECT data FROM alert_slots WHERE source = 'fsm' AND status = 'complete'
      AND slot IN (?, ?) ORDER BY slot`, previousSlot, slot)];
    if (pair.length !== 2) return;
    const [before, after] = pair.map(row => JSON.parse(row.data).rows);
    // Only two complete, adjacent official snapshots can establish a transition.
    // The history ID is not a push receipt. Never enqueue a replay here.
    for (const [zone, episode] of Object.entries(head?.episodes ?? {})) {
      if (!episode.recoveryBaseline || episode.since !== slot || episode.eventId) continue;
      const peak = rows => Math.max(rows[zone + ':E'].level, rows[zone + ':S'].level);
      const from = peak(before);
      const level = peak(after);
      if (level !== episode.level || from === level || level < 2) continue;
      episode.fromLevel = from;
      episode.eventId = `history-fsm-${zone}-${from}-${level}-${slot}`;
      this.history('fsm', slot, recordedAt, 'recovered_episode', {
        zone, previousSlot, fromLevel: from, level, episodeId: `fsm:${zone}:${level}:${slot}`, eventId: episode.eventId, notifiable: false
      });
    }
    const changes = Object.entries(after).filter(([key, row]) =>
      row.complete && before[key]?.complete && before[key].level !== row.level);
    if (!changes.length) return;
    const recorded = [...this.sql.exec(`SELECT kind, data FROM alert_history WHERE source = 'fsm' AND slot = ?
      AND kind IN ('reduced','escalated','historical_transition')`, slot)].map(row => JSON.parse(row.data));
    for (const [key, value] of changes) {
      const previous = before[key];
      if (recorded.some(event => event.key === key && event.previous?.level === previous.level
          && event.value?.level === value.level)) continue;
      this.history('fsm', slot, recordedAt, 'historical_transition', { key, previous, value, previousSlot,
        transition: value.level > previous.level ? 'escalated' : 'reduced' });
    }
  }

  // Resume across Worker upgrades. Only a bounded page of existing snapshots is read per tick.
  auditStoredFsm(now) {
    this.storage.transactionSync(() => {
      const progress = this.head('fsm-history-audit');
      if (progress.done) return;
      const [latest] = this.sql.exec("SELECT MAX(slot) AS slot FROM alert_slots WHERE source = 'fsm'");
      const end = progress.end ?? latest.slot;
      const slots = [...this.sql.exec(`SELECT slot FROM alert_slots WHERE source = 'fsm' AND status = 'complete'
        AND slot > ? AND slot <= ? ORDER BY slot LIMIT 24`, progress.after ?? -1, end ?? -1)];
      for (const { slot } of slots) this.recordFsmTransition(slot, now);
      this.saveHead('fsm-history-audit', { end, after: slots.at(-1)?.slot ?? progress.after ?? -1, done: slots.length < 24 });
    });
  }

  countCompleteWarningSlots(from, until) {
    if (from >= until) return 0;
    const [{ count }] = this.sql.exec(`SELECT COUNT(*) AS count FROM alert_slots
      WHERE source = 'warnings' AND slot >= ? AND slot < ? AND status = 'complete'`, from, until);
    return count;
  }

  warningHealth(now) {
    const head = this.head('warnings');
    const step = SCHEDULE.warnings.interval * MINUTE;
    const expected = currentSlot('warnings', now);
    const first = Math.max(expected - NOTICE_HISTORY_MS, head.firstExpectedSlot ?? expected);
    const previous = this.warningWindow;
    let count;
    if (previous && previous.first <= first && first <= previous.expected && previous.expected <= expected) {
      count = previous.count - this.countCompleteWarningSlots(previous.first, first)
        + this.countCompleteWarningSlots(previous.expected, expected);
    } else {
      count = this.countCompleteWarningSlots(first, expected);
    }
    this.warningWindow = { first, expected, count };
    const unresolved = Math.max(0, (expected - first) / step - count);
    const delayed = warningIsDelayed(head, expected, now);
    return { lastCompleteAt: head.lastCompleteAt ?? null, unresolved, delayed,
      status: delayed || unresolved ? 'degraded' : 'healthy' };
  }

  // One off-cycle request per source, only after the current slot has succeeded.
  // Existing failed rows in alert_slots are also the durable backlog across deployments.
  retryGap(source, now, head, current) {
    if (source === 'fsm' || head.lastCompleteSlot !== current || head.recoveryAfter > now) return null;
    const spec = SCHEDULE[source];
    const minute = Math.floor(now / MINUTE);
    const eligibleSlot = Math.min(current - spec.interval * MINUTE, now - ((spec.backfillAt || 0) + 1) * MINUTE);
    const row = source === 'warnings' ? this.warningGap(head, current, eligibleSlot, now, minute)
      : [...this.sql.exec(`SELECT slot FROM alert_slots INDEXED BY alert_slots_retry_order WHERE source = ?
        AND status <> 'complete' AND slot <= ? AND COALESCE(lease_until,0) <= ?
        AND COALESCE(attempt_minute,-1) < ? ORDER BY COALESCE(attempt_minute,-1), slot LIMIT 1`,
        source, eligibleSlot, now, minute)][0];
    if (!row) return null;
    const token = crypto.randomUUID();
    this.sql.exec(`UPDATE alert_slots SET attempts = attempts + 1, token = ?, lease_until = ?, attempt_minute = ?
      WHERE source = ? AND slot = ?`, token, now + 55000, minute, source, row.slot);
    head.recoveryAfter = source === 'warnings' ? now + 2 * MINUTE : (minute + 1) * MINUTE;
    if (source === 'warnings') {
      if (head.priorityGap === row.slot) delete head.priorityGap;
      head.recoverRecent = head.recoverRecent === false;
    }
    this.saveHead(source, head);
    return { slot: row.slot, token, late: true, recovery: true };
  }

  warningGap(head, current, eligible, now, minute) {
    // Within a two-minute slot both regular and quick attempts belong to live
    // collection. A later attempt_minute means a historical request was made.
    const floor = current - NOTICE_HISTORY_MS;
    const untried = newest => [...this.sql.exec(`SELECT slot FROM alert_slots INDEXED BY warning_first_recovery
      WHERE source = 'warnings' AND status <> 'complete' AND COALESCE(attempt_minute,-1) < slot/60000 + 2
        AND slot BETWEEN ? AND ? AND COALESCE(lease_until,0) <= ?
      ORDER BY slot ${newest ? 'DESC' : 'ASC'} LIMIT 1`,
      newest ? current - 60 * MINUTE : floor, eligible, now)][0];
    // Alternate a new gap with the oldest untried gap. Never let an old
    // upstream timeout block a different slot for the full retry interval.
    const first = (head.recoverRecent !== false && untried(true)) || untried(false);
    if (first) return first;
    const [retry] = this.sql.exec(`SELECT slot FROM alert_slots INDEXED BY alert_slots_unfinished
      WHERE source = 'warnings' AND status <> 'complete' AND slot BETWEEN ? AND ?
        AND attempts < 7 AND attempt_minute <= ? AND COALESCE(lease_until,0) <= ?
      ORDER BY slot LIMIT 1`, floor, eligible, minute - 5, now);
    if (retry) return retry;
    // Leave a bounded trickle for older history without consuming live capacity.
    if (head.archiveAfter > now) return null;
    const [archive] = this.sql.exec(`SELECT slot FROM alert_slots INDEXED BY alert_slots_retry_order
      WHERE source = 'warnings' AND status <> 'complete' AND slot < ?
        AND COALESCE(lease_until,0) <= ? AND COALESCE(attempt_minute,-1) <= ?
      ORDER BY COALESCE(attempt_minute,-1), slot LIMIT 1`, floor, now, minute - 30);
    if (archive) head.archiveAfter = now + 30 * MINUTE;
    return archive;
  }

  claim(source, now) {
    const spec = SCHEDULE[source];
    const slot = currentSlot(source, now);
    const elapsed = Math.floor((now - slot) / MINUTE);
    const regularAttempts = spec.regularAttempts ?? Math.min(3, spec.interval);
    const due = elapsed < spec.delay + regularAttempts;
    return this.storage.transactionSync(() => {
      const head = this.head(source);
      if (head.firstExpectedSlot == null && !due) return null;
      const step = spec.interval * MINUTE;
      if (head.lastExpectedSlot == null || slot > head.lastExpectedSlot) {
        if (head.lastExpectedSlot != null && slot - head.lastExpectedSlot > step) {
          this.history(source, slot, now, 'gap', { startSlot: head.lastExpectedSlot + step, endSlot: slot - step, reason: 'schedule_gap' });
        }
        const previous = [...this.sql.exec("SELECT status FROM alert_slots WHERE source = ? AND slot = ?", source, head.lastExpectedSlot ?? -1)][0];
        if (head.lastExpectedSlot != null && previous?.status !== 'complete') {
          this.history(source, head.lastExpectedSlot, now, 'gap', { reason: previous?.status || 'not_attempted' });
        }
        if (head.lastExpectedSlot != null) {
          const window = source === 'fsm' ? FSM_RECOVERY_WINDOW : 2 * NOTICE_HISTORY_MS;
          const first = Math.max(head.lastExpectedSlot, slot - window);
          this.sql.exec(`WITH RECURSIVE missing(tm) AS (SELECT ? UNION ALL SELECT tm + ? FROM missing WHERE tm + ? < ?)
            INSERT OR IGNORE INTO alert_slots(source, slot, attempts, status)
            SELECT ?, tm, 0, 'not_attempted' FROM missing`, first, step, step, slot, source);
        }
        head.firstExpectedSlot ??= slot;
        head.lastExpectedSlot = slot;
        this.saveHead(source, head);
      }
      if (head.retryAt > now) return null;
      // At the publication boundary an unfinished previous slot gets priority.
      const backfillMs = now - spec.backfillAt * MINUTE;
      const minute = Math.floor(now / MINUTE);
      const candidates = [];
      if (spec.backfillAt && Math.floor(backfillMs / MINUTE) % spec.interval === 0) {
        candidates.push({ slot: Math.floor(backfillMs / step) * step, late: true });
      }
      if (due && slot === head.lastExpectedSlot) candidates.push({ slot, late: false });
      for (const { slot: target, late } of candidates) {
        if (target < head.firstExpectedSlot) continue;
        const row = [...this.sql.exec('SELECT * FROM alert_slots WHERE source = ? AND slot = ?', source, target)][0];
        if (row?.attempt_minute === minute) return null;
        if (row?.status === 'complete' || row?.lease_until > now || row?.attempts >= regularAttempts + Number(late)) continue;

        const token = crypto.randomUUID();
        this.sql.exec(`INSERT INTO alert_slots(source, slot, attempts, token, lease_until, attempt_minute, status)
          VALUES (?, ?, 1, ?, ?, ?, 'pending') ON CONFLICT(source, slot) DO UPDATE SET
          attempts = attempts + 1, token = excluded.token, lease_until = excluded.lease_until,
          attempt_minute = excluded.attempt_minute`,
        source, target, token, now + 55000, minute);
        return { slot: target, token, late, attempt: (row?.attempts || 0) + 1 };
      }
      return this.retryGap(source, now, head, slot);
    });
  }

  claimFsmRecovery(now) {
    return this.storage.transactionSync(() => {
      const head = this.head('fsm');
      if (head.retryAt > now || head.nextFsmRecovery > now) return null;
      const minute = Math.floor(now / MINUTE);
      // Spend the existing recovery allowance on the exact predecessor first.
      const adjacent = Object.values(head.episodes || {}).some(e => e.recoveryBaseline && e.since === head.lastReceivedSlot)
        ? head.lastReceivedSlot - SCHEDULE.fsm.interval * MINUTE : -1;
      const rows = [...this.sql.exec(`SELECT slot, attempt_minute FROM alert_slots
        WHERE source = 'fsm' AND status <> 'complete' AND slot > ? AND (slot <= ? OR slot = ?)
        AND COALESCE(lease_until,0) <= ? ORDER BY slot`,
        now - FSM_RECOVERY_WINDOW, now - FSM_RECOVERY_OFFSETS[0] * MINUTE, adjacent, now)];
      // A missed opportunity is superseded by the latest eligible offset, never replayed in a burst.
      const eligible = rows.filter(row => {
        const due = FSM_RECOVERY_OFFSETS.findLast(offset => row.slot + offset * MINUTE <= now);
        return due != null && (row.attempt_minute ?? -1) < row.slot / MINUTE + due;
      });
      const row = rows.find(r => r.slot === adjacent && r.attempt_minute == null)
        ?? (head.recoverFsmOldest ? eligible[0] : eligible.at(-1));
      if (!row) return null;
      const token = crypto.randomUUID();
      this.sql.exec(`UPDATE alert_slots SET attempts = attempts + 1, token = ?, lease_until = ?, attempt_minute = ?
        WHERE source = 'fsm' AND slot = ?`, token, now + 55000, minute, row.slot);
      head.nextFsmRecovery = now + 5 * MINUTE;
      head.recoverFsmOldest = !head.recoverFsmOldest;
      this.saveHead('fsm', head);
      return { slot: row.slot, token, late: true };
    });
  }

  claimQuickRetry(slot, now) {
    if (now < slot || now + 12000 >= slot + 2 * MINUTE) return null;
    return this.storage.transactionSync(() => {
      const head = this.head('warnings');
      if (head.retryAt > now || head.lastExpectedSlot !== slot || head.lastCompleteSlot === slot) return null;
      const token = crypto.randomUUID();
      // Keep the scheduled attempt's minute. A quick retry crossing :00 must
      // not consume the next cron opportunity. Token and lease still serialize it.
      const [row] = this.sql.exec(`UPDATE alert_slots SET attempts = 2, token = ?, lease_until = ?
        WHERE source = 'warnings' AND slot = ? AND status = 'failed' AND attempts = 1 AND token IS NULL
        RETURNING slot`, token, now + 55000, slot);
      return row ? { slot, token, late: false, attempt: 2, quick: true } : null;
    });
  }

  async collect(source, now) {
    const claim = this.claim(source, now);
    if (!claim) return;
    const timedOut = await this.collectClaim(source, now, claim);
    if (source === 'warnings' && timedOut && !claim.late && claim.attempt === 1 &&
        Date.now() + 17000 < claim.slot + 2 * MINUTE) {
      await new Promise(resolve => setTimeout(resolve, 5000));
      now = Date.now();
      const retry = this.claimQuickRetry(claim.slot, now);
      if (retry) await this.collectClaim(source, now, retry);
    }
    // Recover one priority gap only after live collection succeeds, respecting the retry budget.
    if (source === 'warnings' && !claim.late) {
      const recovery = this.storage.transactionSync(() => {
        const head = this.head(source);
        if (head.retryAt > now || !Number.isFinite(head.priorityGap) || currentSlot(source, Date.now()) !== claim.slot) return null;
        return this.retryGap(source, now, head, claim.slot);
      });
      await this.collectClaim(source, now, recovery);
    }
    if (source === 'fsm') await this.collectClaim(source, now, this.claimFsmRecovery(now));
  }

  async collectClaim(source, now, claim) {
    if (!claim) return;
    const { slot, token, late } = claim;
    let snapshot, national;
    let failure;
    try {
      const data = await this.sources[source](slot, late, claim.attempt);
      snapshot = normalize(source, data);
      if (source === 'warnings' && !late) national = data;
    } catch (error) {
      failure = error;
    }
    const checkedAt = Date.now();
    let warningCompletionChange = 0;
    let timedOut = false;
    this.storage.transactionSync(() => {
      const row = [...this.sql.exec('SELECT token, status FROM alert_slots WHERE source = ? AND slot = ?', source, slot)][0];
      if (row?.token !== token) return;
      const head = this.head(source);
      // If a retry fails after a partial snapshot, retain the actual observations.
      const errorCode = typeof failure?.code === 'string' ? failure.code : null;
      const failureStatus = !late && errorCode === 'RWIS_NOT_PUBLISHED' ? 'pending' : 'failed';
      const status = snapshot ? (snapshot.complete ? 'complete' : 'partial')
        : row.status === 'partial' ? 'partial' : failureStatus;
      const error = failure ? String(failure.message || '수집 오류').slice(0, 200) : null;
      this.sql.exec(`UPDATE alert_slots SET status = ?, checked_at = ?, data = COALESCE(?, data),
        error = ?, token = NULL, lease_until = NULL WHERE source = ? AND slot = ?`,
      status, checkedAt, snapshot ? JSON.stringify(snapshot) : null, error, source, slot);
      if (source === 'warnings') warningCompletionChange = Number(status === 'complete') - Number(row.status === 'complete');
      if (source === 'fsm') this.dashboardCache = null;
      const timing = snapshot?.timing ?? failure?.warningTiming ?? null;
      timedOut = timing?.timeout === true;
      this.history(source, slot, checkedAt, 'attempt', { status, error, errorCode, backfill: Boolean(late), snapshot,
        ...(source === 'warnings' ? { quick: !!claim.quick, timing } : {}) });
      if (claim.recovery) {
        head.recoveryFailures = snapshot?.complete ? 0 : Math.min(5, (head.recoveryFailures || 0) + 1);
        head.recoveryAfter = Math.max(head.recoveryAfter, failure?.retryAt || 0,
          now + (source === 'warnings' ? 2 : 2 ** head.recoveryFailures) * MINUTE);
      }
      if (!claim.recovery && Number.isFinite(failure?.retryAt)) head.retryAt = Math.max(head.retryAt || 0, failure.retryAt);
      const currentAttempt = !late && (head.lastAttemptedSlot == null || slot >= head.lastAttemptedSlot);
      if (source === 'warnings') {
        if (timing && (late || currentAttempt)) head[late ? 'backfillTiming' : 'currentTiming'] = timing;
        if (claim.recovery && Number.isFinite(failure?.retryAt)) {
          head.retryAt = Math.max(head.retryAt || 0, failure.retryAt);
        }
      }
      if (currentAttempt) {
        if (source === 'warnings' && snapshot?.complete) {
          if (head.priorityGap === slot) delete head.priorityGap;
          if (national) this.saveHead('warnings-last-good', { checkedAt, rows: national });
        }
        if (source === 'warnings' && !snapshot && head.lastAttemptedSlot === slot && head.status === 'failed') {
          head.priorityGap = slot;
        }
        const consecutiveFailures = head.consecutiveFailures || 0;
        Object.assign(head, {
          lastAttemptedSlot: slot, lastAttemptAt: checkedAt, status, error, errorCode,
          consecutiveFailures: snapshot ? 0 : consecutiveFailures + Number(failureStatus === 'failed')
        });
      }
      // A late VIR publication can be the newest actual reading, even if the next scheduled slot is still pending.
      const latestVir = source === 'vir' && snapshot?.complete && (head.lastReceivedSlot == null
        || slot > head.lastReceivedSlot || (slot === head.lastReceivedSlot && head.lastCompleteSlot !== slot));
      if (snapshot && (currentAttempt || latestVir)) {
        const result = reconcile(source, snapshot, head, slot, checkedAt);
        const previousActive = head.active;
        head.active = result.active;
        if (source !== 'warnings') updateIceEpisodes(head, previousActive, slot, checkedAt);
        head.lastReceivedAt = checkedAt;
        head.lastReceivedSlot = slot;
        if (source === 'vir') head.lastReceivedWasLate = late;
        if (snapshot.complete) {
          head.lastCompleteAt = checkedAt;
          head.lastCompleteSlot = slot;
        }
        for (const event of result.events) this.history(source, slot, checkedAt, event.kind, event);
      }
      if (late && snapshot?.complete) {
        if (head.lastRecoveredSlot == null || slot > head.lastRecoveredSlot) {
          Object.assign(head, { lastRecoveredSlot: slot, lastRecoveredAt: checkedAt });
        }
        this.history(source, slot, checkedAt, 'gap_recovered', { reason: 'exact_slot_backfill' });
      }
      if (source === 'fsm' && snapshot?.complete) {
        this.recordFsmTransition(slot, checkedAt, head);
        if (late) this.recordFsmTransition(slot + SCHEDULE.fsm.interval * MINUTE, checkedAt, head);
      }
      this.saveHead(source, head);
      if (snapshot && currentAttempt && (source === 'fsm' || source === 'frg') &&
          this.roadPush && this.roadPush.mode !== 'off') {
        this.roadPush.observe(checkedAt, this.dashboardHeads(checkedAt).zones);
      }
    });
    const window = this.warningWindow;
    if (warningCompletionChange && window && slot >= window.first && slot < window.expected) {
      window.count += warningCompletionChange;
    }
    return timedOut;
  }

  dashboardHeads(now) {
    const heads = Object.fromEntries(Object.keys(SCHEDULE).filter(source => source !== 'vir' || this.sources.vir)
      .map(source => [source, this.head(source)]));
    return alertDashboard(heads, now);
  }

  fsmDisplay(now) {
    const [record] = this.sql.exec(`SELECT slot, data FROM alert_slots WHERE source = 'fsm'
      AND slot BETWEEN ? AND ? AND status = 'complete' ORDER BY slot DESC LIMIT 1`, now - 25 * MINUTE, now);
    if (!record) return null;
    const { rows } = JSON.parse(record.data);
    const zones = {};
    for (const [zone] of ZONES) {
      const E = rows[`${zone}:E`];
      const S = rows[`${zone}:S`];
      if (!E?.complete || !S?.complete || grade(E.level) === null || grade(S.level) === null) return null;
      zones[zone] = { E: E.level, S: S.level, level: Math.max(E.level, S.level), source: 'FSM', slot: record.slot };
    }
    return { slot: record.slot, zones };
  }

  async collectWarningNotices(now) {
    if (!this.sources.officialWarnings) return;
    const minute = Math.floor(now / MINUTE);
    const claim = this.storage.transactionSync(() => {
      const previous = this.head(WARNING_NOTICE_SOURCE);
      if (previous.attemptMinute >= minute || previous.retryAt > now) return null;
      this.saveHead(WARNING_NOTICE_SOURCE, { ...previous, attemptMinute: minute, lastAttemptAt: now });
      return { from: now - NOTICE_WINDOW_MS };
    });
    if (!claim) return;
    // Give the live warning list a head start on shared collection ticks.
    const deadline = (minute + 1) * MINUTE;
    const ownsMinute = () => this.head(WARNING_NOTICE_SOURCE).attemptMinute === minute;
    if (this.sources.warnings && minute % 2 === 0 && Date.now() + 13000 < deadline) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      if (!ownsMinute()) return;
    }
    let events, failure;
    let quick = false, firstLogged = false;
    const read = async (timeoutMs = 10000) => {
      try {
        events = await this.sources.officialWarnings(claim.from, now, undefined, timeoutMs);
        failure = null;
      } catch (error) {
        failure = error;
      }
    };
    await read();
    const timing = failure?.warningTiming;
    const headerTimeout = timing?.timeout && timing.phase === 'headers';
    const retryDelay = headerTimeout ? 1000 : 2000;
    if ((timing?.timeout || timing?.status >= 500) && timing.status !== 429 &&
        !failure.retryAt && Date.now() + retryDelay + 11000 < deadline && ownsMinute()) {
      firstLogged = true;
      this.history('notices', minute * MINUTE, Date.now(), 'attempt', {
        status: 'failed', backfill: false, quick: false, timing, from: claim.from, until: now
      });
      await new Promise(resolve => setTimeout(resolve, retryDelay));
      if (!ownsMinute()) return;
      // A delayed timer must not consume the next scheduled minute.
      if (Date.now() + 10000 < deadline) {
        quick = true;
        await read();
        // After two header timeouts, use only spare time in this minute.
        // Keep the original range and log both failures before the last try.
        const retry = failure?.warningTiming;
        if (headerTimeout && retry?.timeout && retry.phase === 'headers' && retry.status !== 429 &&
            !failure.retryAt && ownsMinute()) {
          const budget = Math.min(4000, deadline - Date.now() - 500);
          if (budget >= 1500) {
            this.history('notices', minute * MINUTE, Date.now(), 'attempt', {
              status: 'failed', backfill: false, quick: true, timing: retry, from: claim.from, until: now
            });
            await read(budget);
          }
        }
      }
    }
    const receivedAt = Date.now();
    this.storage.transactionSync(() => {
      const head = this.head(WARNING_NOTICE_SOURCE);
      if (head.attemptMinute !== minute) return;
      if (quick || !firstLogged) this.history('notices', minute * MINUTE, receivedAt, 'attempt', {
        status: failure ? 'failed' : 'complete', backfill: false, quick, from: claim.from, until: now,
        timing: events?.warningTiming ?? failure?.warningTiming ?? null
      });
      if (failure) {
        this.saveHead(WARNING_NOTICE_SOURCE, { ...head, status: 'failed',
          currentTiming: failure.warningTiming ?? null,
          retryAt: failure.retryAt || null, error: String(failure.message || '특보 통보자료 수신 오류').slice(0, 160) });
        return;
      }
      this.storeWarningNotices(events, claim.from, now + 1, receivedAt, true);
      const previousEnd = head.coveredUntil ?? head.lastReceivedAt ?? now - NOTICE_HISTORY_MS;
      if (previousEnd < claim.from) {
        head.recoveryFrom = Math.min(head.recoveryFrom ?? previousEnd, previousEnd);
        head.recoveryUntil = Math.max(head.recoveryUntil ?? claim.from, claim.from);
      }
      this.sql.exec('DELETE FROM warning_notices WHERE announced_at < ?', receivedAt - NOTICE_HISTORY_MS);
      this.saveHead(WARNING_NOTICE_SOURCE, { ...head, status: 'complete', lastReceivedAt: receivedAt,
        coveredUntil: now, currentTiming: events.warningTiming ?? null, retryAt: null, error: null });
    });
    if (!failure) await this.recoverWarningNotices(now, minute);
  }

  storeWarningNotices(events, from, until, receivedAt, live) {
    const eligible = events.filter(event => event.announcedAt >= from && event.announcedAt < until);
    if (eligible.length) this.noticeCache = null;
    const fresh = [];
    for (const event of eligible) {
      const stored = this.sql.exec(`INSERT OR IGNORE INTO warning_notices (event_key, announced_at, received_at, data)
        VALUES (?, ?, ?, ?) RETURNING id`, event.key, event.announcedAt, receivedAt, JSON.stringify(event));
      if ([...stored].length && live && this.roadPush && !isReplacedWarningNotice(event, eligible)) {
        fresh.push(event);
      }
    }
    if (fresh.length) this.roadPush.observeWarnings(fresh, receivedAt);
  }

  async recoverWarningNotices(now, minute) {
    const claim = this.storage.transactionSync(() => {
      const head = this.head(WARNING_NOTICE_SOURCE);
      if (head.attemptMinute !== minute || head.recoveryAfter > now || !Number.isFinite(head.recoveryFrom)) return null;
      const end = head.recoveryUntil;
      const start = Math.max(head.recoveryFrom, now - NOTICE_HISTORY_MS);
      if (start >= end) {
        this.saveHead(WARNING_NOTICE_SOURCE, { ...head, recoveryFrom: null, recoveryUntil: null });
        return null;
      }
      this.saveHead(WARNING_NOTICE_SOURCE, { ...head, recoveryFrom: start, recoveryAfter: now + 5 * MINUTE });
      return { from: Math.max(start, end - NOTICE_WINDOW_MS), until: end };
    });
    if (!claim) return;
    let events;
    let failure;
    try {
      events = await this.sources.officialWarnings(claim.from, claim.until, true);
    } catch (error) {
      failure = error;
    }
    const receivedAt = Date.now();
    this.storage.transactionSync(() => {
      const head = this.head(WARNING_NOTICE_SOURCE);
      if (head.recoveryUntil !== claim.until || head.recoveryAfter !== now + 5 * MINUTE) return;
      head.backfillTiming = (events?.warningTiming ?? failure?.warningTiming) ?? null;
      this.history('notices', claim.from, receivedAt, 'attempt', {
        status: failure ? 'failed' : 'complete', backfill: true, from: claim.from, until: claim.until, timing: head.backfillTiming
      });
      if (failure) {
        if (failure.retryAt > receivedAt) head.retryAt = Math.max(head.retryAt || 0, failure.retryAt);
        this.saveHead(WARNING_NOTICE_SOURCE, head);
        return;
      }
      this.storeWarningNotices(events, claim.from, claim.until, receivedAt, false);
      head.recoveryUntil = claim.from > head.recoveryFrom ? claim.from : null;
      if (head.recoveryUntil === null) head.recoveryFrom = null;
      this.saveHead(WARNING_NOTICE_SOURCE, head);
    });
  }

  warningRecovery(now) {
    const warnings = this.head('warnings');
    const notices = this.head(WARNING_NOTICE_SOURCE);
    const [{ oldest }] = this.sql.exec(`SELECT MIN(slot) AS oldest FROM alert_slots INDEXED BY alert_slots_unfinished
      WHERE source = 'warnings' AND slot >= ? AND slot < ? AND status <> 'complete'`,
      now - NOTICE_HISTORY_MS, currentSlot('warnings', now));
    return {
      oldestUnresolvedSlot: oldest ?? null,
      oldestUnresolvedAgeMinutes: oldest == null ? null : Math.floor((now - oldest) / MINUTE),
      noticeGap: notices.recoveryFrom == null ? null : { from: notices.recoveryFrom, until: notices.recoveryUntil },
      current: warnings.currentTiming ?? null, backfill: warnings.backfillTiming ?? null,
      noticeCurrent: notices.currentTiming ?? null, noticeBackfill: notices.backfillTiming ?? null
    };
  }

  warningNoticeStatus() {
    const head = this.head(WARNING_NOTICE_SOURCE);
    return {
      status: head.status || 'pending', lastReceivedAt: head.lastReceivedAt ?? null,
      coveredUntil: head.coveredUntil ?? null,
      lastAttemptAt: head.lastAttemptAt ?? null, retryAt: head.retryAt ?? null, error: head.error ?? null
    };
  }

  endedHistory(now) {
    const existing = this.endedHistoryCache;
    if (existing && now >= existing.now && now < existing.until) return existing;
    const rows = [...this.sql.exec(`SELECT id, source, slot, recorded_at, data
      FROM alert_history INDEXED BY alert_history_ended
      WHERE recorded_at >= ? AND kind IN ('no_longer_listed', 'reduced') AND (kind = 'no_longer_listed'
        OR (kind = 'reduced' AND json_extract(data, '$.previous.level') >= 2 AND json_extract(data, '$.value.level') <= 1))
      ORDER BY id DESC LIMIT 100`, now - NOTICE_HISTORY_MS)].map(row => ({ ...row, data: JSON.parse(row.data) }));
    const until = rows.reduce((next, row) => Math.min(next, row.recorded_at + NOTICE_HISTORY_MS + 1), Infinity);
    return this.endedHistoryCache = { now, until, rows };
  }

  dashboardSnapshot(now) {
    const existing = this.dashboardCache;
    const pushRevision = this.roadPush?.baselineRevision;
    if (existing && now >= existing.now && now < existing.until && existing.pushRevision === pushRevision) {
      return existing.snapshot;
    }
    const [latest] = this.sql.exec('SELECT MAX(id) AS id FROM alert_history');
    const ended = this.endedHistory(now);
    const dashboard = this.dashboardHeads(now);
    this.roadPush?.attachEventIds(dashboard.zones);
    const fsmDisplay = this.fsmDisplay(now);
    const scheduler = this.head('scheduler').lastRunAt ?? null;
    const schedulerOverdue = !Number.isFinite(scheduler) || now - scheduler > 180000;
    const report = { ok: true, scheduler, schedulerOverdue, ...dashboard, ...(fsmDisplay ? { fsmDisplay } : {}), ended: ended.rows, cursor: latest.id ?? 0 };
    const until = Math.min(ended.until, nextMinuteChange(now), schedulerOverdue ? Infinity : scheduler + 180001);
    const snapshot = crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(report))).then(hash => {
      const version = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
      return { etag: `"${version}"`, body: { ...report, version } };
    });
    this.dashboardCache = { now, until, pushRevision, snapshot };
    return snapshot;
  }

  noticeSnapshot(now) {
    const existing = this.noticeCache;
    if (existing && now >= existing.now && now < existing.until) return existing.body;
    const rows = [...this.sql.exec(
      'SELECT id, announced_at, received_at, data FROM warning_notices WHERE announced_at >= ? ORDER BY id DESC LIMIT 200',
      now - NOTICE_HISTORY_MS
    )];
    const body = { ok: true, warningHealth: this.warningHealth(now), ...this.warningNoticeStatus(),
      cursor: rows[0]?.id || 0, events: rows.map(row => ({
        ...JSON.parse(row.data), id: row.id, receivedAt: row.received_at
      })) };
    const until = rows.reduce((next, row) => Math.min(next, row.announced_at + NOTICE_HISTORY_MS + 1),
      nextMinuteChange(now));
    this.noticeCache = { now, until, body };
    return body;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/tick') {
      const now = Date.now();
      const results = await Promise.allSettled([
        ...Object.keys(SCHEDULE).filter(source => typeof this.sources[source] === 'function').map(source => this.collect(source, now)),
        this.collectWarningNotices(now)
      ]);
      this.auditStoredFsm(now);
      await this.roadPush?.tick(Date.now());
      if (results.some(result => result.status === 'rejected')) throw new Error('재난경보 수집 저장 실패');
      this.sql.exec("INSERT INTO alert_heads VALUES ('scheduler', ?) ON CONFLICT(source) DO UPDATE SET data = excluded.data",
        JSON.stringify({ lastRunAt: Math.max(now, this.head('scheduler').lastRunAt || 0) }));
      return Response.json({ ok: true });
    }
    if (request.method !== 'GET') return new Response(null, { status: 405 });
    if (url.pathname === '/warning-last-good') {
      const { rows, checkedAt } = this.head('warnings-last-good');
      return Array.isArray(rows) ? Response.json({ rows, checkedAt }) : new Response(null, { status: 204 });
    }
    if (url.pathname === '/status') {
      const sources = Object.fromEntries(Object.keys(SCHEDULE).filter(source => typeof this.sources[source] === 'function').map(source => {
        const head = this.head(source);
        const expectedSlot = currentSlot(source, Date.now());
        const stale = head.lastCompleteSlot !== expectedSlot;
        return [source, { ...head, expectedSlot, stale, status: head.status || 'pending' }];
      }));
      const latest = [...this.sql.exec('SELECT MAX(id) AS id FROM alert_history')][0];
      const recentGaps = [...this.sql.exec(`SELECT source, slot, kind FROM alert_history INDEXED BY alert_history_gaps
        WHERE kind IN ('gap', 'gap_recovered') ORDER BY id DESC LIMIT 12`)];
      return Response.json({ ok: true, warningHealth: this.warningHealth(Date.now()), warningRecovery: this.warningRecovery(Date.now()), warningCoverage: 'current_list',
        warningNotices: this.warningNoticeStatus(),
        scheduler: this.head('scheduler').lastRunAt ?? null, sources, recentGaps, cursor: latest.id ?? 0 });
    }
    if (url.pathname === '/dashboard') {
      const { etag, body } = await this.dashboardSnapshot(Date.now());
      if (request.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
      return Response.json(body, { headers: { ETag: etag } });
    }
    if (url.pathname === '/warning-notices') {
      return Response.json(this.noticeSnapshot(Date.now()));
    }
    if (url.pathname === '/history') {
      const source = url.searchParams.get('source') || '';
      const after = Number(url.searchParams.get('after') || 0);
      const limit = Number(url.searchParams.get('limit') || 50);
      const from = Number(url.searchParams.get('from') || 0);
      const to = Number(url.searchParams.get('to') || Number.MAX_SAFE_INTEGER);
      const type = url.searchParams.get('type') || '';
      if ((source && source !== 'notices' && !Object.hasOwn(SCHEDULE, source)) || !Number.isSafeInteger(after) || after < 0
        || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from
        || !['', 'attempt', 'gap', 'event'].includes(type)
        || !Number.isInteger(limit) || limit < 1 || limit > 100) {
        return Response.json({ ok: false, code: 'INVALID_HISTORY_QUERY' }, { status: 400 });
      }
      const conditions = ['id > ?', 'slot BETWEEN ? AND ?'];
      const parameters = [after, from, to];
      if (source) {
        conditions.push('source = ?');
        parameters.push(source);
      }
      if (type === 'attempt') conditions.push("kind = 'attempt'");
      if (type === 'gap') conditions.push("kind IN ('gap', 'gap_recovered')");
      if (type === 'event') conditions.push("kind NOT IN ('attempt', 'gap', 'gap_recovered')");
      // For a short window starting at cursor zero, the source/id index can
      // walk weeks of unrelated rows. Sort only matching IDs in the covering
      // slot index, then fetch one page of payloads. Backfills can arrive out
      // of slot order, so both the page boundary and the response use id.
      const bySlot = after === 0 && from > 0 && to - from <= NOTICE_HISTORY_MS && type !== 'gap';
      if (bySlot && !source) {
        // The first column of the slot index must be constrained even on the combined feed.
        const channels = [...Object.keys(SCHEDULE), 'notices'];
        conditions.push(`source IN (${channels.map(() => '?').join(',')})`);
        parameters.push(...channels);
      }
      const where = conditions.join(' AND ');
      const gapIndex = type === 'gap' ? ' INDEXED BY alert_history_gaps' : '';
      const query = bySlot
        ? `SELECT * FROM alert_history WHERE id IN (
             SELECT id FROM alert_history INDEXED BY alert_history_source_slot
             WHERE ${where} ORDER BY id LIMIT ?
           ) ORDER BY id`
        : `SELECT * FROM alert_history${gapIndex} WHERE ${where} ORDER BY id LIMIT ?`;
      const result = this.sql.exec(query, ...parameters, limit + 1);
      const records = [...result];
      // Read the finished cursor, never re-run the query or log payloads.
      if (result.rowsRead >= 1000) console.warn({
        event: 'alert_history_rows_read', source: source || 'all', type: type || 'all',
        path: bySlot ? 'slot' : gapIndex ? 'gap' : 'cursor', rowsRead: result.rowsRead
      });
      const items = records.slice(0, limit).map(row => ({ ...row, data: JSON.parse(row.data) }));
      return Response.json({ ok: true, items, cursor: items.at(-1)?.id ?? after, hasMore: records.length > limit });
    }
    return new Response(null, { status: 404 });
  }
}
