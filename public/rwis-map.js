import { freshZip, matchZip, riskNames, supportsZip } from './rwis-map-risk.js';

const storedWatch = 'bionda.rwis-map.watch';
const storedEpisode = 'bionda.rwis-map.risk';
const watchButton = document.querySelector('#watch-branch');
const watchedButton = document.querySelector('#open-watched');
const watchStatus = document.querySelector('#watch-status');
const riskStatus = document.querySelector('#risk-status');
const riskAlert = document.querySelector('#risk-alert');
const hud = document.querySelector('#map-hud');
const hudDetails = document.querySelector('#hud-details');
const hudGrade = document.querySelector('#hud-grade');
const openSettings = document.querySelector('#open-settings');
const browserAlert = document.querySelector('#browser-alert');
const browserStatus = document.querySelector('#browser-status');
const riskAction = {
  2: '주의 구간의 위치를 확인해 주세요.',
  3: '위험 구간의 제설제 살포를 시작해 주세요.',
};
let watching = readStored(storedWatch);
let visibleBranch = null;
let notificationReady = null;
let refreshing = null;

const select = document.querySelector('#branch');
const statusText = document.querySelector('#status');
const fitButton = document.querySelector('#fit');
const spanList = document.querySelector('#spans');
const tileStatus = document.querySelector('#tile-status');
const formatKm = new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 2 });
const km = value => formatKm.format(value) + ' km';

const map = L.map('map', { maxZoom: 19 }).setView([36.1, 127.9], 7);
L.tileLayer('https://basemaps.cartocdn.com/light_all/{z}/{x}/{y}.png', {
  maxNativeZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>',
}).on('tileerror', () => { tileStatus.hidden = false; })
  .on('loading', () => { tileStatus.hidden = true; })
  .addTo(map);

const lines = L.featureGroup().addTo(map);
const marks = L.layerGroup().addTo(map);
const facilities = L.layerGroup().addTo(map);
const riskMarkers = L.layerGroup().addTo(map);
const controls = ['mileposts', 'cameras', 'connections', 'facilities'].map(id => document.getElementById(id));
let branches = [];
let detail = null;
let requestId = 0;

function node(tag, value) {
  const element = document.createElement(tag);
  element.textContent = value;
  return element;
}

async function load(filename) {
  const response = await fetch('./rwis-map-data/' + filename + '.json');
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}

function fit(bounds) {
  if (bounds.isValid()) map.fitBounds(bounds, {
    paddingTopLeft: [30, Math.min(110, map.getSize().y / 4)],
    paddingBottomRight: [30, Math.min(145, map.getSize().y / 3)],
    maxZoom: 14,
  });
}

function drawMarks() {
  marks.clearLayers();
  if (!detail || !controls[0].checked) return;
  const zoom = map.getZoom();
  const step = zoom >= 11 ? 5 : zoom >= 10 ? 10 : zoom >= 9 ? 20 : 50;
  const seen = new Set();
  for (const span of detail.spans) {
    for (const [value, lat, lon] of span.marks || []) {
      const endpoint = value === span.fromKm || value === span.toKm;
      if (!endpoint && value % step !== 0) continue;
      const key = span.route + '/' + value;
      if (seen.has(key)) continue;
      seen.add(key);
      L.marker([lat, lon], {
        icon: L.divIcon({ className: 'map-milepost', html: node('span', km(value)), iconAnchor: [-4, 12] }),
        interactive: false, keyboard: false,
      }).addTo(marks);
    }
  }
}

function drawFacilities() {
  facilities.clearLayers();
  if (!detail) return;
  for (const [kind, name, distance, lat, lon] of detail.facilities) {
    const camera = kind === 'CCTV';
    const connection = kind === '비상연결로';
    const control = camera ? controls[1] : connection ? controls[2] : controls[3];
    if (!control.checked) continue;
    L.circleMarker([lat, lon], {
      radius: 5, color: '#fff', weight: 1.5, fillOpacity: 1,
      fillColor: camera ? '#3463b8' : connection ? '#a25013' : '#613ba3',
    }).bindPopup(node('span', kind + ' · ' + name + ' · ' + km(distance)))
      .addTo(facilities);
  }
}

