import { bindTestHint, selectedDuration, setDurationPicker, mountPermissionGuide, offerInstalledAlertSetup, permissionHelpNeeded, permissionMessage } from './notification-permission-ui.js';
import {
  loadNationwideRisk, freshRisk, readSections, riskColors, riskNames, scopedObservations, unknownRiskColor,
} from './rwis-map-risk.js?v=retry91';
import { placeRoadLabel, roadLabelCollisions, showStationLayer, stationLabelSide } from './rwis-map-labels.js?v=station-pair';
import {
  browserAlertPermission, canReceiveRwisAlert, defaultAlertScope, deliverRwisTestAlert, fetchRwisAlertObservations,
  notifyRwisWatch, readRwisAlertSettings, requestRwisAlertPermission, saveRwisAlertSettings, watchRwisAlertSettings,
} from './rwis-browser-alerts.js';
import { startOfficialWarningNotices } from './official-warning-notices.js?v=warning-details';
import { refreshRoadWebPush, roadWebPushStatus, syncRoadWebPush, testRoadWebPush, watchRoadWebPush } from './rwis-web-push.js';

const durationPicker = document.querySelector('#map-duration');
const watchedButton = document.querySelector('#open-watched');
const alertScopeSelect = document.querySelector('#alert-branch');
const alertState = document.querySelector('#alert-state');
const alertScopeText = document.querySelector('#alert-scope');
const targetNote = document.querySelector('#alert-target-note');
const fromDashboard = new URLSearchParams(location.search).get('alerts') === 'dashboard';
const riskStatus = document.querySelector('#risk-status');
const riskList = document.querySelector('#risk-list');
const riskAlert = document.querySelector('#risk-alert');
const hud = document.querySelector('#map-hud');
const hudDetails = document.querySelector('#hud-details');
const hudGrade = document.querySelector('#hud-grade');
const openSettings = document.querySelector('#open-settings');
const settings = document.querySelector('#map-settings');
const refreshButton = document.querySelector('#map-refresh');
const refreshStatus = document.querySelector('#refresh-status');
const refreshTime = document.querySelector('#refresh-time');
const settingsRefreshTime = document.querySelector('#settings-refresh-time');
const settingsRiskUpdate = document.querySelector('#settings-risk-update');
const settingsObservationsUpdate = document.querySelector('#settings-observations-update');
const quickBranch = document.querySelector('#quick-branch');
const legendControl = document.querySelector('#legend-control');
const legendToggle = document.querySelector('#legend-toggle');
const legend = document.querySelector('#map-legend');
const coldOverflow = document.querySelector('#cold-overflow');
const coldOverflowList = document.querySelector('#cold-overflow-list');
const coldOverflowLink = document.querySelector('#cold-overflow-link');
const basemapStyle = document.querySelector('#basemap-style');
const temperatureToggle = document.querySelector('#show-temperature');
const humidityToggle = document.querySelector('#show-humidity');
const observationsStatus = document.querySelector('#observations-status');
const browserAlert = document.querySelector('#browser-alert');
const browserStatus = document.querySelector('#browser-status');
const testAlert = document.querySelector('#test-alert');
const testAlertStatus = document.querySelector('#test-alert-status');
const categoryInputs = [...document.querySelectorAll('.map-alert-categories input')];
const categoryStatus = document.querySelector('#map-category-status');
const saveCategories = document.querySelector('#save-alert-categories');
const alertFeedback = document.querySelector('#map-alert-feedback');
const selectedCategories = () => categoryInputs.filter(input => input.checked).map(input => input.value);
let categoryEdited = false;
let savingAlert = false;
const riskAction = {
  2: '주의 구간의 위치·온도·노면 상태를 확인해 주세요.',
  3: '위험 구간의 제설제 살포를 시작해 주세요.',
};
let visibleBranch = null;
let testingAlert = false;
let refreshing = null;
let network = {};
let scope;
let snapshot;
let riskAvailable = null;
const alertScopes = new Map([[defaultAlertScope.id, defaultAlertScope]]);

