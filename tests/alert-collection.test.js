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
  assert.equal(history.activeByRegion['함양군'][0].title, '호우경보');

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
        return query.startsWith('SELECT') ? statement.all(...args) : statement.run(...args);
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
  assert.equal(history.items.filter(row => row.kind === 'gap_recovered').length, 1);
  assert(history.items.some(row => row.source === 'warnings' && row.kind === 'gap'));
  assert(history.items.some(row => row.source === 'fsm' && row.kind === 'gap'));
  const page = await (await worker.fetch(new Request(`${historyApi}&after=${history.cursor}`), env)).json();
  assert.equal(page.items.length, 0);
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
    makeRow('L1083310', 'T', '1', '3'),
    makeRow('L1083420', 'R', '2', '3', '3'),
    makeRow('L1010100', 'R', '2', '3')
  ];
  const raw = head + rows.join('\n') + '\n#7777END';
  const notices = parseWarningNotices(raw);
  assert.equal(notices.length, 4);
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
