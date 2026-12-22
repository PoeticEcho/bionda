const assert = require('node:assert/strict');
const test = require('node:test');
let DatabaseSync;
try { ({ DatabaseSync } = require('node:sqlite')); } catch (error) {
  if (error.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error;
}
const { parseWrnNowSnapshot } = require('../lib/bionda-core');

const header = '#START7777\n# REG_UP REG_UP_KO REG_ID REG_KO TM_FC TM_EF WRN LVL CMD ED_TM\n';
const warningRow = 'L1080000, 경상남도, L1083400, 함양군, 202611261740, 202611261800, 호우, 경보, 발표, ,=';
const emptyWarnings = header + '#7777END';

test('특보 원천은 정상 0건과 오류·잘린 응답을 구별한다', async t => {
  const { default: worker } = await import('../cloudflare/worker.js');
  const { WATCH_WARNING_REGIONS, updateWarningHistory } = await import('../public/rwis-data.js');
  const places = WATCH_WARNING_REGIONS.map(({ name, lat, lon }) => `${name}|${lat},${lon}`).join(';');
  const url = `https://test.local/api/warnings?force=1&places=${encodeURIComponent(places)}`;
  const env = { KMA_SERVICE_KEY: 'test' };
  const malformed = '<html>temporary failure</html>';
  const now = Date.now();
  assert.throws(() => parseWrnNowSnapshot(header), /완결성/);
  assert.throws(() => parseWrnNowSnapshot(header + warningRow + '\nL1083400, half a row'), /완결성/);
  assert.equal(parseWrnNowSnapshot(header + warningRow).length, 1);
  t.mock.method(globalThis, 'fetch', async () => new Response(malformed));
  assert.equal((await worker.fetch(new Request(url), env)).status, 502);

  // Real bytes for common Korean labels to exercise the Worker's EUC-KR decoding.
  const raw = Buffer.concat([
    Buffer.from(header + 'L1080000, '),
    Buffer.from('b0e6bbf3b3b2b5b5', 'hex'),
    Buffer.from(', L1083400, '),
    Buffer.from('c7d4bee7b1ba', 'hex'),
    Buffer.from(', 202611261740, 202611261800, '),
    Buffer.from('c8a3bfec', 'hex'),
    Buffer.from(', '), Buffer.from('b0e6bab8', 'hex'),
    Buffer.from(', '), Buffer.from('b9dfc7a5', 'hex'),
    Buffer.from(', ,=\n')
  ]);
  globalThis.fetch.mock.mockImplementation(async () => new Response(raw));
  const current = await (await worker.fetch(new Request(url), env)).json();
  assert.equal(current.warningsConfirmed, true);
  const history = updateWarningHistory(null, current, now);
  assert.equal(history.activeByRegion['함양중부'][0].title, '호우경보');

  globalThis.fetch.mock.mockImplementation(async () => new Response(malformed));
  const stale = await (await worker.fetch(new Request(url), env)).json();
  assert.equal(stale.warningsConfirmed, false);
  assert.equal(stale.stale, true);
  assert.equal(stale.updatedAt, current.updatedAt);
  assert.deepEqual(updateWarningHistory(history, stale, now), history);
  assert.deepEqual(updateWarningHistory(history, { ...current, items: {} }, now), history);

  globalThis.fetch.mock.mockImplementation(async () => new Response(emptyWarnings));
  const clear = await (await worker.fetch(new Request(url), env)).json();
  assert.equal(clear.warningsConfirmed, true);
  assert.equal(updateWarningHistory(history, clear, now).lifted.length, 1);
});

function sqliteContext() {
  const database = new DatabaseSync(':memory:');
  return {
    storage: {
      sql: { exec(query, ...args) {
        if (query.startsWith('\n')) {
          database.exec(query);
          return [];
        }
        const statement = database.prepare(query);
        return /^(SELECT|PRAGMA)\b|\bRETURNING\b/i.test(query) ? statement.all(...args) : statement.run(...args);
      } },
      transactionSync(callback) {
        database.exec('BEGIN');
        try {
          const result = callback();
          database.exec('COMMIT');
          return result;
        } catch (error) {
          database.exec('ROLLBACK');
          throw error;
        }
      }
    }
  };
}

test('브라우저 없이 Cron이 정상·결측·복구 회차를 저장하고 첫 조회에서 이력을 제공한다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const { default: worker } = await import('../cloudflare/worker.js');
  const { ZONE_INTEGRATION_MAP } = await import('../public/rwis-scope.js');
  const minute = 60000;
  const start = Date.UTC(2026, 10, 26, 9);
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const end = parseWrnNowSnapshot(emptyWarnings);
  const active = parseWrnNowSnapshot(header + warningRow);
  const zoned = level => Object.keys(ZONE_INTEGRATION_MAP).flatMap(suffix => ['E', 'S'].map(dir =>
    ({ suffix, dir, fsm: { level, knownLinks: 2, totalLinks: 2 } })));
  const slots = new Map();
  const ctx = sqliteContext();
  const sources = {
    warnings: () => {
      const m = (now - start) / minute;
      if (m === 4 || m === 5) throw new Error('200 malformed');
      return m < 6 ? active : end;
    },
    fsm: slot => {
      slots.set(slot, (slots.get(slot) || 0) + 1);
      if (slot === start + 5 * minute) return zoned((now - start) / minute === 19 ? 3 : null);
      return zoned(slot === start ? 2 : 0);
    },
    frg: () => Object.values(ZONE_INTEGRATION_MAP).flatMap(({ stnIds }) => stnIds.map(stnId => ({ stnId, iceLevel: 1 })))
  };
  let collector = new AlertCollection(ctx, sources);
  const env = { WEATHER_ALERT_COLLECTION: { getByName: () => ({
    fetch: (url, init) => collector.fetch(new Request(url, init))
  }) } };
  const tick = m => {
    now = start + m * minute;
    return worker.scheduled({ scheduledTime: now }, env);
  };
  const status = async () => (await worker.fetch(new Request('https://test/api/alert-collection'), env)).json();
  const dashboardUrl = 'https://test/api/alert-collection/dashboard';
  const liveEnv = { ...env, ALERT_COLLECTION_READS: '1' };
  for (let m = 0; m <= 13; m++) await tick(m);
  const current = await (await worker.fetch(new Request(dashboardUrl), liveEnv)).json();
  assert.equal(current.zones['160'].notifiable, true, '공개 지연을 반영한 정규 회차 교체 전에는 수신한 위험을 사용');
  for (let m = 14; m <= 18; m++) await tick(m);
  assert.equal((await status()).sources.fsm.active['160:E'].level, 2, '결측은 직전 주의 등급을 보존');
  const held = await (await worker.fetch(new Request(dashboardUrl), liveEnv)).json();
  assert.equal(held.zones['160'].held, true);
  assert.equal(held.zones['160'].level, 2);
  assert.equal(held.zones['160'].notifiable, false);
  assert.equal(Object.keys((await status()).sources.warnings.active).length, 0);
  collector = new AlertCollection(ctx, sources);
  await Promise.all([tick(19), tick(19)]);
  const recovered = await status();
  assert.equal(recovered.sources.fsm.active['160:E'].level, 2, '복구한 과거 위험으로 현재 등급을 되돌리지 않음');
  assert.equal(recovered.sources.fsm.lastCompleteSlot, start);
  assert.equal(recovered.sources.fsm.lastRecoveredSlot, start + 5 * minute);
  assert.equal(recovered.sources.fsm.lastRecoveredAt, now);
  assert.equal(slots.get(start + 5 * minute), 6, '정규 다섯 번, 백필 한 번');
  assert.equal(slots.has(start + 10 * minute), false, '동일 분 중복 실행에서 다음 회차를 조회하지 않음');
  await tick(20);
  const read = await status();
  assert.equal(read.sources.fsm.active['160:E'].level, 0, '정규 수신한 새 회차만 현재 등급을 갱신');
  assert.equal(read.sources.fsm.lastCompleteSlot, start + 10 * minute);
  assert.equal(read.sources.frg.lastCompleteSlot, start + 15 * minute);
  assert.equal(read.scheduler, now);

  const historyApi = 'https://test/api/alert-collection/history?limit=100';
  const history = await (await worker.fetch(new Request(historyApi), env)).json();
  assert.equal(history.items.filter(row => row.kind === 'no_longer_listed').length, 1);
  assert.equal(history.items.find(row => row.kind === 'no_longer_listed').data.endedAt, null);
  assert.deepEqual(history.items.filter(row => row.kind === 'gap_recovered').map(row => row.source).sort(), ['fsm', 'warnings']);
  assert(history.items.some(row => row.source === 'warnings' && row.kind === 'gap'));
  assert(history.items.some(row => row.source === 'fsm' && row.kind === 'gap'));
  const page = await (await worker.fetch(new Request(`${historyApi}&after=${history.cursor}`), env)).json();
  assert.equal(page.hasMore, false);
  assert.equal(page.cursor, read.cursor);
  assert.ok(page.items.every(row => row.id > history.cursor));
  const gapPage = await (await worker.fetch(new Request(`${historyApi}&source=fsm&type=gap&from=${start}`), env)).json();
  assert.deepEqual(gapPage.items.map(row => row.kind), ['gap', 'gap_recovered']);
  assert.equal((await worker.fetch(new Request(dashboardUrl), env)).status, 204);
  const first = await worker.fetch(new Request(dashboardUrl), liveEnv);
  assert.equal(first.status, 200);
  const report = await first.json();
  assert.equal(report.zones['160'].level, 0);
  assert.equal(report.warnings.length, 0);
  assert.ok(report.ended.some(item => item.source === 'warnings'));
  assert.ok(report.ended.some(item => item.source === 'fsm' && item.data.previous.zone === '160'));
  assert.equal(report.cursor, read.cursor);
  const conditional = await worker.fetch(new Request(dashboardUrl, {
    headers: { 'If-None-Match': first.headers.get('ETag') }
  }), liveEnv);
  assert.equal(conditional.status, 304);
  assert.equal(await conditional.text(), '');
  assert.equal(first.headers.get('ETag'), `"${report.version}"`);
  assert.equal((await worker.fetch(new Request('https://test/api/alert-collection'), {})).status, 503);
});