const statusText = document.querySelector('#status');
const fitButton = document.querySelector('#fit');
const spanList = document.querySelector('#spans');
const tileStatus = document.querySelector('#tile-status');
const formatKm = new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 2 });
const km = value => formatKm.format(value) + ' km';
const roadMilepost = value => formatKm.format(value) + 'K';
const formatFacilityKm = new Intl.NumberFormat('ko-KR', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const facilityMilepost = value => formatFacilityKm.format(value) + 'k';
const mapView = document.querySelector('#map');
const junctionToggle = document.querySelector('#junctions');

const map = L.map('map', { maxZoom: 19, preferCanvas: true }).setView([36.1, 127.9], 7);
const basemapUrl = style => './api/rwis-map-tile/' + (style === 'color' ? 'color/' : '') + '{z}/{x}/{y}';
basemapStyle.value = readStored('bionda.rwis-map.basemap') === 'color' ? 'color' : 'gray';
mapView.dataset.basemap = basemapStyle.value;
const tiles = L.tileLayer(basemapUrl(basemapStyle.value), {
  maxNativeZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> &copy; <a href="https://carto.com/attributions">CARTO</a>',
}).on('tileerror', () => { tileStatus.hidden = false; })
  .on('loading', () => { tileStatus.hidden = true; })
  .addTo(map);
basemapStyle.addEventListener('change', () => {
  mapView.dataset.basemap = basemapStyle.value;
  tiles.setUrl(basemapUrl(basemapStyle.value));
  store('bionda.rwis-map.basemap', basemapStyle.value);
});

const lines = L.featureGroup().addTo(map);
const marks = L.layerGroup().addTo(map);
const junctionMarkers = L.layerGroup().addTo(map);
const stationMarkers = L.layerGroup().addTo(map);
const junctionLeaders = L.layerGroup().addTo(map);
map.createPane('junction-leaders').style.zIndex = 395;
map.getPane('junction-leaders').style.pointerEvents = 'none';
const junctionLeaderRenderer = L.canvas({ pane: 'junction-leaders' });
const labelMeasure = document.createElement('canvas').getContext('2d');
labelMeasure.font = '800 11px ' + getComputedStyle(map.getContainer()).fontFamily;
const labelHeight = 21;
const facilities = L.layerGroup().addTo(map);
const riskLines = L.layerGroup().addTo(map);
const riskRenderer = L.canvas({ pane: 'risk' });
map.createPane('risk').style.zIndex = 410;
map.getPane('risk').style.pointerEvents = 'none';
const controls = ['mileposts', 'cameras', 'connections', 'facilities'].map(id => document.getElementById(id));
let branches = [];
let detail = null;
let junctionLabels = [];
let stationLabels = [];
let stationsVisible = false;
let stationPopup = null;
let stationData = null;
let stationRequest;
let stationReceived = 0;
let stationAvailable = null;
let lastRefreshAt = null;
let overflowSignature = '';
const displayKey = 'bionda.rwis-map.display';
const displayToggles = [...controls, junctionToggle, temperatureToggle, humidityToggle];
const savedDisplay = readStored(displayKey);
for (const control of displayToggles) {
  if (typeof savedDisplay?.[control.id] === 'boolean') control.checked = savedDisplay[control.id];
  control.addEventListener('change', () => store(displayKey,
    Object.fromEntries(displayToggles.map(toggle => [toggle.id, toggle.checked]))));
}
let requestId = 0;

function node(tag, value) {
  const element = document.createElement(tag);
  element.textContent = value;
  return element;
}

async function load(filename) {
  const version = filename === 'index' || filename === 'network' ? 'nationwide' : '1k';
  const response = await fetch('./rwis-map-data/' + filename + '.json?v=' + version);
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}

function fitOptions() {
  const height = map.getSize().y;
  return {
    paddingTopLeft: [30, Math.min(110, height / 4)],
    paddingBottomRight: [30, Math.min(145, height / 3)],
    maxZoom: 14,
  };
}

function fit(bounds) {
  if (bounds.isValid()) map.fitBounds(bounds, fitOptions());
}

function stationLayerVisible() {
  if (!scope || !weatherEnabled()) return false;
  const bounds = lines.getBounds();
  if (!bounds.isValid()) return false;
  const { paddingTopLeft, paddingBottomRight, maxZoom } = fitOptions();
  const padding = L.point(paddingTopLeft).add(paddingBottomRight);
  const scopeZoom = Math.min(maxZoom, map.getBoundsZoom(bounds, false, padding));
  return showStationLayer(map.getZoom(), scopeZoom, Boolean(visibleBranch), map.getSize());
}

function visibleRoadSegments(viewport) {
  const segments = [];
  function projectPaths(paths) {
    if (!paths.length) return;
    if (Array.isArray(paths[0])) {
      paths.forEach(projectPaths);
      return;
    }
    let previous = map.latLngToContainerPoint(paths[0]);
    for (const coords of paths.slice(1)) {
      const point = map.latLngToContainerPoint(coords);
      if (Math.max(previous.x, point.x) >= -10 && Math.min(previous.x, point.x) <= viewport.x + 10 &&
          Math.max(previous.y, point.y) >= -10 && Math.min(previous.y, point.y) <= viewport.y + 10) {
        segments.push([previous.x, previous.y, point.x, point.y]);
      }
      previous = point;
    }
  }
  lines.eachLayer(layer => projectPaths(layer.getLatLngs()));
  return segments;
}

function mapControlBoxes() {
  const frame = map.getContainer().getBoundingClientRect();
  return [document.querySelector('.map-header'), map.getContainer().querySelector('.leaflet-control-zoom'), fitButton, quickBranch, legendControl, hud]
    .filter(Boolean).map(element => {
      const rect = element.getBoundingClientRect();
      return [rect.left - frame.left, rect.top - frame.top, rect.right - frame.left, rect.bottom - frame.top];
    });
}

function detailMarker(coords, options, content) {
  const marker = L.marker(coords, options);
  marker.on('click keypress', event => {
    if (event.type === 'keypress' && event.originalEvent.key !== 'Enter') return;
    // Keep the popup anchored after the labels are repositioned by Leaflet's auto-pan.
    const popup = L.popup({ autoPanPaddingTopLeft: [12, 70], autoPanPaddingBottomRight: [12, 28] })
      .setLatLng(marker.getLatLng()).setContent(content).openOn(map);
    if (stationMarkers.hasLayer(marker)) stationPopup = popup;
  });
  return marker;
}

function drawJunctions() {
  junctionMarkers.clearLayers();
  junctionLabels = [];
  if (!detail || !junctionToggle.checked) return;
  for (const [name, road, , value, lat, lon, approximate] of detail.junctions || []) {
    const coords = [lat, lon];
    const text = road + ' · ' + (approximate ? '약 ' : '') + facilityMilepost(value);
    const duplicate = junctionLabels.find(point => point.name === name && map.distance(coords, point.coords) < 1000);
    if (duplicate) {
      duplicate.popup.append(node('div', text));
      continue;
    }
    const popup = node('div', '');
    popup.append(node('strong', name), node('div', text));
    const marker = detailMarker(coords, { title: name }, popup);
    junctionLabels.push({ name, coords, value, popup, marker, label: '' });
  }
}

function drawMarks() {
  if (stationLayerVisible() !== stationsVisible) setStationLabels();
  marks.clearLayers();
  junctionLeaders.clearLayers();
  if (!detail && !stationLabels.length) {
    showColdOverflow([]);
    return;
  }

  const viewport = map.getSize();
  const roadOverlaps = roadLabelCollisions(visibleRoadSegments(viewport), viewport);
  const occupied = mapControlBoxes();
  const zoom = map.getZoom();
  const findBox = (coords, label, extra, priority = false, below = false) => {
    const width = Math.ceil(labelMeasure.measureText(label).width) + 14 + extra;
    return placeRoadLabel(map.latLngToContainerPoint(coords), width, labelHeight, viewport, roadOverlaps, occupied, priority, below);
  };

  const unplaced = [];
  const leaders = [];
  function placeStation(entry) {
    const { station, full, compact, cold, marker } = entry;
    const coords = [station.lat, station.lon];
    // Reserve space for other observations at branch-fit zoom on small screens.
    let label = viewport.x <= 480 && compact ? compact : full;
    const below = entry.side === 'below';
    let box = findBox(coords, label.text, 9, cold || !!entry.side || !!visibleBranch, below);
    if (!box && compact && label !== compact) {
      label = compact;
      box = findBox(coords, label.text, 9, true, below);
    }
    let pin = false;
    if (!box && (cold || entry.side || visibleBranch)) {
      const point = map.latLngToContainerPoint(coords);
      if (point.x >= 0 && point.y >= 0 && point.x <= viewport.x && point.y <= viewport.y) {
        unplaced.push(entry);
        box = placeRoadLabel(point, 11, 11, viewport, roadOverlaps, occupied, true, below);
        pin = Boolean(box);
      }
    }
    if (!box) {
      stationMarkers.removeLayer(marker);
      return;
    }
    if (entry.side || (visibleBranch && compact && label === compact)) {
      const anchor = map.latLngToContainerPoint(coords);
      const edge = [Math.max(box[0], Math.min(box[2], anchor.x)), anchor.y < box[1] ? box[1] : box[3]];
      leaders.push([coords, map.containerPointToLatLng(edge)]);
    }
    const displayed = pin ? 'pin' : label.text;
    if (entry.displayed !== displayed) {
      const className = (pin ? 'map-weather-pin' : 'map-weather-label') +
        (cold ? ' is-cold' : '') + (entry.lowest <= 2 ? ' is-freezing' : '');
      marker.setIcon(L.divIcon({
        className, html: pin ? '' : stationLabelContent(label), iconAnchor: [0, 0],
        iconSize: [box[2] - box[0], box[3] - box[1]],
      }));
      entry.displayed = displayed;
    }
    marker.setLatLng(map.containerPointToLatLng(box.slice(0, 2))).addTo(stationMarkers);
  }
  for (const entry of stationLabels) if (entry.cold || entry.side) placeStation(entry);

  for (const junction of junctionLabels) {
    const { name, coords, value, marker } = junction;
    const label = zoom >= 11 ? name + ' ' + facilityMilepost(value) : name;
    const box = findBox(coords, label, 11);
    if (!box) {
      junctionMarkers.removeLayer(marker);
      continue;
    }
    const [left, top, right, bottom] = box;
    if (junction.label !== label) {
      marker.setIcon(L.divIcon({
        className: 'map-junction-label' + (name.endsWith('JC') ? ' is-jc' : ''),
        html: node('span', label),
        iconAnchor: [0, 0], iconSize: [right - left, labelHeight],
      }));
      junction.label = label;
    }
    marker.setLatLng(map.containerPointToLatLng([left, top])).addTo(junctionMarkers);
    const anchor = map.latLngToContainerPoint(coords);
    const edge = [Math.max(left, Math.min(right - 2, anchor.x)), anchor.y < top ? top : bottom];
    leaders.push([coords, map.containerPointToLatLng(edge)]);
  }
  for (const entry of stationLabels) if (!entry.cold && !entry.side) placeStation(entry);
  if (leaders.length) L.polyline(leaders, {
    color: '#466476', weight: 1, opacity: 0.85, renderer: junctionLeaderRenderer, interactive: false,
  }).addTo(junctionLeaders);

  showColdOverflow(unplaced);

  if (!detail || !controls[0].checked) return;
  const step = zoom >= 13 ? 1 : zoom >= 12 ? 2 : zoom >= 11 ? 5 : zoom >= 9 ? 10 : zoom >= 8 ? 20 : 50;
  const seen = new Set();
  for (const span of detail.spans) {
    for (const [value, lat, lon] of span.marks || []) {
      if (value % step !== 0) continue;
      const key = span.route + '/' + value;
      if (seen.has(key)) continue;
      seen.add(key);
      const label = roadMilepost(value);
      const box = findBox([lat, lon], label, 0);
      if (!box) continue;
      L.marker(map.containerPointToLatLng(box.slice(0, 2)), {
        icon: L.divIcon({
          className: 'map-milepost', html: node('span', label), iconAnchor: [0, 0],
          iconSize: [box[2] - box[0], labelHeight],
        }),
        interactive: false, keyboard: false,
      }).addTo(marks);
    }
  }
}

function drawFacilities() {
  facilities.clearLayers();
  if (!detail) return;
  for (const [kind, name, distance, lat, lon] of detail.facilities) {
    if (kind === 'IC/JC') continue;
    const camera = kind === 'CCTV';
    const connection = kind === '비상연결로';
    const control = camera ? controls[1] : connection ? controls[2] : controls[3];
    if (!control.checked) continue;
    L.circleMarker([lat, lon], {
      radius: 5, color: '#fff', weight: 1.5, fillOpacity: 1,
      fillColor: camera ? '#3463b8' : connection ? '#a25013' : '#613ba3',
    }).bindPopup(node('span', kind + ' · ' + name + ' · ' + facilityMilepost(distance)))
      .addTo(facilities);
  }
}

function drawBranch(data) {
  const counts = { cameras: 0, connections: 0, facilities: 0 };
  for (const [kind] of data.facilities) {
    if (kind === 'IC/JC') continue;
    const group = kind === 'CCTV' ? 'cameras' : kind === '비상연결로' ? 'connections' : 'facilities';
    counts[group] += 1;
  }
  for (const [id, count] of Object.entries(counts)) {
    document.getElementById(id + '-count').textContent = String(count);
  }
  const fallbackByRoad = new Map();
  for (const item of data.fallback) {
    const line = L.polyline(item.lines, {
      color: unknownRiskColor, weight: 4, dashArray: item.approx ? '2 7' : '7 5',
    }).bindPopup(node('span', item.road + ' · RWIS ' + (item.approx ? '근사 구간선' : '구간선'))).addTo(lines);
    if (!fallbackByRoad.has(item.road)) fallbackByRoad.set(item.road, L.latLngBounds([]));
    fallbackByRoad.get(item.road).extend(line.getBounds());
  }
  for (const span of data.spans) {
    const name = span.from_ic + ' ~ ' + span.to_ic;
    const distance = span.line ? roadMilepost(span.fromKm) + ' ~ ' + roadMilepost(span.toKm) : '이정 미확인';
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
        const line = L.polyline(span.line, { color: unknownRiskColor, weight: 5 })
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
  drawJunctions();
  drawMarks();
  drawFacilities();
}

function readStored(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}

function store(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

function eligibleAlertScope(target) {
  return target?.branchIds.some(id => network[id]?.sections.length > 0);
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

const guide = mountPermissionGuide(document.querySelector('#map-permission-guide'), syncBrowserPermission);
const stopBlockedAlert = document.querySelector('#stop-blocked-alert');

function updateBrowserStatus() {
  const saved = readRwisAlertSettings();
  const confirmed = alertScopes.get(saved.scopeId);
  const target = alertScopes.get(alertScopeSelect.value);
  const name = confirmed?.name || saved.scopeName || '저장된 지사·본부';
  const permission = browserAlertPermission();
  const receiving = eligibleAlertScope(confirmed) && canReceiveRwisAlert(saved.scopeId);
  const changed = eligibleAlertScope(target) && target.id !== saved.scopeId;
  if (!categoryEdited) {
    setDurationPicker(durationPicker, saved.duration);
    for (const input of categoryInputs) input.checked = saved.categories.includes(input.value);
  }
  const briefing = categoryInputs.find(input => input.value === 'briefing');
  briefing.disabled = !target || target.id !== defaultAlertScope.id;
  if (briefing.disabled) briefing.checked = false;
  const scopeWarning = target && target.id !== defaultAlertScope.id && selectedCategories().includes('warning');
  categoryStatus.hidden = !scopeWarning && saved.categories.includes('warning');
  categoryStatus.textContent = scopeWarning ? '재난 특보는 고령지사에서 제공합니다.' : '저장된 알림에서 재난 특보 제외';
  saveCategories.hidden = !changed && !categoryEdited;
  saveCategories.disabled = !eligibleAlertScope(target) || savingAlert;
  alertState.textContent = receiving ? '알림 ON' : '알림 OFF';
  alertState.dataset.active = String(Boolean(receiving));
  alertScopeText.textContent = '알림 대상 ' + name;
  watchedButton.hidden = !confirmed || confirmed.id === scope?.id;
  watchedButton.textContent = name + ' 지도 보기';
  targetNote.hidden = !changed;
  targetNote.textContent = changed
    ? '저장할 대상 ' + target.name : '';
  guide.render(permission);
  browserAlert.textContent = permissionHelpNeeded(permission) ? '권한 설정 방법 보기'
    : permission === 'default' ? '권한 허용하고 알림 켜기' : saved.enabled ? '알림 끄기' : '알림 켜기';
  browserAlert.disabled = savingAlert || (!permissionHelpNeeded(permission) && !saved.enabled && !eligibleAlertScope(target));
  stopBlockedAlert.hidden = !saved.enabled || permission === 'granted';
  stopBlockedAlert.disabled = savingAlert;
  testAlert.disabled = savingAlert || !receiving;
  browserStatus.textContent = permission !== 'granted' ? permissionMessage(permission)
    : saved.enabled && !eligibleAlertScope(confirmed) ? '저장된 관할의 RWIS 위험등급 자료를 확인 중입니다.'
    : receiving && roadWebPushStatus().active ? '화면을 닫아도 알림을 받습니다.'
    : receiving ? '비온다를 열어 둔 동안 알림을 받습니다. ' + roadWebPushStatus().description
    : '받을 알림을 선택하고 알림을 켜세요.';
}

async function applyAlertSettings(target, enabled, requestPermission = false, categories, duration) {
  if (!target || savingAlert || (enabled && !eligibleAlertScope(target))) return;
  if (Array.isArray(categories) && !categories.length) {
    alertFeedback.hidden = false;
    alertFeedback.textContent = '받을 알림을 한 가지 이상 선택해 주세요.';
    return;
  }
  alertFeedback.hidden = true;
  try {
    const saved = readRwisAlertSettings();
    savingAlert = true;
    if (requestPermission) {
      updateBrowserStatus();
      const permission = await requestRwisAlertPermission();
      if (permission !== 'granted') {
        alertFeedback.hidden = false;
        alertFeedback.textContent = permission === 'default' ? '권한 요청이 완료되지 않았습니다. 원할 때 다시 눌러 주세요.' : permissionMessage(permission);
        return;
      }
    }
    if (!saveRwisAlertSettings(target, enabled, alertScopes.get(saved.scopeId)?.name, { categories, duration })) return;
    categoryEdited = false;
    updateBrowserStatus();
    await syncRoadWebPush();
    if (roadWebPushStatus().failed) {
      alertFeedback.hidden = false;
      alertFeedback.textContent = '화면 알림 설정을 저장했습니다. ' + roadWebPushStatus().description;
    }
    void checkWatch();
  } catch (error) {
    alertFeedback.hidden = false;
    alertFeedback.textContent = error.message;
  } finally {
    savingAlert = false;
    updateBrowserStatus();
  }
}

function openMapSettings(preferDashboardScope = false, firstLaunch = false) {
  document.querySelector('#settings-title').textContent = firstLaunch ? '이 기기에서 알림을 받을까요?' : '지도 설정';
  settings.querySelector('.settings-header button').textContent = firstLaunch ? '나중에' : '닫기';
  const saved = readRwisAlertSettings();
  categoryEdited = false;
  alertFeedback.hidden = true;
  alertScopeSelect.value = preferDashboardScope ? defaultAlertScope.id
    : eligibleAlertScope(scope) ? scope.id
    : alertScopes.has(saved.scopeId) ? saved.scopeId : defaultAlertScope.id;
  document.querySelector('#map-test-hint').hidden = true;
  testAlertStatus.textContent = '';
  updateBrowserStatus();
  if (!settings.open) {
    settings.showModal();
    settings.scrollTop = 0;
  }
  void refreshRoadWebPush();
}

openSettings.addEventListener('click', () => openMapSettings());
alertScopeSelect.addEventListener('change', updateBrowserStatus);
for (const input of [...categoryInputs, durationPicker]) input.addEventListener('change', () => {
  categoryEdited = true;
  updateBrowserStatus();
});
saveCategories.addEventListener('click', () => {
  const saved = readRwisAlertSettings();
  applyAlertSettings(alertScopes.get(alertScopeSelect.value), saved.enabled, false, selectedCategories(), selectedDuration(durationPicker));
});
function stopAlerts() {
  const saved = readRwisAlertSettings();
  applyAlertSettings(alertScopes.get(saved.scopeId) || { id: saved.scopeId, name: saved.scopeName }, false);
}
stopBlockedAlert.addEventListener('click', stopAlerts);
browserAlert.addEventListener('click', () => {
  const permission = browserAlertPermission();
  if (permissionHelpNeeded(permission)) return guide.show();
  if (readRwisAlertSettings().enabled && permission === 'granted') stopAlerts();
  else applyAlertSettings(alertScopes.get(alertScopeSelect.value), true, true, selectedCategories(), selectedDuration(durationPicker));
});
watchedButton.addEventListener('click', () => {
  location.hash = readRwisAlertSettings().scopeId;
  settings.close();
});
bindTestHint(testAlert, document.querySelector('#map-test-hint'));
testAlert.addEventListener('click', sendTestAlert);
function syncBrowserPermission() {
  updateBrowserStatus();
  checkWatch();
}

watchRoadWebPush(updateBrowserStatus);
navigator.serviceWorker?.getRegistration().then(registration => {
  if (registration) void refreshRoadWebPush();
}).catch(() => {});
startOfficialWarningNotices(null, { deviceAlerts: () => canReceiveRwisAlert(defaultAlertScope.id, 'warning') });

function drawScopeBase() {
  lines.clearLayers();
  const base = scope.branchIds.flatMap(id => network[id]?.base || []);
  const links = scope.branchIds.flatMap(id => (network[id]?.sections || [])
    .flatMap(([, , , paths]) => paths));
  const official = links.filter(([, approx]) => !approx).flatMap(([, , paths]) => paths);
  const approximate = links.filter(([, approx]) => approx).flatMap(([, , paths]) => paths);
  if (base.length) L.polyline(base, { color: unknownRiskColor, weight: 4, interactive: false }).addTo(lines);
  if (official.length) L.polyline(official, {
    color: unknownRiskColor, weight: 3, interactive: false,
  }).addTo(lines);
  if (approximate.length) L.polyline(approximate, {
    color: unknownRiskColor, weight: 3, dashArray: '2 5', interactive: false,
  }).addTo(lines);
}

function fitScope(sectionBounds) {
  const bounds = lines.getBounds();
  fitButton.disabled = !bounds.isValid();
  if (sectionBounds?.isValid()) fit(sectionBounds);
  else if (fitButton.disabled) map.setView([36.1, 127.9], 7);
  else fit(bounds);
}

function showRisk() {
  if (!scope) return;
  riskLines.clearLayers();
  riskList.replaceChildren();
  const current = freshRisk(snapshot);
  const sections = readSections(network, scope.branchIds, current ? snapshot.levels : null);
  const known = sections.filter(section => section.grade !== null);
  const warnings = known.filter(section => section.grade >= 2);
  const high = known.reduce((max, section) => Math.max(max, section.grade), -1);
  const missing = sections.filter(section => section.grade === null || !section.complete).length;
  const uncertain = missing || !riskAvailable;
  setHudLevel(high < 0 || (high === 0 && uncertain) ? null : high);
  if (uncertain && high <= 0) {
    hudGrade.hidden = false;
    hudGrade.textContent = !riskAvailable && snapshot ? '수신 지연' : '판정불가';
  }
  if (!sections.length) {
    riskStatus.textContent = '이 범위의 살얼음(FSM) 등급 자료 없음';
    return;
  }
  if (!current) {
    riskStatus.textContent = snapshot ? '전국 RWIS 기준시각 지연 · 등급 확인 불가' : '전국 RWIS 자료를 확인하는 중입니다.';
    if (riskAvailable === false) riskStatus.textContent = '전국 RWIS · 최신 자료 미수신';
    return;
  }

  const pathsByGrade = riskColors.map((_, level) => known.flatMap(section => section.paths[level]));
  const casing = pathsByGrade.slice(1).flat();
  if (casing.length) L.polyline(casing, {
    color: riskColors[0], weight: 9, renderer: riskRenderer, interactive: false,
  }).addTo(riskLines);
  for (const [grade, color] of riskColors.entries()) {
    const paths = pathsByGrade[grade];
    if (paths.length) L.polyline(paths, {
      color, weight: grade >= 2 ? 6 : 4, renderer: riskRenderer, interactive: false,
    }).addTo(riskLines);
  }
  const time = new Intl.DateTimeFormat('ko-KR', {
    timeZone: 'Asia/Seoul', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(snapshot.tmKst));
  const danger = warnings.filter(section => section.grade === 3).length;
  const caution = warnings.length - danger;
  const counts = [danger && '위험 ' + danger + '개', caution && '주의 ' + caution + '개'].filter(Boolean);
  if (missing) counts.push('판정불가·일부 결측 ' + missing + '개');
  const label = counts.join(' · ') || (riskAvailable ? '주의·위험 구간 없음' : '직전 자료');
  riskStatus.textContent = '살얼음(FSM) · ' + label + ' · 기상청 ' + time + ' 기준' + (riskAvailable ? '' : ' · 수신 지연 · 직전 자료');
  if (!riskAvailable) riskAlert.hidden = true;
  if (!warnings.length) return;

  const names = new Map(branches.map(branch => [branch.id, branch.name]));
  const groups = new Map();
  for (const section of warnings) {
    if (!groups.has(section.branchId)) groups.set(section.branchId, []);
    groups.get(section.branchId).push(section);
  }
  for (const [branch, items] of groups) {
    const group = node('section', '');
    group.className = 'risk-group';
    group.append(node('h3', names.get(branch)));
    const list = node('ul', '');
    for (const section of items.sort((a, b) => b.grade - a.grade)) {
      const item = node('li', '');
      const button = node('button', '');
      button.type = 'button';
      const badge = node('span', riskNames[section.grade]);
      badge.className = 'risk-badge';
      badge.dataset.level = section.grade;
      button.append(badge, node('span', section.road + ' ' + section.name));
      button.addEventListener('click', () => {
        hudDetails.open = false;
        fit(L.latLngBounds(section.paths.slice(2, 4).flat(2)));
      });
      item.append(button);
      list.append(item);
    }
    group.append(list);
    riskList.append(group);
  }
}

function weatherEnabled() {
  return temperatureToggle.checked || humidityToggle.checked;
}

async function readObservations(force = false) {
  if (!force && stationAvailable && stationData && Date.now() - stationReceived < 45000) return stationData;
  stationRequest ??= (async () => {
    try {
      stationData = await fetchRwisAlertObservations(force);
      stationAvailable = true;
      stationReceived = Date.now();
      return stationData;
    } catch {
      stationAvailable = false;
      return null;
    }
  })().finally(() => {
    stationRequest = null;
    renderUpdateStatus();
  });
  return stationRequest;
}

const showTemperature = value => Number.isFinite(value) ? value.toFixed(1) + '°C' : '미수신';
const showHumidity = value => Number.isFinite(value) ? value.toFixed(0) + '%' : '미수신';

function stationLabelContent(label) {
  const text = node('span', label.name + ' · ');
  for (const [index, part] of label.values.entries()) {
    if (index) text.append(' · ');
    if (part.temperature === undefined) text.append(part.text);
    else {
      text.append(part.text + ' ');
      const value = node('span', showTemperature(part.temperature));
      value.className = 'rwis-temperature' + (part.temperature <= 2 ? ' is-freezing' : '');
      text.append(value);
    }
  }
  return text;
}

function showColdOverflow(entries) {
  const signature = entries.map(entry => entry.station.id + ':' + entry.full.text).join('|');
  if (signature === overflowSignature) return;
  overflowSignature = signature;
  coldOverflow.hidden = !entries.length;
  coldOverflowLink.hidden = !entries.length;
  coldOverflowLink.textContent = (entries.every(entry => entry.cold) ? '저온 관측소 ' : '관측소 ') + entries.length + '곳 더 보기';
  coldOverflowList.replaceChildren(...entries.map(entry => {
    const row = node('li', '');
    const button = node('button', '');
    button.type = 'button';
    button.append(stationLabelContent(entry.full));
    button.addEventListener('click', () => {
      hudDetails.open = false;
      map.setView([entry.station.lat, entry.station.lon], Math.max(13, map.getZoom()));
    });
    row.append(button);
    return row;
  }));
}
coldOverflowLink.addEventListener('click', () => {
  hudDetails.open = true;
  coldOverflow.scrollIntoView({ block: 'nearest' });
  coldOverflowList.querySelector('button')?.focus({ preventScroll: true });
});

function setStationLabels() {
  stationMarkers.clearLayers();
  stationLabels = [];
  stationsVisible = stationLayerVisible();
  if (!stationsVisible) {
    stationPopup?.remove();
    stationPopup = null;
    showColdOverflow([]);
    observationsStatus.textContent = weatherEnabled() ? '지사 범위로 확대하면 관측소가 표시됩니다.' : '';
    return;
  }
  const roads = scope.id === 'all' ? null : readSections(network, scope.branchIds, null);
  if (roads && detail) {
    for (const span of detail.spans) {
      if (span.line) roads.push({ road: span.road, paths: [[span.line]] });
    }
  }
  const stations = scopedObservations(stationData, roads);
  for (const station of stations) {
    const name = station.name || station.id;
    const temperatures = [
      { text: '노면', temperature: station.roadTemp },
      { text: '기온', temperature: station.airTemp },
    ].filter(part => Number.isFinite(part.temperature));
    const coldest = temperatures.reduce((lowest, part) =>
      !lowest || part.temperature < lowest.temperature ? part : lowest, null);
    const lowest = coldest?.temperature ?? Infinity;
    const cold = temperatureToggle.checked && lowest <= 4;
    const values = temperatureToggle.checked ? [...temperatures] : [];
    if (humidityToggle.checked && Number.isFinite(station.humidity)) values.push({ text: '습도 ' + showHumidity(station.humidity) });
    if (!values.length) continue;
    const label = parts => ({
      name, values: parts,
      text: name + ' · ' + parts.map(part => part.temperature === undefined ? part.text :
        part.text + ' ' + showTemperature(part.temperature)).join(' · '),
    });
    const popup = node('div', '');
    popup.append(
      node('strong', name), node('div', station.road),
      node('div', '노면 ' + showTemperature(station.roadTemp) + ' · 기온 ' + showTemperature(station.airTemp)),
      node('div', '습도 ' + showHumidity(station.humidity)),
      node('small', '기상청 RWIS · ' + station.observedAt.slice(11, 16) + ' KST'),
    );
    const marker = detailMarker([station.lat, station.lon], { title: name }, popup);
    const side = stationLabelSide(station);
    const compact = cold || side || visibleBranch ? label([cold ? coldest : values[0]]) : null;
    stationLabels.push({ station, full: label(values), compact, side, cold, lowest, marker });
  }
  stationLabels.sort((a, b) => Number(b.cold) - Number(a.cold) || Number(!!b.side) - Number(!!a.side) || a.lowest - b.lowest);
  observationsStatus.textContent = stationLabels.length
    ? '기상청 RWIS 관측소 ' + stationLabels.length + '곳'
    : '선택한 범위의 최신 관측값이 없습니다.';
}

async function refreshObservationLayer(force = false) {
  if (weatherEnabled()) {
    if (!stationData) observationsStatus.textContent = 'RWIS 관측값 수신 중…';
    await readObservations(force);
  }
  setStationLabels();
  drawMarks();
  renderUpdateStatus();
}

async function sendTestAlert() {
  const target = alertScopes.get(readRwisAlertSettings().scopeId);
  if (testingAlert || !target || !canReceiveRwisAlert(target.id)) return;
  testingAlert = true;
  updateBrowserStatus();
  testAlertStatus.textContent = '시험 알림을 준비하는 중입니다.';
  try {
    if (roadWebPushStatus().active && target.id === defaultAlertScope.id) {
      testAlertStatus.textContent = await testRoadWebPush();
      return;
    }
    const summary = await deliverRwisTestAlert(target, network, riskAvailable ? snapshot : null, readObservations);
    testAlertStatus.textContent = summary + ' · 기기 알림에서 [시험]를 확인해 주세요.';
  } catch {
    testAlertStatus.textContent = '시험 알림을 표시하지 못했습니다. 알림 대상과 브라우저 권한을 확인해 주세요.';
  } finally {
    testingAlert = false;
    updateBrowserStatus();
  }
}

function checkWatch() {
  const target = alertScopes.get(readRwisAlertSettings().scopeId);
  return notifyRwisWatch(target, network, riskAvailable ? snapshot : null, readObservations, (alert, title, body) => {
    if (target.id === scope?.id || alert < Number(hud.dataset.level || 0)) return;
    hud.dataset.level = alert;
    riskAlert.hidden = false;
    riskAlert.textContent = title + ' · ' + body;
  });
}

const kstClock = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const formatUpdate = timestamp => Number.isFinite(timestamp) ? kstClock.format(timestamp) + ' KST' : '—';

function renderUpdateStatus() {
  refreshTime.textContent = lastRefreshAt === null ? '--:--' : kstClock.format(lastRefreshAt);
  refreshButton.title = '새로고침 · ' + formatUpdate(lastRefreshAt);
  const riskOk = riskAvailable && freshRisk(snapshot) && scope && network &&
    readSections(network, scope.branchIds, snapshot.levels).every(section => section.complete && section.grade !== null);
  const latestObs = (stationData || []).reduce((latest, station) => Math.max(latest, Date.parse(station.observedAt) || 0), 0);
  const observationsOk = stationAvailable && latestObs > Date.now() - 10 * 60000;
  const overall = refreshing ? '수신 중' : lastRefreshAt === null ? '수신 대기'
    : riskOk && (!weatherEnabled() || observationsOk) ? '정상'
    : riskOk || observationsOk ? '일부 자료 지연' : '최신 자료 미수신';
  settingsRefreshTime.textContent = formatUpdate(lastRefreshAt) + ' · ' + overall;
  const state = (available, okay) => available === null ? '수신 대기' : okay ? '정상' : '지연·미수신';
  settingsRiskUpdate.textContent = (snapshot ? formatUpdate(Date.parse(snapshot.tmKst)) + ' 기준 · ' : '') +
    state(riskAvailable, riskOk);
  settingsObservationsUpdate.textContent = !weatherEnabled() ? '표시 꺼짐' :
    (latestObs ? formatUpdate(latestObs) + ' 기준 · ' : '') + state(stationAvailable, observationsOk);
}

async function refreshRisk(force = false) {
  if (refreshing || !scope) return;
  refreshing = true;
  refreshButton.disabled = true;
  refreshButton.setAttribute('aria-busy', 'true');
  if (force) refreshStatus.textContent = 'RWIS 정보 새로고침 중';
  renderUpdateStatus();
  const observations = weatherEnabled() ? refreshObservationLayer(force) : null;
  const next = await loadNationwideRisk(snapshot, force, () => {
    riskAvailable = false;
    refreshStatus.textContent = '전국 위험정보 수신 지연 · 다시 확인 중';
    renderUpdateStatus();
  });
  if (next) snapshot = next;
  riskAvailable = Boolean(next && !next.stale && !next.servedFromLastGood);
  refreshStatus.textContent = riskAvailable ? 'RWIS 정보 갱신 완료' : '최신 RWIS 위험정보를 받지 못했습니다.';
  showRisk();
  await observations;
  refreshing = false;
  lastRefreshAt = Date.now();
  refreshButton.disabled = false;
  refreshButton.setAttribute('aria-busy', 'false');
  renderUpdateStatus();
  await checkWatch();
}

watchRwisAlertSettings(() => {
  showRisk();
  syncBrowserPermission();
});
setInterval(() => refreshRisk(), 60000);
refreshButton.addEventListener('click', () => {
  if (scope) refreshRisk(true);
  else location.reload();
});
temperatureToggle.addEventListener('change', () => refreshObservationLayer());
humidityToggle.addEventListener('change', () => refreshObservationLayer());

async function showScope() {
  const [scopeId, selectedIds] = location.hash.slice(1).split('/');
  const requested = alertScopes.has(scopeId) || scopeId === 'all' ? scopeId : defaultAlertScope.id;
  const branch = branches.find(entry => entry.id === requested);
  const currentRequest = ++requestId;
  map.closePopup();
  visibleBranch = branch || null;
  scope = alertScopes.get(requested) || { id: 'all', name: '전국 전체', branchIds: branches.map(item => item.id) };
  let sectionBounds;
  if (selectedIds && requested === scopeId) {
    const ids = new Set(selectedIds.split(','));
    const sections = scope.branchIds.flatMap(id => network[id]?.sections || []);
    const points = sections.filter(([id]) => ids.has(id))
      .flatMap(([, , , links]) => links.flatMap(([, , paths]) => paths.flat()));
    sectionBounds = L.latLngBounds(points);
    history.replaceState(history.state, '', location.pathname + location.search + '#' + scopeId);
  }
  quickBranch.value = scope.id;
  document.querySelector('#display-scope-note').hidden = Boolean(branch);
  document.querySelector('#headquarters').textContent = branch?.headquarters || '';
  document.querySelector('#branch-name').textContent = scope.name;
  document.title = `도공살얼음지도 · ${scope.name}`;
  statusText.textContent = branch ? '관할 구간을 불러오는 중입니다.' : '관할 지사 ' + scope.branchIds.length + '곳';
  detail = null;
  updateBrowserStatus();
  spanList.replaceChildren();
  for (const control of [...controls, junctionToggle]) control.disabled = true;
  controls.slice(1).forEach(control => { document.getElementById(control.id + '-count').textContent = ''; });
  junctionLabels = [];
  for (const layer of [marks, junctionMarkers, junctionLeaders, facilities]) layer.clearLayers();
  drawScopeBase();
  setStationLabels();
  fitScope(sectionBounds);
  drawMarks();
  showRisk();
  if (!branch) return;
  try {
    const data = await load(branch.id);
    if (currentRequest !== requestId) return;
    detail = data;
    setStationLabels();
    drawBranch(data);
    fitScope(sectionBounds);
    for (const control of [...controls, junctionToggle]) control.disabled = false;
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
    const [index, geometry] = await Promise.all([load('index'), load('network')]);
    network = geometry;
    branches = index.branches;
    const all = node('option', '전국 전체');
    all.value = 'all';
    quickBranch.append(all);
    const groups = new Map();
    for (const branch of branches) {
      const id = 'hq-' + branch.headquartersId;
      if (!groups.has(id)) {
        const group = node('optgroup', '');
        group.label = branch.headquarters;
        const option = node('option', branch.headquarters + ' 전체');
        option.value = id;
        group.append(option);
        groups.set(id, group);
        alertScopes.set(id, { id, name: branch.headquarters, branchIds: [] });
        quickBranch.append(group);
      }
      alertScopes.get(id).branchIds.push(branch.id);
      alertScopes.set(branch.id, { id: branch.id, name: branch.name, branchIds: [branch.id] });
      const option = node('option', branch.name);
      option.value = branch.id;
      groups.get(id).append(option);
    }
    document.querySelector('#source').textContent += ' · ' + index.revision;
    alertScopeSelect.replaceChildren(...[...groups.values()].map(group => group.cloneNode(true)));
    for (const option of alertScopeSelect.options) {
      option.disabled = !eligibleAlertScope(alertScopes.get(option.value));
    }
    quickBranch.addEventListener('change', () => {
      if (!legend.hidden) setLegend(false);
      location.hash = quickBranch.value;
    });
    alertScopeSelect.disabled = quickBranch.disabled = false;
    window.addEventListener('hashchange', showScope);
    showScope();
    if (fromDashboard) openMapSettings(true);
    else if (settings.open) openMapSettings();
    else if (!location.hash.includes('/')) offerInstalledAlertSetup(() => openMapSettings(false, true));
    setTimeout(() => { if (!legend.hidden) setLegend(false); }, 5000);
    refreshRisk();
  } catch {
    refreshButton.disabled = false;
    refreshStatus.textContent = '지사 지도 자료를 불러오지 못했습니다.';
    statusText.textContent = '지사 지도 자료를 불러오지 못했습니다. 새로고침 후 다시 시도해 주세요.';
  }
}

fitButton.addEventListener('click', () => fit(lines.getBounds()));
controls[0].addEventListener('change', drawMarks);
controls.slice(1).forEach(control => control.addEventListener('change', drawFacilities));
junctionToggle.addEventListener('change', () => {
  drawJunctions();
  drawMarks();
});
function setLegend(open) {
  legend.hidden = !open;
  legendToggle.setAttribute('aria-expanded', String(open));
  drawMarks();
}
legendToggle.addEventListener('click', () => setLegend(legend.hidden));
map.on('dragstart boxzoomstart', () => { if (!legend.hidden) setLegend(false); });
map.getContainer().addEventListener('wheel', () => { if (!legend.hidden) setLegend(false); }, { passive: true });
map.getContainer().addEventListener('touchstart', event => {
  if (event.touches.length > 1 && !legend.hidden) setLegend(false);
}, { passive: true });
map.getContainer().querySelector('.leaflet-control-zoom')?.addEventListener('click', () => {
  if (!legend.hidden) setLegend(false);
});
map.on('moveend', drawMarks);
new ResizeObserver(() => map.invalidateSize()).observe(map.getContainer());
new ResizeObserver(drawMarks).observe(hud);
initialize();
