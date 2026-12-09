const test = require('node:test');
const assert = require('node:assert/strict');
const { createECDH, hkdfSync, createDecipheriv, createPublicKey, verify } = require('node:crypto');
let DatabaseSync;
try { ({ DatabaseSync } = require('node:sqlite')); } catch (error) {
  if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error;
}

const minute = 60000;
const origin = 'https://push-test.bionda.invalid';
function zone(slot, level, { source = 'FSM', receivedAt = slot + 9 * minute, complete = true, held = false } = {}) {
  return { source, slot, level, receivedAt, complete, held, snapshotId: `${source}:160:${slot}` };
}

function fixtureStorage() {
  const db = new DatabaseSync(':memory:');
  return {
    sql: { exec(sql, ...args) {
      if (sql.startsWith('\n')) {
        db.exec(sql);
        return [];
      }
      const statement = db.prepare(sql);
      return /^(SELECT|WITH|PRAGMA)\b|\bRETURNING\b/i.test(sql) ? statement.all(...args) : (statement.run(...args), []);
    } },
    transactionSync(fn) {
      db.exec('BEGIN');
      try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
  };
}

function browserSubscription(suffix) {
  const key = createECDH('prime256v1');
  const publicKey = key.generateKeys();
  const auth = Buffer.alloc(16, 9);
  return { key, auth, publicKey, subscription: {
    endpoint: `https://fcm.googleapis.com/wp/${suffix}`,
    keys: { p256dh: publicKey.toString('base64url'), auth: auth.toString('base64url') }
  } };
}

async function vapidEnv(extra = {}) {
  const key = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  return {
    ROAD_WEB_PUSH: 'live', ALERT_COLLECTION_READS: '1', ROAD_WEB_PUSH_ORIGIN: origin,
    WEB_PUSH_VAPID_PUBLIC: Buffer.from(await crypto.subtle.exportKey('raw', key.publicKey)).toString('base64url'),
    WEB_PUSH_VAPID_PRIVATE_JWK: JSON.stringify(await crypto.subtle.exportKey('jwk', key.privateKey)),
    WEB_PUSH_VAPID_SUBJECT: 'mailto:push@example.invalid', ROAD_WEB_PUSH_RECOVERY: '1', ...extra
  };
}

test('전이 16종, 장기 장애·결측·보류·출처 전환·동일 회차 충돌은 격상을 추정하지 않는다', async () => {
  const { roadPushObservation, roadPushTransition } = await import('../cloudflare/road-push-policy.js');
  const now = Date.now();
  const slot = now - 9 * minute;
  for (const from of [0, 1, 2, 3]) for (const to of [0, 1, 2, 3]) {
    const old = roadPushObservation(zone(slot - 5 * minute, from), '160', now - 5 * minute);
    const before = roadPushTransition(null, old, now - 5 * minute);
    const next = roadPushObservation(zone(slot, to), '160', now);
    const result = roadPushTransition(before.state, next, now);
    const expected = to > from && to >= 2 ? 'raised' : from >= 2 && to <= 1 ? 'cleared' : from === 3 && to === 2 ? 'reduced' : undefined;
    assert.equal(before.event, null);
    assert.equal(result.event?.kind, expected, `${from}→${to}`);
    assert.equal(result.state.level, to);
  }
  assert.equal(roadPushObservation(zone(slot, 0, { complete: false }), '160', now), null);
  assert.equal(roadPushObservation(zone(slot, 3, { held: true }), '160', now), null);
  const previous = roadPushObservation(zone(slot - 5 * minute, 1), '160', now - 5 * minute);
  const next = roadPushObservation(zone(slot, 3), '160', now);
  const conflict = roadPushTransition({ ...previous, slot }, next, now);
  assert.equal(conflict.event, null);
  assert.equal(conflict.state.uncertain, true);
  const afterConflict = roadPushObservation(zone(slot + 5 * minute, 3), '160', now + 5 * minute);
  assert.equal(roadPushTransition(conflict.state, afterConflict, now + 5 * minute).event, null);
  assert.equal(roadPushTransition({ ...previous, source: 'FRG' }, next, now).event, null);
  assert.equal(roadPushTransition({ ...previous, slot: slot - 20 * minute, receivedAt: now - 20 * minute }, next, now).event, null);
  const lowered = roadPushTransition({ ...previous, level: 3, episodeId: 'first' },
    roadPushObservation(zone(slot, 2), '160', now), now);
  const later = roadPushObservation(zone(slot + 5 * minute, 3), '160', now + 5 * minute);
  assert.equal(roadPushTransition(lowered.state, later, now + 5 * minute).event.episodeId, 'first');
});

test('RFC 8291 payload decrypts independently and VAPID audience and signature verify; redirects are disallowed', async t => {
  const { loadVapid, sendWebPush, validatePushSubscription } = await import('../cloudflare/web-push.js');
  const env = await vapidEnv();
  const vapid = await loadVapid(env);
  const client = browserSubscription('test');
  const payload = { v: 1, title: '비온다 시험' };
  assert.deepEqual(await validatePushSubscription(client.subscription), client.subscription);
  assert.equal(await validatePushSubscription({ ...client.subscription, endpoint: 'https://other.invalid/path' }), null);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, client.subscription.endpoint);
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers['Content-Encoding'], 'aes128gcm');
    const [jwt, publicMaterial] = init.headers.Authorization.split(', ');
    assert.equal(publicMaterial, 'k=' + env.WEB_PUSH_VAPID_PUBLIC);
    const [header, claims, signature] = jwt.slice('vapid t='.length).split('.');
    const publicJwk = JSON.parse(env.WEB_PUSH_VAPID_PRIVATE_JWK);
    delete publicJwk.d;
    assert.equal(JSON.parse(Buffer.from(claims, 'base64url')).aud, 'https://fcm.googleapis.com');
    assert.equal(verify('sha256', Buffer.from(header + '.' + claims),
      { key: createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: publicJwk.x, y: publicJwk.y }, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64url')), true);
    const bytes = Buffer.from(init.body);
    const salt = bytes.subarray(0, 16);
    assert.equal(bytes.readUInt32BE(16), 4096);
    const end = 21 + bytes[20];
    const ephemeral = bytes.subarray(21, end);
    const ecdh = client.key.computeSecret(ephemeral);
    const info = Buffer.concat([Buffer.from('WebPush: info\0'), client.publicKey, ephemeral]);
    const ikm = hkdfSync('sha256', ecdh, client.auth, info, 32);
    const key = hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
    const iv = hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12);
    const decrypt = createDecipheriv('aes-128-gcm', key, iv);
    decrypt.setAuthTag(bytes.subarray(-16));
    assert.deepEqual(Buffer.concat([decrypt.update(bytes.subarray(end, -16)), decrypt.final()]),
      Buffer.concat([Buffer.from(JSON.stringify(payload)), Buffer.from([2])]));
    return new Response(null, { status: 201 });
  });
  assert.equal((await sendWebPush(vapid, client.subscription, payload, Date.now(), Date.now() + minute, 'test')).state, 'accepted');
  assert.equal((await sendWebPush(vapid, client.subscription, payload, Date.now(), Date.now() + minute, 'test', () => false)).state, 'cancelled');
  assert.equal(globalThis.fetch.mock.callCount(), 1);
  for (const [http, state, code] of [
    [404, 'permanent_failure', 'endpoint_gone'], [410, 'permanent_failure', 'endpoint_gone'],
    [403, 'permanent_failure', 'push_auth'], [429, 'retry_wait', 'http_429'], [503, 'retry_wait', 'http_503'],
    [307, 'permanent_failure', 'http_307']
  ]) {
    globalThis.fetch.mock.mockImplementation(async () => new Response(null, { status: http, headers: { 'Retry-After': '60' } }));
    const result = await sendWebPush(vapid, client.subscription, payload, Date.now(), Date.now() + minute, 'test');
    assert.equal(result.state, state);
    assert.equal(result.code, code);
    if (state === 'retry_wait') assert.ok(result.retryAt > Date.now());
  }
  globalThis.fetch.mock.mockImplementation(async () => { throw new Error('example transport timeout'); });
  assert.equal((await sendWebPush(vapid, client.subscription, payload, Date.now(), Date.now() + minute, 'test')).state, 'result_unknown');
});