test('서버 경보 전환 시 확인을 보존하고 같은 등급의 새 발생은 다시 알린다', async () => {
  const { evaluateBranchIceEscalations } = await import('../public/ice-alert-modal.js');
  const { enrichZonesWithBionda } = await import('../public/rwis-data.js');
  const { sharedIceAlertItems } = await import('../public/shared-alerts.js');
  const nowMs = Date.parse('2026-12-01T22:30:00+09:00');
  const initial = {
    E: 3, S: 3, level: 3, source: 'FSM', notifiable: true,
    since: nowMs - 20 * 60000, slot: nowMs - 5 * 60000,
    episodeId: 'first', fromLevel: 0
  };
  function inputs(ice, delayed) {
    const report = { zones: { '160': ice } };
    const base = enrichZonesWithBionda({ collectedZones: report.zones });
    return sharedIceAlertItems(base.zones, report, delayed);
  }
  const ackMap = { 'zone:160': { level: 3, escalatedAt: '2026-12-01 22:10', atMs: nowMs - 120000, mode: 'ack' } };
  const stateMap = { 'zone:160': { level: 3, reference: '2026-12-01 22:20', escalatedAt: '2026-12-01 22:10', updatedAtMs: nowMs - 120000 } };
  const adopted = evaluateBranchIceEscalations({ ackMap, stateMap, items: inputs(initial), nowMs });
  assert.equal(adopted.shouldPopup, false);
  assert.equal(adopted.nextStateMap['zone:160'].episodeId, 'first');

  const held = evaluateBranchIceEscalations({ items: inputs({ ...initial, notifiable: false, held: true }), nowMs });
  assert.equal(held.shouldPopup, false);
  assert.equal(held.heldCount, 1);

  const next = { ...initial, since: nowMs, slot: nowMs, episodeId: 'second' };
  const repeated = evaluateBranchIceEscalations({
    initialized: true, ackMap: adopted.nextAckMap, stateMap: adopted.nextStateMap,
    prevLevels: adopted.nextLevels, prevEscalations: adopted.nextEscalations, items: inputs(next), nowMs
  });
  assert.equal(repeated.shouldPopup, true);
  assert.equal(repeated.triggeredItems[0].escalatedAt, '2026-12-01 22:30');
  assert.equal(evaluateBranchIceEscalations({ items: inputs(next, true), nowMs }).shouldPopup, false);
});

test('FSM 발행 대기는 정규 수신으로 재시도하며 완전 수신 후 조회를 멈춘다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const { ZONE_INTEGRATION_MAP } = await import('../public/rwis-scope.js');
  const minute = 60000;
  const start = Date.UTC(2026, 10, 26, 9);
  let now;
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  const collector = new AlertCollection(sqliteContext(), {
    fsm: (slot, late) => {
      calls.push({ slot, late });
      if (now < start + 11 * minute) {
        throw Object.assign(new Error('발행 대기'), { code: 'RWIS_NOT_PUBLISHED' });
      }
      return Object.keys(ZONE_INTEGRATION_MAP).flatMap(suffix => ['E', 'S'].map(dir =>
        ({ suffix, dir, fsm: { level: 1, knownLinks: 1, totalLinks: 1 } })));
    }
  });
  const tick = async m => {
    now = start + m * minute;
    await collector.collect('fsm', now);
    return collector.head('fsm');
  };
  for (let m = 9; m <= 10; m++) {
    const head = await tick(m);
    assert.equal(head.status, 'pending');
    assert.equal(head.errorCode, 'RWIS_NOT_PUBLISHED');
    assert.equal(head.consecutiveFailures, 0);
    assert.equal(head.lastReceivedSlot, undefined);
  }
  assert.equal((await tick(11)).lastCompleteSlot, start);
  await tick(12);
  await tick(13);
  assert.deepEqual(calls, Array.from({ length: 3 }, () => ({ slot: start, late: false })));
  assert.equal((await tick(14)).lastCompleteSlot, start + 5 * minute, '백필이 필요 없으면 다음 회차를 +9분에 시도');
  assert.deepEqual(calls.at(-1), { slot: start + 5 * minute, late: false });
});