function drawBranch(data) {
  const counts = { cameras: 0, connections: 0, facilities: 0 };
  for (const [kind] of data.facilities) {
    const group = kind === 'CCTV' ? 'cameras' : kind === '비상연결로' ? 'connections' : 'facilities';
    counts[group] += 1;
  }
  for (const [id, count] of Object.entries(counts)) {
    document.getElementById(id + '-count').textContent = String(count);
  }
  const fallbackByRoad = new Map();
  for (const item of data.fallback) {
    const line = L.polyline(item.lines, {
      color: '#376f9b', weight: 4, dashArray: item.approx ? '2 7' : '7 5',
    }).bindPopup(node('span', item.road + ' · RWIS ' + (item.approx ? '근사 구간선' : '구간선'))).addTo(lines);
    if (!fallbackByRoad.has(item.road)) fallbackByRoad.set(item.road, L.latLngBounds([]));
    fallbackByRoad.get(item.road).extend(line.getBounds());
  }
  for (const span of data.spans) {
    const name = span.from_ic + ' ~ ' + span.to_ic;
    const distance = span.line ? km(span.fromKm) + ' ~ ' + km(span.toKm) : '이정 미확인';
    const fallback = fallbackByRoad.get(span.road);
    const row = node('li', '');
    const card = node(span.line || fallback ? 'button' : 'div', '');
    card.className = 'span-item';
    const supplement = span.origin === 'supplement' ? ' · EX-map 보완' : '';
    card.append(node('strong', span.road + supplement), node('span', name),
      node('small', distance + ' · 관할 거리 ' + km(span.km)));
    if (span.line || fallback) {
      card.type = 'button';
      let bounds = fallback;
      if (span.line) {
        L.polyline(span.line, { color: '#fff', weight: 8, interactive: false }).addTo(lines);
        const line = L.polyline(span.line, { color: '#187a64', weight: 5 })
          .bindPopup(node('span', name + ' · ' + distance)).addTo(lines);
        bounds = line.getBounds();
      }
      card.addEventListener('click', () => {
        hudDetails.open = false;
        fit(bounds);
      });
    }
    row.append(card);
    spanList.append(row);
  }
  fitButton.disabled = !lines.getBounds().isValid();
  if (fitButton.disabled) map.setView([36.1, 127.9], 7);
  else fit(lines.getBounds());
  drawMarks();
  drawFacilities();
}

function readStored(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}

function store(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

function updateWatch() {
  const saved = branches.find(branch => branch.id === watching);
  watchButton.disabled = !detail;
  watchButton.textContent = saved?.id === visibleBranch?.id ? '저장 해제'
    : supportsZip(detail) ? '이 지사 저장 · 알림 켜기' : '이 지사 저장';
  watchedButton.hidden = !saved || saved.id === visibleBranch?.id;
  watchedButton.textContent = saved ? saved.name + ' 보기' : '저장 지사 보기';
  watchStatus.textContent = saved
    ? saved.name + ' 저장됨 · 지도 실행 중 주의·위험 격상 알림'
    : '알림을 받을 지사를 저장하세요.';
}

function setHudLevel(level) {
  if (level == null) delete hud.dataset.level;
  hudGrade.hidden = level == null;
  hudGrade.textContent = riskNames[level] || '';
  riskAlert.hidden = !riskAction[level];
  const action = riskAction[level] || '';
  if (riskAlert.textContent !== action) riskAlert.textContent = action;
  if (level != null) hud.dataset.level = level;
}

function updateBrowserStatus() {
  const supported = 'Notification' in window && 'serviceWorker' in navigator;
  const permission = supported ? Notification.permission : 'unsupported';
  browserAlert.hidden = permission !== 'default';
  browserStatus.textContent = {
    denied: '브라우저에서 알림을 차단했습니다. 사이트 권한에서 허용할 수 있습니다.',
    granted: '브라우저 알림 허용됨',
    unsupported: '이 브라우저에서는 화면 알림을 이용할 수 있습니다.',
  }[permission] || '';
}

async function enableBrowserAlerts() {
  if (!('Notification' in window) || !('serviceWorker' in navigator)) return;
  try {
    if (Notification.permission === 'default') await Notification.requestPermission();
    updateBrowserStatus();
    if (notificationsGranted()) await getNotificationRegistration();
  } catch {
    browserStatus.textContent = '브라우저 알림을 준비하지 못했습니다.';
  }
}

openSettings.addEventListener('click', () => { hudDetails.open = !hudDetails.open; });
hudDetails.addEventListener('toggle', () => openSettings.setAttribute('aria-expanded', String(hudDetails.open)));
browserAlert.addEventListener('click', enableBrowserAlerts);
window.addEventListener('focus', updateBrowserStatus);
updateBrowserStatus();

function showRisk(branch, snapshot, result, message = '') {
  if (branch !== visibleBranch || !detail) return;
  riskMarkers.clearLayers();
  if (!snapshot || !result || result.max === null) {
    setHudLevel(null);
    riskStatus.textContent = message || '살얼음 ZIP · 관할 노선과 일치하는 유효 자료 없음';
    return;
  }
  const time = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false
  }).format(new Date(snapshot.tmKst));
  setHudLevel(result.max);
  riskStatus.textContent = '012호선 ZIP 분석 · 수신 지점 최고 ' + riskNames[result.max] +
    ' · ' + time + ' KST' + (result.warnings.length ? ' · 주의·위험 ' + result.warnings.length + '지점' : '');
  for (const point of result.warnings) {
    const label = riskNames[point.level] + ' · 약 ' + km(point.km) + ' · ' + point.span.road;
    L.circleMarker([point.lat, point.lon], {
      radius: point.level === 3 ? 7 : 5, color: '#fff', weight: 1.5, fillOpacity: 1,
      fillColor: point.level === 3 ? '#ba2923' : '#ca650c'
    }).bindPopup(node('span', label)).addTo(riskMarkers);
  }
}

