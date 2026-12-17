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