test('통보 수신 장애 중 열린 화면은 복구 뒤 접속 이후 통보를 한 번만 알린다', async t => {
  const { startOfficialWarningNotices } = await import('../public/official-warning-notices.js');
  const startedAt = Date.parse('2026-12-03T13:00:00+09:00');
  let now = startedAt;
  let report;
  const events = [];
  const deviceAlerts = [];
  const cursorStore = new Map();
  const listeners = new Map();
  const nodes = { summary: {}, p: {}, ul: { replaceChildren() {} } };
  for (const [key, value] of Object.entries({
    document: { hidden: false, getElementById: () => null, createElement: () => ({}),
      addEventListener: (type, listener) => listeners.set(type, listener) },
    localStorage: { getItem: key => cursorStore.get(key) ?? null, setItem: (key, id) => cursorStore.set(key, id) },
    Notification: { permission: 'granted' },
    navigator: { serviceWorker: { register: async () => ({ active: true,
      showNotification: (title, options) => deviceAlerts.push({ title, options }) }) } }
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setInterval', () => {});
  t.mock.method(globalThis, 'fetch', async () => report ? Response.json(report) : new Response(null, { status: 503 }));
  const event = (id, announcedAt) => ({
    id, announcedAt, effectiveAt: announcedAt, region: '함양중부', kind: '대설', level: '경보', action: '발표'
  });
  const current = () => ({
    ok: true, status: 'complete', lastReceivedAt: now, cursor: 9,
    events: [event(9, now - 1000), event(8, startedAt - 60000)]
  });
  for (const [container, failure] of [
    [null, null],
    [{ querySelector: key => nodes[key] }, { ok: true, status: 'failed', cursor: 0, events: [] }]
  ]) {
    report = failure;
    now = startedAt;
    cursorStore.clear();
    events.length = 0;
    deviceAlerts.length = 0;
    startOfficialWarningNotices(container, {
      deviceAlerts: true,
      onNotice: notices => events.push(...notices.map(item => item.id))
    });
    await new Promise(resolve => setImmediate(resolve));
    now += 60000;
    report = current();
    await listeners.get('visibilitychange')();
    await listeners.get('visibilitychange')();
    assert.deepEqual(events, [9]);
    assert.deepEqual(deviceAlerts.map(({ title }) => title), ['🌨️ 고령지사 대설경보 발효 · 함양중부']);
    assert.equal(deviceAlerts[0].options.tag, 'bionda-warning-9');
    now += 60000;
    const release = { ...event(11, now), kind: '호우', level: '주의보', action: '해제' };
    const otherRelease = { ...release, id: 10, region: '거창군남부' };
    const issuance = { ...release, id: 12, action: '발표', region: '고령군' };
    report = { ...current(), cursor: 12, events: [issuance, release, otherRelease] };
    await listeners.get('visibilitychange')();
    assert.deepEqual(deviceAlerts.slice(1).map(({ title }) => title).sort(),
      ['✅ 고령지사 호우주의보 해제 · 2곳', '🌧️ 고령지사 호우주의보 발효 · 고령군']);
    const releaseBody = deviceAlerts.find(({ options }) => options.tag === 'bionda-warning-11').options.body;
    assert.match(releaseBody, /^함양중부 · 거창군남부\n기상청 \d\d:\d\d 해제$/);
    assert.match(deviceAlerts.find(({ options }) => options.tag === 'bionda-warning-12').options.body, /기상청 .* 발표 · .* 발효/);
    await listeners.get('visibilitychange')();
    assert.equal(deviceAlerts.length, 3);
    report = { ...current(), cursor: 12, events: [] };
    await listeners.get('visibilitychange')();
    assert.equal(deviceAlerts.length, 3, '목록에서 사라진 것만으로 기기에 해제를 알리지 않는다');

    now += 60000;
    const scheduledRelease = { ...release, id: 13, announcedAt: now, effectiveAt: now + 60000 };
    report = { ...current(), cursor: 13, events: [scheduledRelease] };
    await listeners.get('visibilitychange')();
    assert.equal(deviceAlerts[3].title, '✅ 고령지사 호우주의보 해제 예정 · 함양중부');
    assert.match(deviceAlerts[3].options.body, /발표 · .* 해제 예정/);
    now += 35 * 60000;
    report = { ...current(), cursor: 14, events: [event(14, startedAt + 60000)] };
    await listeners.get('visibilitychange')();
    assert.deepEqual(events, [9, 12, 11, 10, 13], '이미 만료된 통보의 백필은 브라우저 알림을 재생하지 않는다');
    assert.equal(deviceAlerts.length, 4);
  }
  cursorStore.clear();
  events.length = 0;
  startOfficialWarningNotices({ querySelector: key => nodes[key] }, { onNotice: () => events.push('unexpected') });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, [], '정상 최초 조회는 이미 발행된 통보를 다시 울리지 않음');
});

test('공식 통보는 지역·종류별로 격상과 다른 특보의 해제, 예비특보 취소를 구분하고 중복을 저장하지 않는다', { skip: !DatabaseSync }, async t => {
  const { parseWarningNotices } = require('../lib/bionda-core');
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const { warningNoticeTitle } = await import('../public/official-warning-notices.js');
  const head = '#START7777\n# TM_FC, TM_EF, TM_IN, STN, REG_ID, WRN, LVL, CMD, GRD, CNT, RPT, =\n';
  const makeRow = (reg, type, level, command, status = '4') =>
    `202612021400, 202612021410, 202612021400, 159, ${reg}, ${type}, ${level}, ${command}, 00, ${status}, 101, =`;
  const rows = [
    makeRow('L1083210', 'S', '3', '2'),
    makeRow('L1083210', 'S', '2', '4'),
    makeRow('L1083210', 'R', '2', '3'),
    makeRow('L1083320', 'T', '1', '3'),
    makeRow('L1083310', 'T', '2', '1'),
    makeRow('L1083220', 'S', '2', '1'),
    makeRow('L1083430', 'R', '3', '1'),
    makeRow('L1140210', 'R', '2', '1'),
    makeRow('L1083410', 'R', '2', '3', '3'),
    makeRow('L1010100', 'R', '2', '3')
  ];
  const raw = head + rows.join('\n') + '\n#7777END';
  const notices = parseWarningNotices(raw);
  assert.equal(notices.length, 4);
  assert.deepEqual(notices.map(n => n.region), ['함양중부', '함양중부', '함양중부', '거창군남부']);
  assert.equal(notices[0].previousLevel, '주의보');
  let now = Date.parse('2026-12-02T14:02:00+09:00');
  assert.deepEqual(notices.map(value => warningNoticeTitle(value, now)),
    ['대설경보 격상 예정', '대설주의보 대치해제 예정', '호우주의보 해제 예정', '태풍 예비특보 취소 예정']);
  assert.equal(parseWarningNotices(head + '#7777END').length, 0);
  assert.throws(() => parseWarningNotices(raw.replace('#7777END', '')), /완결성/);

  t.mock.method(Date, 'now', () => now);
  let fail = false;
  const collector = new AlertCollection(sqliteContext(), { officialWarnings: async () => {
    if (fail) throw new Error('원천 타임아웃');
    return notices;
  } });
  await collector.collectWarningNotices(now);
  now += 60000;
  await collector.collectWarningNotices(now);
  const read = async () => (await collector.fetch(new Request('https://collector.local/warning-notices'))).json();
  const complete = await read();
  assert.equal(complete.events.length, 4);
  assert.equal(complete.status, 'complete');
  assert.equal(complete.cursor, 4);
  fail = true;
  now += 60000;
  await collector.collectWarningNotices(now);
  const delayed = await read();
  assert.equal(delayed.status, 'failed');
  assert.equal(delayed.lastReceivedAt, complete.lastReceivedAt);
  assert.deepEqual(delayed.events, complete.events);
});

test('관할 5개 특보구역 정밀 매칭, 살얼음상황판 중앙 알림판 카드 변환, 1·3·10회 반복 알림음 제어를 검증한다', async () => {
  const { WATCH_WARNING_REGIONS, matchWatchedWarningZone } = await import('../public/rwis-scope.js');
  const { warningMatchesPlace } = require('../lib/bionda-core');
  const {
    ALERT_CHIME_INTERVAL_MS,
    ALERT_CHIME_REPEAT_COUNT,
    alertChimeRepeatCount,
    evaluateWarningNoticeModal,
    startRepeatingAlertChime,
    stopAlertChime,
    getActiveAlertChimeCount
  } = await import('../public/ice-alert-modal.js');

  assert.deepEqual(
    WATCH_WARNING_REGIONS.map(z => z.name),
    ['함양중부', '거창군남부', '합천군서북부', '고령군', '달성군남부']
  );

  // 5개 감시 특보구역은 정확히 매칭되고, 인접 비관할 세부 특보구역은 제외된다.
  for (const [regId, regKo, expected] of [
    ['L1070800', '고령군', '고령군'],
    ['L1083210', '함양중부', '함양중부'],
    ['L1083320', '거창군남부', '거창군남부'],
    ['L1083410', '합천군서북부', '합천군서북부'],
    ['L1140220', '달성군남부', '달성군남부'],
    ['L1083220', '함양서북부', null],
    ['L1083310', '거창군북부', null],
    ['L1083420', '합천군중부', null],
    ['L1083430', '합천군남부', null],
    ['L1140210', '달성군북부', null]
  ]) {
    const m = matchWatchedWarningZone({ regId, regKo, regUpKo: regKo.slice(0, 3) });
    assert.equal(m?.name ?? null, expected, `${regId} ${regKo}`);
  }

  // warningMatchesPlace도 명시적 세부 특보구역 간 오매칭을 차단한다.
  assert.equal(warningMatchesPlace({ regKo: '거창군남부', regUpKo: '거창군' }, '거창군남부', 35.644, 127.910, new Map()), true);
  assert.equal(warningMatchesPlace({ regKo: '거창군북부', regUpKo: '거창군' }, '거창군남부', 35.644, 127.910, new Map([['거창군북부', ['35.0,127.0 36.0,127.0 36.0,129.0 35.0,129.0']]])), false);
  assert.equal(warningMatchesPlace({ regKo: '달성군북부', regUpKo: '달성군' }, '대구 달성군남부', 35.697, 128.447, new Map()), false);
  assert.equal(warningMatchesPlace({ regKo: '달성군남부', regUpKo: '달성군' }, '대구 달성군남부', 35.697, 128.447, new Map()), true);

  // 살얼음상황판 중앙 알림판 카드 평가 (격상 + 해제 혼합 & 전체 해제 테마 & 기확인 Ack 제외)
  const nowMs = Date.parse('2026-12-02T16:10:00+09:00');
  const sampleNotices = [
    { key: 'k1', regionCode: 'L1083210', region: '함양중부', kind: '대설', level: '경보', action: '대치', previousLevel: '주의보', announcedAt: nowMs, effectiveAt: nowMs + 600000 },
    { key: 'k2', regionCode: 'L1070800', region: '고령군', kind: '호우', level: '주의보', action: '해제', announcedAt: nowMs, effectiveAt: nowMs },
    { key: 'ignored', regionCode: 'L1083310', region: '거창군북부', kind: '대설', level: '경보', action: '발표', announcedAt: nowMs, effectiveAt: nowMs }
  ];
  const modalEv = evaluateWarningNoticeModal(sampleNotices, { nowMs });
  assert.equal(modalEv.shouldPopup, true);
  assert.equal(modalEv.theme, 'level-3');
  assert.equal(modalEv.items.length, 2);
  assert.equal(modalEv.zoneOverview.length, 5);
  assert.deepEqual(modalEv.items.map(x => x.region), ['함양중부', '고령군']);
  assert.equal(modalEv.zoneOverview.find(z => z.label === '함양중부').levelName, '대설경보');
  assert.equal(modalEv.zoneOverview.find(z => z.label === '고령군').levelName, '호우해제');

  const clearOnlyEv = evaluateWarningNoticeModal([sampleNotices[1]], { nowMs });
  assert.equal(clearOnlyEv.shouldPopup, true);
  assert.equal(clearOnlyEv.isAllClear, true);
  assert.equal(clearOnlyEv.theme, 'clear');

  const ackedEv = evaluateWarningNoticeModal(sampleNotices, {
    nowMs,
    ackMap: { k1: { atMs: nowMs - 1000 }, k2: { atMs: nowMs - 1000 } }
  });
  assert.equal(ackedEv.shouldPopup, false);

  // 약 10초 반복 알림음 스케줄(2.2초 간격 × 5회 = 0~8.8초) 및 즉시 중지 검증
  const prevWindow = globalThis.window;
  let createdOscCount = 0;
  globalThis.window = {
    AudioContext: class MockAudioContext {
      constructor() { this.state = 'running'; this.currentTime = 0; this.destination = {}; }
      createOscillator() {
        createdOscCount++;
        return {
          type: 'triangle',
          frequency: { setValueAtTime() {} },
          connect() {},
          start() {},
          stop() {}
        };
      }
      createGain() {
        return {
          gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
          connect() {}
        };
      }
    }
  };
  try {
    assert.equal(alertChimeRepeatCount({ sound: true }), ALERT_CHIME_REPEAT_COUNT);
    assert.equal(alertChimeRepeatCount({ soundRepeat: 7 }), ALERT_CHIME_REPEAT_COUNT);
    for (const count of [1, 3, 10]) {
      const rep = startRepeatingAlertChime({ kind: 'warning', level: 3, repeatCount: alertChimeRepeatCount({ soundRepeat: count }) });
      assert.equal(rep.burstsScheduled, count);
      assert.deepEqual(rep.offsetsMs, Array.from({ length: count }, (_, i) => i * ALERT_CHIME_INTERVAL_MS));
      assert.equal(getActiveAlertChimeCount(), count - 1);
      stopAlertChime();
      assert.equal(getActiveAlertChimeCount(), 0);
    }
    assert.ok(createdOscCount >= 4);
    assert.equal(startRepeatingAlertChime({ canPlay: () => false }).burstsScheduled, 0);

    const single = startRepeatingAlertChime({ kind: 'warning', level: 2, repeat: false });
    assert.equal(single.burstsScheduled, 1);
    assert.equal(getActiveAlertChimeCount(), 0);
    stopAlertChime();
  } finally {
    stopAlertChime();
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('특보 공백은 정확 회차로 한 번만 복구하고 현재 특보와 실시간 이벤트를 보존한다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const start = Date.UTC(2026, 11, 2, 14);
  const minute = 60000;
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  const ctx = sqliteContext();
  const sources = { warnings: async (slot, late) => {
    if (slot === start && !late) throw new Error('HTTP 503');
    if (late) {
      calls.push(slot);
      if (calls.length === 1) throw new Error('timeout');
      return parseWrnNowSnapshot(header + warningRow, slot);
    }
    return [];
  } };
  let collector = new AlertCollection(ctx, sources);
  const tick = async m => { now = start + m * minute; await collector.collect('warnings', now); };
  await tick(0);
  await tick(1);
  assert.equal(collector.warningHealth(now).delayed, true);
  await tick(2);
  assert.deepEqual(calls, [start], '현재 회차 성공 직후 연속 실패 슬롯을 먼저 시도한다');
  assert.deepEqual(collector.warningHealth(now), { delayed: false, unresolved: 1, status: 'degraded', lastCompleteAt: now });
  await tick(3);
  collector = new AlertCollection(ctx, sources);
  await tick(4);
  await Promise.all([tick(5), tick(5)]);
  assert.deepEqual(calls, [start], '5분 간격 이전에는 백필을 재실행하지 않음');
  await tick(6);
  await tick(8);
  await Promise.all([tick(9), tick(9)]);
  assert.deepEqual(calls, [start, start]);
  assert.equal(collector.warningHealth(now).status, 'healthy');
  assert.deepEqual(collector.head('warnings').active, {});
  const history = await (await collector.fetch(new Request('https://test/history?source=warnings'))).json();
  assert.equal(history.items.filter(row => row.kind === 'gap_recovered').length, 1);
  assert.equal(history.items.some(row => row.kind === 'first_seen'), false);
  const snapshot = history.items.find(r => r.data.backfill && r.data.status === 'complete').data.snapshot;
  assert.equal(Object.keys(snapshot.rows).length, 1);
});

test('백필 전후 회차가 역순으로 도착해도 양방향 실제 전이는 한 번만 보존한다', { skip: !DatabaseSync }, async () => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const ctx = sqliteContext();
  const collector = new AlertCollection(ctx, {});
  const minute = 60000;
  const start = Date.parse('2026-12-02T01:30:00+09:00');
  function insert(m, level) {
    const rows = Object.fromEntries(['E', 'S'].map(direction => [
      '170:' + direction, { zone: '170', direction, complete: true, level }
    ]));
    ctx.storage.sql.exec("INSERT INTO alert_slots(source,slot,attempts,status,data) VALUES ('fsm',?,1,'complete',?)",
      start + m * minute, JSON.stringify({ complete: true, rows }));
  }
  insert(0, 0);
  insert(365, 0);
  insert(360, 2);
  insert(5, 2);
  const active = { active: { '170:E': { zone: '170', level: 3 } }, episodes: { '170': { since: start, level: 3 } } };
  collector.saveHead('fsm', active);
  collector.auditStoredFsm(start + 380 * minute);
  new AlertCollection(ctx, {}).auditStoredFsm(start + 381 * minute);
  collector.recordFsmTransition(start + 5 * minute, start + 382 * minute);
  const h = await (await collector.fetch(new Request('https://test/history?source=fsm&type=event'))).json();
  assert.deepEqual(h.items.map(r => [r.kind, r.data.transition, r.data.key]), [
    ['historical_transition', 'escalated', '170:E'], ['historical_transition', 'escalated', '170:S'],
    ['historical_transition', 'reduced', '170:E'], ['historical_transition', 'reduced', '170:S']
  ]);
  assert.deepEqual(collector.head('fsm'), active);
});

test('FRG 정규·+16분 백필 실패 후 다음 정상 회차의 여유 시간에 과거 회차 재시도', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const { ZONE_INTEGRATION_MAP } = await import('../public/rwis-scope.js');
  const start = Date.UTC(2026, 11, 2, 14);
  let now;
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  const collector = new AlertCollection(sqliteContext(), { frg(slot, late) {
    if (slot === start) {
      calls.push(late);
      if (calls.length < 5) throw new Error('timeout');
    }
    return Object.values(ZONE_INTEGRATION_MAP).flatMap(({ stnIds }) =>
      stnIds.map(stnId => ({ stnId, iceLevel: slot === start ? 3 : 0 })));
  } });
  for (let m = 3; m <= 22; m++) {
    now = start + m * 60000;
    await collector.collect('frg', now);
  }
  assert.deepEqual(calls, [false,false,false,true,true]);
  assert.equal(collector.head('frg').lastRecoveredSlot, start);
  assert.equal(collector.head('frg').active['170'].level, 0);
});

test('190존 동일 경보를 탭·원천 간 공유하고 실제 해제 후 재격상과 위험 격상은 다시 알림', async () => {
  const { claimIceAnnouncements } = await import('../public/ice-alert-modal.js');
  const storage = {};
  const apply = (id, iceLevel, tm, notify = true) => claimIceAnnouncements(storage,
    [{ id, iceLevel, notify, referenceTime: '20261202' + tm }]);
  assert.deepEqual(apply('zone:190', 2, '1800'), ['zone:190']);
  assert.deepEqual(apply('zone:190', 2, '1800'), []);
  assert.deepEqual(apply('frg-zone:190', 2, '1810'), []);
  apply('zone:190', 0, '1840', false);
  assert.deepEqual(apply('zone:190', 2, '1850'), ['zone:190']);
  assert.deepEqual(apply('zone:190', 3, '1855'), ['zone:190']);
  apply('frg-zone:190', 0, '1820', false);
  assert.deepEqual(apply('zone:190', 3, '1900'), []);
});
test('신규 특보 공백과 이전 적체를 번갈아 복구한다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const minute = 60000;
  let now = Date.UTC(2026, 11, 3, 2);
  t.mock.method(Date, 'now', () => now);
  const current = now;
  const older = current - 120 * minute;
  const recent = current - 6 * minute;
  const attempts = [];
  const ctx = sqliteContext();
  const collector = new AlertCollection(ctx, { warnings(slot, late) {
    if (late) attempts.push(slot);
    return [];
  } });
  collector.saveHead('warnings', {
    active: {}, lastExpectedSlot: current, lastCompleteSlot: current, firstExpectedSlot: older
  });
  for (const [slot, status] of [[older, 'failed'], [recent, 'failed'], [current, 'complete']]) {
    ctx.storage.sql.exec('INSERT INTO alert_slots(source, slot, attempts, status) VALUES (?, ?, 1, ?)',
      'warnings', slot, status);
  }
  await collector.collect('warnings', now);
  now += minute;
  await collector.collect('warnings', now);
  assert.deepEqual(attempts, [recent]);
  now = current + 6 * minute;
  await collector.collect('warnings', now);
  now += minute;
  await collector.collect('warnings', now);
  assert.deepEqual(attempts, [recent, older]);
  assert.equal(collector.head('warnings').lastCompleteSlot, current + 6 * minute);
});

test('VIR은 독립 회차로 수집되고 불완전한 하향으로 발효 등급을 해제하지 않는다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const { ZONE_INTEGRATION_MAP } = await import('../public/rwis-scope.js');
  const minute = 60000;
  const slot = Date.UTC(2026, 11, 3, 2);
  let now = slot + 19 * minute;
  t.mock.method(Date, 'now', () => now);
  const zones = (level, complete) => Object.keys(ZONE_INTEGRATION_MAP).flatMap(suffix => ['E', 'S'].map(dir => ({
    suffix, dir, vir: { level: suffix === '170' ? level : 0, knownLinks: complete ? 2 : 1, totalLinks: 2 }
  })));
  let payload = zones(3, true);
  const collector = new AlertCollection(sqliteContext(), { vir: () => payload });
  const read = async () => (await collector.fetch(new Request('https://test/dashboard'))).json();
  await collector.collect('vir', now);
  assert.equal((await read()).visibilityZones['170'].level, 3);
  assert.equal((await read()).visibilityZones['170'].complete, true);
  payload = zones(0, true);
  payload.find(row => row.suffix === '170' && row.dir === 'S').vir = {
    level: null, knownLinks: 0, totalLinks: 2
  };
  now += 5 * minute;
  await collector.collect('vir', now);
  const partial = await read();
  assert.equal(partial.visibilityZones['170'].level, 3);
  assert.equal(partial.visibilityZones['170'].E, 3, '정상 방향만 하향돼도 반대 방향 수신 전까지 기존 위험 보존');
  assert.equal(partial.visibilityZones['170'].held, true);
  assert.equal(partial.visibilityZones['170'].complete, false);
  assert.equal(partial.zones['170'].level, null);
  payload = zones(0, true);
  now += minute;
  await collector.collect('vir', now);
  assert.equal((await read()).visibilityZones['170'].level, 0);
  const history = await (await collector.fetch(new Request('https://test/history?source=vir&type=event'))).json();
  assert.equal(history.items.filter(item => item.kind === 'reduced').length, 2);

  const lateCollector = new AlertCollection(sqliteContext(), { vir: (target, late) => {
    if (!late) throw Object.assign(new Error('publication pending'), { code: 'RWIS_NOT_PUBLISHED' });
    assert.equal(target, slot);
    return zones(3, true);
  } });
  for (const lag of [19, 24, 29]) {
    now = slot + lag * minute;
    await lateCollector.collect('vir', now);
  }
  const recovered = await (await lateCollector.fetch(new Request('https://test/dashboard'))).json();
  assert.equal(recovered.visibilityZones['170'].level, 3);
  assert.equal(recovered.visibilityZones['170'].slot, slot);
  assert.equal(recovered.visibilityZones['170'].held, true);
  assert.equal(lateCollector.head('vir').lastRecoveredSlot, slot);
});

