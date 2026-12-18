const test = require('node:test');
const assert = require('node:assert/strict');
const core = require('../lib/bionda-core');
const snapshot = require('../public/api/short-term-12.json');
const { sanitizeShortTermSnapshot } = require('../scripts/build-static-snapshot');

test('개진면과 논공읍의 공식 격자, 행정동, AWS, 6시간 지도 및 1시간 예보 순서', async () => {
  const { SHORT13_MAP_LOCATIONS, SHORT13_ROUTE_ORDER, ZONE_INTEGRATION_MAP } = await import('../public/rwis-data.js');
  const ids = ['daegaya', 'gaejin', 'seongsan', 'nongong', 'okpo'];
  assert.deepEqual(SHORT13_ROUTE_ORDER.slice(-5), ids);
  assert.deepEqual(SHORT13_MAP_LOCATIONS.map(r => r.id).slice(-5), ids);
  const rows = [...core.SHORT_TERM_12_REGIONS].sort((a,b) => a.routeOrder - b.routeOrder);
  assert.deepEqual(rows.slice(-5).map(r => r.id), ids);
  const aws = await core.fetchAwsRegions('test', {
    getCached: () => null, setCached: () => {}, now: Date.parse('2026-12-18T10:01:00+09:00'),
    fetchImpl: async () => new Response([
      '# YYMMDDHHMI STN WD1 WS1 WDS WSS WD10 WS10 TA RE RN-15m RN-60m RN-12H RN-DAY HM PA PS TD',
      '202612181000,812,0,0,0,0,0,0,3,1,0,0,0,0,85,1000,1000,2,=',
      '202612181000,991,0,0,0,0,0,0,5,1,0,0,0,0,85,1000,1000,2,='
    ].join('\n'))
  });
  for (const [id, code, nx, ny, station, section] of [
    ['gaejin','4783035000',85,87,'812','210'], ['nongong','2771025300',86,88,'991','230']
  ]) {
    const r = rows.find(r => r.id === id);
    assert.equal(r.dongCode, code);
    assert.deepEqual(r.grid, { nx, ny });
    const obs = aws.regions.find(row => row.id === id);
    assert.equal(obs.obsStnId, station);
    assert.equal(obs.obsTemp, station === '812' ? 3 : 5);
    assert.ok(ZONE_INTEGRATION_MAP[section].regionIds.includes(id));
    assert.ok(snapshot.regions.find(row => row.id === id).hours.length >= 6);
  }
});

test('13개소 응답은 완전본으로 승격하지 않고 부족한 두 격자만 조회한다', async () => {
  const { completeForecastRows } = await import('../public/hourly-point.js');
  const legacy = { ...snapshot, regions: snapshot.regions.filter(r => !['gaejin', 'nongong'].includes(r.id)) };
  assert.equal(core.canPromoteForecastSnapshot(legacy), false);
  assert.throws(() => sanitizeShortTermSnapshot(legacy), /gaejin.*nongong/);
  const points = [];
  const rows = await completeForecastRows(legacy, core.SHORT_TERM_12_REGIONS, 'https://test/api/forecast', async url => {
    points.push(url.searchParams.get('lat'));
    return Response.json({ ok: true, grid: { nx: 85, ny: 87 }, hours: [
      { time: legacy.regions[0].hours[0].time, temp: '0', chance: 30 }
    ] });
  }, false, core.summarizeHourlyWindow);
  assert.deepEqual(points.sort(), ['35.705193','35.7711']);
  assert.equal(rows.find(r => r.id === 'gaejin').hours[0].temp, 0);
  assert.deepEqual(rows.find(r => r.id === 'nongong').hours, []);
});

test('특보 조회 지연은 예약 수집 장애와 구분하되 지연 경고 자체는 유지한다', async () => {
  const { summarizeServiceHealth } = await import('../public/rwis-scope.js');
  const result = summarizeServiceHealth({
    warnings: { status: 'degraded' }, rwis: { status: 'healthy' },
    alertCollector: { currentStatus: 'healthy', status: 'healthy' }
  });
  assert.equal(result.readStatus.warnings, 'degraded');
  assert.equal(result.collectionStatus, 'healthy');
  assert.equal(result.currentStatus, 'degraded');
  assert.match(result.impact, /예약 수집 정상/);
});
