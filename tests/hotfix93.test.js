const test = require('node:test');
const assert = require('node:assert/strict');
const { buildRoadRiskPayload, CORRIDOR_ANCHOR_STATIONS } = require('../lib/bionda-core');
const { hasShortEdition, snapshotDecision } = require('../scripts/build-static-snapshot');

test('함양IC 경계 밖의 안개는 관할과 선행감시를 분리하고 살얼음은 유지한다', async () => {
  const { buildFallbackZonesFromRoadRisk } = await import('../public/rwis-data.js');
  const at = (lon, level) => ({ lat: 35.5327, lon, level });
  for (const [lon, local, outside] of [[127.740, 0, 3], [127.745, 3, null], [127.746, 3, null]]) {
    const payload = buildRoadRiskPayload({ frgRows: [at(127.740, 2)], fogRows: [at(127.750, 0), at(lon, 3)] });
    const station = payload.stationRisks.find(s => s.stnId === '14206');
    assert.equal(station.iceLevel, 2);
    assert.equal(station.fogLevel, local);
    assert.equal(payload.branchSummary.maxFog, local);
    assert.equal(payload.approachFogLevel, outside);
    assert.equal(payload.corridorSummary.maxFog, 3);
    assert.equal(payload.placeRisks['35.520,127.725'].fogLevel, local);
    assert.equal(payload.placeRisks['35.566,127.774'].fogLevel, local);
    const west = buildFallbackZonesFromRoadRisk(payload).filter(z => z.suffix === '160');
    assert.equal(west.length, 2);
    assert.ok(west.every(z => z.vir.level === local));
  }
});

test('안개 단독 수신과 양쪽 경계의 관할 결측을 구별한다', () => {
  const payload = buildRoadRiskPayload({ fogRows: [
    { lat: 35.5327, lon: 127.74, level: 3 },
    { lat: 35.77, lon: 128.469, level: 2 },
    { lat: 35.4162, lon: 127.3446, level: 1 }
  ] });
  assert.equal(payload.branchSummary.maxFog, null);
  assert.equal(payload.placeRisks['35.520,127.725'].fogLevel, null);
  assert.equal(payload.stationRisks.find(s => s.stnId === '14205').fogLevel, 1);
  assert.equal(payload.approachFogLevel, 3);
  const inside = buildRoadRiskPayload({ fogRows: [{lat: 35.77, lon: 128.468, level: 3}] });
  assert.equal(inside.branchSummary.maxFog, 3);
  assert.equal(inside.approachFogLevel, null);
  assert.equal(buildRoadRiskPayload({ fogRows: [{lat: 35.566, lon: 127.774, level: 2}] })
    .placeRisks['35.566,127.774'].fogLevel, 2);
});

test('최신 관측 결측과 제공 회차를 구분하고 15분 초과 시 만료한다', async () => {
  const { summarizeRoadObservations, summarizeServiceHealth } = await import('../public/rwis-scope.js');
  const now = Date.parse('2026-12-23T09:00:00+09:00');
  const stations = CORRIDOR_ANCHOR_STATIONS.filter(s => s.km >= 95).map(s => ({ stnId: s.stnId, roadTemp: 0 }));
  const data = { stations, tm1: '202612230900', missingBatchTm: '202612230901', servedFromLastGood: true };
  const freshBackup = summarizeRoadObservations(data, now + 120000);
  assert.equal(freshBackup.status, 'degraded');
  assert.equal(freshBackup.latestBranchStationsActive, 0);
  assert.equal(freshBackup.branchStationsActive, 7);
  const service = summarizeServiceHealth({ roadObs: freshBackup, alertCollector: {status:'healthy', currentStatus:'healthy'} });
  assert.equal(service.collectionStatus, 'healthy');
  assert.equal(service.roadCoverageStatus, 'degraded');
  assert.equal(summarizeRoadObservations(data, now + 828000).remainingSeconds, 72);
  assert.equal(summarizeRoadObservations(data, now + 900000).expired, false);
  assert.equal(summarizeRoadObservations(data, now + 900001).status, 'critical');
  const restored = summarizeRoadObservations({ stations, tm1: '202612230915' }, now + 901000);
  assert.equal(restored.status, 'healthy');
  assert.equal(restored.latestBranchStationsActive, 7);
  assert.equal(restored.remainingSeconds, undefined);
});