test('동일 구간 원자적 발송대기, 설치별 설정·권한·재시작·해제·중지·만료', { skip: !DatabaseSync }, async t => {
  const { RoadPushStore } = await import('../cloudflare/road-push-store.js');
  const env = await vapidEnv();
  const storage = fixtureStorage();
  const started = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: started });
  let zones = {};
  let sends = [];
  const transport = async (_vapid, subscription, payload, _now, _expires, _topic, canTransmit) => {
    assert.equal(canTransmit(), true);
    sends.push({ endpoint: subscription.endpoint, payload });
    return { state: 'accepted' };
  };
  const createStore = (values = env) => new RoadPushStore(storage, values, () => zones, transport);
  let store = createStore();
  const route = (path, method = 'GET', token, body) => store.route(new Request(origin + '/push/' + path, {
    method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  }), '203.0.113.24');
  const enlist = async (scope, level, id, recovery = false) => {
    const token = (await (await route('installations', 'POST')).json()).token;
    const subscription = browserSubscription(id).subscription;
    const body = { scopes: [scope, scope], levels: [level], recovery, duration: 8, revision: 0, subscription };
    assert.equal((await route('preferences', 'PUT', token, body)).status, 200);
    assert.equal((await route('preferences', 'PUT', token, body)).status, 409);
    return token;
  };
  const watch = await enlist('160', 3, 'watch', true);
  const wrong = await enlist('170', 3, 'wrong-scope');
  await enlist('160', 2, 'wrong-level');
  const expired = await enlist('160', 3, 'expired');
  const expiredProof = (await (await route('preferences', 'GET', expired)).json()).preferences.endpointProof;
  storage.sql.exec('UPDATE road_push_installations SET ends_at = ? WHERE endpoint_hash = ?', started - 1, expiredProof);
  assert.equal((await route('preferences', 'GET', 'fake')).status, 401);
  const at = started + 25 * minute;
  const update = async (time, level, info) => {
    t.mock.timers.setTime(time);
    zones = { '160': zone(time - 9 * minute, level, info) };
    await store.tick(time);
  };

  await update(at, 0);
  await update(at + 5 * minute, 3);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].payload.section, '160');
  assert.equal(sends[0].payload.kind, 'raised');
  store.attachEventIds(zones);
  assert.equal(zones['160'].eventId, sends[0].payload.id);
  assert.equal(store.status(Date.now()).latencies.publicationToReceiptMs, 9 * minute);
  store = createStore(); // Same persistent SQLite, blank JS instance
  await store.tick(Date.now());
  assert.equal(sends.length, 1);
  await update(at + 10 * minute, 0, { complete: false });
  assert.equal(sends.length, 1);
  await update(at + 15 * minute, 1);
  assert.equal(sends[1].payload.kind, 'cleared');
  assert.equal((await (await route('history', 'GET', wrong)).json()).events.length, 0);
  assert.equal((await (await route('history', 'GET', watch)).json()).events.length, 2);
  assert.equal((await route('test', 'POST', watch)).status, 202);
  assert.equal((await route('test', 'POST', watch)).status, 429);
  assert.equal(sends[2].payload.kind, 'test');
  assert.equal((await route('subscription', 'DELETE', watch)).status, 200);
  await update(at + 20 * minute, 3);
  assert.equal(sends.length, 3);
  store = createStore({ ...env, ROAD_WEB_PUSH: 'off' });
  assert.equal((await (await route('config')).json()).available, false);
  assert.equal((await route('test', 'POST', watch)).status, 503);
  assert.equal((await route('subscription?remove=1', 'DELETE', watch)).status, 200);
  assert.equal((await route('history', 'GET', watch)).status, 401);
});

