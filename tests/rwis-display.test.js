const test = require('node:test');
const assert = require('node:assert/strict');
const { latlonToGrid } = require('../lib/bionda-core');
const display = import('../public/rwis-display.js');

const time = '2026-12-17T10:00:00+09:00';
const now = Date.parse(time) + 55 * 60000;
const pair = [
  { source: '기상청 초단기실황', name: '기상청 격자(80,87)', time, temp: 4.3 },
  { source: '기상청 초단기실황', name: '기상청 격자(81,87)', time, temp: 7.3 }
];

test('가야면은 두 터널 좌표에 맞는 초단기실황 중 낮은 기온과 출처를 표시한다', async () => {
  const { GAYA_GRIDS, gayaMinimum } = await display;
  assert.deepEqual(GAYA_GRIDS.map(g => latlonToGrid(g.lat, g.lon)), [{ nx: 80, ny: 87 }, { nx: 81, ny: 87 }]);
  const result = gayaMinimum(pair, now);
  assert.equal(result.temp, 4.3);
  assert.equal(result.label, '가야1');
  assert.equal(gayaMinimum([pair[0], { ...pair[1], temp: 3.1 }], now).label, '가야3');
  assert.equal(gayaMinimum([pair[0], { ...pair[1], temp: 4.3 }], now).label, '가야1');
  assert.match(result.title, /10:00 KST.*가야1터널.*4.3℃.*가야3터널.*7.3℃/);
  for (const temp of [-3.4, 0, 4.3]) assert.equal(gayaMinimum([pair[0], { ...pair[1], temp }], now).temp, temp);
});

test('가야면은 결측·다른 시각·오류값·다른 출처를 섞지 않고 매시 25분에 지난 값을 만료한다', async () => {
  const { gayaMinimum } = await display;
  const cutoff = Date.parse('2026-12-17T11:25:00+09:00');
  assert.equal(gayaMinimum(pair, cutoff - 1).temp, 4.3);
  assert.equal(gayaMinimum(pair, cutoff), null);
  assert.equal(gayaMinimum(pair, Date.parse(time)), null);
  for (const rows of [null, [], [pair[0]], [pair[0], null], pair.slice().reverse()]) {
    assert.equal(gayaMinimum(rows, now), null);
  }
  for (const invalid of [{ time: '2026-12-17T09:00:00+09:00' }, { temp: -99 }, { temp: null },
    { temp: NaN }, { temp: '0' }, { source: 'AWS' }, { name: pair[0].name }]) {
    assert.equal(gayaMinimum([pair[0], { ...pair[1], ...invalid }], now), null);
  }
});

test('지도는 도로 순서로 연속 등급만 묶고 결측·직전·참고 구간을 분리한다', async () => {
  const { sectionRuns } = await display;
  const rows = [0, 2, 2, null, 2, 2, 2, 3].map((level, i) => ({
    name: i + '–' + (i + 1), level, held: i === 5, fallback: i === 6
  }));
  assert.deepEqual(sectionRuns(rows).map(r => [r.start, r.end, r.level]), [
    ['7', '8', 3], ['1', '3', 2], ['4', '5', 2], ['5', '6', 2], ['6', '7', 2], ['0', '1', 0], ['3', '4', null]
  ]);
});

test('하단 안내는 정시와 30분부터 정확히 1분 동안만 표시한다', async () => {
  const { hudWindow } = await display;
  for (const start of [Date.parse(time), Date.parse(time) + 1800000]) {
    assert.deepEqual(hudWindow(start - 1), { visible: false, delay: 1 });
    assert.deepEqual(hudWindow(start), { visible: true, delay: 60000 });
    assert.deepEqual(hudWindow(start + 59999), { visible: true, delay: 1 });
    assert.deepEqual(hudWindow(start + 60000), { visible: false, delay: 1740000 });
  }
});

test('실제 연속 위험 5구간과 분리된 주의 구간을 등급순으로 요약하고 결측을 넘지 않는다', async () => {
  const { iceSummaryLines } = await display;
  const { RWIS_SECTIONS } = await import('../public/rwis-scope.js');
  const items = RWIS_SECTIONS.map(({ name, suffix }, i) => ({
    id: 'zone:' + suffix, label: name.replace('–', ' ↔ '), iceLevel: [0, 2, 0, 3, 3, 3, 3, 3][i]
  }));
  const active = items.filter(i => i.iceLevel >= 2).map(i => ({ id: i.id, toLevel: i.iceLevel })).reverse();
  assert.deepEqual(iceSummaryLines(items, active), ['가조IC↔옥포JC 위험', '함양JC↔거창IC 주의']);
  items[5].iceLevel = null;
  const others = active.filter(i => i.id !== items[5].id);
  assert.deepEqual(iceSummaryLines(items, others), [
    '가조IC↔고령IC 위험', '동고령IC↔옥포JC 위험', '함양JC↔거창IC 주의', '고령IC↔동고령IC 판정불가'
  ]);
  items[5].heldLevel = 3;
  assert.equal(iceSummaryLines(items, others)[1], '고령IC↔동고령IC 위험 (직전 확인)');
});

test('홈은 날짜가 없거나 미래, 15분 이상 지난 고정 자료를 실황으로 사용하지 않는다', async () => {
  const { usableHomeSnapshot } = await import('../public/observations.js');
  const saved = { generatedAt: time };
  const at = Date.parse(time);
  assert.equal(usableHomeSnapshot(saved, at + 899999), saved);
  assert.equal(usableHomeSnapshot(saved, at + 900000), null);
  assert.equal(usableHomeSnapshot(saved, at - 1), null);
  assert.equal(usableHomeSnapshot({}, now), null);
  assert.equal(usableHomeSnapshot({ generatedAt: '2026-11-19T05:25:00+09:00' }, now), null);
});

