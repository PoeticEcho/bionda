import {
  freshRisk, readSections, riskChanges, riskNames, scopedObservations,
  strongestWarning, temperatureSummary,
} from './rwis-map-risk.js?v=notification-sections';
import { RWIS_SECTIONS, WEB_ALERT_CATEGORIES } from './rwis-scope.js';

export const defaultAlertScope = { id: 'goryeong', name: '고령지사', branchIds: ['goryeong'] };
const pushSetupKey = 'bionda:push:setup-started';
const defaultCategories = ['ice', 'warning'];
const categoryIds = WEB_ALERT_CATEGORIES.map(category => category.id);
const settingsKey = 'bionda.rwis.alert-settings';
const previousScopeKey = 'bionda.rwis-map.watch';
const previousEnabledKey = 'bionda.rwis-map.alert-enabled';
const episodeKey = 'bionda.rwis-map.risk';
const kstClock = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
let notificationReady;
let branchCatalog;
let roadNetwork;

export function loadRwisAlertBranches() {
  branchCatalog ??= fetch('./rwis-map-data/index.json?v=nationwide', { signal: AbortSignal.timeout(8000) })
    .then(response => {
      if (!response.ok) throw new Error('지사 목록을 불러오지 못했습니다.');
      return response.json();
    })
    .then(data => data.branches)
    .catch(error => { branchCatalog = null; throw error; });
  return branchCatalog;
}

export function rwisAlertScope(id, branches) {
  if (id === defaultAlertScope.id) return defaultAlertScope;
  if (id.startsWith('hq-')) {
    const members = branches.filter(branch => 'hq-' + branch.headquartersId === id && branch.rwis_km > 0);
    if (members.length) return { id, name: members[0].headquarters, branchIds: members.map(branch => branch.id) };
  }
  const branch = branches.find(branch => branch.id === id && branch.rwis_km > 0);
  return branch ? { id, name: branch.name, branchIds: [id] } : null;
}

function loadAlertNetwork() {
  roadNetwork ??= fetch('./rwis-map-data/network.json?v=nationwide', { signal: AbortSignal.timeout(8000) })
    .then(response => {
      if (!response.ok) throw new Error('노선 데이터를 불러오지 못했습니다.');
      return response.json();
    }).catch(error => { roadNetwork = null; throw error; });
  return roadNetwork;
}

async function loadAlertSnapshot() {
  const response = await fetch('./api/rwis/nationwide', { signal: AbortSignal.timeout(16000) });
  if (!response.ok) throw new Error('살얼음 데이터를 불러오지 못했습니다.');
  return response.json();
}

export async function testRwisAlertScope(scope) {
  const [network, snapshot] = readRwisAlertSettings().categories.includes('ice')
    ? await Promise.all([loadAlertNetwork().catch(() => ({})), loadAlertSnapshot().catch(() => null)])
    : [{}, null];
  return deliverRwisTestAlert(scope, network, snapshot, () => fetchRwisAlertObservations().catch(() => null));
}

export function startRwisIceWatch() {
  let checking = false;
  async function refresh() {
    const saved = readRwisAlertSettings();
    if (checking || document.hidden || !canReceiveRwisAlert(saved.scopeId, 'ice')) return;
    checking = true;
    try {
      const [branches, network, snapshot] = await Promise.all([
        saved.scopeId === defaultAlertScope.id ? [] : loadRwisAlertBranches(), loadAlertNetwork(), loadAlertSnapshot(),
      ]);
      const scope = rwisAlertScope(saved.scopeId, branches);
      if (!document.hidden) await notifyRwisWatch(scope, network, snapshot, () => fetchRwisAlertObservations().catch(() => null));
    } catch { /* Try again on the next refresh. */ }
    finally { checking = false; }
  }
  watchRwisAlertSettings(refresh);
  document.addEventListener('visibilitychange', refresh);
  setInterval(refresh, 60000);
  void refresh();
}

function readStored(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}

export function browserAlertPermission() {
  if (window.isSecureContext === false || !('Notification' in window) || !('serviceWorker' in navigator)) return 'unsupported';
  if (Notification.permission === 'default' && typeof Notification.requestPermission !== 'function') return 'unsupported';
  return Notification.permission;
}

export function readRwisAlertSettings() {
  const saved = readStored(settingsKey);
  const previous = readStored(previousScopeKey);
  if (typeof saved?.scopeId === 'string' && typeof saved.enabled === 'boolean') {
    return {
      ...saved,
      categories: normalizeCategories(saved.categories),
      duration: saved.duration === undefined && saved.enabled ? 8 : normalizeDuration(saved.duration),
      configured: saved.configured !== false,
    };
  }
  const scopeId = typeof previous === 'string' && previous ? previous : defaultAlertScope.id;
  const enabled = readStored(previousEnabledKey);
  return {
    scopeId,
    scopeName: scopeId === defaultAlertScope.id ? defaultAlertScope.name : '',
    enabled: Boolean(previous) && (typeof enabled === 'boolean' ? enabled : browserAlertPermission() === 'granted'),
    categories: [...defaultCategories],
    duration: previous ? 8 : null,
    configured: Boolean(previous),
  };
}