test('FSM은 정시 발행 대기 중에도 미완료 회차를 제한적으로 복구하고 표시만 갱신한다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const { ZONE_INTEGRATION_MAP } = await import('../public/rwis-scope.js');
  const minute = 60000;
  const start = Date.parse('2026-12-05T12:25:00+09:00');
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const zoned = level => Object.keys(ZONE_INTEGRATION_MAP).flatMap(suffix => ['E', 'S'].map(dir =>
    ({ suffix, dir, fsm: { level, totalLinks: 1, knownLinks: 1 } })));
  const calls = [];
  const collector = new AlertCollection(sqliteContext(), {
    fsm: (slot, late) => {
      calls.push({ slot, late, now });
      if (slot === start) return zoned(0);
      if (slot === start + 5 * minute && now >= start + 25 * minute) return zoned(1);
      throw Object.assign(new Error('대기'), { code: 'RWIS_NOT_PUBLISHED' });
    }
  });
  const pushed = [];
  collector.roadPush = { mode: 'live', observe: (...args) => pushed.push(args), attachEventIds() {} };
  for (let offset = 9; offset <= 30; offset++) {
    now = start + offset * minute;
    await collector.collect('fsm', now);
    await collector.collect('fsm', now);
  }
  const recovered = calls.filter(call => call.slot === start + 5 * minute && call.late);
  assert.deepEqual(recovered.map(call => (call.now - call.slot) / minute), [14, 20]);
  assert.equal(collector.head('fsm').lastCompleteSlot, start);
  assert.equal(pushed.length, 1);
  const view = await (await collector.fetch(new Request('https://test/dashboard'))).json();
  assert.equal(view.fsmDisplay.slot, start + 5 * minute);
  assert.equal(view.fsmDisplay.zones['200'].level, 1);
  assert.equal(view.zones['200'].level, null);
  const h = await (await collector.fetch(new Request('https://test/history?source=fsm&type=event'))).json();
  assert.equal(h.items.filter(row => row.kind === 'historical_transition' && row.data.key.startsWith('200:')).length, 2);
});

