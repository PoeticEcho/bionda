const { test } = require('node:test');
const assert = require('node:assert/strict');

test('지도 알림은 지사 경보 최초 진입과 첫 위험 상향만 발송한다', async () => {
  const { riskChanges } = await import('../public/rwis-map-risk.js');
  const state = (a, b, c) => [
    { id: 'a', grade: a, complete: a !== null },
    { id: 'b', grade: b, complete: b !== null },
    { id: 'c', grade: c, complete: c !== null },
  ];
  let previous;
  for (const [grades, expected] of [
    [[2, 0, 0], 2], [[2, 2, 0], null], [[3, 2, 0], 3],
    [[2, 2, 3], null], [[null, 0, 0], null], [[2, 0, 0], null],
    [[0, 0, 0], null], [[0, 3, 0], 3],
  ]) {
    previous = riskChanges(previous, state(...grades));
    assert.equal(previous.alert, expected, JSON.stringify(grades));
  }
  const legacy = riskChanges({ grades: { a: 2, b: 0 } }, state(2, 2, 0));
  assert.equal(legacy.alert, null);
  const incomplete = riskChanges({ grades: { a: 3 }, peak: 3 }, [{ id: 'a', grade: 0, complete: false }]);
  assert.equal(incomplete.peak, 3);
});

test('경보 구간을 연결하고 같은 노선의 최신 관측값만 최저온도에 사용한다', async () => {
  const { mergeRiskLocations, temperatureSummary } = await import('../public/rwis-map-risk.js');
  const stationPath = [[35, 128], [35, 128.03]];
  const sections = [
    { id: 'a', grade: 2, road: '광주대구선', name: 'AIC-BJC', paths: [[], [], [stationPath], [], []] },
    { id: 'b', grade: 2, road: '광주대구선', name: 'CIC-BJC', paths: [[], [], [], [], []] },
    { id: 'c', grade: 3, road: '광주대구선', name: 'CIC-DIC', paths: [[], [], [], [], []] },
  ];
  assert.deepEqual(mergeRiskLocations(sections), [
    { label: '광주대구선 AIC↔CIC', count: 2, sectionIds: ['a', 'b'] },
    { label: '광주대구선 CIC↔DIC', count: 1, sectionIds: ['c'] },
  ]);
  const fresh = { road: '무안광주대구선', lat: 35, lon: 128.01, observedAt: '2026-12-05T11:59:00+09:00' };
  const summary = temperatureSummary(sections, [
    { ...fresh, id: 1, roadTemp: -1.2, airTemp: 0.6 },
    { ...fresh, id: 2, roadTemp: 0.1, airTemp: -2.3 },
    { ...fresh, id: 3, road: '경부선', roadTemp: -25, airTemp: -21 },
    { ...fresh, id: 4, roadTemp: -14, airTemp: -13, observedAt: '2026-12-05T11:40:00+09:00' },
    { ...fresh, id: 5, lat: 34.5, roadTemp: -18, airTemp: -17 },
  ], Date.parse('2026-12-05T12:00:00+09:00'));
  assert.deepEqual(summary, { count: 2, roadMin: -1.2, airMin: -2.3 });
});


test('알림은 현재 관할 특보 가운데 경보, 주의보, 예비특보 순으로 고른다', async () => {
  const { strongestWarning } = await import('../public/rwis-map-risk.js');
  const warnings = [
    { level: '예비특보', kind: '대설', title: '대설 예비특보', isFutureEffective: true, priorityScore: 302, regKo: '합천' },
    { level: '주의보', kind: '대설', title: '대설주의보', isFutureEffective: false, priorityScore: 202, regKo: '고령' },
    { level: '경보', kind: '한파', title: '한파경보', isFutureEffective: true, priorityScore: 106, regKo: '거창' },
    { level: '경보', kind: '대설', title: '대설경보', isFutureEffective: false, priorityScore: 102, regKo: '함양' },
    { level: '경보', kind: '대설', title: '대설경보', isFutureEffective: false, priorityScore: 102, regKo: '거창' },
  ];
  assert.deepEqual(strongestWarning(warnings).names, ['함양', '거창']);
  assert.equal(strongestWarning(warnings.slice(0, 3)).warning.title, '대설주의보');
  assert.equal(strongestWarning(warnings.slice(0, 1)).warning.title, '대설 예비특보');
});

test('전국 위험정보는 빈 응답과 미래·역행·지연 회차를 현재로 채택하지 않는다', async () => {
  const { acceptRiskSnapshot } = await import('../public/rwis-map-risk.js');
  const now = Date.parse('2026-12-05T18:30:00+09:00');
  const snapshot = (stamp, levels = { 123: 0, 124: 2 }) => ({ ok: true, tmKst: stamp, levels });
  const previous = snapshot('2026-12-05T18:10:00+09:00');
  assert.ok(acceptRiskSnapshot(snapshot('2026-12-05T09:15:00Z'), previous, now));
  for (const value of [
    snapshot('2026-12-05T18:31:00+09:00'),
    snapshot('2026-12-05T18:09:00+09:00'),
    snapshot('2026-12-05T17:44:00+09:00'),
    snapshot('2026-12-05T18:20:00+09:00', {}),
    snapshot('2026-12-05T18:20:00+09:00', { 123: null }),
  ]) assert.equal(acceptRiskSnapshot(value, previous, now), false);
});
