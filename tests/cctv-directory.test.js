const test = require('node:test');
const assert = require('node:assert/strict');

test('연결 주소와 이정이 있는 CCTV만 이름과 이정으로 정렬한다', async () => {
  const { cameraDirectory } = await import('../public/cctv-order.js');
  const url = 'https://example.com/live';
  const directory = cameraDirectory({ cctvs: [
    { name: '[광주대구선] 야로대교1', url }, { name: '우명교', url },
    { name: '[다른노선] 야로대교1', url }, { name: '해인사', url: '' },
    { name: '[광주대구선] 미상', url }, { name: '원평교', url: 'invalid' },
    { name: '가조터널', url }, { name: '옥포분기점_광주대구', url }
  ] });
  assert.deepEqual(directory.map(e => [e.displayName, e.position]), [
    ['우명교', '약 99.93k'], ['가조터널', '135.18k'],
    ['야로대교1', '144.58k'], ['옥포분기점', '176.00k']
  ]);
});

test('거창휴게소 CCTV는 실제 목록 ID가 달라도 연결하고 이동은 재생 가능한 이정순을 따른다', async () => {
  const { cameraDirectory, catalogCameraEntry, findCameraEntry, updateCameraNavigation } = await import('../public/cctv-order.js');
  const url = 'https://example.com/live';
  const geochang = { id: 'its:거창', name: '[광주대구선] 거창', url };
  const restArea = { id: 'its:거창휴게소', name: '[광주대구선] 거창휴게소', url };
  const tunnel = { id: 'its:가조터널', name: '[광주대구선] 가조터널', url };
  const entries = cameraDirectory({ cctvs: [tunnel, geochang, restArea] });
  const match = findCameraEntry(entries, 'cctv00005776');
  assert.equal(match.camera.id, restArea.id);
  const fakeButton = () => ({ label: {}, querySelector() { return this.label; } });
  const previous = fakeButton(), next = fakeButton();
  let selected;
  const onSelect = entry => { selected = entry; };
  const offline = catalogCameraEntry('cctv00005776');
  const list = [entries[0], offline, entries.at(-1)];
  updateCameraNavigation(previous, next, list, offline, onSelect);
  assert.equal(previous.label.textContent, '거창');
  assert.equal(next.label.textContent, '가조터널');
  next.onclick();
  assert.equal(selected.camera.id, tunnel.id);
  updateCameraNavigation(previous, next, list, selected, onSelect);
  assert.equal(next.disabled, true);
  assert.equal(previous.label.textContent, '거창');
  previous.onclick();
  updateCameraNavigation(previous, next, list, selected, onSelect);
  assert.equal(previous.disabled, true);
});