test('통보문 장애는 현재 30분을 먼저 복구하고 과거 구간은 5분당 한 번만 조회한다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const minute = 60000;
  let now = Date.parse('2026-12-05T18:30:00+09:00');
  t.mock.method(Date, 'now', () => now);
  const old = now - 67 * minute;
  const recent = now - 12 * minute;
  const calls = [];
  const deliveries = [];
  const collector = new AlertCollection(sqliteContext(), {
    officialWarnings(from, until, late) {
      calls.push({ from, until, late });
      return [{ key: 'old', announcedAt: old }, { key: 'recent', announcedAt: recent }]
        .filter(row => row.announcedAt >= from && row.announcedAt <= until);
    }
  });
  collector.roadPush = { observeWarnings: events => deliveries.push(...events.map(event => event.key)) };
  collector.saveHead('official-warning-notices', { active: {}, lastReceivedAt: now - 95 * minute });
  await Promise.all([collector.collectWarningNotices(now), collector.collectWarningNotices(now)]);
  assert.deepEqual(calls, [
    { from: now - 30 * minute, until: now, late: undefined },
    { from: now - 60 * minute, until: now - 30 * minute, late: true },
  ]);
  now += minute;
  await collector.collectWarningNotices(now);
  assert.equal(calls.length, 3);
  now += 4 * minute;
  await collector.collectWarningNotices(now);
  assert.equal(calls.filter(call => call.late).length, 2);
  const data = await (await collector.fetch(new Request('https://test/warning-notices'))).json();
  assert.deepEqual(data.events.map(event => event.key).sort(), ['old', 'recent']);
  assert.deepEqual(deliveries, ['recent']);
  assert.equal(data.status, 'complete');
});

test('조건부 대시보드와 특보 통보를 재조회해도 SQL을 반복하지 않고 24시간 만료와 신규 이력을 반영한다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const minute = 60000;
  const day = 24 * 60 * minute;
  let now = Date.parse('2026-12-07T09:00:00+09:00') + 1000;
  t.mock.method(Date, 'now', () => now);
  const ctx = sqliteContext();
  const collector = new AlertCollection(ctx, {});
  const recordedAt = now - day + 1000;
  collector.history('warnings', recordedAt, recordedAt, 'no_longer_listed', {});
  collector.storeWarningNotices([{ key: 'notice-1', announcedAt: recordedAt }], recordedAt, recordedAt + 1, recordedAt, false);
  const get = (path, headers) => collector.fetch(new Request('https://collector.local/' + path, { headers }));
  const sql = t.mock.method(ctx.storage.sql, 'exec');
  const initial = await get('dashboard');
  let etag = initial.headers.get('ETag');
  assert.equal((await initial.json()).ended.length, 1);
  assert.equal((await (await get('warning-notices')).json()).events.length, 1);
  const firstReads = sql.mock.callCount();
  assert.equal((await get('dashboard', { 'If-None-Match': etag })).status, 304);
  assert.equal((await (await get('warning-notices')).json()).events.length, 1);
  assert.equal(sql.mock.callCount(), firstReads);

  collector.history('warnings', now, now, 'attempt', {});
  const changed = await get('dashboard', { 'If-None-Match': etag });
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).ended.length, 1);
  assert.equal(sql.mock.calls.filter(call => call.arguments[0].includes('INDEXED BY alert_history_ended')).length, 1);
  etag = changed.headers.get('ETag');

  now += 1000;
  assert.equal((await get('dashboard', { 'If-None-Match': etag })).status, 304);
  now += 1;
  const expired = await get('dashboard', { 'If-None-Match': etag });
  assert.equal(expired.status, 200);
  assert.equal((await expired.json()).ended.length, 0);
  assert.deepEqual((await (await get('warning-notices')).json()).events, []);

  collector.history('warnings', now, now, 'no_longer_listed', {});
  collector.storeWarningNotices([{ key: 'notice-2', announcedAt: now }], now, now + 1, now, false);
  assert.equal((await (await get('dashboard')).json()).ended.length, 1);
  assert.deepEqual((await (await get('warning-notices')).json()).events.map(event => event.key), ['notice-2']);
});

test('특보 24시간 완료 건수에 늦은 백필과 창 양쪽의 경계를 정확히 반영한다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const step = 120000;
  const day = 720 * step;
  let now = Date.parse('2026-12-07T09:00:00+09:00');
  t.mock.method(Date, 'now', () => now);
  const ctx = sqliteContext();
  const collector = new AlertCollection(ctx, { warnings: async () => [] });
  const first = now - day;
  const slots = ctx.storage.sql;
  collector.saveHead('warnings', { active: {}, firstExpectedSlot: first, lastCompleteSlot: now });
  for (const slot of [first, now - step, now]) {
    slots.exec("INSERT INTO alert_slots (source, slot, attempts, status) VALUES ('warnings', ?, 1, 'complete')", slot);
  }
  const recovered = now - 2 * step;
  slots.exec("INSERT INTO alert_slots (source, slot, attempts, status, token) VALUES ('warnings', ?, 1, 'partial', 'audit')", recovered);
  const sql = t.mock.method(slots, 'exec');
  const counts = () => sql.mock.calls.filter(call => call.arguments[0].includes('COUNT(*)')).length;
  assert.equal(collector.warningHealth(now).unresolved, 718);
  assert.equal(collector.warningHealth(now).unresolved, 718);
  assert.equal(counts(), 1);
  await collector.collectClaim('warnings', now, { slot: recovered, token: 'audit', late: true, recovery: true });
  assert.equal(collector.warningHealth(now).unresolved, 717);
  assert.equal(counts(), 1);
  now += step;
  assert.equal(collector.warningHealth(now).unresolved, 717);
  assert.equal(counts(), 3);
  now -= step;
  assert.equal(collector.warningHealth(now).unresolved, 717);
  assert.equal(counts(), 4, '시계가 역행하면 DB에서 창을 다시 계산한다');
});

test('푸시 기준 이벤트가 바뀌면 같은 시각에도 대시보드 ETag가 갱신된다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const now = Date.parse('2026-12-07T09:00:00+09:00') + 1000;
  t.mock.method(Date, 'now', () => now);
  const collector = new AlertCollection(sqliteContext(), {});
  t.mock.method(collector, 'dashboardHeads', () => ({ zones: { '160': { level: 2 } } }));
  collector.roadPush = { baselineRevision: 1, attachEventIds(zones) {
    zones['160'].eventId = `event-${this.baselineRevision}`;
  } };
  const get = etag => collector.fetch(new Request('https://collector.local/dashboard', {
    headers: etag ? { 'If-None-Match': etag } : {}
  }));
  const first = await get();
  const etag = first.headers.get('ETag');
  assert.equal((await first.json()).zones['160'].eventId, 'event-1');
  assert.equal((await get(etag)).status, 304);
  collector.roadPush.baselineRevision++;
  const updated = await get(etag);
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).zones['160'].eventId, 'event-2');
});

test('시간 초과 후 5초 뒤 같은 회차에서 한 번만 재시도하고 두 시도를 따로 기록한다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const slot = Date.UTC(2026, 11, 14, 12, 42);
  let now = slot + 34000;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => { assert.equal(ms, 5000); now += ms; fn(); });
  const collector = new AlertCollection(sqliteContext(), { warnings(s, late, attempt) {
    assert.equal(s, slot);
    assert.equal(late, false);
    if (attempt === 1) {
      now += 16000;
      throw Object.assign(new Error('timeout'), { warningTiming: { timeout: true, phase: 'headers' } });
    }
    assert.equal(now, slot + 55000);
    return [];
  } });
  await Promise.all([collector.collect('warnings', now), collector.collect('warnings', now)]);
  await collector.collect('warnings', slot + 94000);
  const {items} = await (await collector.fetch(new Request('https://test/history?source=warnings&type=attempt'))).json();
  assert.deepEqual(items.map(i => [i.data.status, i.data.quick, i.data.backfill]),
    [['failed', false, false], ['complete', true, false]]);
  assert.equal(items[0].data.timing.phase, 'headers');
  assert.equal(collector.head('warnings').lastCompleteSlot, slot);
});

test('429, 다른 회차, 재시도 임대와 겹치면 빠른 재시도를 건너뛴다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const slot = Date.UTC(2026, 11, 14, 12, 42);
  t.mock.method(Date, 'now', () => slot);
  let calls = 0;
  const c = new AlertCollection(sqliteContext(), {warnings() {
    calls++;
    throw Object.assign(new Error('HTTP 429'), {retryAt: slot + 90000, warningTiming: {status: 429}});
  }});
  await c.collect('warnings', slot);
  await c.collect('warnings', slot + 60000);
  assert.equal(c.claimQuickRetry(slot, slot + 5000), null);
  assert.equal(c.claimQuickRetry(slot, slot + 110000), null);
  assert.equal(c.claimQuickRetry(slot, slot + 120000), null);
  assert.equal(calls, 1);
  const claim = c.claim('warnings', slot + 94000);
  assert.equal(claim.attempt, 2);
  assert.equal(c.claimQuickRetry(slot, slot + 95000), null);
});

