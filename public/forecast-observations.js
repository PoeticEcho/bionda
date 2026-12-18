import { API_BASE_STORAGE_KEY, apiUrl, getApiBase } from './config.js';
import { readPageCache, writePageCache } from './page-cache.js';

const AWS_CACHE_KEY = 'weather-watch:cache:rwis-aws:v2';
const REFRESH_MS = 5 * 60000;
const RETRY_MS = 60000;
const MAX_AGE_MS = 15 * 60000;
const DAY_MS = 86400000;
const KST_OFFSET_MS = 9 * 3600000;

const areas = [
  ['함양', '#2ea87e', ['hamyang', 'jigok', 'sudong']],
  ['거창', '#d98a36', ['namsang', 'geochang', 'namha']],
  ['가조', '#24b6be', ['gajo']],
  ['해인사', '#9c6ade', ['gaya', 'yaro']],
  ['고령', '#4c84e8', ['ssangnim', 'daegaya', 'gaejin']],
  ['동고령', '#e777a6', ['seongsan']],
  ['대구', '#c47b50', ['nongong', 'okpo']]
];
export const SHORT13_ROUTE_ORDER = areas.flatMap(([, , ids]) => ids);
const areaByRegion = new Map(areas.flatMap(([label, color, ids]) => ids.map(id => [id, { label, color }])));

export function forecastArea(region) {
  return areaByRegion.get(region.id) || { label: region.group || region.county, color: '#38dbf8' };
}

function freshnessDeadline(obs) {
  const time = Date.parse(obs?.obsTimeKst);
  const nextMidnight = (Math.floor((time + KST_OFFSET_MS) / DAY_MS) + 1) * DAY_MS - KST_OFFSET_MS;
  return Math.min(time + MAX_AGE_MS, nextMidnight);
}

export function freshAwsObservation(obs, now = Date.now()) {
  return Date.parse(obs?.obsTimeKst) <= now && now < freshnessDeadline(obs) ? obs : null;
}

export function formatAwsSource(obs) {
  return obs ? `AWS ${obs.obsStnName} · ${obs.obsTimeKst.slice(11, 16)} KST` : '';
}

const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[c]);

export function renderForecastAwsRain(obs, { rainClass = '' } = {}) {
  const rain = obs?.obsDayRainMm;
  if (!Number.isFinite(rain) || rain < 0.1) return '';
  const source = escapeHtml(formatAwsSource(obs));
  return `<span class="forecast-aws-rain ${rainClass}" title="일누적 강수량 · ${source}" aria-label="일누적 강수량 ${rain.toFixed(1)} mm">💧${rain.toFixed(1)}mm</span>`;
}

export function renderForecastObservation(region, obs, { tempClass = '', rainClass = '', includeRain = true } = {}) {
  const area = forecastArea(region);
  const hasTemp = Number.isFinite(obs?.obsTemp);
  const source = escapeHtml(formatAwsSource(obs));
  const temperature = hasTemp ? `${obs.obsTemp.toFixed(1)}°` : '—';
  const rainHtml = includeRain ? renderForecastAwsRain(obs, { rainClass }) : '';
  return `<span>${escapeHtml(area.label)}</span><span class="forecast-aws-temp ${tempClass}" title="${hasTemp ? source : '기상청 AWS 최신 기온 관측값 없음'}">현재 ${temperature}</span>${rainHtml}`;
}

const cacheScope = () => getApiBase() || '__same_origin__';
let memory = null;
let inFlight = null;

function readSnapshot(scope, now) {
  const hit = readPageCache(AWS_CACHE_KEY, { expectedScope: scope, maxStaleMs: MAX_AGE_MS, nowMs: now });
  // 이전 RWIS 캐시에는 관측 목록만 저장되어 있다.
  const stored = Array.isArray(hit?.entry.data)
    ? { regions: hit.entry.data, refreshAfter: hit.entry.savedAt + REFRESH_MS }
    : hit?.entry.data;
  if (memory?.scope === scope && memory.checkedAt > (hit?.entry.savedAt ?? 0)) return memory.snapshot;
  return Array.isArray(stored?.regions) ? stored : { regions: [], refreshAfter: 0 };
}