test('정적 예보 보완 작업은 같은 단기 회차를 건너뛰고 직전본·결측·역행을 차단한다', () => {
  const current = structuredClone(require('../public/api/short-term-12.json'));
  const now = Date.parse('2026-12-23T11:20:00+09:00');
  current.sources = { shortBase: '2026-12-23T11:00:00+09:00', ultraBase: '2026-12-23T10:30:00+09:00' };
  assert.ok(hasShortEdition(current, now + 67 * 60000));
  assert.equal(hasShortEdition(current, now + 180 * 60000), false);
  assert.equal(hasShortEdition(null, now), false);
  assert.equal(snapshotDecision(current, null, now), 'save');
  assert.equal(snapshotDecision(current, current, now), 'unchanged');
  const invalid = { ...current, regions: current.regions.slice(1) };
  assert.equal(hasShortEdition(invalid, now), false);
  assert.equal(snapshotDecision(invalid, null, now), 'reject');
  for (const flag of ['servedFromLastGood', 'mixedGeneration', 'isFallback']) {
    const held = { ...current, sources: { ...current.sources, [flag]: true } };
    assert.equal(snapshotDecision(held, null, now), 'reject');
    assert.equal(hasShortEdition(held, now), false);
  }
  const newer = { ...current, sources: { ...current.sources, shortBase: '2026-12-23T14:00:00+09:00' } };
  assert.equal(snapshotDecision(current, newer, now), 'reject');
});

test('논공휴와 논공교는 모바일 지사 배율에서도 서로 겹치지 않게 놓인다', async () => {
  const { stationLabelSide, placeRoadLabel, roadLabelCollisions } = await import('../public/rwis-map-labels.js');
  for (const x of [360, 390, 430, 1440]) {
    const viewport = { x, y: 800 };
    const occupied = [];
    const road = roadLabelCollisions([[0,400,x,400]], viewport);
    for (const [id, offset] of [['14103', 0], ['14410', 6]]) {
      const below = stationLabelSide({id}) === 'below';
      const box = placeRoadLabel({x:x-50+offset,y:400},110,21,viewport,road,occupied,true,below);
      assert.ok(box && !road(box));
      assert.equal(box[1] > 400, below);
    }
    assert.ok(occupied[0][3] < occupied[1][1]);
  }
});

test('CCTV 코드 4 재연결은 한 번 더 대기하고 중복 오류·선택 변경·무한 재시도를 차단한다', async t => {
  const { cameraRecovery } = await import('../public/cctv-request.js');
  t.mock.timers.enable({apis:['setTimeout']});
  const retry = cameraRecovery();
  let count = 0;
  const run = () => { count++; };
  retry.schedule(4, run);
  retry.schedule(4, run);
  t.mock.timers.tick(1);
  assert.equal(count, 1);
  retry.schedule(4, run);
  t.mock.timers.tick(2999);
  assert.equal(count, 1);
  t.mock.timers.tick(1);
  assert.equal(count, 2);
  assert.equal(retry.schedule(4, run), false);
  retry.reset();
  retry.schedule(4, run);
  t.mock.timers.tick(1);
  retry.schedule(4, run);
  retry.reset();
  t.mock.timers.tick(5000);
  assert.equal(count, 3);
  retry.schedule(2, run);
  t.mock.timers.tick(1);
  assert.equal(retry.schedule(2, run), false);
});

test('ITS 확장자 없는 스트림과 직접 MP4 영상을 구분한다', async () => {
  const { cameraStream } = await import('../public/cctv-request.js');
  const base = 'http://cctvsec.ktict.co.kr/live';
  assert.deepEqual(cameraStream(base, '', 'https:'), { src: 'https://cctvsec.ktict.co.kr/live', hls: true });
  assert.equal(cameraStream(base + '.mp4?index=1', '', 'https:').hls, false);
  assert.equal(cameraStream('https://example.org/test.m3u8?index=1', '', 'https:').hls, true);
});
