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
    ['우명교', '099.6k'], ['가조터널 · 외부(대구)', '134.8k'],
    ['야로대교1', '144.4k'], ['옥포JC', '174.3k']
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
  assert.equal(previous.label.textContent, '거창IC');
  assert.equal(next.label.textContent, '가조터널 · 외부(대구)');
  next.onclick();
  assert.equal(selected.camera.id, tunnel.id);
  updateCameraNavigation(previous, next, list, selected, onSelect);
  assert.equal(next.disabled, true);
  assert.equal(previous.label.textContent, '거창IC');
  previous.onclick();
  updateCameraNavigation(previous, next, list, selected, onSelect);
  assert.equal(previous.disabled, true);
});

test('기산리 CCTV는 ITS 좌표로 이정을 다시 계산하지 않고 사부1교 다음에 표시한다', async () => {
  const { cameraDirectory, catalogCameraEntry } = await import('../public/cctv-order.js');
  const url = 'https://example.com/live';
  const id = '[광주대구선] 기산리|35.7234|128.297';
  const gisanri = { id, name: '[광주대구선] 기산리', x: 128.297, y: 35.7234, url };
  const entries = cameraDirectory({ cctvs: [
    gisanri,
    { name: '[광주대구선] 기산2교', url },
    { name: '[광주대구선] 사부1교', url },
    { name: '[광주대구선] 양전교', url }
  ] });
  assert.deepEqual(entries.map(entry => entry.displayName), ['양전교', '사부1교', '기산리', '기산2교']);
  assert.equal(entries[2].position, '161.7k');
  assert.equal(entries[2].camera, gisanri);
  assert.equal(catalogCameraEntry(id).km, 161.7);
});

test('EX-map의 관내 지점은 실시간 목록과 등록 목록에서 같은 이정과 이름으로 열린다', async () => {
  const { corridorCatalog } = await import('../public/cctv-catalog.js');
  const { cameraDirectory, catalogCameraEntry, findCameraEntry } = await import('../public/cctv-order.js');
  const cctvs = corridorCatalog.map(({ name, lon, lat }) => ({
    name: '[광주대구선] ' + name, x: lon, y: lat, url: 'https://example.com/video'
  })).reverse();
  const entries = cameraDirectory({ cctvs });
  assert.equal(entries.length, 63);
  assert.equal(new Set(entries.map(entry => entry.record.id)).size, 63);
  assert.equal(entries.filter(e => e.source.includes('EX-map')).length, 62);
  for (const [i, entry] of entries.entries()) {
    const { id, gid } = corridorCatalog[i];
    assert.equal(findCameraEntry(entries, id), entry);
    assert.equal(findCameraEntry(entries, gid), entry);
    assert.equal(catalogCameraEntry(id).position, entry.position);
    assert.equal(catalogCameraEntry(gid).displayName, entry.displayName);
    assert.match(entry.position, /^\d{3}\.\dk$/);
  }
  assert.equal(entries.find(e => e.displayName === '기산리').source, '지사 확인');
  assert.equal(entries.find(e => e.displayName === '동고령IC').position, '165.1k');
  assert.equal(entries.find(e => e.displayName === '죽산천교').position, '104.5k');
  assert.equal(catalogCameraEntry('cctv00005757').displayName, '죽산천교1');
});

test('RWIS 보조 목록은 같은 터널의 영상 두 개를 방향별로 한 번씩만 연결한다', async () => {
  const { cameraForPoint, rwisCameraDirectory } = await import('../public/cctv-order.js');
  const its = ['광주', '대구'].map(side => ({
    name: `[광주대구선] 가야1터널(외부${side})`, url: 'https://example.com/' + side
  }));
  const entries = rwisCameraDirectory([{ its }, { its: [...its].reverse() }]);
  assert.deepEqual(entries.map(e => [e.displayName, e.position, e.camera.url]), [
    ['가야1터널 · 외부(대구)', '137.1k', its[1].url],
    ['가야1터널 · 외부(광주)', '138.8k', its[0].url]
  ]);
  assert.equal(cameraForPoint(entries, '가야1TN', 138.7), entries[1]);
  assert.equal(cameraForPoint(entries, '가야1터널(외부대구)', 138.7), entries[0]);
});

test('부분 이름이나 다른 노선, 좌표가 다른 동명 카메라를 같은 지점으로 취급하지 않는다', async () => {
  const { cameraDirectory, cameraForPoint } = await import('../public/cctv-order.js');
  const url = 'https://example.com/video';
  const entries = cameraDirectory({ cctvs: [
    ...['고령', '동고령', '논공교2', '논공교3', '논공교4', '논공교', '고령분기점_광주대구', '[경부선] 고령'].map(name => ({ name, url })),
    { name: '[광주대구선] 고령', x: 129, y: 37, url }
  ] });
  assert.equal(entries.length, 7);
  assert.equal(cameraForPoint(entries, '동고령IC', 164.9).position, '165.1k');
  assert.equal(cameraForPoint(entries, '고령JC', 167).position, '166.9k');
  assert.equal(cameraForPoint(entries, '논공교', 171.8).position, '172.1k');
  assert.deepEqual(entries.slice(-4).map(e => e.position), ['171.7k', '171.8k', '172.0k', '172.1k']);
});

test('보관 링크로 접근한 등록 지점과 좌표 추정만 가능한 신규 지점은 EX-map으로 표시하지 않는다', async () => {
  const { cameraDirectory, catalogCameraEntry } = await import('../public/cctv-order.js');
  const legacy = catalogCameraEntry('cctv00006019');
  assert.equal(legacy.source, '시설 등록 이정');
  assert.equal(legacy.position, '171.0k');
  const [entry] = cameraDirectory({ cctvs: [{
    name: '[광주대구선] 신규', x: 128.087, y: 35.7079, url: 'https://example.com/video'
  }] });
  assert.equal(entry.source, '좌표 추정');
  assert.match(entry.position, /^약 \d{3}\.\dk$/);
});