async function notifyWatch(branch, snapshot, result) {
  if (watching !== branch.id || result.max === null) return;
  const time = Date.parse(snapshot.tmKst);
  const previous = readStored(storedEpisode);
  if (previous?.branch === branch.id && time < previous.time) return;
  const previousLevel = previous?.branch === branch.id ? previous.level : 0;
  const title = branch.name + ' 도로살얼음 ' + riskNames[result.max];
  const point = result.warnings.find(item => item.level === result.max);
  const position = point ? '광주대구선 약 ' + km(point.km) : '광주대구선';
  const body = position + ' · ' + (riskAction[result.max] || '');
  if (branch !== visibleBranch && riskAction[result.max] && result.max >= Number(hud.dataset.level || 0)) {
    hud.dataset.level = result.max;
    riskAlert.hidden = false;
    riskAlert.textContent = title + ' · ' + body;
  }
  if (previous?.branch === branch.id && previous.time === time) return;
  store(storedEpisode, { branch: branch.id, level: result.max, time });
  if (result.max < 2 || result.max <= previousLevel || !notificationsGranted()) return;
  try {
    const registration = await getNotificationRegistration();
    if (watching !== branch.id) return;
    await registration.showNotification(title, {
      body, icon: './apple-touch-icon.png', tag: 'rwis-map-' + branch.id, renotify: true,
      data: { path: './rwis-map#' + branch.id },
    });
  } catch {}
}

function notificationsGranted() {
  return 'Notification' in window && Notification.permission === 'granted' && 'serviceWorker' in navigator;
}

function getNotificationRegistration() {
  notificationReady ??= navigator.serviceWorker.register('./road-push-sw.js').then(async registration => {
    if (registration.active) return registration;
    return navigator.serviceWorker.ready;
  }).catch(error => {
    notificationReady = null;
    throw error;
  });
  return notificationReady;
}

async function refreshRisk() {
  const branch = visibleBranch;
  const viewed = detail;
  if (!viewed || !branch) return;
  const saved = branches.find(item => item.id === watching);
  const watchedData = !saved || saved === branch ? viewed : await load(saved.id).catch(() => null);
  if (branch !== visibleBranch || viewed !== detail) return;
  const enabled = supportsZip(viewed);
  if (!enabled) showRisk(branch, null, null, '살얼음 ZIP · 이 지사 지원 자료 없음');
  if (!enabled && !(saved && supportsZip(watchedData))) return;
  try {
    if (!refreshing) {
      refreshing = fetch('./api/rwis-map-risk', { signal: AbortSignal.timeout(16000) })
        .then(response => response.ok ? response.json() : null)
        .finally(() => { refreshing = null; });
    }
    const snapshot = await refreshing;
    if (!freshZip(snapshot)) {
      if (enabled) showRisk(branch, null, null, '살얼음 ZIP · 최신 자료 미수신');
      return;
    }
    if (branch !== visibleBranch || viewed !== detail) return;
    const result = enabled ? matchZip(viewed, snapshot.links) : null;
    if (enabled) showRisk(branch, snapshot, result);
    if (saved && supportsZip(watchedData)) {
      const observed = saved === branch ? result : matchZip(watchedData, snapshot.links);
      const notify = () => notifyWatch(saved, snapshot, observed);
      if (navigator.locks) await navigator.locks.request(storedEpisode, notify);
      else await notify();
    }
  } catch {
    if (enabled) showRisk(branch, null, null, '살얼음 ZIP · 일시적으로 확인할 수 없음');
  }
}

