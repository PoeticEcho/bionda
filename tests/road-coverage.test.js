const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  CORRIDOR_ANCHOR_STATIONS, assembleRoadHistoryChunk, buildRoadHistoryWindowSlots, readRoadHistorySlots
} = require('../lib/bionda-core');

const end = Date.parse('2026-12-13T09:00:00+09:00');
const slots = buildRoadHistoryWindowSlots({ endMs: end, hours: 6, stepMin: 30, nowMs: end + 600000 });
const sample = tm => CORRIDOR_ANCHOR_STATIONS.map(s => ({
  ...s, milepostKm: s.km, tm: s.stnId === '14208' ? '0' : tm,
  roadTemp: s.stnId === '14208' ? null : 0, temp: null
}));

test('13시각 중 6시각 수신 후 나머지 7시각 복구, 거창휴 장기 결측은 그대로 보존', async () => {
  const { loadHistoryTimeline, historyCoverage, buildHistoryCsvContent } = await import('../public/history-72h.js');
  const timeline = slots.map(s => s.ms);
  const gaps = new Set([1, 2, 5, 6, 7, 8, 11].map(i => timeline[i]));
  const requests = [];
  const result = await loadHistoryTimeline(timeline, 30, 'branch', undefined, async path => {
    const params = new URL(path, 'https://example.org').searchParams;
    const batch = buildRoadHistoryWindowSlots({ slotsParam: params.get('slots'), nowMs: end + 600000 });
    const retry = params.has('force');
    requests.push(batch.map(s => s.ms));
    const slotResults = batch.filter(slot => !gaps.has(slot.ms) || (retry && (batch.length === 1 || slot.ms !== timeline[1])))
      .map(slot => ({ slot, stations: sample(slot.tm1) }));
    return Response.json(assembleRoadHistoryChunk({ slotResults, requestedSlots: batch }));
  });
  assert.deepEqual(requests.map(r => r.length), [6, 6, 1, 3, 3, 1, 1]);
  assert.deepEqual(requests.slice(3, -1).flat(), [...gaps]);
  assert.deepEqual(requests.at(-1), [timeline[1]]);
  assert.deepEqual(historyCoverage(result, 'branch'), { expected: 13, received: 13, partial: 13, missing: [] });
  assert.deepEqual(result.stations['14208'].tr, Array(13).fill(null));
  assert.deepEqual(result.stations['14208'].presalt, Array(13).fill(null));
  const csv = buildHistoryCsvContent({ merged: result }).split('\r\n');
  assert.equal(csv.length, 92);
  assert.equal(csv.filter(row => row.includes(',14208,거창휴') && row.endsWith(',미수신')).length, 13);
  assert.equal(buildHistoryCsvContent({ merged: result, scope: 'all11' }).split('\r\n').length, 144);
});

test('이력 조회는 최대 3개씩 실행하고 429에서 추가 요청과 재시도를 중단한다', async () => {
  const { loadHistoryTimeline } = await import('../public/history-72h.js');
  let calls = 0;
  const { throttled, slotResults } = await readRoadHistorySlots(slots, async () => {
    if (++calls === 1) return { throttled: true };
    await new Promise(resolve => setImmediate(resolve));
    return sample(slots[0].tm1);
  });
  assert.equal(throttled, true);
  assert.equal(calls, 3);
  assert.equal(slotResults.length, 2);
  let batches = 0;
  await loadHistoryTimeline(slots.map(s => s.ms), 30, 'branch', undefined, async () => {
    batches++;
    return Response.json({ ok: true, throttled });
  });
  assert.equal(batches, 1);
});

test('최신 회차도 TR1이 빠지면 진단에 반영하고 지점 중복과 이전 시각을 제외한다', async () => {
  const { summarizeRoadObservations } = await import('../public/rwis-scope.js');
  const stations = sample('202612130900');
  const ro = { tm1: '202612130900', stations: [...stations, stations[4]] };
  const geo = stations.find(s => s.stnId === '14208');
  geo.temp = 3;
  const report = summarizeRoadObservations(ro, end);
  assert.equal(report.status, 'degraded');
  assert.equal(report.branchStationsActive, 6);
  assert.equal(report.delayed, false);
  assert.deepEqual(report.missingRoadStationIds, ['14208']);
  assert.deepEqual(report.reasonCodes, ['KMA_14208_MISSING']);
  const { summarizeRoadFetchFailure } = await import('../public/rwis-scope.js');
  const stamp = Date.parse('2026-12-13T09:00:00+09:00');
  const fallback = summarizeRoadFetchFailure(ro, 'timeout', stamp + 900000);
  assert.equal(fallback.status, 'degraded');
  assert.equal(fallback.servedFromLastGood, true);
  assert.ok(fallback.reasonCodes.includes('ROAD_OBS_FETCH_FAILED'));
  assert.equal(summarizeRoadFetchFailure(ro, 'timeout', stamp + 900001).status, 'critical');
  geo.roadTemp = 0;
  geo.tm = '202612130855';
  assert.equal(summarizeRoadObservations(ro, end).status, 'degraded');
  geo.tm = ro.tm1;
  assert.equal(summarizeRoadObservations(ro, end).status, 'healthy');
  assert.equal(summarizeRoadObservations(ro, end + 15 * 60000).status, 'degraded');
});

test('지점 결측 시작과 마지막 정상 확인, 관측 공백 거리, 화면 중단 후 재시작과 정상 복귀', async () => {
  const { trackRoadGaps, roadGapMessages } = await import('../public/rwis-data.js');
  const valid = sample('202612130900').map(s => ({ ...s, tm: '202612130900', roadTemp: 0 }));
  let record = trackRoadGaps(null, valid, '202612130900');
  for (const tm of ['202612130901','202612130911']) record = trackRoadGaps(record, sample(tm), tm);
  assert.equal(record.stations['14208'].last, end);
  const messages = roadGapMessages(record, String);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /거창휴 134.1k.*기상청 자료 결측.*10분.*남상졸음–양전교 42.9km/);
  assert.equal(trackRoadGaps(record, valid, '202612130900'), record);
  record = trackRoadGaps(record, sample('202612131000'), '202612131000');
  assert.equal(record.stations['14208'].since, end + 3600000);
  record = trackRoadGaps(record, valid.map(s => ({ ...s, tm: '202612131001' })), '202612131001');
  assert.deepEqual(roadGapMessages(record, String), []);
});

test('타임아웃 시각을 따로 기록하고 연속 장애 때는 남은 호출을 제한한다', async () => {
  const { loadHistoryTimeline } = await import('../public/history-72h.js');
  const { slotResults, timedOutSlots } = await readRoadHistorySlots(slots, async slot => {
    if (slot === slots[3]) throw new DOMException('timeout', 'TimeoutError');
    return sample(slot.tm1);
  });
  assert.deepEqual(timedOutSlots, [slots[3].iso]);
  assert.equal(slotResults.length, 12);
  let calls = 0;
  const merged = await loadHistoryTimeline(slots.map(s => s.ms), 30, 'branch', undefined, async () => {
    calls++;
    throw new Error('offline');
  });
  assert.equal(calls, 3);
  assert.match(merged.stopReason, /조회 중단/);
});