function normalizeCategories(categories) {
  return Array.isArray(categories) ? categoryIds.filter(category => categories.includes(category)) : [...defaultCategories];
}

function normalizeDuration(duration) {
  return [8, 12, 24, 72, null].includes(duration) ? duration : null;
}

function writeRwisAlertSettings(settings) {
  try {
    localStorage.setItem(settingsKey, JSON.stringify(settings));
  } catch {
    throw new Error('이 브라우저에 알림 설정을 저장하지 못했습니다.');
  }
  window.dispatchEvent(new Event(settingsKey));
}

export function saveRwisAlertSettings(scope, enabled, currentName, options = {}) {
  const current = readRwisAlertSettings();
  if (current.scopeId !== scope.id && !window.confirm(
    '현재 알림 대상 ' + (currentName || current.scopeName || '저장된 지사·본부') +
    '\n' + scope.name + '(으)로 변경할까요?'
  )) return false;
  const previous = readStored(settingsKey);
  const categories = options.categories ?? previous?.categories;
  const duration = options.duration === undefined ? current.duration : options.duration;
  if (enabled && normalizeCategories(categories).length === 0) {
    throw new Error('받을 알림을 한 가지 이상 선택해 주세요.');
  }
  if (enabled && scope.id !== defaultAlertScope.id && !normalizeCategories(categories).includes('ice')) {
    throw new Error('이 관할에서는 도로살얼음 알림을 선택해 주세요. 재난 특보는 고령지사에서 제공됩니다.');
  }
  if (scope.id === defaultAlertScope.id && enabled && 'PushManager' in window) {
    localStorage.setItem(pushSetupKey, String(Date.now()));
  }
  writeRwisAlertSettings({
    scopeId: scope.id, scopeName: scope.name, enabled,
    categories: categories === undefined ? undefined : normalizeCategories(categories),
    duration: normalizeDuration(duration),
  });
  return true;
}

export function adoptWebPushAlertSettings(preferences) {
  const previous = readStored(settingsKey);
  if (Array.isArray(previous?.categories) || !preferences?.stored) return;
  const settings = readRwisAlertSettings();
  writeRwisAlertSettings({
    ...settings, configured: true,
    enabled: settings.configured ? settings.enabled : preferences.enabled,
    categories: normalizeCategories(preferences.categories),
    duration: settings.configured && previous?.duration !== undefined ? settings.duration : normalizeDuration(preferences.duration),
  });
}

export function clearRwisAlertSettings() {
  writeRwisAlertSettings({
    scopeId: defaultAlertScope.id, scopeName: defaultAlertScope.name, enabled: false,
    categories: [...defaultCategories], duration: null, configured: false,
  });
}

export function hasRwisAlertPreference() {
  return readStored(settingsKey) !== null || Boolean(readStored(previousScopeKey));
}

export function watchRwisAlertSettings(update) {
  window.addEventListener(settingsKey, update);
  window.addEventListener('storage', event => {
    if ([null, settingsKey, previousScopeKey, previousEnabledKey].includes(event.key)) update();
  });
}

export function canReceiveRwisAlert(scopeId, category) {
  const saved = readRwisAlertSettings();
  const available = saved.categories.filter(id => id === 'ice' || scopeId === defaultAlertScope.id);
  return saved.scopeId === scopeId && saved.enabled && browserAlertPermission() === 'granted' &&
    (category ? available.includes(category) : available.length > 0);
}

export function finishBackgroundSetup() {
  localStorage.removeItem(pushSetupKey);
}

function backgroundSetupPending(scope) {
  const started = Number(localStorage.getItem(pushSetupKey));
  return scope.id === defaultAlertScope.id && started > 0 && Date.now() - started < 60000;
}

function activeBackgroundPush() {
  const active = readStored('bionda:push:active:v1');
  const now = Date.now();
  return active?.enabled && active.verifiedUntil > now && (!active.endsAt || active.endsAt > now) ? active : null;
}

export async function requestRwisAlertPermission() {
  if (browserAlertPermission() === 'default') {
    try { return await Notification.requestPermission(); }
    catch { return browserAlertPermission(); }
  }
  return browserAlertPermission();
}

