const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchAwsRegions } = require('../lib/bionda-core');

test('AWS 15개소는 전국 관측을 한 번만 조회하고 검증한 지점에 매핑한다', async () => {
  const cache = new Map();
  const calls = [];
  const options = {
    getCached: key => cache.get(key),
    setCached: (key, value) => cache.set(key, value),
    now: Date.parse('2026-11-30T00:04:00+09:00'),
    fetchImpl: async url => {
      if (url.hostname === 'www.weather.go.kr') {
        calls.push('weather.go.kr');
        return new Response(null, { status: 503 });
      }
      calls.push(url.searchParams.get('tm2'));
      assert.ok(url.pathname.endsWith('/nph-aws2_min'));
      assert.equal(url.searchParams.get('stn'), '0');
      return new Response([
        '# YYMMDDHHMI STN WD1 WS1 WDS WSS WD10 WS10 TA RE RN-15m RN-60m RN-12H RN-DAY HM PA PS TD',
        '202611292359,264,0,0,0,0,0,0,3.1,0,0.2,0.2,15.0,15.0,90,1000,1000,2,=',
        '202611300003,264,0,0,0,0,0,0,-1.2,0,0.0,0.0,0.0,0.0,90,1000,1000,-2,=',
        '202611300001,264,0,0,0,0,0,0,3.2,1,0.1,1.0,1.0,1.0,90,1000,1000,2,=',
        '202611300004,991,0,0,0,0,0,0,-99.9,-99.9,-999.0,-999.0,-999.0,-999.0,90,1000,1000,-99.9,=',
        '202611300004,284,0,0,0,0,0,0,5.7,1,0.2,0.5,1.0,1.0,90,1000,1000,2,='
      ].join('\n'));
    }
  };
  const result = await fetchAwsRegions('test', options);
  assert.equal(result.kind, 'aws-observations');
  assert.equal(result.regions.length, 15);
  const west = result.regions.find(r => r.id === 'hamyang');
  assert.equal(west.obsStnId, '264');
  assert.equal(west.obsStnName, '함양군');
  assert.equal(west.obsTimeKst, '2026-11-30T00:03:00+09:00');
  assert.equal(west.obsTemp, -1.2);
  assert.equal(west.obsDayRainMm, 0);
  assert.equal(west.obsRainDetected, false);
  assert.equal(west.obsRain15mMm, 0);
  const east = result.regions.find(r => r.id === 'okpo');
  assert.equal(east.obsTemp, null);
  assert.equal(east.obsDayRainMm, null);
  assert.equal(east.obsRainDetected, null);
  assert.equal(east.obsRain15mMm, null);
  const gajo = result.regions.find(r => r.id === 'gajo');
  assert.equal(gajo.obsRainDetected, true);
  assert.equal(gajo.obsRain15mMm, 0.2);
  assert.equal(gajo.obsDayRainMm, 1);
  await fetchAwsRegions('test', options);
  assert.deepEqual(calls, [null]);
  cache.delete('aws-observations|20261130');
  const stale = await fetchAwsRegions('test', { ...options, now: options.now + 16 * 60000 });
  assert.deepEqual(calls, [null, null, 'weather.go.kr']);
  assert.ok(stale.regions.every(r => r.obsDayRainMm === null && r.obsTemp === null));
});

test('두 예보 화면이 AWS 캐시를 공유하고 장애 중에도 관측시각과 자정 경계를 지킨다', async t => {
  const { readPageCache } = await import('../public/page-cache.js');
  const { freshAwsObservation, refreshAwsObservations } = await import('../public/forecast-observations.js');
  const cacheKey = 'weather-watch:cache:rwis-aws:v2';
  const scope = '__same_origin__';
  const storage = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) }
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original);
    else delete globalThis.localStorage;
  });

  const obs = { id: 'hamyang', obsTimeKst: '2026-12-01T23:48:00+09:00', obsTemp: 8.5, obsDayRainMm: 1.2 };
  let now = Date.parse('2026-12-01T23:50:00+09:00');
  let calls = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, '/api/short-term-12?view=aws');
    calls++;
    if (calls === 1) return Response.json({ ok: true, kind: 'aws-observations', regions: [obs] });
    return new Response(null, { status: 502 });
  });
  await Promise.all([refreshAwsObservations(), refreshAwsObservations()]);
  assert.equal(calls, 1);
  const otherPage = await import('../public/forecast-observations.js?other-page');
  await otherPage.refreshAwsObservations();
  assert.equal(calls, 1);

  now += 5 * 60000;
  await otherPage.refreshAwsObservations();
  await refreshAwsObservations();
  assert.equal(calls, 2);
  const cached = readPageCache(cacheKey, { expectedScope: scope }).entry.data.regions[0];
  assert.deepEqual(cached, obs);
  assert.equal(freshAwsObservation(cached, now), cached);
  assert.equal(freshAwsObservation(cached, Date.parse('2026-12-02T00:00:00+09:00')), null);
  assert.equal(freshAwsObservation({ ...obs, obsTimeKst: '2026-12-01T18:00:00+09:00' }, Date.parse('2026-12-01T18:15:00+09:00')), null);
});