test('outbox rolls back at insertion failure, leases fence duplicate ticks and are not replayed after uncertain sends', { skip: !DatabaseSync }, async t => {
  const { RoadPushStore } = await import('../cloudflare/road-push-store.js');
  const { loadVapid } = await import('../cloudflare/web-push.js');
  const env = await vapidEnv();
  const store = new RoadPushStore(fixtureStorage(), env, () => zones);
  const at = Date.now();
  let zones = { '160': zone(at - 14 * minute, 0) };
  const { storage } = store;
  const credential = 'test-install';
  storage.sql.exec(`INSERT INTO road_push_installations(credential, subscription, key_id, scopes, levels, started_at, enabled, changed_at)
    VALUES (?, ?, ?, '["160"]', '[3]', ?, 1, ?)`, credential, '{}', env.WEB_PUSH_VAPID_PUBLIC, at - 60 * minute, at);
  storage.transactionSync(() => store.observe(at - 5 * minute, zones));
  zones = { '160': zone(at - 9 * minute, 3) };
  t.mock.method(store, 'recordEvent', () => { throw new Error('simulated write failure'); });
  assert.throws(() => storage.transactionSync(() => store.observe(at, zones)), /simulated/);
  assert.equal(JSON.parse(store.row('SELECT data FROM road_push_baseline WHERE section = ?', '160').data).level, 0);
  store.recordEvent.mock.restore();
  storage.transactionSync(() => store.observe(at, zones));
  storage.transactionSync(() => store.observe(at, zones));
  const events = [...storage.sql.exec('SELECT id FROM road_push_events')];
  assert.equal(events.length, 1);
  const id = events[0].id;
  const vapid = await loadVapid(env);
  assert.ok(store.claimDelivery(credential, id, at, vapid));
  assert.equal(store.claimDelivery(credential, id, at, vapid), null);
  await store.tick(at + 21000);
  assert.equal(store.row('SELECT state FROM road_push_deliveries').state, 'result_unknown');
});