export async function fetchRwisAlertObservations(force = false) {
  const response = await fetch('./api/rwis/observations', {
    cache: force ? 'no-cache' : 'default', signal: AbortSignal.timeout(5500),
  });
  if (!response.ok) throw new Error('RWIS 관측 응답');
  const data = await response.json();
  if (!data.ok || !Array.isArray(data.stations)) throw new Error('RWIS 관측 형식');
  return data.stations;
}

async function localWarning(stations) {
  const places = [...new Set(stations.filter(station => station.area)
    .map(station => station.area.replace(/[;|]/g, '') + '|' + station.lat.toFixed(4) + ',' + station.lon.toFixed(4)))].slice(0, 10);
  if (!places.length) return '';
  try {
    const response = await fetch('./api/warnings?' + new URLSearchParams({ places: places.join(';') }), {
      signal: AbortSignal.timeout(4200),
    });
    if (!response.ok) return '';
    const data = await response.json();
    if (!data.warningsConfirmed || data.stale) return '';
    const match = strongestWarning(Object.values(data.items || {}).flatMap(place => place.warnings || []));
    if (!match) return '';
    const { warning, names } = match;
    const region = names.length ? ' (' + names[0] + (names.length > 1 ? ' 외 ' + (names.length - 1) + '곳' : '') + ')' : '';
    const icon = { 대설: '🌨', 호우: '🌧', 한파: '🥶' }[warning.kind] || '⚠️';
    return icon + ' ' + warning.title + (warning.level === '예비특보' ? ' 발표' : ' 발효 중') + region;
  } catch {
    return '';
  }
}

async function currentPrecipitation(stations, sections) {
  const reference = stations.reduce((coldest, station) => {
    const value = Math.min(station.roadTemp ?? Infinity, station.airTemp ?? Infinity);
    const current = Math.min(coldest?.roadTemp ?? Infinity, coldest?.airTemp ?? Infinity);
    return !coldest || value < current ? station : coldest;
  }, null);
  const first = sections[0];
  const line = first.paths[first.grade][0];
  const point = reference ? [reference.lat, reference.lon] : line?.[Math.floor(line.length / 2)];
  if (!point) return '';
  try {
    const response = await fetch('./api/observation?' + new URLSearchParams({
      view: 'precipitation', lat: point[0].toFixed(3), lon: point[1].toFixed(3),
    }), { signal: AbortSignal.timeout(4200) });
    if (!response.ok) return '';
    const data = await response.json();
    const age = Date.now() - Date.parse(data?.time);
    return age >= 0 && age <= 90 * 60000 && data.description ? data.description : '';
  } catch {
    return '';
  }
}

function notificationLocations(sections) {
  const first = sections[0];
  return { sectionIds: [first.id], text: first.road + ' ' + first.name.replaceAll('-', '–') +
    (sections.length > 1 ? ' 외 ' + (sections.length - 1) + '구간' : '') };
}

function formatTemperatures({ count, roadMin, airMin }) {
  if (!count) return '인근 관측값 없음';
  const format = value => value === null ? '미수신' : value.toFixed(1).replace('-', '−') + '°C';
  return '관측 최저 노면 ' + format(roadMin) + ' · 기온 ' + format(airMin);
}

async function describeRiskNotification(observed, level, readObservations, test = false) {
  const sections = observed.filter(section => section.grade === level);
  const location = notificationLocations(sections);
  const observations = await readObservations();
  const stations = scopedObservations(observations, sections);
  const [warning, precipitation] = await Promise.all([
    !test && readRwisAlertSettings().categories.includes('warning') ? localWarning(stations) : '', test ? '' : currentPrecipitation(stations, sections),
  ]);
  const temperatures = formatTemperatures(temperatureSummary(sections, observations));
  const weather = (readRwisAlertSettings().categories.includes('warning') ? warning : '') ||
    '🌡️ ' + temperatures + (precipitation ? ' (' + precipitation + ')' : '');
  return { count: sections.length, sectionIds: location.sectionIds, lines: ['🛣️ ' + location.text, weather] };
}