test('도로관측 카드는 12시간 안의 최고·최저와 비·눈 시점을 요약한다', async () => {
  const { summarizeShortRegion12h } = await import('../public/rwis-data.js');
  const hours = Array.from({ length: 13 }, (_, offset) => ({ offset, hourKst: offset + 7, sky: '1', temp: 8 }));
  hours[4] = { ...hours[4], sky: '3', temp: 18, wet: true, type: '비' };
  hours[9] = { ...hours[9], sky: '4', temp: 6, wet: true, type: '눈' };
  hours[12] = { ...hours[12], temp: -10 };
  const summary = summarizeShortRegion12h({ hours });
  assert.equal(summary.maxTemp, 18);
  assert.equal(summary.minTemp, 6);
  assert.deepEqual(summary.precipEvents.map(({ hour, type }) => [hour, type]), [[11, '비'], [16, '눈']]);
  assert.equal(summarizeShortRegion12h({ hours: hours.slice(0, 5) }).drySky, '');
  const incomplete = summarizeShortRegion12h({ hours: hours.slice(4).filter(h => h.offset !== 9) });
  assert.equal(incomplete.curTemp, null);
  assert.equal(incomplete.minTemp, 8);
});

test('AWS 진단은 15개 유효 기온, 캐시, 만료를 구별한다', async () => {
  const { evaluateAwsHealth } = await import('../public/diagnostics.js');
  const { SHORT13_ROUTE_ORDER, renderForecastObservation } = await import('../public/forecast-observations.js');
  const time = '2026-12-02T10:10:00+09:00';
  const now = Date.parse(time) + 2 * 60000;
  const regions = SHORT13_ROUTE_ORDER.map(id => ({ id, obsStnName: '시험', obsTimeKst: time, obsTemp: 8 }));
  const payload = { ok: true, kind: 'aws-observations', regions };
  assert.deepEqual(evaluateAwsHealth(payload, now), {
    status: 'healthy', received: 15, expected: 15, latest: time, exampleTemp: '8.0°C', error: null, cached: false
  });
  const partial = evaluateAwsHealth({ ...payload, regions: regions.filter(r => r.id !== 'hamyang') }, now);
  assert.equal(partial.received, 14);
  assert.deepEqual(partial.missingRegions, ['함양읍']);
  const retained = { ...payload, servedFromLastGood: true, sourceError: { error: '기상청 AWS HTTP 503' } };
  assert.equal(evaluateAwsHealth(retained, now).status, 'degraded');
  assert.match(renderForecastObservation(regions[0], regions[0]), /현재 8\.0°/);
  assert.equal(evaluateAwsHealth(retained, Date.parse(time) + 15 * 60000).received, 0);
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
  const baseline = evaluate({ items: live, ackMap: ack });
  assert.equal(baseline.shouldPopup, false);
  const active = evaluate({ items: live, ackMap: ack, initialized: true, prevLevels: { 'zone:190': 0, 'zone:200': 0 } });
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

test('API허브 지연 시 날씨누리 AWS 관측표에서 같은 지점과 시각의 기온·강수만 읽는다', async () => {
  const html = `[ 매분관측자료 ] 2026.12.02.10:32
    <tr class=name><td colspan=3>AWS 지점 / 고도</td><td>강수15</td><td>일강수</td><td>기온</td></tr>
    <tr class=text><td><a>264</a></td><td>함양군</td><td>152m</td><td>0</td><td>0.5</td><td>8.3</td></tr>`;
  const options = {
    getCached: () => null, setCached() {},
    fetchImpl: async url => url.hostname === 'www.weather.go.kr' ? new Response(html) : new Response(null, { status: 503 })
  };
  const now = Date.parse('2026-12-02T10:34:00+09:00');
  const payload = await fetchAwsRegions('test', { ...options, now });
  const row = payload.regions.find(region => region.id === 'hamyang');
  assert.equal(payload.source, 'weather.go.kr');
  assert.equal(row.obsTemp, 8.3);
  assert.equal(row.obsDayRainMm, 0.5);
  assert.equal(row.obsRainDetected, null);
  assert.equal(row.obsTimeKst, '2026-12-02T10:32:00+09:00');
  await assert.rejects(fetchAwsRegions('test', { ...options, now: now + 15 * 60000 }), { upstreamStatus: 503 });
});