test('1, 100, 500 installation rows fan out without adding source requests and reject untrusted origins', { skip: !DatabaseSync }, async () => {
  const { RoadPushStore } = await import('../cloudflare/road-push-store.js');
  const { default: worker } = await import('../cloudflare/worker.js');
  const env = await vapidEnv();
  const bad = await worker.fetch(new Request(origin + '/api/push/installations',
    { method: 'POST', headers: { Origin: 'https://elsewhere.invalid' } }), env);
  assert.equal(bad.status, 403);
  for (const count of [1, 100, 500]) {
    const storage = fixtureStorage();
    const now = Date.now();
    const store = new RoadPushStore(storage, env, () => { throw new Error('must not fetch a source'); });
    for (let index = 0; index < count; index++) {
      storage.sql.exec(`INSERT INTO road_push_installations(credential, subscription, key_id, scopes, levels, started_at, enabled, changed_at)
        VALUES (?, ?, ?, '["160","170"]', '[2,3]', ?, 1, ?)`, 'inst' + index, '{}',
      env.WEB_PUSH_VAPID_PUBLIC, now - 60 * minute, now);
    }
    storage.transactionSync(() => store.observe(now - 5 * minute, { '160': zone(now - 14 * minute, 0) }));
    storage.transactionSync(() => store.observe(now, { '160': zone(now - 9 * minute, 2) }));
    assert.equal(store.row('SELECT COUNT(*) AS count FROM road_push_deliveries').count, count);
    storage.transactionSync(() => store.observe(now, { '160': zone(now - 9 * minute, 2) }));
    assert.equal(store.row('SELECT COUNT(*) AS count FROM road_push_deliveries').count, count);
  }
});

test('service worker shows validated events and restores an internal section deep link', async () => {
  const { readFileSync } = require('node:fs');
  const { runInNewContext } = require('node:vm');
  const listeners = {};
  const notifications = [];
  const opened = [];
  const worker = {
    addEventListener: (type, listener) => { listeners[type] = listener; },
    registration: {
      scope: origin + '/',
      showNotification: async (title, options) => { notifications.push({ title, options }); }
    },
    clients: { matchAll: async () => [], openWindow: async path => { opened.push(path); } }
  };
  runInNewContext(readFileSync(require.resolve('../public/road-push-sw.js'), 'utf8'), {
    self: worker, URL, URLSearchParams
  });
  async function dispatch(type, args) {
    let done;
    listeners[type]({ ...args, waitUntil(task) { done = task; } });
    await done;
  }
  const at = Date.now() - 9 * minute;
  const message = { v: 1, id: 'test-id', kind: 'raised', section: '190', from: 2, level: 3, at,
    expiresAt: Date.now() + minute, title: '비온다 위험 격상', body: '가조IC–해인사IC' };
  await dispatch('push', { data: { json: () => message } });
  await dispatch('push', { data: { json: () => ({ ...message, id: '/evil' }) } });
  await dispatch('push', { data: { json: () => ({ ...message, expiresAt: Date.now() - 1 }) } });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].options.tag, 'bionda-test-id');
  await dispatch('notificationclick', { notification: { close() {}, data: notifications[0].options.data } });
  await dispatch('notificationclick', { notification: { close() {}, data: { path: 'https://outside.invalid/rwis' } } });
  assert.equal(opened.length, 1);
  assert.equal(new URL(opened[0]).searchParams.get('section'), '190');
  assert.equal(new URL(opened[0]).searchParams.get('direction'), 'both');
  const official = { v: 1, id: 'official-id', kind: 'warning', at, expiresAt: Date.now() + minute,
    title: '비온다 대설경보', body: '고령군' };
  await dispatch('push', { data: { json: () => official } });
  assert.equal(notifications.length, 2);
  await dispatch('notificationclick', { notification: { close() {}, data: notifications[1].options.data } });
  assert.equal(opened[1], origin + '/diagnostics.html#officialWarningNotices');
  await dispatch('notificationclick', { notification: { close() {}, data: { path: './index.html#officialWarningNotices' } } });
  assert.equal(opened[2], origin + '/diagnostics.html#officialWarningNotices');
  const path = './rwis-map#goryeong/0120CZ200,0120CZ210';
  await dispatch('notificationclick', { notification: { close() {}, data: { path } } });
  assert.equal(opened[3], new URL(path, origin).href);
});