test('신규 누락이 계속 생겨도 24시간 내 미시도 회차를 먼저 복구하고 실패한 회차만 대기한다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const now = Date.UTC(2026, 11, 15, 10);
  const m = 60000;
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  const db = sqliteContext();
  const attempts = [];
  const c = new AlertCollection(db, {warnings(slot, late) {
    if (late) { attempts.push((slot - now) / m); throw new Error('timeout'); }
    return [];
  }});
  c.saveHead('warnings', {firstExpectedSlot: now - 4000*m, lastExpectedSlot: now, lastCompleteSlot: now, active: {}});
  function missing(offset, count, last) {
    db.storage.sql.exec("INSERT INTO alert_slots(source,slot,attempts,attempt_minute,status) VALUES ('warnings',?,?,?,'failed')",
      now + offset*m, count, now/m + last);
  }
  missing(-4000, 2, -3999);
  missing(-1300, 4, -500);
  missing(-1200, 3, -1199);
  missing(-800, 2, -799);
  missing(-16, 2, -15);
  for (const n of [0, 1, 2, 4, 6]) {
    clock = now + n*m;
    if (n === 2) missing(-2, 2, -1);
    c.storage.transactionSync(() => c.retryGap('warnings', clock, c.head('warnings'), now));
    const claimed = [...c.sql.exec("SELECT slot,token FROM alert_slots WHERE token IS NOT NULL")];
    for (const row of claimed) await c.collectClaim('warnings', clock, {...row, late: true, recovery: true});
  }
  assert.deepEqual(attempts, [-16, -1200, -2, -800]);
});

test('통보문 시도 이력은 현황과 분리되며 성공·시간 초과·과거 복구를 구별한다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  let now = Date.UTC(2026, 11, 14, 12, 42);
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => { now += ms; fn(); });
  let calls = 0;
  const c = new AlertCollection(sqliteContext(), {officialWarnings() {
    if (!calls++) throw Object.assign(new Error('timeout'), {warningTiming: {phase:'body', timeout:true}});
    return [];
  }});
  await c.collectWarningNotices(now);
  await c.collectWarningNotices(now);
  now += 60000;
  await c.collectWarningNotices(now);
  const read = async source => (await c.fetch(new Request('https://test/history?source='+source+'&type=attempt'))).json();
  const {items} = await read('notices');
  assert.deepEqual(items.map(r=>[r.data.status,r.data.backfill]), [['failed',false],['complete',false],['complete',true],['complete',false]]);
  assert.equal(items[1].data.quick, true);
  assert.equal(items[0].slot, items[1].slot);
  assert.equal(items[1].data.until - items[1].data.from, 1800000);
  assert.equal(items[0].data.timing.phase, 'body');
  assert.deepEqual((await read('warnings')).items, []);
});

test('새 Worker는 전국 직전 정상값만 지연으로 표시하고 20분 이후나 저장값이 없으면 실패한다', { skip: !DatabaseSync }, async t => {
  const { default: worker, __resetWorkerCaches } = await import('../cloudflare/worker.js');
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const slot = Date.UTC(2026, 11, 14, 12, 42);
  let now = slot;
  t.mock.method(Date, 'now', () => now);
  __resetWorkerCaches();
  t.after(__resetWorkerCaches);
  t.mock.method(globalThis, 'fetch', async () => new Response('invalid'));
  const rows = parseWrnNowSnapshot(header + warningRow);
  rows.push({...rows[0], regId:'L9999999', regKo:'관할외'});
  const c = new AlertCollection(sqliteContext(), {warnings(s, late) { return late ? [] : rows; }});
  const env = {KMA_SERVICE_KEY:'test',WEATHER_ALERT_COLLECTION:{getByName:()=>({fetch:async url=>c.fetch(new Request(url))})}};
  const read = () => worker.fetch(new Request('https://test/api/warnings'),env);
  assert.equal((await read()).status, 502);
  await c.collect('warnings', now);
  c.sql.exec("INSERT INTO alert_slots(source, slot, attempts, status) VALUES ('warnings', ?, 2, 'failed')",slot-120000);
  now += 60000;
  await c.collect('warnings', now);
  assert.equal(c.head('warnings').lastRecoveredSlot, slot-120000);
  now = slot + 1199000;
  const response = await read();
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const data = await response.json();
  assert.equal(data.stale,true);
  assert.equal(data.warningsConfirmed,false);
  assert.equal(data.totalNational,2);
  assert.equal(Date.parse(data.updatedAt),slot);
  now += 1000;
  assert.equal((await read()).status,502);
});

test('특보 7회 연속 첫 시도 타임아웃에서 실제 요청 제한과 다음 분 복구를 검증한다', { skip: !DatabaseSync }, async t => {
  const { WeatherAlertCollection } = await import('../cloudflare/worker.js');
  const start = Date.UTC(2026, 11, 14, 12, 42);
  let now = start;
  const deadlines = [];
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => { assert.equal(ms, 5000); now += ms; fn(); });
  t.mock.method(AbortSignal, 'timeout', ms => { deadlines.push(ms); return new AbortController().signal; });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (calls % 3) {
      now += deadlines.at(-1);
      throw new DOMException('timed out','TimeoutError');
    }
    now += 1000;
    return new Response(emptyWarnings);
  });
  const c = new WeatherAlertCollection(sqliteContext(), {KMA_SERVICE_KEY: 'test'});
  for (let i=0; i<14; i++) {
    now = start + i*60000 + 34000;
    await c.collect('warnings', now);
  }
  assert.equal(calls, 21);
  assert.deepEqual(deadlines, Array(7).fill([25000,10000,10000]).flat());
  const {items} = await (await c.fetch(new Request('https://test/history?source=warnings&type=attempt'))).json();
  assert.equal(items.filter(i => i.data.quick).length,7);
  assert.equal(items.filter(i => i.data.status === 'failed').length,14);
  assert.equal(items.filter(i => i.data.status === 'complete').length,7);
  assert.equal(c.warningHealth(now).unresolved,0);
  assert.equal(c.head('warnings').priorityGap, undefined);
});

test('특보 직전 회차가 실패하면 다음 회차의 유예 시간에도 정상 수신 전까지 확인 지연을 유지한다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const { sharedWarnings } = await import('../public/shared-alerts.js');
  const start = Date.UTC(2026, 11, 15, 10, 16);
  let now = start + 35000;
  t.mock.method(Date, 'now', () => now);
  const c = new AlertCollection(sqliteContext(), { warnings(slot, late) {
    if (slot === start + 120000 && !late) throw new Error('timeout');
    return [];
  }});
  const check = async delayed => {
    const {body} = await c.dashboardSnapshot(now);
    assert.equal(c.warningHealth(now).delayed, delayed);
    assert.equal(body.sources.warnings.stale, delayed);
    assert.equal(sharedWarnings(body).warningsConfirmed, !delayed);
  };
  await c.collect('warnings', now);
  now = start + 120000;
  await check(false);
  now += 50000;
  await c.collect('warnings', now);
  await check(true);
  now += 60000;
  await c.collect('warnings', now);
  now = start + 240000;
  await check(true);
  now += 35000;
  await check(true);
  await c.collect('warnings', now);
  await check(false);
});

test('발행 대기 한 회차는 직전 양방향을 유지하고 미발표 중 격상 알림을 보내지 않는다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const { ZONE_INTEGRATION_MAP } = await import('../public/rwis-scope.js');
  const start = Date.UTC(2026, 11, 16, 9);
  let now;
  t.mock.method(Date, 'now', () => now);
  for (const [source, offset] of [['fsm', 9], ['vir', 19]]) {
    const c = new AlertCollection(sqliteContext(), { [source](slot) {
      if (slot !== start) throw Object.assign(new Error('대기'), { code: 'RWIS_NOT_PUBLISHED' });
      return Object.keys(ZONE_INTEGRATION_MAP).flatMap(suffix => ['E', 'S'].map(dir =>
        ({ suffix, dir, [source]: { level: suffix === '160' ? 2 : 1, knownLinks: 2, totalLinks: 2 } })));
    } });
    now = start + offset * 60000;
    await c.collect(source, now);
    now += 8 * 60000;
    await c.collect(source, now);
    const report = c.dashboardHeads(now);
    const zones = source === 'fsm' ? report.zones : report.visibilityZones;
    assert.equal(report.sources[source].awaitingPublication, true);
    assert.equal(zones['160'].notifiable, false);
    assert.equal(zones['180'].slot, start);
    assert.equal(zones['180'].held, true);
    assert.equal(zones['180'].level, 1);
    assert.equal(c.dashboardHeads(now + 2 * 60000).sources[source].awaitingPublication, false);
  }
});

test('통보문 429 또는 다음 회차가 임박한 경우 즉시 재시도하지 않는다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const start = Date.UTC(2026, 11, 16, 9);
  let now = start;
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  const c = new AlertCollection(sqliteContext(), { officialWarnings() {
    calls++;
    if (calls === 1) throw Object.assign(new Error('429'), { warningTiming: { status: 429 }, retryAt: start + 90000 });
    throw Object.assign(new Error('timeout'), { warningTiming: { timeout: true } });
  } });
  await c.collectWarningNotices(now);
  now += 60000;
  await c.collectWarningNotices(now);
  assert.equal(calls, 1);
  now += 55000;
  await c.collectWarningNotices(now);
  assert.equal(calls, 2);
});

