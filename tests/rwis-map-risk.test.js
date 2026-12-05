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
    { grade: 2, road: '광주대구선', name: 'AIC-BJC', paths: [[], [], [stationPath], [], []] },
    { grade: 2, road: '광주대구선', name: 'CIC-BJC', paths: [[], [], [], [], []] },
    { grade: 3, road: '광주대구선', name: 'CIC-DIC', paths: [[], [], [], [], []] },
  ];
  assert.deepEqual(mergeRiskLocations(sections), [
    { label: '광주대구선 AIC↔CIC', count: 2 },
    { label: '광주대구선 CIC↔DIC', count: 1 },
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