test('관할 전체 구독은 공식 특보와 살얼음 변경을 종류별로 전달하며 기존 기기 설정을 보존한다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const { RoadPushStore } = await import('../cloudflare/road-push-store.js');
  const { parseWarningNotices } = require('../lib/bionda-core');
  const env = await vapidEnv({ ROAD_WEB_PUSH_RECOVERY: '0' });
  const start = Date.parse('2026-12-04T08:00:00+09:00');
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const storage = fixtureStorage();
  new RoadPushStore(storage, env, () => ({}));
  storage.sql.exec('ALTER TABLE road_push_installations DROP COLUMN categories');

  const header = '#START7777\n# TM_FC, TM_EF, TM_IN, STN, REG_ID, WRN, LVL, CMD, GRD, CNT, RPT, =\n';
  const row = (id, kind, level, cmd, at = '202612040804') =>
    `${at}, 202612040810, ${at}, 159, ${id}, ${kind}, ${level}, ${cmd}, 00, 4, 101, =`;
  const notices = parseWarningNotices(header + [
    row('L1083210', 'S', 3, 2),
    row('L1083210', 'S', 2, 4),
    row('L1070800', 'R', 2, 3),
    row('L1083320', 'T', 1, 1),
    row('L1083310', 'S', 3, 1), // 거창 북부
    row('L1083410', 'S', 2, 1, '202612040715') // 초기 이력
  ].join('\n') + '\n#7777END');
  const collector = new AlertCollection({ storage }, { officialWarnings: async () => notices });
  let zones = {};
  const sent = [];
  const store = new RoadPushStore(storage, env, () => zones, async (_keys, sub, payload, _now, _expires, _topic, canTransmit) => {
    assert.equal(canTransmit(), true);
    sent.push({ endpoint: sub.endpoint.split('/').at(-1), ...payload });
    return { state: 'accepted' };
  });
  collector.roadPush = store;
  assert.ok([...storage.sql.exec('PRAGMA table_info(road_push_installations)')].some(col => col.name === 'categories'));
  const route = (path, method = 'GET', token, body) => store.route(new Request(origin + '/push/' + path, {
    method, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  }), '203.0.113.60');
  const { categories } = await (await route('config')).json();
  assert.deepEqual(categories.map(category => category.id), ['ice', 'warning', 'briefing']);
  async function enlist(id, selection) {
    const { token } = await (await route('installations', 'POST')).json();
    const get = async () => (await (await route('preferences', 'GET', token)).json()).preferences;
    const initial = await get();
    assert.deepEqual(initial.categories, ['ice', 'warning']);
    assert.equal(initial.duration, null);
    const save = (revision, fields) => route('preferences', 'PUT', token,
      { duration: 8, ...fields, revision, subscription: browserSubscription(id).subscription });
    assert.equal((await save(0, { categories: ['unknown'] })).status, 400);
    assert.equal((await save(0, selection)).status, 200);
    return get();
  }
  assert.equal((await enlist('both', { categories: ['ice', 'warning'], duration: null })).endsAt, null);
  assert.equal((await enlist('warning', { categories: ['warning'], duration: 12 })).endsAt, start + 12 * 3600000);
  assert.deepEqual((await enlist('old', { scopes: ['160'], levels: [3], recovery: false })).categories, ['ice']);
  const at = start + 15 * minute;
  const tick = async (time, level) => {
    t.mock.timers.setTime(time);
    zones = { '230': zone(time - 9 * minute, level) };
    await collector.collectWarningNotices(time);
    await store.tick(time);
  };
  await tick(at, 0);
  const warningTitles = endpoint => sent.filter(item => item.endpoint === endpoint && item.kind === 'warning').map(item => item.title).sort();
  const expected = ['🚨 고령지사 대설경보 격상 · 함양중부', '🌀 고령지사 태풍 예비특보 발표 · 거창군남부', '✅ 고령지사 호우주의보 해제 · 고령군'].sort();
  assert.deepEqual(warningTitles('both'), expected);
  assert.deepEqual(warningTitles('warning'), expected);
  assert.deepEqual(warningTitles('old'), []);
  const release = sent.find(item => item.endpoint === 'warning' && item.title.includes('호우주의보 해제'));
  assert.match(release.body, /08:04 발표 · 08:10 해제$/);
  await tick(at + 5 * minute, 3);
  await tick(at + 10 * minute, 2);
  await tick(at + 15 * minute, 0);
  assert.deepEqual(sent.filter(item => item.kind === 'raised' || item.kind === 'reduced' || item.kind === 'cleared').map(item => [item.endpoint, item.section, item.kind]),
    [['both', '230', 'raised']]);
  assert.deepEqual(warningTitles('both'), expected);
  assert.equal([...storage.sql.exec('SELECT id FROM warning_notices')].length, 5);
});

