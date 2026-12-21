const { test } = require('node:test');
const assert = require('node:assert/strict');

test('도로 라벨은 본선과 기존 라벨을 피해 다른 쪽에 놓인다', async () => {
  const { placeRoadLabel, roadLabelCollisions } = await import('../public/rwis-map-labels.js');
  const viewport = { x: 200, y: 160 };
  const anchor = { x: 100, y: 80 };
  const road = [[0, 80, 200, 80], [62, 53, 138, 53]];
  const occupied = [];
  const first = placeRoadLabel(anchor, 40, 21, viewport, roadLabelCollisions(road, viewport), occupied);
  const second = placeRoadLabel(anchor, 40, 21, viewport, roadLabelCollisions(road, viewport), occupied);
  assert.deepEqual(first, [80, 93, 120, 114]);
  assert.ok(second);
  assert.equal(second.some((position, index) => position !== first[index]), true);
});

test('화면의 이용 가능한 공간 전체를 본선이 지나는 경우 라벨을 숨긴다', async () => {
  const { placeRoadLabel, roadLabelCollisions } = await import('../public/rwis-map-labels.js');
  const viewport = { x: 110, y: 120 };
  const roads = Array.from({ length: 9 }, (_, index) => [0, index * 15, 110, index * 15]);
  const occupied = [];
  assert.equal(placeRoadLabel({ x: 55, y: 55 }, 40, 21, viewport, roadLabelCollisions(roads, viewport), occupied), null);
  assert.equal(occupied.length, 0);
});

test('전국·본부 전체에서는 관측을 숨기고 지사 배율에서만 표시한다', async () => {
  const { showStationLayer } = await import('../public/rwis-map-labels.js');
  const phone = { x: 390, y: 844 };
  const desktop = { x: 1440, y: 900 };
  assert.equal(showStationLayer(6, 6, false, phone), false);
  assert.equal(showStationLayer(9, 6, false, phone), false);
  assert.equal(showStationLayer(10, 6, false, phone), true);
  assert.equal(showStationLayer(8, 8, true, phone), true);
  assert.equal(showStationLayer(7, 8, true, phone), false);
  assert.equal(showStationLayer(10, 7, false, desktop), false);
  assert.equal(showStationLayer(11, 7, false, desktop), true);
  assert.equal(showStationLayer(11, 11, false, desktop), false);
  assert.equal(showStationLayer(12, 11, false, desktop), true);
  assert.equal(showStationLayer(10, 11, true, desktop), false);
  assert.equal(showStationLayer(11, 11, true, desktop), true);
});
