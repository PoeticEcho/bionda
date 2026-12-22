import { cameraKey, corridorCatalog, legacyCameras } from './cctv-catalog.js';
import { ROUTE12_POLYLINE_KM } from './route12.js';

export function cameraId(camera) {
  return String(camera.id ?? [camera.name, camera.y, camera.x].join('|'));
}

// Use the minimap's kilometre markers for ordering, only within its surveyed range.
function projectedKm(camera) {
  if (!Number.isFinite(camera.x) || !Number.isFinite(camera.y)) return null;
  const lonScale = 111 * Math.cos(camera.y * Math.PI / 180);
  let bestDistance = Infinity;
  let km = null;
  for (let i = 1; i < ROUTE12_POLYLINE_KM.length; i++) {
    const [start, lat, lon] = ROUTE12_POLYLINE_KM[i - 1];
    const [end, nextLat, nextLon] = ROUTE12_POLYLINE_KM[i];
    const dx = (nextLon - lon) * lonScale, dy = (nextLat - lat) * 111;
    const x = (camera.x - lon) * lonScale, y = (camera.y - lat) * 111;
    const fraction = (x * dx + y * dy) / (dx * dx + dy * dy);
    const t = Math.max(0, Math.min(1, fraction));
    const distance = Math.hypot(x - t * dx, y - t * dy);
    if (distance < bestDistance) {
      bestDistance = distance;
      const outside = (i === 1 && fraction < 0) || (i === ROUTE12_POLYLINE_KM.length - 1 && fraction > 1);
      km = outside ? null : start + t * (end - start);
    }
  }
  return bestDistance <= 2 ? km : null;
}

const records = [...corridorCatalog, ...legacyCameras];
const byId = new Map(records.map(row => [row.id, row]));
const byName = new Map(records.map(row => [cameraKey(row.name), row]));
for (const row of corridorCatalog) {
  byId.set(row.gid, row);
  byId.set(`[광주대구선] ${row.name}|${row.lat}|${row.lon}`, row);
}
byName.set('가조터널', byName.get('가조터널(외부대구)'));

function displayTitle(name) {
  return name.replace(/_광주대구(?:선)?$/, '')
    .replace(/^(함양|거창|가조|해인사|고령|동고령)$/, '$1IC')
    .replace(/분기점$/, 'JC')
    .replace(/\(외부(광주|대구)\)$/, ' · 외부($1)');
}

function makeEntry(camera, record, bare) {
  const km = record?.km ?? projectedKm(camera);
  if (!Number.isFinite(km)) return null;
  const mapped = record?.basis === 'EX-map';
  const approx = !record || record.basis === '산출';
  let source = record?.basis;
  if (mapped) source = `EX-map 환산 · 본선 이격 ${Math.round(record.offsetM)}m`;
  else if (approx) source = '좌표 추정';
  else if (source === '공식') source = '시설 등록 이정';
  const position = (approx ? '약 ' : '') + km.toFixed(1).padStart(5, '0') + 'k';
  return { camera, record, displayName: displayTitle(record?.name || bare), km, position, source };
}

// 지도 지점의 전체 이름을 먼저 비교한다. 터널 양쪽은 이정상 가까운 쪽을 연다.
export function cameraForPoint(entries, name, km) {
  const key = value => cameraKey(value).replace(/\(도\)$/, '').replace(/TN$/i, '터널')
    .replace(/분기점$/, 'JC').replace(/IC$/i, '');
  const target = key(name);
  const exact = entries.filter(e => key(e.record?.name || e.displayName) === target);
  const portals = entries.filter(e => key(e.record?.name || e.displayName).replace(/\(외부(광주|대구)\)$/, '') === target);
  const candidates = exact.length ? exact : portals.length ? portals : entries;
  if (!Number.isFinite(km)) return exact[0] || portals[0];
  return candidates.reduce((best, e) => !best || Math.abs(e.km - km) < Math.abs(best.km - km) ? e : best, null);
}

function compareCameras(a, b) {
  return a.km - b.km || a.displayName.localeCompare(b.displayName, 'ko', { numeric: true });
}

export function findCameraEntry(entries, id) {
  if (!id) return undefined;
  const record = byId.get(id);
  return entries.find(entry => cameraId(entry.camera) === id)
    || (record && entries.find(entry => entry.record?.id === record.id));
}

export function catalogCameraEntry(id) {
  const record = byId.get(id);
  if (!record) return null;
  return makeEntry({ id: record.id, name: record.name }, record);
}

export function updateCameraNavigation(previousButton, nextButton, entries, current, onSelect) {
  const playable = entries.filter(entry => entry.camera.url);
  const active = current && (findCameraEntry(playable, cameraId(current.camera))
    || findCameraEntry(playable, current.record?.id));
  const index = playable.indexOf(active);
  const previous = index >= 0 ? playable[index - 1] : playable.findLast(entry => current && compareCameras(entry, current) < 0);
  const next = index >= 0 ? playable[index + 1] : playable.find(entry => current && compareCameras(entry, current) > 0);
  for (const [button, target] of [[previousButton, previous], [nextButton, next]]) {
    button.disabled = !target;
    const label = button.querySelector('small') || button.appendChild(button.ownerDocument.createElement('small'));
    label.textContent = target?.displayName || '';
    button.onclick = target ? () => onSelect(target) : null;
  }
}

export function cameraDirectory(payload) {
  const labels = new Set();
  for (const site of payload.sites || []) {
    for (const entry of [site.nearest, ...(site.aux || [])]) {
      if (entry?.label) labels.add(cameraKey(entry.label));
    }
  }

  const entries = [];
  for (const camera of payload.cctvs || []) {
    if (!/^https?:\/\/[^/\s]+/i.test(camera.url || '')) continue;
    const name = String(camera.name || '').trim();
    const routeTag = name.match(/^\[([^\]]+)\]/);
    if (routeTag && !/^(광주대구(?:선|고속도로)?|무안광주대구선)$/.test(routeTag[1].replace(/\s/g, ''))) continue;
    const bare = name.replace(/^\[[^\]]+\]\s*/, '');
    const key = cameraKey(bare);
    let record = byId.get(cameraId(camera)) || byName.get(key);
    // ITS 좌표는 소수점 세 자리까지 반올림될 수 있다. 동명 원거리 카메라는 별개다.
    if (record?.gid && Number.isFinite(camera.x) && Number.isFinite(camera.y)
      && Math.hypot((camera.x - record.lon) * 90000, (camera.y - record.lat) * 111000) > 100) {
      record = undefined;
    }
    if (!record && !routeTag && !labels.has(key)) continue;
    const entry = makeEntry(camera, record, bare);
    if (entry) entries.push(entry);
  }
  return entries.sort(compareCameras);
}

// RWIS 보조 목록에는 한 터널의 양쪽 영상이 각 지점에 중복으로 붙을 수 있다.
// 시설점의 위치 대신 ITS 영상 자체의 이름(외부 방향 포함)으로 다시 매칭한다.
export function rwisCameraDirectory(points) {
  const cctvs = points.flatMap(point => (point.its || []).map(its => ({
    name: its.name || point.name, url: its.url, format: its.format
  })));
  const cameras = new Map();
  for (const entry of cameraDirectory({ cctvs })) {
    const id = entry.record?.id;
    if (!id || cameras.has(id)) continue;
    cameras.set(id, { ...entry, camera: { ...entry.camera, id } });
  }
  return [...cameras.values()];
}