function mergeFreshRegions(previous, incoming, now) {
  const regions = new Map();
  for (const row of [...previous, ...incoming]) {
    if (!row?.id || !freshAwsObservation(row, now)) continue;
    const current = regions.get(row.id);
    if (!current || Date.parse(row.obsTimeKst) >= Date.parse(current.obsTimeKst)) regions.set(row.id, row);
  }
  return regions;
}

async function fetchIfDue(scope) {
  if (scope !== cacheScope()) return;
  const now = Date.now();
  const current = readSnapshot(scope, now);
  if (current.refreshAfter > now) return;
  let incoming = [];
  let nextCheckMs = RETRY_MS;
  try {
    const response = await fetch(apiUrl('/api/short-term-12?view=aws'), {
      cache: 'no-store', signal: AbortSignal.timeout(15000)
    });
    if (response.ok) {
      const payload = await response.json();
      if (payload?.ok && payload.kind === 'aws-observations' && Array.isArray(payload.regions)) {
        incoming = [...payload.regions];
        // The older AWS endpoint already includes these exact station observations.
        for (const [id, station] of [['gaejin', '812'], ['nongong', '991']]) {
          if (incoming.some(row => row.id === id)) continue;
          const obs = incoming.find(row => String(row.obsStnId) === station);
          if (obs) incoming.push({ ...obs, id });
        }
        if (!payload.servedFromLastGood && incoming.some(row => freshAwsObservation(row))) nextCheckMs = REFRESH_MS;
      }
    }
  } catch {}
  if (scope !== cacheScope()) return;
  const checkedAt = Date.now();
  const previous = readSnapshot(scope, checkedAt);
  const regions = mergeFreshRegions(previous.regions, incoming, checkedAt);
  const snapshot = { regions: [...regions.values()], refreshAfter: checkedAt + nextCheckMs };
  memory = { scope, checkedAt, snapshot };
  writePageCache(AWS_CACHE_KEY, { scope, data: snapshot, nowMs: checkedAt });
}

export function refreshAwsObservations() {
  const scope = cacheScope();
  if (inFlight?.scope === scope) return inFlight.promise;
  const now = Date.now();
  if (readSnapshot(scope, now).refreshAfter > now) return Promise.resolve();
  const run = () => fetchIfDue(scope);
  // 대기하던 다른 탭도 잠금을 얻은 뒤 캐시를 재확인한다.
  const promise = (globalThis.navigator?.locks
    ? navigator.locks.request(`${AWS_CACHE_KEY}|${scope}`, run)
    : run()).finally(() => {
    if (inFlight?.promise === promise) inFlight = null;
  });
  inFlight = { scope, promise };
  return promise;
}

export function watchAwsObservations(onChange) {
  let signature = '[]';
  let expiryTimer;
  const sync = () => {
    const now = Date.now();
    const { regions } = readSnapshot(cacheScope(), now);
    const fresh = mergeFreshRegions([], regions, now);
    const next = JSON.stringify([...fresh.values()]);
    clearTimeout(expiryTimer);
    if (fresh.size) {
      const expiry = Math.min(...Array.from(fresh.values(), freshnessDeadline));
      expiryTimer = setTimeout(sync, expiry - now);
    }
    if (next !== signature) {
      signature = next;
      onChange(fresh);
    }
  };
  const refresh = () => {
    sync();
    if (!document.hidden) refreshAwsObservations().then(sync, sync);
  };
  window.addEventListener('storage', event => {
    if (event.key === API_BASE_STORAGE_KEY || event.key === null) refresh();
    else if (event.key === AWS_CACHE_KEY) sync();
  });
  window.addEventListener('pageshow', refresh);
  document.addEventListener('visibilitychange', refresh);
  setInterval(refresh, RETRY_MS);
  refresh();
  return refresh;
}