test('FSM 발표 대기 중 상향 FRG는 참고값으로만 표시하고 팝업과 푸시에 사용하지 않는다', async () => {
  const { AlertCollection } = await import('../cloudflare/weather-alert-collection.js');
  const { roadPushObservation } = await import('../cloudflare/road-push-policy.js');
  const { sharedIceAlertItems } = await import('../public/shared-alerts.js');
  const { enrichZonesWithBionda } = await import('../public/rwis-data.js');
  const at = Date.parse(time) + 14 * 60000;
  const fsm = Date.parse(time);
  const frg = fsm + 10 * 60000;
  const row = (slot, level) => ({ slot, level, complete: true, checkedAt: at });
  const heads = {
    warnings: { active: {} },
    fsm: { lastAttemptedSlot: fsm + 300000, lastCompleteSlot: fsm, lastReceivedSlot: fsm,
      errorCode: 'RWIS_NOT_PUBLISHED', active: { '160:E': row(fsm, 0), '160:S': row(fsm, 0) } },
    frg: { lastCompleteSlot: frg, lastReceivedSlot: frg, active: { '160': row(frg, 2) } }
  };
  const report = AlertCollection.prototype.dashboardHeads.call({ sources: {}, head: name => heads[name] }, at);
  const zone = report.zones['160'];
  assert.equal(zone.source, 'FRG');
  assert.equal(zone.level, 2);
  assert.equal(zone.notifiable, false);
  assert.equal(roadPushObservation(zone, '160', at), null);
  const items = sharedIceAlertItems(enrichZonesWithBionda({ collectedZones: report.zones }).zones, report);
  assert.equal(items[0].iceLevel, null);
  assert.equal(items[0].referenceLevel, 2);
  assert.match((await display).iceSummaryLines(items, [])[0], /자체예측 참고/);
});

test('지도 요약은 발효된 관할 경보부터 지역을 묶고 예정 및 직전 특보는 제외한다', async () => {
  const { mapSummaryGroups } = await display;
  const snow = (name, level, flags = {}) => ({ region: { name }, level, title: '대설 ' + level, ...flags });
  const { warnings } = mapSummaryGroups([], [
    snow('거창군남부', '주의보'), snow('함양중부', '경보'), snow('합천군서북부', '경보'),
    snow('고령군', '경보', { pending: true }), snow('달성군남부', '경보', { held: true }),
    snow('함양중부', '경보'), snow('고령군', '예비특보')
  ]);
  assert.deepEqual(warnings.map(w => [w.label, w.names]), [
    ['대설경보', ['함양중부', '합천군서북부']], ['대설주의보', ['거창군남부']]
  ]);
});

test('두 줄 요약의 위험·주의 순위와 떨어진 미확인 구간 및 직전 자료 보존', async () => {
  const { mapSummaryGroups, sectionRuns } = await display;
  const runs = sectionRuns([null, null, 3, 2, 3, null, 2, null].map((level, i) =>
    ({name: i + '–' + (i + 1), level, held: i === 4})));
  assert.deepEqual(mapSummaryGroups(runs, []).roads, [
    { level: 3, names: ['2↔3', '직전 4↔5'] }, { level: 2, names: ['3↔4', '6↔7'] },
    { level: null, names: ['0↔2', '5↔6', '7↔8'] }
  ]);
});

test('홈과 지도 두 줄 요약은 발효 경보, 주의보, 도로 위험, 주의 순으로 선택한다', async () => {
  const { summaryRows } = await import('../public/road-summary.js');
  const runs = [3, 2, null].map((level, i) => ({ level, start: String(i), end: String(i+1) }));
  const entries = ['주의보', '경보'].map(level => ({ level, title: '대설' + level, region: { name: '함양중부' } }));
  assert.deepEqual(summaryRows(runs, entries, false).groups.map(g => g.label), ['대설경보','대설주의보']);
  assert.deepEqual(summaryRows(runs, entries, true).groups.slice(0, 2).map(g => g.level), [3,2]);
  assert.deepEqual(summaryRows(runs, [], false).groups.map(g => g.level), [3,2,null]);
});

test('홈과 지도 양방향 등급에서 미수신·직전 안전은 미확인으로 유지한다', async () => {
  const { bothDirectionLevel } = await import('../public/road-summary.js');
  const safe = { rawMax: 0, rawE: 0, rawS: 0 };
  assert.equal(bothDirectionLevel(safe, false), 0);
  assert.equal(bothDirectionLevel(safe, true), null);
  assert.equal(bothDirectionLevel({ ...safe, rawE: null }), null);
  assert.equal(bothDirectionLevel({ ...safe, complete: false }), null);
  assert.equal(bothDirectionLevel({ ...safe, rawMax: 3 }, true), 3);
});

test('수신이 끊긴 구간이 있을 때 관심을 유지하고 안전은 마지막에만 요약한다', async () => {
  const { summaryRows } = await import('../public/road-summary.js');
  const runs = [1, 0, null].map((level, i) => ({ level, start: String(i), end: String(i+1) }));
  assert.deepEqual(summaryRows(runs, [], false).groups.map(g => g.level), [1, null]);
  assert.deepEqual(summaryRows([runs[1]], [], false).groups.map(g => g.level), [0]);
});
