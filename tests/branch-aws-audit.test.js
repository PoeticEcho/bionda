const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchAwsRegions } = require('../lib/bionda-core');

test('AWS 13개소는 지점목록을 재사용하고 전국 관측을 한 번만 조회한다', async () => {
  const cache = new Map();
  const calls = [];
  const options = {
    getCached: key => cache.get(key),
    setCached: (key, value) => cache.set(key, value),
    now: Date.parse('2026-11-30T00:04:00+09:00'),
    fetchImpl: async url => {
      calls.push(url.pathname);
      if (url.pathname.endsWith('/stn_inf.php')) {
        return new Response('# STN_ID LON LAT STN_KO\n900 127.729 35.517 서쪽\n901 128.467 35.787 동쪽');
      }
      assert.equal(url.searchParams.get('stn'), '0');
      return new Response([
        '# YYMMDDHHMI STN TA RE RN-DAY',
        '202611292359,900,3.1,0,15.0',
        '202611300003,900,-1.2,0,0.0',
        '202611300001,900,3.2,0,1.0',
        '202611300004,901,-99.9,0,-999.0'
      ].join('\n'));
    }
  };
  const result = await fetchAwsRegions('test', options);
  assert.equal(result.kind, 'aws-observations');
  assert.equal(result.regions.length, 13);
  const west = result.regions.find(r => r.id === 'hamyang');
  assert.equal(west.obsStnName, '서쪽');
  assert.equal(west.obsTimeKst, '2026-11-30T00:03:00+09:00');
  assert.equal(west.obsTemp, -1.2);
  assert.equal(west.obsDayRainMm, 0);
  const east = result.regions.find(r => r.id === 'okpo');
  assert.equal(east.obsTemp, null);
  assert.equal(east.obsDayRainMm, null);
  await fetchAwsRegions('test', options);
  assert.equal(calls.length, 2);
  cache.delete('aws-observations|20261130');
  const stale = await fetchAwsRegions('test', { ...options, now: options.now + 16 * 60000 });
  assert.equal(calls.length, 3);
  assert.ok(stale.regions.every(r => r.obsDayRainMm === null && r.obsTemp === null));
});

test('거창휴 분석은 190에 한정되고 분석 확인 뒤에도 실제 FSM 격상을 알린다', async () => {
  const { branchAlertItems, enrichZonesWithBionda } = await import('../public/rwis-data.js');
  const { evaluateBranchIceEscalations: evaluate } = await import('../public/ice-alert-modal.js');
  const roadRisk = { stationRisks: [{ stnId: '14208', iceLevel: 3 }] };
  const items = rwisZones => branchAlertItems(enrichZonesWithBionda({ rwisZones, roadRisk }).zones,
    { fsmTime: '202611290200', frgTime: '202611290155' });
  const fallback = items([]);
  assert.equal(fallback.length, 8);
  assert.deepEqual(fallback.filter(i => i.iceLevel !== null).map(i => i.id), ['frg-zone:190']);
  const live = items(['190', '200'].map(suffix => ({ suffix, dir: 'E', fsm: { level: 2 } })));
  const ack = { 'frg-zone:190': { level: 3, atMs: Date.now(), mode: 'ack' } };
  const active = evaluate({ items: live, ackMap: ack });
  assert.deepEqual(active.triggeredItems.map(i => i.id), ['zone:190', 'zone:200']);
  assert.ok(active.activeItems.every(i => i.toLevel === 2));
  const confirmed = Object.fromEntries(active.activeItems.map(i => [i.id, { mode: 'ack', level: 2, atMs: Date.now() }]));
  assert.equal(evaluate({ items: live, ackMap: confirmed }).shouldPopup, false);
  const old = live.map(i => ({ ...i, referenceTime: '202611290150', iceLevel: 0 }));
  const delayed = evaluate({ items: old, ackMap: confirmed, stateMap: active.nextStateMap });
  assert.equal(delayed.nextAckMap['zone:190'].level, 2);
  assert.equal(delayed.shouldPopup, false);
});

test('한 탭만 해제를 수신한 뒤 같은 등급으로 재격상되면 양쪽에서 새 경보로 판단한다', async () => {
  const { evaluateBranchIceEscalations: evaluate } = await import('../public/ice-alert-modal.js');
  const item = { id: 'zone:190', alertSource: 'FSM', iceLevel: 2, referenceTime: '202611290200' };
  const first = evaluate({ items: [item] });
  const acknowledged = { 'zone:190': { level: 2, atMs: Date.now(), mode: 'ack' } };
  const cleared = evaluate({
    items: [{ ...item, iceLevel: 1, referenceTime: '202611290205' }],
    ackMap: acknowledged,
    stateMap: first.nextStateMap
  });
  const again = { ...item, referenceTime: '202611290210' };
  const current = evaluate({ items: [again], stateMap: cleared.nextStateMap });
  const otherTab = evaluate({
    items: [again],
    initialized: true,
    prevLevels: first.nextLevels,
    prevEscalations: first.nextEscalations,
    ackMap: cleared.nextAckMap,
    stateMap: current.nextStateMap
  });
  assert.equal(otherTab.shouldPopup, true);
  assert.equal(otherTab.triggeredItems[0].escalatedAt, '2026-11-29 02:10');
  assert.equal(evaluate({
    items: [again],
    initialized: true,
    prevLevels: otherTab.nextLevels,
    prevEscalations: otherTab.nextEscalations,
    stateMap: otherTab.nextStateMap
  }).shouldPopup, false);
});