test('구버전의 8구간 전체 구독은 재신청 없이 지사 알림으로 전환하고 개별 구독은 보존한다', { skip: !DatabaseSync }, async () => {
  const { RoadPushStore } = await import('../cloudflare/road-push-store.js');
  const env = await vapidEnv();
  const storage = fixtureStorage();
  const old = new RoadPushStore(storage, { ...env, ROAD_WEB_PUSH: 'off' }, () => ({}));
  const scopes = JSON.stringify(['160','170','180','190','200','210','220','230']);
  for (const [id, sections, levels, recovery] of [['branch', scopes, '[2,3]', 0], ['subset', '["160"]', '[2,3]', 0],
    ['danger', scopes, '[3]', 0], ['recover', scopes, '[2,3]', 1]]) {
    old.sql.exec('INSERT INTO road_push_installations(credential, scopes, levels, recovery, changed_at) VALUES (?, ?, ?, ?, 0)',
      id, sections, levels, recovery);
  }
  const store = new RoadPushStore(storage, env, () => ({}));
  assert.equal(store.installation('branch').categories, '["ice"]');
  for (const id of ['subset', 'danger', 'recover']) assert.equal(store.installation(id).categories, null);
  assert.equal(store.row('SELECT COUNT(*) AS count FROM road_push_deliveries').count, 0);
});