function showScopeNotification(registration, scope, title, body, test = false, sectionIds = []) {
  return registration.showNotification(title, {
    body, icon: './apple-touch-icon.png', tag: (test ? 'rwis-map-test-' : 'rwis-map-') + scope.id, renotify: true,
    data: { path: './rwis-map#' + scope.id + (sectionIds.length ? '/' + sectionIds.join(',') : '') },
  });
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

export async function deliverRwisTestAlert(scope, network, snapshot, readObservations) {
  if (!readRwisAlertSettings().categories.includes('ice')) {
    const registration = await getNotificationRegistration();
    if (!canReceiveRwisAlert(scope.id, 'warning')) throw new Error('알림 설정이 변경됐습니다.');
    await showScopeNotification(registration, scope, '🔔 [시험] ' + scope.name + ' 재난 특보 알림',
      '📢 재난 특보 알림 수신을 확인하는 시험 메시지입니다.', true);
    return '재난 특보 수신 시험';
  }
  const sample = freshRisk(snapshot) ? snapshot : null;
  const observed = sample ? readSections(network, scope.branchIds, sample.levels) : [];
  const level = Math.max(-1, ...observed.map(section => section.grade ?? -1));
  const report = level >= 2 ? await describeRiskNotification(observed, level, readObservations, true) : null;
  const registration = await getNotificationRegistration();
  if (!canReceiveRwisAlert(scope.id, 'ice')) throw new Error('설정이 바뀌었습니다. 알림 대상과 브라우저 권한을 확인해 주세요.');
  const current = freshRisk(sample);
  const risk = current && report;
  const complete = level >= 0 && observed.every(section => section.complete && section.grade !== null);
  const summary = risk ? '현재 살얼음 ' + riskNames[level] + ' · ' + risk.count + '구간'
    : current && complete ? '현재 주의·위험 구간이 없습니다.' : '자료 지연·미수신으로 현재 위험 여부를 확인할 수 없습니다.';
  const title = '🔔 [시험] ' + scope.name + ' ' + (risk ? summary : '알림이 도착했습니다');
  const settings = readRwisAlertSettings();
  const lines = risk ? [...risk.lines] : [current && complete
    ? '현재 관할 ' + observed.length + '구간 모두 확인 · 살얼음 주의·위험 없음' : '📋 ' + summary,
    '수신 설정 · 도로살얼음 켜짐 · 기상특보 ' + (settings.categories.includes('warning') ? '켜짐' : '꺼짐')];
  if (risk || (current && complete)) {
    const target = risk ? '해당 구간을' : '관할 지도를';
    lines.push('⏰ ' + kstClock.format(Date.parse(sample.tmKst)) + ' 기준 상황입니다. 알림을 누르면 ' + target + ' 엽니다.');
  } else {
    lines.push('🗺️ 알림을 누르면 관할 지도를 엽니다.');
  }
  await showScopeNotification(registration, scope, title, lines.join('\n'), true, risk ? risk.sectionIds : []);
  return summary;
}

export async function notifyRwisWatch(scope, network, snapshot, readObservations, onAlert) {
  if (!scope || backgroundSetupPending(scope) || !canReceiveRwisAlert(scope.id, 'ice') || !freshRisk(snapshot)) return;
  const key = episodeKey + ':' + scope.id;
  const previousEpisode = () => {
    const saved = readStored(key) || readStored(episodeKey);
    return (saved?.scopeId || saved?.branch) === scope.id ? saved : null;
  };

  async function notify() {
    if (!canReceiveRwisAlert(scope.id, 'ice') || !freshRisk(snapshot)) return;
    const time = Date.parse(snapshot.tmKst);
    const previous = previousEpisode();
    if (previous?.time >= time) return;
    const observed = readSections(network, scope.branchIds, snapshot.levels);
    if (!observed.some(section => section.grade !== null)) return;
    const { grades, peak, alert } = riskChanges(previous, observed);
    const nextEpisode = { scopeId: scope.id, grades, peak, time };
    try {
      if (!alert) {
        localStorage.setItem(key, JSON.stringify(nextEpisode));
        return;
      }
      const { lines, count, sectionIds } = await describeRiskNotification(observed, alert, readObservations);
      const title = (alert === 3 ? '🚨 ' : '⚠️ ') + scope.name + ' 도로살얼음 ' + riskNames[alert] +
        (alert === 3 && previous?.peak === 2 ? ' 격상' : '') + ' · ' + count + '구간';
      const action = alert === 3 ? '❗ 위험 구간에 즉시 살포작업을 수행하세요.' : '✔️ 주의 구간의 위치·온도·노면 상태를 확인하세요.';
      const body = [...lines, action].join('\n');
      if (!canReceiveRwisAlert(scope.id, 'ice') || !freshRisk(snapshot)) return;
      onAlert?.(alert, title, body);
      const registration = await getNotificationRegistration();
      if (!canReceiveRwisAlert(scope.id, 'ice') || !freshRisk(snapshot) || previousEpisode()?.time >= time) return;
      const push = scope.id === defaultAlertScope.id ? activeBackgroundPush() : null;
      const pushCovers = push?.categories?.includes('ice') && push.levels?.includes(alert) &&
        RWIS_SECTIONS.every(section => push.scopes?.includes(section.suffix));
      if (backgroundSetupPending(scope)) return;
      if (!pushCovers) await showScopeNotification(registration, scope, title, body, false, sectionIds);
      localStorage.setItem(key, JSON.stringify(nextEpisode));
    } catch {}
  }
  if (navigator.locks) await navigator.locks.request(key, notify);
  else await notify();
}