watchButton.addEventListener('click', async () => {
  if (!visibleBranch || !detail) return;
  watching = watching === visibleBranch.id ? null : visibleBranch.id;
  store(storedWatch, watching);
  store(storedEpisode, null);
  updateWatch();
  if (watching && supportsZip(detail)) await enableBrowserAlerts();
  refreshRisk();
});
watchedButton.addEventListener('click', () => { location.hash = watching; });
window.addEventListener('storage', event => {
  if (event.key !== storedWatch) return;
  watching = readStored(storedWatch);
  updateWatch();
  refreshRisk();
});
setInterval(refreshRisk, 60000);

async function showBranch() {
  const requested = location.hash.slice(1);
  const branch = branches.find(entry => entry.id === requested) || branches.find(entry => entry.id === watching) ||
    branches.find(entry => entry.id === 'goryeong') || branches[0];
  const currentRequest = ++requestId;
  visibleBranch = branch;
  select.value = branch.id;
  document.querySelector('#headquarters').textContent = branch.headquarters;
  document.querySelector('#branch-name').textContent = branch.name;
  document.title = branch.name + ' RWIS 지도 | 비온다?';
  statusText.textContent = '관할 구간을 불러오는 중입니다.';
  detail = null;
  setHudLevel(null);
  riskStatus.textContent = '';
  updateWatch();
  fitButton.disabled = true;
  spanList.replaceChildren();
  controls.slice(1).forEach(control => { document.getElementById(control.id + '-count').textContent = ''; });
  for (const layer of [lines, marks, facilities, riskMarkers]) layer.clearLayers();
  try {
    const data = await load(branch.id);
    if (currentRequest !== requestId) return;
    detail = data;
    drawBranch(data);
    updateWatch();
    refreshRisk();
    const total = data.spans.reduce((sum, span) => sum + span.km, 0);
    const missing = data.spans.filter(span => !span.line && !data.fallback.some(item => item.road === span.road)).length;
    statusText.textContent = data.spans.length
      ? '관리구간 ' + data.spans.length + '개 · ' + km(total) + (missing ? ' · 지도 좌표 미확인 ' + missing + '개' : '')
      : '등록된 관리구간이 없습니다.';
  } catch {
    if (currentRequest === requestId) statusText.textContent = '관할 구간을 불러오지 못했습니다. 새로고침 후 다시 시도해 주세요.';
  }
}

async function initialize() {
  try {
    const index = await load('index');
    branches = index.branches;
    const groups = new Map();
    for (const branch of branches) {
      if (!groups.has(branch.headquarters)) {
        const group = node('optgroup', '');
        group.label = branch.headquarters;
        groups.set(branch.headquarters, group);
        select.append(group);
      }
      const option = node('option', branch.name);
      option.value = branch.id;
      groups.get(branch.headquarters).append(option);
    }
    document.querySelector('#source').textContent += ' · ' + index.revision;
    select.addEventListener('change', () => { location.hash = select.value; });
    window.addEventListener('hashchange', showBranch);
    select.disabled = false;
    await showBranch();
  } catch {
    statusText.textContent = '지사 목록을 불러오지 못했습니다. 새로고침 후 다시 시도해 주세요.';
  }
}

fitButton.addEventListener('click', () => fit(lines.getBounds()));
controls[0].addEventListener('change', drawMarks);
controls.slice(1).forEach(control => control.addEventListener('change', drawFacilities));
map.on('zoomend', drawMarks);
new ResizeObserver(() => map.invalidateSize()).observe(map.getContainer());
initialize();