test('고령지사 휴대폰 알림 12가지 · 구독 → 수집 → 발송 대기열 → 서비스워커 표시', { skip: !DatabaseSync }, async t => {
  const { RoadPushStore } = await import('../cloudflare/road-push-store.js');
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const { RWIS_SECTIONS } = await import('../public/rwis-scope.js');
  const { readFileSync } = require('node:fs');
  const { runInNewContext } = require('node:vm');
  const env = await vapidEnv();
  const at = time => Date.parse('2026-12-09T' + time + ':00+09:00');
  const categories = ['ice', 'warning', 'briefing'];
  const four = { 170: 2, 180: 2, 190: 2, 210: 2 };
  const render = readFileSync(require.resolve('../public/road-push-sw.js'), 'utf8');

  async function setup(t, { initial = {}, selected = categories, snow = false } = {}) {
    t.mock.timers.enable({ apis: ['Date'], now: at('17:00') });
    const storage = fixtureStorage();
    const collector = new AlertCollection({ storage }, {});
    let zones;
    const events = [];
    const refresh = (time, levels, missing = []) => {
      t.mock.timers.setTime(at(time));
      zones = Object.fromEntries(RWIS_SECTIONS.map(({ suffix }) => [suffix, missing.includes(suffix)
        ? { ...zones?.[suffix], held: true } : zone(Date.now() - 9 * minute, levels[suffix] ?? 0)]));
    };
    refresh('17:00', initial);
    const listeners = {};
    runInNewContext(render, { Date, self: { addEventListener(type, fn) { listeners[type] = fn; },
      registration: { showNotification: async (title, options) => events.push({ title, ...options }) } } });
    const store = new RoadPushStore(storage, env, () => zones, async (_v, _s, payload, _n, _e, _topic, allowed) => {
      assert.ok(allowed());
      let pending;
      listeners.push({ data: { json: () => payload }, waitUntil(promise) { pending = promise; } });
      await pending;
      return { state: 'accepted' };
    }, async now => ({
      stations: ['14209', '14208', '14207'].map(stnId => ({ stnId, time: new Date(now - 4 * minute).toISOString(),
        roadTemp: Object.values(zones).some(z => z.level === 3) ? -2.9 : Object.values(zones).some(z => z.level === 2) ? 1.8 : 4.2,
        temp: Object.values(zones).some(z => z.level === 3) ? -1.7 : Object.values(zones).some(z => z.level === 2) ? 0.9 : 3.1 })),
      precipitation: { time: new Date(now).toISOString(), description: Object.values(zones).some(z => z.level === 3) ? '눈' : '비' },
      warnings: snow ? [{ kind: '대설', title: '대설경보', level: '경보', region: '합천군서북부' }] : []
    }));
    collector.roadPush = store;
    let token;
    const request = (path, method, body) => store.route(new Request(origin + '/push/' + path, { method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body ? JSON.stringify(body) : undefined }), 'fixture');
    token = (await (await request('installations', 'POST')).json()).token;
    assert.equal((await request('preferences', 'PUT', { revision: 0, categories: selected, duration: null,
      subscription: browserSubscription('isolated').subscription })).status, 200);
    const tick = () => store.tick(Date.now());
    await tick();
    assert.equal(events.length, 1);
    return { events, tick, refresh, test: () => request('test', 'POST'), collect(notices) {
      collector.storeWarningNotices(notices, Date.now() - 1800000, Date.now() + 1, Date.now(), true);
    } };
  }
  const titles = [
    '🔔 고령지사 알림이 켜졌습니다', '⚠️ 고령지사 알림 시작 · 현재 살얼음 주의 4구간',
    '🌙 고령지사 18시 브리핑 · 주의·위험 없음', '🌙 고령지사 18시 브리핑 · 살얼음 주의 4구간 지속',
    '🌙 고령지사 18시 브리핑 · 2구간 확인 지연', '⚠️ 고령지사 도로살얼음 주의 · 4구간',
    '🚨 고령지사 도로살얼음 위험 격상 · 2구간', '🚨 고령지사 도로살얼음 위험 · 1구간',
    '🌧️ 고령지사 호우주의보 발효 · 2곳', '🚨 고령지사 호우경보 격상 · 함양중부',
    '🔔 [시험] 고령지사 알림이 도착했습니다', '🔔 [시험] 고령지사 현재 살얼음 위험 · 1구간',
  ];
  const expectedLines = [
    ['받을 알림 · 도로살얼음, 기상특보, 매일 18시 브리핑', '현재 관할 8구간 모두 확인 · 살얼음 주의·위험 없음'],
    ['🛣️ 광주대구선 함양JC–거창IC 외 3구간', '🌡️ 관측 최저 노면 1.8°C · 기온 0.9°C (비)', '✔️ 주의 구간의 위치·온도·노면 상태를 확인하세요.'],
    ['관할 8구간 모두 확인 · 발효 중인 기상특보 없음', '🌡️ 관측 최저 노면 4.2°C · 기온 3.1°C', '살얼음 17:51 기준 (FSM) · 도로관측 17:56'],
    ['🛣️ 광주대구선 함양JC–거창IC 외 3구간', '🌡️ 관측 최저 노면 1.8°C · 기온 0.9°C (비)', '✔️ 야간 근무 전 주의 구간의 노면 상태를 확인하세요.'],
    ['관할 8구간 중 6구간 확인 · 확인된 구간에는 주의·위험 없음', '2구간 확인 지연 · 마지막 자료 16:51','🗺️ 지도를 열어 해당 구간과 마지막 관측 시각을 확인하세요.'],
    ['🛣️ 광주대구선 함양JC–거창IC 외 3구간', '🌡️ 관측 최저 노면 1.8°C · 기온 0.9°C (비)', '✔️ 주의 구간의 위치·온도·노면 상태를 확인하세요.'],
    ['🛣️ 광주대구선 해인사IC–고령IC 외 1구간', '🌡️ 관측 최저 노면 −2.9°C · 기온 −1.7°C (눈)', '❗ 위험 구간에 즉시 살포작업을 수행하세요.'],
    ['🛣️ 광주대구선 해인사IC–고령IC', '🌨️ 대설경보 발효 중 · 합천군서북부', '❗ 위험 구간에 즉시 살포작업을 수행하세요.'],
    ['함양중부 · 거창군남부', '기상청 17:40 발표 · 18:00 발효'],
    ['함양중부 호우주의보 → 호우경보', '기상청 19:20 발표 · 19:30 발효'],
    ['현재 관할 8구간 모두 확인 · 살얼음 주의·위험 없음', '수신 설정 · 도로살얼음 켜짐 · 기상특보 꺼짐'],
    ['🛣️ 광주대구선 해인사IC–고령IC', '🌡️ 관측 최저 노면 −2.9°C · 기온 −1.7°C', '⏰ 18:15 기준 상황입니다. 알림을 누르면 해당 구간을 엽니다.'],
  ];
  for (let n = 1; n <= 12; n++) await t.test(n + '. ' + titles[n - 1], async t => {
    const check = await setup(t, { initial: [2, 4, 7].includes(n) ? four : n === 12 ? { 200: 3 } : {},
      selected: n === 11 ? ['ice'] : n === 9 ? ['warning'] : categories, snow: n === 8 });
    const { events, tick, refresh } = check;
    if (n > 2) events.length = 0;
    if (n >= 3 && n <= 5) {
      refresh('18:00', n === 4 ? four : {}, n === 5 ? ['160', '170'] : []);
      await tick();
      await tick();
    }
    if (n >= 6 && n <= 8) {
      refresh('17:15', n === 6 ? four : n === 7 ? { 200: 3, 210: 3 } : { 200: 3 });
      await tick();
      if (n === 6) { refresh('17:20', { ...four, 220: 2 }); await tick(); }
    }
    if (n === 9 || n === 10) {
      refresh(n === 9 ? '18:00' : '19:30', {});
      const notice = (region, code, clear) => ({ region, regionCode: code, key: 'R-' + code + (clear ? '-c' : '-i'),
        kind: '호우', level: n === 9 ? '주의보' : '경보', action: n === 10 ? '대치' : clear ? '해제' : '발표',
        previousLevel: n === 10 ? '주의보' : null,
        announcedAt: at(n === 10 ? '19:20' : clear ? '18:00' : '17:40'), effectiveAt: Date.now() });
      const notices = n === 9 ? [notice('함양중부', '1'), notice('거창군남부', '2'), notice('합천군서북부', '3', true), notice('고령군', '4', true)]
        : [notice('함양중부', '1')];
      check.collect(notices); check.collect(notices); await tick();
    }
    if (n >= 11) {
      refresh('18:24', n === 12 ? { 200: 3 } : {});
      assert.equal((await (await check.test()).json()).state, 'accepted');
    }
    assert.equal(events.length, n === 9 ? 2 : 1);
    const received = events.find(e => e.title === titles[n - 1]);
    assert.ok(received, JSON.stringify(events));
    assert.equal(received.body, expectedLines[n - 1].join('\n'));
    if (n === 9) {
      const release = events.find(e => e.title === '✅ 고령지사 호우주의보 해제 · 2곳');
      assert.equal(release.body, '합천군서북부 · 고령군\n기상청 18:00 해제');
      assert.notEqual(release.tag, received.tag);
    }
    if (n === 12) assert.equal(received.data.path, './rwis-map#goryeong/0120CZ200');
    if (n === 11) {
      refresh('18:30', { 200: 3 }); await tick();
      assert.equal(events.pop().title, '🚨 고령지사 도로살얼음 위험 · 1구간', '시험 후 실제 첫 위험도 발송');
    }
    if (process.env.BIONDA_PRINT_CASES === '1') {
      for (const e of events) console.log(JSON.stringify({ scenario: n, title: e.title, body: e.body, path: e.data.path }));
    }
  });
});