test('170 발표 경계에서 먼저 들어온 FRG가 FSM 격상 기준과 eventId를 덮지 않는다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const { RoadPushStore } = await import('../cloudflare/road-push-store.js');
  const { ZONE_INTEGRATION_MAP } = await import('../public/rwis-scope.js');
  const slot = Date.parse('2026-12-20T18:15:00+09:00');
  const minute = 60000;
  let now = slot + 5 * minute + 38000;
  t.mock.method(Date, 'now', () => now);
  const c = new AlertCollection(sqliteContext(), {
    fsm(at) {
      if (at === slot && now < slot + 11 * minute) {
        throw Object.assign(new Error('대기'), { code: 'RWIS_NOT_PUBLISHED' });
      }
      return Object.keys(ZONE_INTEGRATION_MAP).flatMap(suffix => ['E', 'S'].map(dir => ({
        suffix, dir, fsm: { level: suffix === '170' ? (at < slot ? 1 : 2) : 0, knownLinks: 1, totalLinks: 1 }
      })));
    },
    frg: () => Object.values(ZONE_INTEGRATION_MAP).flatMap(({ stnIds }) =>
      stnIds.map(stnId => ({ stnId, iceLevel: 1 })))
  });
  c.roadPush = new RoadPushStore(c.storage, {
    ROAD_WEB_PUSH: 'live', ALERT_COLLECTION_READS: '1', ROAD_WEB_PUSH_ORIGIN: 'https://test.invalid'
  }, () => c.dashboardHeads(now).zones, () => assert.fail('no transport'));
  await c.collect('fsm', now);
  now = slot + 9 * minute + 34000;
  await c.collect('frg', now);
  const boundary = c.dashboardHeads(now);
  await c.collect('fsm', now);
  now += minute;
  await c.collect('fsm', now);
  now = slot + 11 * minute + 38000;
  await c.collect('fsm', now);
  const report = (await c.dashboardSnapshot(now)).body;
  const raised = report.zones['170'];
  assert.equal(raised.notifiable, true);
  assert.equal(raised.eventId, '012-ice-both-v1-170-1-2-FSM-' + slot);
  assert.equal(boundary.zones['170'].held, true);
  assert.equal(boundary.zones['180'].held, true);
  assert.equal(boundary.zones['180'].notifiable, false);
  assert.equal(boundary.zones['180'].complete, false);
  assert.equal(boundary.zones['180'].slot, slot - 5 * minute);
  now = slot + 15 * minute + 38000;
  await c.collect('fsm', now);
  const events = [...c.sql.exec("SELECT id FROM road_push_events WHERE section = '170'")];
  assert.deepEqual(events.map(e => e.id), [raised.eventId]);
});

test('통보문 헤더 시간 초과 두 번 뒤 남은 시간만 재시도하고 회차와 조회 범위를 유지한다', { skip: !DatabaseSync }, async t => {
  const { WeatherAlertCollection } = await import('../cloudflare/worker.js');
  const start = Date.UTC(2026, 11, 20, 6, 4);
  let now = start + 34500;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'setTimeout', (fn, ms) => { now += ms; fn(); });
  const limits = [];
  t.mock.method(AbortSignal, 'timeout', ms => { limits.push(ms); return new AbortController().signal; });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    if (requests.length === 3) {
      now += 800;
      return new Response('#START7777\n# TM_FC, TM_EF, TM_IN, STN, REG_ID, WRN, LVL, CMD, GRD, CNT, RPT, =\n#7777END');
    }
    now += limits.at(-1);
    throw new DOMException('timeout', 'TimeoutError');
  });
  const c = new WeatherAlertCollection(sqliteContext(), { KMA_SERVICE_KEY: 'test' });
  c.saveHead('official-warning-notices', { coveredUntil: start - 60000 });
  await c.collectWarningNotices(now);
  assert.deepEqual(limits, [10000, 10000, 2000]);
  assert.equal(new Set(requests).size, 1);
  assert.equal(c.head('official-warning-notices').status, 'complete');
  assert.ok(now < start + 60000);
  const {items} = await (await c.fetch(new Request('https://test/history?source=notices&type=attempt'))).json();
  assert.deepEqual(items.map(r => [r.slot, r.data.status, r.data.quick, r.data.backfill]), [
    [start, 'failed', false, false], [start, 'failed', true, false], [start, 'complete', true, false]
  ]);
  now = start + 120000 + 35500;
  await c.collectWarningNotices(now);
  assert.deepEqual(limits.slice(3), [10000, 10000], '남은 시간이 부족하면 세 번째 시도 금지');
  assert.equal(c.head('official-warning-notices').status, 'failed');
});

test('기간 지정 이력 첫 페이지는 슬롯 인덱스를 쓰고 늦게 복구한 회차까지 ID 순으로 넘긴다', { skip: !DatabaseSync }, async () => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const ctx = sqliteContext();
  const collector = new AlertCollection(ctx, {});
  const from = Date.UTC(2026, 11, 20);
  const to = from + 86400000 - 1;
  collector.history('warnings', from - 1, from, 'attempt', {});
  collector.history('warnings', to, to, 'attempt', { status: 'complete' });
  collector.history('notices', from, to, 'attempt', {});
  collector.history('warnings', from, to, 'reduced', {});
  collector.history('warnings', from, to, 'attempt', { status: 'failed' });
  collector.history('warnings', to + 1, to + 1, 'attempt', {});
  collector.history('warnings', from, to + 2, 'attempt', { backfill: true });

  const queries = [];
  const exec = ctx.storage.sql.exec;
  ctx.storage.sql.exec = (query, ...args) => {
    queries.push(query);
    return exec(query, ...args);
  };
  const page = async after => (await collector.fetch(new Request(
    'https://test/history?source=warnings&type=attempt&limit=2&from=' + from + '&to=' + to + '&after=' + after
  ))).json();
  const first = await page(0);
  assert.match(queries[0], /INDEXED BY alert_history_source_slot/);
  assert.deepEqual(first.items.map(item => item.id), [2, 5]);
  assert.equal(first.hasMore, true);
  assert.equal(first.cursor, 5);
  const last = await page(first.cursor);
  assert.doesNotMatch(queries[1], /alert_history_source_slot/);
  assert.deepEqual(last.items.map(item => item.id), [7]);
  assert.equal(last.items[0].data.backfill, true);
  assert.equal(last.hasMore, false);
  assert.equal(last.cursor, 7);
});

test('장시간 장애 뒤 09:20 재격상은 인접 실측으로만 보정하고 과거 푸시나 팝업을 재생하지 않는다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const { RoadPushStore } = await import('../cloudflare/road-push-store.js');
  const { ZONE_INTEGRATION_MAP } = await import('../public/rwis-scope.js');
  const { evaluateBranchIceEscalations } = await import('../public/ice-alert-modal.js');
  const { enrichZonesWithBionda } = await import('../public/rwis-data.js');
  const { sharedIceAlertItems } = await import('../public/shared-alerts.js');
  const minute = 60000;
  const slot = Date.parse('2026-12-21T09:20:00+09:00');
  const old = slot - 245 * minute;
  const prior = slot - 5 * minute;
  let now = old + 9 * minute;
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  const ctx = sqliteContext();
  const collector = new AlertCollection(ctx, {
    fsm(at, late) {
      calls.push([at, late]);
      const level = suffix => {
        if (suffix === '210' || suffix === '220') return at === prior ? 0 : 3;
        if (suffix === '230') return at === prior ? 2 : 3;
        if (suffix === '200') return 3;
        if (suffix === '190') return at < slot ? 0 : at === slot ? 2 : 3;
        return 0;
      };
      return Object.keys(ZONE_INTEGRATION_MAP).flatMap(suffix => ['E', 'S'].map(dir =>
        ({ suffix, dir, fsm: { level: level(suffix), knownLinks: 1, totalLinks: 1 } })));
    }
  });
  collector.roadPush = new RoadPushStore(ctx.storage, {
    ROAD_WEB_PUSH: 'live', ALERT_COLLECTION_READS: '1', ROAD_WEB_PUSH_ORIGIN: 'https://test.invalid'
  }, () => collector.dashboardHeads(now).zones, () => assert.fail('no transport'));
  const evaluate = (report, previous = {}) => evaluateBranchIceEscalations({
    nowMs: now, initialized: !!previous.nextLevels, prevLevels: previous.nextLevels, prevEscalations: previous.nextEscalations,
    stateMap: previous.nextStateMap,
    items: sharedIceAlertItems(enrichZonesWithBionda({ collectedZones: report.zones }).zones, report)
  });
  await collector.collect('fsm', now);
  const initial = (await collector.dashboardSnapshot(now)).body;
  const before = evaluate(initial);
  now = slot + 13 * minute + 34000;
  await collector.collect('fsm', now);
  assert.deepEqual(calls, [[old, false], [slot, false], [prior, true]]);
  const report = (await collector.dashboardSnapshot(now)).body;
  for (const section of ['210', '220', '230']) {
    const z = report.zones[section];
    assert.equal(z.level, 3);
    assert.equal(z.since, slot);
    assert.notEqual(z.episodeId, initial.zones[section].episodeId);
    assert.equal(z.fromLevel, section === '230' ? 2 : 0);
    assert.equal(z.eventId, 'history-fsm-' + section + '-' + z.fromLevel + '-3-' + slot);
    assert.equal(z.notifiable, false);
    assert.equal(z.held, false);
  }
  assert.equal(report.zones['200'].eventId, null, '동일 위험의 격상을 추정하지 않는다');
  assert.equal(report.zones['200'].fromLevel, null);
  const resumed = evaluate(report, before);
  assert.equal(resumed.shouldPopup, false);
  assert.equal(resumed.nextLevels['zone:190'], 2);
  assert.equal(resumed.nextLevels['zone:210'], 3);
  assert.equal([...collector.sql.exec('SELECT * FROM road_push_events')].length, 0);
  now = slot + 15 * minute;
  await collector.collect('fsm', now);
  const next = (await collector.dashboardSnapshot(now)).body;
  assert.equal(next.zones['210'].eventId, report.zones['210'].eventId);
  assert.equal(next.zones['190'].notifiable, true);
  const push = [...collector.sql.exec("SELECT id FROM road_push_events WHERE section = '190'")];
  assert.deepEqual(push.map(r => r.id), [next.zones['190'].eventId]);
  assert.deepEqual(evaluate(next, resumed).triggeredItems.map(row => row.id), ['zone:190']);
});

test('복구 직전 FSM 결측 시 이전 위험의 eventId와 시작시각을 재사용하지 않는다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const { ZONE_INTEGRATION_MAP } = await import('../public/rwis-scope.js');
  const start = Date.parse('2026-12-21T05:15:00+09:00');
  let now = start + 10 * 60000;
  t.mock.method(Date, 'now', () => now);
  const c = new AlertCollection(sqliteContext(), { fsm(at, late) {
    if (late) throw new Error('missing');
    return Object.keys(ZONE_INTEGRATION_MAP).flatMap(suffix => ['E', 'S'].map(dir => ({
      suffix, dir, fsm: { level: 3, knownLinks: 1, totalLinks: 1 }
    })));
  }});
  await c.collect('fsm', now);
  now += 245 * 60000;
  await c.collect('fsm', now);
  const z = (await c.dashboardSnapshot(now)).body.zones['210'];
  assert.equal(z.since, start + 245 * 60000);
  assert.equal(z.level, 3);
  assert.equal(z.notifiable, false);
  assert.equal(z.eventId, null);
  assert.equal(z.fromLevel, null);
  assert.equal(z.recoveryBaseline, true);
});

test('전체 채널 기간·공백 이력은 ID 순으로 유지하고 대량 읽기는 내용 없이 기록한다', { skip: !DatabaseSync }, async t => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const ctx = sqliteContext();
  const c = new AlertCollection(ctx, {});
  for (const source of ['warnings', 'notices', 'fsm', 'vir', 'frg']) {
    c.history(source, 20, 20, 'attempt', { privateData: 'sensitive' });
  }
  c.history('warnings', 10, 23, 'gap', {});
  c.history('fsm', 11, 25, 'gap_recovered', {});
  c.history('fsm', 21, 26, 'attempt', {});
  const queries = [];
  const exec = ctx.storage.sql.exec;
  ctx.storage.sql.exec = (query, ...args) => {
    queries.push(query);
    return Object.assign(exec(query, ...args), { rowsRead: queries.length === 1 ? 2300 : 3 });
  };
  const log = t.mock.method(console, 'warn', () => {});
  const read = async query => (await c.fetch(new Request('https://test/history?from=10&to=20&' + query))).json();
  const page = await read('limit=5');
  assert.deepEqual(page.items.map(r => r.id), [1, 2, 3, 4, 5]);
  assert.equal(page.hasMore, true);
  assert.deepEqual((await read('after=' + page.cursor)).items.map(r => r.id), [6, 7]);
  assert.deepEqual((await read('type=gap')).items.map(r => r.id), [6, 7]);
  assert.deepEqual((await read('type=gap&source=fsm')).items.map(r => r.id), [7]);
  assert.match(queries[0], /INDEXED BY alert_history_source_slot/);
  assert.match(queries[2], /INDEXED BY alert_history_gaps/);
  assert.equal(log.mock.callCount(), 1);
  assert.deepEqual(log.mock.calls[0].arguments, [
    { event: 'alert_history_rows_read', source: 'all', type: 'all', path: 'slot', rowsRead: 2300 }
  ]);
});

test('대시보드는 수집기 3분 경과와 재개 시 기존 ETag를 무효화한다', { skip: !DatabaseSync }, async () => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const c = new AlertCollection(sqliteContext(), {});
  const run = Date.parse('2026-12-21T05:24:34+09:00');
  c.saveHead('scheduler', { lastRunAt: run });
  const first = await c.dashboardSnapshot(run + 180000);
  assert.equal(first.body.schedulerOverdue, false);
  const stopped = await c.dashboardSnapshot(run + 180001);
  assert.notEqual(first.etag, stopped.etag);
  assert.equal(stopped.body.schedulerOverdue, true);
  c.saveHead('scheduler', { lastRunAt: run + 181000 });
  const resumed = await c.dashboardSnapshot(run + 181000);
  assert.equal(resumed.body.schedulerOverdue, false);
  assert.notEqual(resumed.etag, stopped.etag);
});

const headingOnly = '#START7777\n# 10. ED_TM\n# REG_UP  REG_UP_KO------  REG_ID    REG_KO------  TM_FC   TM_EF   WRN   LVL   CMD   ED_TM\n';

test('특보 열 제목만 오면 현재와 과거 각각 같은 tm의 JSON 빈 배열로만 0건을 확인한다', { skip: !DatabaseSync }, async t => {
  const { WeatherAlertCollection } = await import('../cloudflare/worker.js');
  const c = new WeatherAlertCollection(sqliteContext(), { KMA_SERVICE_KEY: 'test' });
  const slot = Date.UTC(2026, 11, 21, 13);
  const calls = [];
  let primary = headingOnly;
  let confirm = () => new Response('[]');
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const params = new URL(url).searchParams;
    calls.push({ params, signal: options.signal });
    return params.get('disp') === '1' ? confirm() : new Response(primary);
  });
  for (const late of [false, true]) {
    const rows = await c.sources.warnings(slot, late, 1);
    assert.equal(rows.length, 0);
    assert.equal(rows.warningTiming.phase, 'complete');
    assert.equal(rows.warningTiming.confirmStatus, 200);
    const [first, second] = calls.splice(0);
    assert.equal(first.params.get('tm'), late ? '202612212200' : '');
    assert.equal(first.params.get('fe'), 'f');
    assert.equal(first.params.get('disp'), '0');
    first.params.set('disp', '1');
    assert.equal(first.params.toString(), second.params.toString());
    assert.ok(first.signal && first.signal === second.signal);
  }
  for (const body of ['[{}]', '{}', 'null', '[', '', '<html>error</html>']) {
    confirm = () => new Response(body);
    await assert.rejects(c.sources.warnings(slot, false, 1), e =>
      e.code === 'WRN_EMPTY_UNCONFIRMED' && e.warningTiming.phase === 'confirm-empty');
  }
  confirm = () => new Response('[]', {status: 429, headers: {'Retry-After': '60'}});
  await assert.rejects(c.sources.warnings(slot, false, 1), e =>
    e.retryAt > Date.now() && e.warningTiming.confirmStatus === 429);
  confirm = () => { throw new DOMException('timeout', 'TimeoutError'); };
  await assert.rejects(c.sources.warnings(slot, false, 1), e => e.warningTiming.timeout === true);
  confirm = () => new Response('[]');
  for (primary of [emptyWarnings, headingOnly + 'L1080000,half', headingOnly.trim().slice(0, -2), 'error']) {
    calls.length = 0;
    if (primary === emptyWarnings) assert.equal((await c.sources.warnings(slot, false, 1)).length, 0);
    else await assert.rejects(c.sources.warnings(slot, false, 1), /완결성/);
    assert.equal(calls.length, 1);
  }
});

test('특보 재확인 불일치 시 기존 경보를 보존하고 연속 두 회차 0건 확인 뒤 해제한다', { skip: !DatabaseSync }, async t => {
  const { WeatherAlertCollection } = await import('../cloudflare/worker.js');
  const c = new WeatherAlertCollection(sqliteContext(), { KMA_SERVICE_KEY: 'test' });
  const start = Date.UTC(2026, 11, 21, 13);
  let now = start + 34000;
  t.mock.method(Date, 'now', () => now);
  const key = 'L1083400|호우';
  c.saveHead('warnings', { active: { [key]: parseWrnNowSnapshot(header + warningRow)[0] },
    lastReceivedAt: now - 120000, lastReceivedSlot: start - 120000, firstExpectedSlot: start });
  t.mock.method(globalThis, 'fetch', async url => new Response(
    new URL(url).searchParams.get('disp') === '0' ? headingOnly : now < start + 120000 ? '[{}]' : '[]'
  ));
  await c.collect('warnings', now);
  assert.equal(c.head('warnings').status, 'failed');
  assert.equal(c.head('warnings').active[key].missingSlot, undefined);
  now += 120000;
  await c.collect('warnings', now);
  assert.equal(c.head('warnings').active[key].missingSlot, start + 120000);
  now += 120000;
  await c.collect('warnings', now);
  assert.deepEqual(c.head('warnings').active, {});
});

test('느린 첫 응답에만 빈 특보 교차확인 시간을 확보하고 빠른 재시도는 10초를 공유한다', { skip: !DatabaseSync }, async t => {
  const { WeatherAlertCollection } = await import('../cloudflare/worker.js');
  const collector = new WeatherAlertCollection(sqliteContext(), { KMA_SERVICE_KEY: 'test' });
  let ms = 0;
  t.mock.method(performance, 'now', () => ms);
  const budgets = [];
  t.mock.method(AbortSignal, 'timeout', timeout => {
    budgets.push(timeout);
    return new AbortController().signal;
  });
  t.mock.method(globalThis, 'fetch', async url => {
    if (new URL(url).searchParams.get('disp') === '1') {
      ms += 200;
      return new Response('[]');
    }
    ms += ms ? 8000 : 23000;
    return new Response(headingOnly);
  });
  const result = await collector.sources.warnings(Date.now(), false, 1);
  assert.equal(result.warningTiming.remainingMs, 2000);
  assert.equal(result.warningTiming.confirmBudgetMs, 8000);
  assert.equal(result.warningTiming.confirmMs, 200);
  const retry = await collector.sources.warnings(Date.now(), false, 2);
  assert.equal(retry.warningTiming.confirmBudgetMs, 2000);
  assert.deepEqual(budgets, [25000, 8000, 10000]);
});
