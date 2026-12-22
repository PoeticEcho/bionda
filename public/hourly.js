import * as forecastFreshnessModule from './forecast-freshness.js';
import { renderForecastBriefing } from './share.js';
import { openPngShare } from './share-dialog.js';
import { apiUrl, getApiBase, setApiBase, DEFAULT_API_BASE } from './config.js';
import { completeForecastRows, missingForecastIds } from './hourly-point.js';
import { getKmaIconInfo, renderKmaIconSvg, renderWindArrowSvg } from './kma-icons.js';
import {
  readPageCache,
  writePageCache,
  clearPageCache,
  evaluateCachePolicy,
  currentKstHourKey as cacheHourKey,
  registerManualRefreshClick,
  DEFAULT_FRESH_MS,
  DEFAULT_DWELL_MS,
  HOURLY_REFRESH_MS
} from './page-cache.js';
import { mountNetHealthMonitor, reportApiSuccess, reportApiFailure } from './net-health.js';
import { mountTvGuard } from './tv-guard.js';
import {
  SHORT13_ROUTE_ORDER, forecastArea, freshAwsObservation, renderForecastAwsRain, renderForecastObservation, watchAwsObservations
} from './forecast-observations.js';

const { getForecastFreshness, isOlderForecastEdition, canPromoteForecastSnapshot } =
  forecastFreshnessModule.default || globalThis.biondaForecastFreshness;

const SETTINGS_KEY = 'weather-watch:settings:v2';
const HOURLY_CACHE_KEY = 'weather-watch:cache:hourly:v4';
export const HOURLY_LAST_GOOD_MAX_MS = 12 * 3600 * 1000; // 12시간: 직전 성공 스냅샷 0ms 즉시 표출 후 백그라운드 최신화
const hourlyCacheScope = () => getApiBase() || '__same_origin__';
const forecastRouteRank = new Map(SHORT13_ROUTE_ORDER.map((id, index) => [id, index + 1]));
const CORRIDOR_WATCH_POINTS = [
  { name: '대구 달성군남부', lat: 35.697, lon: 128.447 },
  { name: '함양중부', lat: 35.566, lon: 127.774 },
  { name: '거창군남부', lat: 35.644, lon: 127.910 },
  { name: '합천군서북부', lat: 35.706, lon: 128.168 },
  { name: '고령군', lat: 35.728, lon: 128.263 },
  { name: '남원', lat: 35.416, lon: 127.390 },
  { name: '함양', lat: 35.520, lon: 127.725 },
  { name: '거창', lat: 35.687, lon: 127.910 }
];

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[m]);

let state = {
  range: '24',     // '6' | '12' | '24' (기본 24시간 비교) | 'tomorrow'
  mode: 'all',     // 'all' | 'pop' | 'temp' | 'pcp' | 'wind'
  sort: 'route',   // 'group' (고령·합천·거창·함양·달성) | 'route' (서->동)
  payload: null,
  awsByRegion: new Map(),
  fromSnapshot: false,
  fromCache: false,
  fromLastGood: false,
  isRevalidating: false,
  cacheSavedAt: 0,
  lastLoadedAt: 0,
  selectedRegionId: null
};
let refreshHourlyAws;

// Dark / Light Theme synced with 상황판 index.html
function loadDarkMode() {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY));
    if (raw && typeof raw.darkMode === 'boolean') return raw.darkMode;
    return true; // 3개 상황판 공통 다크 상황실 기본 테마
  } catch {
    return true;
  }
}

function applyDarkMode(on, persist = false) {
  document.body.classList.toggle('dark-mode', !!on);
  const lbl = $('themeToggleLabel');
  if (lbl) lbl.textContent = on ? '주간모드' : '야간모드';
  if (persist) {
    try {
      const prev = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {};
      prev.darkMode = !!on;
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(prev));
    } catch {}
  }
}

function formatHm(isoStr) {
  if (!isoStr) return '';
  return String(isoStr).slice(11, 16);
}

export function formatMdHm(input) {
  if (input == null || input === '') return '';
  if (typeof input === 'number' && Number.isFinite(input)) {
    const k = new Date(input + 9 * 3600000);
    const pad2 = n => String(n).padStart(2, '0');
    return `${pad2(k.getUTCMonth() + 1)}-${pad2(k.getUTCDate())} ${pad2(k.getUTCHours())}:${pad2(k.getUTCMinutes())}`;
  }
  const s = String(input);
  if (s.endsWith('+09:00')) return `${s.slice(5, 10)} ${s.slice(11, 16)}`;
  const d = /^\d+$/.test(s) ? new Date(Number(s)) : new Date(s);
  if (Number.isNaN(d.getTime())) return `${s.slice(5, 10)} ${s.slice(11, 16)}`;
  const k = new Date(d.getTime() + 9 * 3600000);
  const pad2 = n => String(n).padStart(2, '0');
  return `${pad2(k.getUTCMonth() + 1)}-${pad2(k.getUTCDate())} ${pad2(k.getUTCHours())}:${pad2(k.getUTCMinutes())}`;
}

export function alignHourlyMatrix(regions = [], range = '12') {
  const colMap = new Map();
  for (const r of regions) {
    for (const h of r?.hours || []) {
      const k = String(h?.time || '').slice(0, 13);
      if (k && !colMap.has(k)) colMap.set(k, h);
    }
  }
  let allCols = [...colMap.values()].sort((a, b) => String(a.time).localeCompare(String(b.time)));
  if (range !== 'tomorrow') {
    const n = Number(range) || 12;
    const start = Date.parse(regions.find(r => r.windowStart)?.windowStart);
    allCols = Number.isFinite(start)
      ? allCols.filter(h => Date.parse(h.time) < start + n * 3600000)
      : allCols.slice(0, n);
  }
  const headerHours = allCols;

  const rows = regions.map(r => {
    const rMap = new Map();
    for (const h of r?.hours || []) {
      const k = String(h?.time || '').slice(0, 13);
      if (k) rMap.set(k, h);
    }
    const cells = headerHours.map(col => rMap.get(String(col.time).slice(0, 13)) || null);
    const validHours = cells.filter(Boolean);
    return {
      region: r,
      cells,
      hours: validHours,
      validCount: validHours.length,
      missingCount: Math.max(0, headerHours.length - validHours.length),
      sum: summarizeRegionSlice(validHours)
    };
  });

  return { headerHours, rows };
}

function getWindowHours(region) {
  const hrs = Array.isArray(region?.hours) ? region.hours : [];
  if (state.range === 'tomorrow') return hrs;
  const n = Number(state.range) || 12;
  return region.windowStart ? hrs.filter(h => h.offset < n) : hrs.slice(0, n);
}

function summarizeRegionSlice(hours) {
  let wetHours = 0, firstWetTime = null;
  let freezingHours = 0, firstFreezingTime = null;
  let overlapHours = 0, firstOverlapTime = null;
  let minTemp = null, maxTemp = null, maxPop = 0, totalRainMm = 0, maxSnowCm = 0, maxWind = 0;

  for (const h of hours) {
    const t = h.temp != null && Number.isFinite(Number(h.temp)) ? Number(h.temp) : null;
    const pop = h.pop != null && Number.isFinite(Number(h.pop)) ? Number(h.pop) : 0;
    const isWet = !!h.wet;
    const isSubzero = t !== null && t < 0;

    if (isWet) {
      wetHours++;
      if (!firstWetTime) firstWetTime = h.time;
    }
    if (isSubzero) {
      freezingHours++;
      if (!firstFreezingTime) firstFreezingTime = h.time;
    }
    if (isWet && isSubzero) {
      overlapHours++;
      if (!firstOverlapTime) firstOverlapTime = h.time;
    }
    if (t !== null) {
      minTemp = minTemp === null ? t : Math.min(minTemp, t);
      maxTemp = maxTemp === null ? t : Math.max(maxTemp, t);
    }
    if (pop > maxPop) maxPop = pop;
    if (Number.isFinite(h.rainMm)) totalRainMm += h.rainMm;
    if (Number.isFinite(h.snowCm) && h.snowCm > maxSnowCm) maxSnowCm = h.snowCm;
    if (Number.isFinite(h.wind) && h.wind > maxWind) maxWind = h.wind;
  }

  return {
    wetHours,
    firstWetTime,
    freezingHours,
    firstFreezingTime,
    overlapHours,
    firstOverlapTime,
    minTemp,
    maxTemp,
    maxPop,
    totalRainMm: Math.round(totalRainMm * 10) / 10,
    maxSnowCm: Math.round(maxSnowCm * 10) / 10,
    maxWind: Math.round(maxWind * 10) / 10
  };
}

function orderedRegions() {
  const list = [...(state.payload?.regions || [])];
  if (state.sort === 'route') {
    const rank = region => forecastRouteRank.get(region.id) ?? region.routeOrder ?? 99;
    list.sort((a, b) => rank(a) - rank(b));
  }
  return list;
}

const KMA_SHORT_TERM_BASE_URL = 'https://www.weather.go.kr/w/forecast/overall/short-term.do';
const ADMIN_FULL_NAME_MAP = {
  경남: '경상남도',
  경북: '경상북도',
  대구: '대구광역시'
};
// 기상청 날씨누리(weather.go.kr/w/rest/zone/dong.do) 공식 10자리 행정동 코드 매핑 (구 스냅샷·로컬캐시 호환)
export const KMA_DONG_META_BY_ID = {
  hamyang:  { dongCode: '4887025000', fullAdmin: '경상남도', county: '함양군', name: '함양읍', lat: 35.51662, lon: 127.7288 },
  jigok:    { dongCode: '4887035000', fullAdmin: '경상남도', county: '함양군', name: '지곡면', lat: 35.56317, lon: 127.77639 },
  sudong:   { dongCode: '4887034000', fullAdmin: '경상남도', county: '함양군', name: '수동면', lat: 35.519135, lon: 127.78991 },
  geochang: { dongCode: '4888025000', fullAdmin: '경상남도', county: '거창군', name: '거창읍', lat: 35.684944, lon: 127.90602 },
  namsang:  { dongCode: '4888037000', fullAdmin: '경상남도', county: '거창군', name: '남상면', lat: 35.640167, lon: 127.912186 },
  namha:    { dongCode: '4888038000', fullAdmin: '경상남도', county: '거창군', name: '남하면', lat: 35.664684, lon: 127.945786 },
  gajo:     { dongCode: '4888040000', fullAdmin: '경상남도', county: '거창군', name: '가조면', lat: 35.70797, lon: 128.0169 },
  gaya:     { dongCode: '4889033000', fullAdmin: '경상남도', county: '합천군', name: '가야면', lat: 35.7597, lon: 128.14165 },
  yaro:     { dongCode: '4889034000', fullAdmin: '경상남도', county: '합천군', name: '야로면', lat: 35.702183, lon: 128.1699 },
  ssangnim: { dongCode: '4783037000', fullAdmin: '경상북도', county: '고령군', name: '쌍림면', lat: 35.676796, lon: 128.24406 },
  daegaya:  { dongCode: '4783025300', fullAdmin: '경상북도', county: '고령군', name: '대가야읍', lat: 35.73054, lon: 128.2679 },
  gaejin:   { dongCode: '4783035000', fullAdmin: '경상북도', county: '고령군', name: '개진면', lat: 35.705193, lon: 128.3524 },
  seongsan: { dongCode: '4783033000', fullAdmin: '경상북도', county: '고령군', name: '성산면', lat: 35.746918, lon: 128.36208 },
  nongong:  { dongCode: '2771025300', fullAdmin: '대구광역시', county: '달성군', name: '논공읍', lat: 35.7711, lon: 128.42256 },
  okpo:     { dongCode: '2771026200', fullAdmin: '대구광역시', county: '달성군', name: '옥포읍', lat: 35.78664, lon: 128.46597 }
};

export function buildKmaShortTermUrl(region) {
  if (!region || typeof region !== 'object') return KMA_SHORT_TERM_BASE_URL;
  const fallback = KMA_DONG_META_BY_ID[region.id] || null;
  const dongCode = region.dongCode || fallback?.dongCode || '';
  const lat = Number(region.lat ?? fallback?.lat);
  const lon = Number(region.lon ?? fallback?.lon);
  if (!dongCode || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return KMA_SHORT_TERM_BASE_URL;
  }
  const fullAdmin = region.fullAdmin || fallback?.fullAdmin || ADMIN_FULL_NAME_MAP[region.admin] || region.admin || '';
  const county = region.county || fallback?.county || '';
  const name = region.name || fallback?.name || '';
  const fullName = [fullAdmin, county, name].filter(Boolean).join(' ').trim();
  const shortName = name || county || fullName;
  return `${KMA_SHORT_TERM_BASE_URL}#dong/${dongCode}/${lat}/${lon}/${encodeURI(fullName)}/SEL/${encodeURI(shortName)}`;
}

export function resolveEffectiveUltraBase(sources = {}) {
  const uIso = sources?.ultraBase || sources?.ultra || null;
  const vIso = sources?.vsrt10mBase || sources?.vsrt10m || null;
  const uMs = uIso ? Date.parse(uIso) : NaN;
  const vMs = vIso ? Date.parse(vIso) : NaN;
  if (Number.isFinite(vMs) && (!Number.isFinite(uMs) || vMs >= uMs)) return vIso;
  return uIso || vIso || null;
}

export function formatPrecipLabel(h, { compact = false } = {}) {
  if (!h) return null;
  if (Number(h.snowCm) > 0) return `${h.snowCm}cm`;
  const pty = String(h.pty ?? '0');
  const rawAmt = String(h.amount || '').trim();
  const isUnder1mm = /미만/.test(rawAmt);
  const isTracePty = pty === '5' || pty === '6' || pty === '7';
  if (isTracePty && (isUnder1mm || !(Number(h.rainMm) >= 0.2))) {
    if (compact) {
      return pty === '5' ? '빗방울' : (pty === '7' ? '눈날림' : '비·눈날림');
    }
    return '0.1mm 미만';
  }
  if (isUnder1mm) {
    return compact ? '<1mm' : '1mm 미만';
  }
  if (Number(h.rainMm) > 0) return `${Number(h.rainMm).toFixed(1)}mm`;
  if (h.wet && rawAmt && !/없음/.test(rawAmt)) return rawAmt;
  return null;
}

function nearestWatchPointUrl(region) {
  let best = CORRIDOR_WATCH_POINTS[0];
  let bestDist = Infinity;
  for (const pt of CORRIDOR_WATCH_POINTS) {
    const d = Math.hypot(pt.lat - region.lat, pt.lon - region.lon);
    if (d < bestDist) { bestDist = d; best = pt; }
  }
  return `./index.html#region/${encodeURIComponent(best.name)}/${best.lat.toFixed(3)},${best.lon.toFixed(3)}`;
}

function renderCellContent(h, iconInfo) {
  const tempText = h.temp != null ? `${h.temp}°` : '—';
  const popText = h.pop != null ? `${h.pop}%` : '—';

  if (state.mode === 'pop') {
    const sub = h.pty !== '0' ? h.skyLabel : (h.pop >= 50 ? '강수 높음' : '강수 낮음');
    return {
      c1: `<span class="hr-val-pop">${popText}</span>`,
      c2: sub,
      hasAmt: h.pop >= 50
    };
  }
  if (state.mode === 'temp') {
    const tag = h.temp == null ? '—' : h.temp < 0 ? '영하' : h.temp === 0 ? '0℃' : '영상';
    return {
      c1: `<span class="hr-temp">${tempText}</span>`,
      c2: tag,
      hasAmt: h.temp != null && h.temp < 0
    };
  }
  if (state.mode === 'pcp') {
    const pcpTxt = formatPrecipLabel(h, { compact: true }) || '—';
    return {
      c1: `<span>${esc(pcpTxt)}</span>`,
      c2: h.wet ? esc(iconInfo.label) : '강수 없음',
      hasAmt: h.wet
    };
  }
  if (state.mode === 'wind') {
    const wTxt = h.wind != null ? `${h.wind.toFixed(1)}` : '—';
    const arrow = renderWindArrowSvg(h.vec, 13);
    return {
      c1: `${arrow}<span>${wTxt}</span>`,
      c2: `${esc(h.windDir || '-')} m/s`,
      hasAmt: h.wind != null && h.wind >= 7
    };
  }

  // 종합 (기상청 단기예보 내장 SVG 아이콘 + 기온 + 강수량/강수확률)
  const amtSub = formatPrecipLabel(h, { compact: true }) || popText;
  return {
    c1: `${renderKmaIconSvg(iconInfo, 24)}<span class="hr-temp">${tempText}</span>`,
    c2: esc(amtSub),
    hasAmt: h.wet
  };
}

function renderKPIs(regionsWithSlices) {
  const labelRange = state.range === 'tomorrow' ? '내일까지' : `${state.range}시간`;
  $('kpiWetLabel').textContent = `${labelRange} 강수`;
  $('kpiFreezingLabel').textContent = `${labelRange} 영하`;

  let wetRegions = 0, freezingRegions = 0, overlapRegions = 0;
  let earliestWet = null, earliestFreezing = null, earliestOverlap = null, lowestTemp = null;

  for (const { sum } of regionsWithSlices) {
    if (sum.wetHours > 0) {
      wetRegions++;
      if (!earliestWet || sum.firstWetTime < earliestWet) earliestWet = sum.firstWetTime;
    }
    if (sum.freezingHours > 0) {
      freezingRegions++;
      if (!earliestFreezing || sum.firstFreezingTime < earliestFreezing) earliestFreezing = sum.firstFreezingTime;
    }
    if (sum.overlapHours > 0) {
      overlapRegions++;
      if (!earliestOverlap || sum.firstOverlapTime < earliestOverlap) earliestOverlap = sum.firstOverlapTime;
    }
    if (sum.minTemp !== null) {
      lowestTemp = lowestTemp === null ? sum.minTemp : Math.min(lowestTemp, sum.minTemp);
    }
  }

  $('kpiWetCount').innerHTML = `${wetRegions}<small> / ${regionsWithSlices.length}곳</small>`;
  $('kpiWetPill').textContent = wetRegions > 0 ? `최초 ${formatHm(earliestWet)}~` : '강수 없음';

  $('kpiFreezingCount').innerHTML = `${freezingRegions}<small> / ${regionsWithSlices.length}곳</small>`;
  $('kpiFreezingPill').textContent = freezingRegions > 0
    ? `최초 ${formatHm(earliestFreezing)}↓ · 최저 ${lowestTemp}°`
    : lowestTemp !== null ? `전 지역 영상 (최저 ${lowestTemp}°)` : '기온 확인';

  $('kpiOverlapCount').innerHTML = `${overlapRegions}<small> / ${regionsWithSlices.length}곳</small>`;
  const ovPill = $('kpiOverlapPill');
  ovPill.textContent = overlapRegions > 0 ? `최초 ${formatHm(earliestOverlap)} 겹침` : '동시 겹침 없음';
  ovPill.classList.toggle('has-hits', overlapRegions > 0);
}

function renderHourlyObservation(region) {
  return renderForecastObservation(region, freshAwsObservation(state.awsByRegion.get(region.id)));
}

function renderHourlyRegionSub(region) {
  return renderForecastObservation(region, freshAwsObservation(state.awsByRegion.get(region.id)), { includeRain: false });
}

function renderHourlyAwsSlot(region) {
  const rainHtml = renderForecastAwsRain(freshAwsObservation(state.awsByRegion.get(region.id)));
  return `<span class="hr-aws-spacer" aria-hidden="true">&nbsp;</span><span class="hr-aws-slot">${rainHtml}</span>`;
}

function updateHourlyObservations(rows) {
  state.awsByRegion = rows;
  const regions = new Map((state.payload?.regions || []).map(region => [region.id, region]));
  for (const row of $('sheet').querySelectorAll('[data-region-id]')) {
    const region = regions.get(row.dataset.regionId);
    if (!region) continue;
    const subEl = row.querySelector('.hr-geo-sub');
    if (subEl) subEl.innerHTML = renderHourlyRegionSub(region);
    const awsEl = row.querySelector('.hr-awscol');
    if (awsEl) awsEl.innerHTML = renderHourlyAwsSlot(region);
  }
  const selected = regions.get(state.selectedRegionId);
  if (selected && $('detailDialog').open) $('dSubTag').innerHTML = renderHourlyObservation(selected);
}

function temperatureProvenance(hour, region) {
  const source = hour.temperatureSource || (hour.source === 'vsrt-10m' ? '' : hour.source) || '';
  const base = hour.temperatureBase || (source ? hour.release : '') ||
    (source === '초단기예보' ? region.sources?.ultra : source === '단기예보' ? region.sources?.short : '') || '';
  const name = source === 'vsrt-10m' ? '10분 초단기' : source || '확인 불가';
  return { source, base, label: `기온 ${name}${base ? ` ${formatMdHm(base)}` : ''}` };
}

function renderSheet() {
  const sheet = $('sheet');
  sheet.dataset.forecastSnapshot = state.payload?.snapshotId || '';
  sheet.dataset.forecastUpdatedAt = state.payload?.updatedAt || '';
  const regions = orderedRegions();
  if (!regions.length) {
    sheet.innerHTML = '<div class="hr-loading">표시할 예보 자료가 없습니다. API 연결 상태를 확인해 주세요.</div>';
    return;
  }

  const { headerHours, rows: regionsWithSlices } = alignHourlyMatrix(regions, state.range);
  renderKPIs(regionsWithSlices);

  if (!headerHours.length) {
    sheet.innerHTML = '<div class="hr-loading">모든 지역에서 예보 시간 데이터를 불러오지 못했습니다. 잠시 후 [새로고침]을 눌러 주세요.</div>';
    return;
  }

  const colCount = headerHours.length;
  const minColPx = state.range === '6' ? 88 : state.range === '12' ? 66 : 58;
  sheet.style.setProperty('--hr-cols', String(colCount));
  sheet.style.setProperty('--hr-rows', String(regions.length));
  sheet.style.setProperty('--hr-min-col', `${minColPx}px`);
  sheet.classList.toggle('is-dense', colCount >= 20);

  // Header Row
  let html = '<div class="hr-headrow">';
  html += `<div class="hr-th hr-th-name"><span>대상 지역</span><small>${state.sort === 'route' ? '서→동 순' : '권역별'}</small></div>`;
  html += '<div class="hr-th hr-th-aws" aria-hidden="true"></div>';
  html += `<div class="hr-th hr-th-sum">시작·요약 (${state.range === 'tomorrow' ? '내일' : state.range + 'h'})</div>`;

  const nowHst = new Date(Date.now() + 9 * 3600000).getUTCHours();
  for (let i = 0; i < headerHours.length; i++) {
    const h = headerHours[i];
    const prev = i > 0 ? headerHours[i - 1] : null;
    const isBoundary = prev && prev.dayNum !== h.dayNum;
    const cls = [
      'hr-hour',
      h.isNight ? 'is-night' : '',
      isBoundary ? 'is-day-boundary' : '',
      i === 0 ? 'is-now-col' : ''
    ].filter(Boolean).join(' ');
    const subTag = (i === 0 && h.hourKst === nowHst)
      ? '현재'
      : isBoundary
        ? `${h.dateLabel.slice(3)}일`
        : (i === 0 ? '시작' : (h.isTomorrow ? '내일' : '오늘'));
    html += `<div class="${cls}">${String(h.hourKst).padStart(2, '0')}시<small>${esc(subTag)}</small></div>`;
  }
  html += '</div>';

  // Region Rows (모든 행이 headerHours와 동일한 colCount 열을 시간 키 매칭으로 유지 → 1곳 누락 시에도 격자 깨짐 없음)
  for (let idx = 0; idx < regionsWithSlices.length; idx++) {
    const { region: r, cells, validCount, missingCount, sum } = regionsWithSlices[idx];
    const prevRegion = idx > 0 ? regionsWithSlices[idx - 1].region : null;
    const isGroupStart = state.sort === 'group' && (!prevRegion || prevRegion.group !== r.group);
    const allMissing = validCount === 0;

    let sumTopHtml;
    let sumBotHtml;
    if (allMissing) {
      sumTopHtml = `<span class="hr-sum-missing">자료 누락</span><span class="hr-sum-freeze">일시 지연</span>`;
      sumBotHtml = `<span>—</span><span>수신 대기</span>`;
    } else {
      const wetTxt = sum.firstWetTime ? `강수 ${formatHm(sum.firstWetTime)}~` : '무강수';
      const frzTxt = sum.firstFreezingTime ? `영하 ${formatHm(sum.firstFreezingTime)}↓` : '영상';
      const tempRange = sum.minTemp !== null ? `${sum.minTemp}~${sum.maxTemp}°` : '—';
      const botRight = sum.overlapHours > 0
        ? `<span class="hr-sum-overlap">겹침 ${sum.overlapHours}h</span>`
        : missingCount > 0
          ? `<span class="hr-sum-missing">누락 ${missingCount}h</span>`
          : `<span>최대 ${sum.maxPop}%</span>`;
      sumTopHtml = `<span class="hr-sum-onset ${sum.wetHours > 0 ? 'is-wet' : ''}">${esc(wetTxt)}</span><span class="hr-sum-freeze ${sum.freezingHours > 0 ? 'is-cold' : ''}">${esc(frzTxt)}</span>`;
      sumBotHtml = `<span>${esc(tempRange)}</span>${botRight}`;
    }

    html += `<div class="hr-datarow ${isGroupStart ? 'groupstart' : ''} ${allMissing ? 'is-missing-row' : ''}" tabindex="0" role="button" data-region-id="${esc(r.id)}" aria-label="${esc(r.county)} ${esc(r.name)} 1시간 상세예보 보기">`;
    html += `<div class="hr-namecol"><span class="hr-groupbar" style="background:${forecastArea(r).color}"></span><div class="hr-geo"><div class="hr-geo-main">${esc(r.county)} ${esc(r.name)}</div><div class="hr-geo-sub">${renderHourlyRegionSub(r)}</div></div></div>`;
    html += `<div class="hr-awscol">${renderHourlyAwsSlot(r)}</div>`;
    html += `<div class="hr-sumcol"><div class="hr-sum-top">${sumTopHtml}</div><div class="hr-sum-bot">${sumBotHtml}</div></div>`;

    for (let j = 0; j < headerHours.length; j++) {
      const col = headerHours[j];
      const h = cells[j];
      const prevCol = j > 0 ? headerHours[j - 1] : null;
      const isBoundary = prevCol && prevCol.dayNum !== col.dayNum;

      if (!h) {
        const missCls = ['hr-cell', 'is-missing', col.isNight ? 'is-night' : '', isBoundary ? 'is-day-boundary' : ''].filter(Boolean).join(' ');
        html += `<div class="${missCls}" title="${esc(r.name)} ${esc(col.dateLabel)} ${String(col.hourKst).padStart(2, '0')}:00 · 예보 자료 일시 누락"><div class="hr-c1"><span class="hr-miss">—</span></div><div class="hr-c2">미수신</div><div class="hr-rainbar"><b style="width:0%"></b></div></div>`;
        continue;
      }

      const iconInfo = getKmaIconInfo({ sky: h.sky, pty: h.pty, isNight: h.isNight, lightning: h.lightning });
      const isSnow = h.wet && (h.snowCm > 0 || ['2', '3', '6', '7'].includes(String(h.pty)));
      const isSubzero = h.temp != null && h.temp < 0;
      const isWarm = h.temp != null && h.temp >= 12;
      const isOverlap = h.wet && isSubzero;
      const cellCls = [
        'hr-cell',
        h.isNight ? 'is-night' : '',
        isBoundary ? 'is-day-boundary' : '',
        isSnow ? 'is-snow' : (h.wet ? 'is-wet' : ''),
        (h.pop ?? 0) >= 60 ? 'is-highpop' : '',
        isSubzero ? 'is-subzero' : (isWarm ? 'is-warm' : ''),
        isOverlap ? 'is-overlap' : ''
      ].filter(Boolean).join(' ');

      const cell = renderCellContent(h, iconInfo);
      const popPct = Math.max(0, Math.min(100, Number(h.pop) || 0));
      const provenance = temperatureProvenance(h, r);
      html += `<div class="${cellCls}" data-hour-index="${j}" data-forecast-time="${esc(h.time || '')}" data-temperature-source="${esc(provenance.source)}" data-temperature-base="${esc(provenance.base)}" title="${esc(r.name)} ${esc(h.dateLabel)} ${String(h.hourKst).padStart(2, '0')}:00 · ${esc(iconInfo.label)} ${h.temp ?? '-'}℃ · 강수확률 ${popPct}% · ${esc(provenance.label)}"><div class="hr-c1">${cell.c1}</div><div class="hr-c2 ${cell.hasAmt ? 'has-amt' : ''}">${cell.c2}</div><div class="hr-rainbar"><b style="width:${popPct}%"></b></div></div>`;
    }
    html += '</div>';
  }

  sheet.innerHTML = html;
  const hrScroll = sheet.closest('.hr-scroll');
  if (hrScroll) hrScroll.classList.toggle('is-scrolled-x', hrScroll.scrollLeft > 2);

  sheet.querySelectorAll('.hr-datarow').forEach(el => {
    const open = () => openRegionDetail(el.dataset.regionId);
    el.addEventListener('click', open);
    el.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open();
      }
    });
  });
}

function openRegionDetail(regionId) {
  const region = (state.payload?.regions || []).find(r => r.id === regionId);
  if (!region) return;
  state.selectedRegionId = regionId;

  const hours = getWindowHours(region);
  const sum = summarizeRegionSlice(hours);
  const sharedText = region.sharedGridRegions?.length
    ? `공유 지역: ${region.sharedGridRegions.join(', ')}`
    : '동일 격자 공유 없음 (독립 격자)';

  const effUltraIso = resolveEffectiveUltraBase({
    ultra: region.sources?.ultra || state.payload?.sources?.ultraBase,
    vsrt10m: region.sources?.vsrt10m || state.payload?.sources?.vsrt10mBase
  });
  $('dSubTag').innerHTML = renderHourlyObservation(region);
  $('dTitle').textContent = `${region.county} ${region.name}`;
  const provider = region.sources?.provider || state.payload?.sources?.provider;
  const sourceLabel = provider === 'weather.go.kr' ? '날씨누리' : (provider === 'kma-api' ? '기상청 API 보완' : '기상청');
  $('dMeta').textContent = `${sourceLabel} DFS 격자 (${region.grid.nx}, ${region.grid.ny}) · ${sharedText} · 단기 ${formatMdHm(region.sources?.short) || '-'} · 초단기 ${formatMdHm(effUltraIso) || '-'}`;

  const kmaOriginLink = $('dKmaOriginLink');
  if (kmaOriginLink) {
    kmaOriginLink.href = buildKmaShortTermUrl(region);
    kmaOriginLink.textContent = `기상청 날씨누리 (${region.county} ${region.name}) ↗`;
    kmaOriginLink.title = `${region.county} ${region.name} 기상청 날씨누리 단기예보 바로가기`;
  }

  $('dSummaryBoxes').hidden = !hours.length;
  $('dSummaryBoxes').innerHTML = `
    <div class="hr-mbox"><span>최대 강수확률</span><strong>${sum.maxPop}%</strong></div>
    <div class="hr-mbox"><span>예상 기온 범위</span><strong>${sum.minTemp ?? '-'} ~ ${sum.maxTemp ?? '-'}°C</strong></div>
    <div class="hr-mbox"><span>강수 시작 예상</span><strong>${sum.firstWetTime ? formatMdHm(sum.firstWetTime) : '강수 없음'}</strong></div>
    <div class="hr-mbox"><span>영하 진입 예상</span><strong>${sum.firstFreezingTime ? formatMdHm(sum.firstFreezingTime) : '영상 유지'}</strong></div>
    <div class="hr-mbox"><span>강수·영하 동시 겹침</span><strong>${sum.overlapHours > 0 ? `${sum.overlapHours}시간 (${formatHm(sum.firstOverlapTime)}~)` : '없음'}</strong></div>
    <div class="hr-mbox"><span>최대 풍속 / 예보 누적 강수</span><strong>${sum.maxWind} m/s · ${sum.totalRainMm} mm</strong></div>
  `;

  // 기상청 날씨누리 short-term.do 형식 다행 상세표
  if (!hours.length) {
    $('dKmaTable').innerHTML = '<div class="hr-loading">이 지역의 기상청 단기·초단기예보 자료를 일시적으로 불러오지 못했습니다. 상단 [새로고침]을 눌러 다시 조회해 주세요.</div>';
    $('dCorridorLink').href = nearestWatchPointUrl(region);
    const dlg = $('detailDialog');
    if (!dlg.open) dlg.showModal();
    return;
  }

  let tbl = '<table class="hr-kma-tbl"><thead><tr><th>항목</th>';
  for (const h of hours) {
    const release = h.release ? ` · 발표 ${formatMdHm(h.release)}` : '';
    tbl += `<th title="${esc((h.source || '예보') + release)}">${esc(h.dateLabel.slice(3))}일<br>${String(h.hourKst).padStart(2, '0')}시</th>`;
  }
  tbl += '</tr></thead><tbody>';

  // 날씨 (아이콘 + 상태)
  tbl += '<tr><th>날씨</th>';
  for (const h of hours) {
    const ic = getKmaIconInfo({ sky: h.sky, pty: h.pty, isNight: h.isNight, lightning: h.lightning });
    const ovCls = h.wet && h.temp != null && h.temp < 0 ? 'is-overlap-col' : '';
    tbl += `<td class="${ovCls}">${renderKmaIconSvg(ic, 22)}<div style="font-size:10px">${esc(ic.label)}</div></td>`;
  }
  tbl += '</tr>';

  // 기온
  tbl += '<tr><th>기온(℃)</th>';
  for (const h of hours) {
    const sub = h.temp != null && h.temp < 0 ? ' style="color:#0284c7;font-weight:850"' : '';
    tbl += `<td${sub} title="${esc(temperatureProvenance(h, region).label)}">${h.temp != null ? `${h.temp}°` : '-'}</td>`;
  }
  tbl += '</tr>';

  // 강수확률
  tbl += '<tr><th>강수확률(%)</th>';
  for (const h of hours) tbl += `<td>${h.pop != null ? `${h.pop}%` : '-'}</td>`;
  tbl += '</tr>';

  // 강수/적설
  tbl += '<tr><th>강수·적설</th>';
  for (const h of hours) {
    const txt = formatPrecipLabel(h, { compact: false }) || '-';
    tbl += `<td>${esc(txt)}</td>`;
  }
  tbl += '</tr>';

  // 바람
  tbl += '<tr><th>바람(m/s)</th>';
  for (const h of hours) {
    tbl += `<td><div class="hr-kma-wind-cell">${renderWindArrowSvg(h.vec, 12)}<span>${esc(h.windDir || '-')}</span><b>${h.wind != null ? h.wind.toFixed(1) : '-'}</b></div></td>`;
  }
  tbl += '</tr>';

  // 습도
  tbl += '<tr><th>습도(%)</th>';
  for (const h of hours) tbl += `<td>${h.humidity != null ? `${h.humidity}%` : '-'}</td>`;
  tbl += '</tr></tbody></table>';

  $('dKmaTable').innerHTML = tbl;
  $('dCorridorLink').href = nearestWatchPointUrl(region);

  const dlg = $('detailDialog');
  if (!dlg.open) dlg.showModal();
}

function updateSourceStatus() {
  const pill = $('hourlySourcePill');
  const stamp = $('hourlyStamp');
  const footerStamp = $('hourlyFooterStamp');
  const apiBtnLabel = $('hourlyApiBtnLabel');
  const hdrPill = $('reloadHourlyBtn');
  const hdrTxt = $('hourlyHeaderStampText');
  const p = state.payload;

  if (!p) {
    pill.hidden = false;
    pill.textContent = '연결 오류';
    stamp.textContent = '예보 수신 실패';
    $('regionCount').textContent = '0';
    for (const kpi of ['Wet', 'Freezing', 'Overlap']) {
      $('kpi' + kpi + 'Count').textContent = '—';
      $('kpi' + kpi + 'Pill').textContent = '미수신';
    }
    if (apiBtnLabel) apiBtnLabel.textContent = 'API 연결';
    if (footerStamp) footerStamp.textContent = stamp.textContent;
    pill.className = 'hr-status-pill is-error';
    if (hdrPill && hdrTxt) {
      hdrPill.classList.remove('is-cached');
      hdrPill.classList.add('is-error');
      hdrTxt.textContent = '연결 지연';
    }
    return;
  }

  const [shortDay, shortTime] = formatMdHm(p.sources?.shortBase).split(' ');
  const effUltraIso = resolveEffectiveUltraBase(p.sources);
  const [ultraDay, ultraTime] = formatMdHm(effUltraIso).split(' ');
  const dayLabel = day => day ? day.split('-').map(Number).join('월 ') + '일 ' : '';
  const received = p.regions.filter(r => r.hours?.length).length;

  const nowMs = Date.now();
  const freshness = getForecastFreshness(p, nowMs);
  const age = freshness.ageMinutes;
  const ageText = age === null ? '' : age < 60 ? `${age}분 전 갱신` : `${Math.floor(age / 60)}시간 ${age % 60}분 전 갱신`;
  const localCd = computeLocalHardCooldown(readHourlyHardMeta(), nowMs);
  const showCooldownNotice = localCd.active && nowMs < hourlyCooldownNoticeUntil;

  if (state.fromSnapshot) {
    pill.hidden = false;
    pill.textContent = '저장 자료';
    pill.className = 'hr-status-pill is-snapshot';
    if (apiBtnLabel) apiBtnLabel.textContent = '스냅샷';
  } else if (freshness.stale) {
    pill.hidden = false;
    pill.textContent = `이전 발표${ageText ? ` · ${ageText}` : ''}`;
    pill.className = 'hr-status-pill is-snapshot';
    if (apiBtnLabel) apiBtnLabel.textContent = '이전 발표';
  } else if (showCooldownNotice) {
    pill.hidden = false;
    pill.textContent = formatHardCooldownPillText(localCd);
    pill.className = 'hr-status-pill is-snapshot';
    if (apiBtnLabel) apiBtnLabel.textContent = 'API 연결됨';
  } else if (p.sources?.mixedGeneration || p.sources?.isFallback || freshness.partial) {
    pill.hidden = false;
    pill.textContent = p.sources?.mixedGeneration ? '일부 직전발표' : freshness.partial ? '일부 지역 미수신' : '직전발표 유지';
    pill.className = 'hr-status-pill is-snapshot';
    if (apiBtnLabel) apiBtnLabel.textContent = 'API 연결됨';
  } else {
    pill.hidden = true;
    pill.textContent = '';
    pill.className = 'hr-status-pill';
    if (apiBtnLabel) apiBtnLabel.textContent = 'API 연결됨';
  }

  $('regionCount').textContent = received;
  $('regionCoverage').textContent = `${new Set(p.regions.map(r => r.county)).size}개 시·군`;
  const ultraDate = shortDay && ultraDay !== shortDay ? dayLabel(ultraDay) : '';
  const genNote = !state.fromSnapshot && p.sources?.mixedGeneration
    ? ' · 일부 직전발표 보완'
    : (!state.fromSnapshot && p.sources?.isFallback ? ' · 직전발표 유지' : '');
  const providerNote = p.sources?.provider === 'weather.go.kr'
    ? ' · 날씨누리' : (p.sources?.provider === 'kma-api' ? ' · 기상청 API 보완' : '');
  const stampText = `${dayLabel(shortDay || ultraDay)}단기예보 ${shortTime || '—'} · ${ultraDate}초단기 ${ultraTime || '—'} · ${received}곳 수신${providerNote}${genNote}`;
  stamp.textContent = stampText;
  if (footerStamp) {
    const label = state.fromSnapshot ? '저장 자료' : '갱신';
    footerStamp.textContent = `${label} ${formatMdHm(p.updatedAt)}${freshness.stale ? ' · 이전 발표' : ''}${state.isRevalidating ? ' · 갱신 중' : ''}`;
  }
  if (hdrPill && hdrTxt) {
    const hm = formatMdHm(state.fromCache ? (state.cacheSavedAt || p.updatedAt) : p.updatedAt || state.lastLoadedAt);
    const showHard = hourlyHardRefreshActive || nowMs < hourlyHardBannerUntil;
    hdrPill.classList.toggle('is-cached', Boolean(((state.fromCache || state.fromLastGood) && !state.fromSnapshot && !showHard) || showCooldownNotice));
    hdrPill.classList.toggle('is-hard-refresh', showHard && !showCooldownNotice);
    hdrPill.classList.remove('is-error');
    if (localCd.active && localCd.lastHardSuccessAt) {
      hdrPill.title = `강제 업데이트 10분 쿨타임 중 (${formatHardCooldownBannerText(localCd)}) · 10분 경과 후 원천 재조회 가능`;
    } else {
      hdrPill.title = '클릭 시 새로고침 · 5분 내 2회 이상 클릭 시 강제 업데이트(10분 쿨타임 적용)를 수행합니다';
    }
    if (hourlyHardRefreshActive) {
      hdrTxt.textContent = '⚡ 강제 실시간 수신 중…';
    } else if (showCooldownNotice) {
      hdrTxt.textContent = formatHardCooldownBannerText(localCd);
    } else if (nowMs < hourlyHardBannerUntil) {
      hdrTxt.textContent = `⚡ 강제갱신 ${hm}`;
    } else if (state.fromSnapshot) {
      hdrTxt.textContent = `저장 자료 · ${hm}`;
    } else if (freshness.stale) {
      hdrTxt.textContent = state.isRevalidating ? '이전 발표 · 갱신 중' : '이전 발표';
    } else if (state.fromLastGood) {
      hdrTxt.textContent = state.isRevalidating
        ? `최근 스냅샷 즉시표출 · 백그라운드 갱신 중`
        : `최근 스냅샷 · ${hm}`;
    } else if (state.fromCache) {
      hdrTxt.textContent = state.isRevalidating
        ? `캐시 즉시표출 · 백그라운드 갱신 중`
        : `캐시 즉시표출 · ${hm}`;
    } else {
      hdrTxt.textContent = `실시간 ${hm}`;
    }
  }
}

let flashClearTimer = null;
function flashKpiCells(kind, cardEl) {
  const sheet = $('sheet');
  if (!sheet) return;
  const flashClasses = ['flash-wet', 'flash-freezing', 'flash-overlap'];
  sheet.classList.remove('is-dimming');
  sheet.querySelectorAll('.hr-cell').forEach(c => c.classList.remove(...flashClasses));
  sheet.querySelectorAll('.hr-datarow').forEach(r => r.classList.remove('flash-row'));
  document.querySelectorAll('[data-kpi-flash]').forEach(k => k.classList.remove('is-flashing', 'is-empty-pulse'));

  const selector = kind === 'wet'
    ? '.hr-cell.is-wet, .hr-cell.is-snow'
    : kind === 'freezing'
      ? '.hr-cell.is-subzero'
      : '.hr-cell.is-overlap';
  const targets = [...sheet.querySelectorAll(selector)];

  // Reflow로 연속 클릭 시 스윕 애니메이션 즉시 재시작
  void sheet.offsetWidth;

  if (!targets.length) {
    if (cardEl) cardEl.classList.add('is-empty-pulse');
    clearTimeout(flashClearTimer);
    flashClearTimer = setTimeout(() => {
      if (cardEl) cardEl.classList.remove('is-empty-pulse');
    }, 600);
    return;
  }

  const cls = `flash-${kind}`;
  sheet.classList.add('is-dimming');
  if (cardEl) cardEl.classList.add('is-flashing');
  for (const cell of targets) {
    cell.classList.add(cls);
    cell.closest('.hr-datarow')?.classList.add('flash-row');
  }
  const first = targets.reduce((best, cell) =>
    Number(cell.dataset.hourIndex) < Number(best.dataset.hourIndex) ? cell : best);
  first.tabIndex = -1;
  first.setAttribute('aria-label', first.title);
  first.focus({ preventScroll: true });
  first.scrollIntoView({
    behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    block: 'center', inline: 'center'
  });

  clearTimeout(flashClearTimer);
  flashClearTimer = setTimeout(() => {
    sheet.classList.remove('is-dimming');
    sheet.querySelectorAll('.hr-cell').forEach(c => c.classList.remove(...flashClasses));
    sheet.querySelectorAll('.hr-datarow').forEach(r => r.classList.remove('flash-row'));
    document.querySelectorAll('[data-kpi-flash]').forEach(k => k.classList.remove('is-flashing'));
  }, 1650);
}

export const HOURLY_HARD_META_KEY = 'weather-watch:hourly-hard-meta:v1';
export const HOURLY_HARD_COOLDOWN_SEC = 600;

let hourlyFetchInFlight = null;
let hourlyFetchIsSilent = false;
let hourlyFetchGen = 0;
let hourlyHardRefreshActive = false;
let hourlyHardBannerUntil = 0;
let hourlyCooldownNoticeUntil = 0;
let hourlyCooldownTickTimer = null;
let lastLoadedHourKst = null;
let topOfHourTimer = null;
let ultraPickupTimer = null;
let shortPickupTimer = null;
let dwellRefreshTimer = null;
let lastGoodRevalidateTimer = null;

function readHourlyHardMeta() {
  try {
    return JSON.parse(localStorage.getItem(HOURLY_HARD_META_KEY) || 'null');
  } catch {
    return null;
  }
}

function writeHourlyHardMeta({ lastHardSuccessAt, cooldownRemainingSec = 0, source = null, nowMs = Date.now() } = {}) {
  if (!lastHardSuccessAt) return;
  const remainSec = Math.max(0, Number(cooldownRemainingSec) || 0);
  const meta = {
    lastHardSuccessAt,
    cooldownUntilMs: remainSec > 0 ? nowMs + remainSec * 1000 : Date.parse(lastHardSuccessAt) + HOURLY_HARD_COOLDOWN_SEC * 1000,
    source: source || null
  };
  try {
    localStorage.setItem(HOURLY_HARD_META_KEY, JSON.stringify(meta));
  } catch {}
}

export function computeLocalHardCooldown(meta, nowMs = Date.now()) {
  const lastAt = meta?.lastHardSuccessAt || null;
  const untilMs = Number.isFinite(meta?.cooldownUntilMs)
    ? meta.cooldownUntilMs
    : (lastAt && Number.isFinite(Date.parse(lastAt)) ? Date.parse(lastAt) + HOURLY_HARD_COOLDOWN_SEC * 1000 : 0);
  const remainMs = Math.max(0, untilMs - nowMs);
  if (remainMs > 0 && lastAt) {
    return {
      active: true,
      cooldownRemainingSec: Math.ceil(remainMs / 1000),
      lastHardSuccessAt: lastAt,
      source: meta?.source || null
    };
  }
  return {
    active: false,
    cooldownRemainingSec: 0,
    lastHardSuccessAt: lastAt,
    source: meta?.source || null
  };
}

function formatHmOnly(iso) {
  const full = formatMdHm(iso);
  const parts = full.split(' ');
  return parts[1] || full || '—';
}

export function formatHardCooldownBannerText({ cooldownRemainingSec = 0, lastHardSuccessAt = null } = {}) {
  const sec = Math.max(0, Math.ceil(Number(cooldownRemainingSec) || 0));
  const m = Math.floor(sec / 60);
  const s = String(sec % 60).padStart(2, '0');
  const hm = formatHmOnly(lastHardSuccessAt);
  return `⏳ 강제갱신 쿨타임 ${m}:${s} · 최근 ${hm}`;
}

export function formatHardCooldownPillText({ cooldownRemainingSec = 0, lastHardSuccessAt = null } = {}) {
  const sec = Math.max(0, Math.ceil(Number(cooldownRemainingSec) || 0));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  const remainTxt = m > 0 ? `${m}분 ${s}초` : `${s}초`;
  const hm = formatHmOnly(lastHardSuccessAt);
  return `강제갱신 10분 쿨타임 (${remainTxt} 남음 · 최근 ${hm})`;
}

function showHourlyCooldownFeedback(durationMs = 6500) {
  hourlyCooldownNoticeUntil = Date.now() + durationMs;
  clearInterval(hourlyCooldownTickTimer);
  updateSourceStatus();
  hourlyCooldownTickTimer = setInterval(() => {
    const nowMs = Date.now();
    const cd = computeLocalHardCooldown(readHourlyHardMeta(), nowMs);
    if (!cd.active || nowMs >= hourlyCooldownNoticeUntil) {
      clearInterval(hourlyCooldownTickTimer);
      hourlyCooldownTickTimer = null;
      hourlyCooldownNoticeUntil = 0;
    }
    updateSourceStatus();
  }, 1000);
}

export function alignClientHourlyPayload(payload, nowMs = Date.now()) {
  if (!payload?.ok || payload._fromSnapshot || !Array.isArray(payload.regions)) return null;
  const curHourFloorMs = Math.floor(nowMs / 3600000) * 3600000;
  const kstNow = new Date(nowMs + 9 * 3600000);
  const todayDayNum = kstNow.getUTCDate();
  const alignedRegions = payload.regions.map(r => {
    const filtered = (Array.isArray(r?.hours) ? r.hours : []).filter(h => {
      const hm = Date.parse(h?.time || '');
      return Number.isFinite(hm) && hm >= curHourFloorMs;
    });
    const hours = filtered.map((h, idx) => ({
      ...h,
      offset: idx,
      isTomorrow: h.dayNum !== todayDayNum
    }));
    return {
      ...r,
      hours,
      summaries: {
        h6: summarizeRegionSlice(hours.slice(0, 6)),
        h12: summarizeRegionSlice(hours.slice(0, 12)),
        h24: summarizeRegionSlice(hours.slice(0, 24)),
        tomorrow: summarizeRegionSlice(hours)
      }
    };
  });
  const hasGaya = alignedRegions.some(r => r.id === 'gaya' && r.hours.length >= 6);
  const validCount = alignedRegions.filter(r => r.hours.length >= 6).length;
  if (!hasGaya || validCount < SHORT13_ROUTE_ORDER.length) return null;
  return { ...payload, regions: alignedRegions };
}

function buildBackgroundHourlyOpts(sources, nowMs = Date.now()) {
  const shortDue = sources ? isShortUpdateDue(sources, nowMs) : false;
  const ultraDue = sources ? isUltraUpdateDue(sources, nowMs) : false;
  if (!shortDue && ultraDue && getForecastFreshness({ sources }, nowMs).products.ultra.state === 'current') {
    // A delayed 10-minute overlay should revalidate the shared batch, not force 14 grid requests.
    return { revalidate: true, silent: !!state.payload };
  }
  if (shortDue || ultraDue) {
    return {
      force: true,
      refreshShort: shortDue,
      refreshUltra: ultraDue,
      silent: !!state.payload
    };
  }
  return { force: false, silent: !!state.payload };
}

function scheduleHourlyDwellRefresh(delayMs) {
  clearTimeout(dwellRefreshTimer);
  dwellRefreshTimer = null;
  if (!Number.isFinite(delayMs) || delayMs === null) return;
  dwellRefreshTimer = setTimeout(() => {
    dwellRefreshTimer = null;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    fetchShortTerm12Data(buildBackgroundHourlyOpts(state.payload?.sources, Date.now()));
  }, Math.max(5000, delayMs));
}

export function expectedLatestShortBaseMs(nowMs = Date.now(), readyDelaySec = 675) {
  const k = new Date(nowMs + 9 * 3600000 - readyDelaySec * 1000);
  const slots = [2, 5, 8, 11, 14, 17, 20, 23];
  const curH = k.getUTCHours();
  let pickedH = -1;
  for (const s of slots) {
    if (s <= curH) pickedH = s;
  }
  const baseDay = new Date(Date.UTC(k.getUTCFullYear(), k.getUTCMonth(), k.getUTCDate()));
  if (pickedH < 0) {
    baseDay.setUTCDate(baseDay.getUTCDate() - 1);
    pickedH = 23;
  }
  return baseDay.getTime() + (pickedH - 9) * 3600000;
}

export function isShortUpdateDue(sources = {}, nowMs = Date.now()) {
  const shortMs = Date.parse(sources?.shortBase || '');
  if (!Number.isFinite(shortMs)) return true;
  return shortMs < expectedLatestShortBaseMs(nowMs);
}

/**
 * 상단 [새로고침] 버튼 클릭 시 사용자 지정 강제 재조회 규칙:
 * - 단기예보: 새 발표 회차(+11분) 도래 또는 기준시각으로부터 3시간 이상 경과 시 강제 갱신
 * - 초단기예보: 기존 기준시각(ultraBase)으로부터 10분 초과 경과 시 강제 갱신
 */
export function computeManualRefreshFlags(sources = {}, nowMs = Date.now()) {
  const shortMs = Date.parse(sources?.shortBase || '');
  const ultraMs = Date.parse(sources?.ultraBase || '');
  return {
    force: true,
    refreshShort: !Number.isFinite(shortMs) || (nowMs - shortMs) >= 3 * 3600000 || isShortUpdateDue(sources, nowMs),
    refreshUltra: !Number.isFinite(ultraMs) || (nowMs - ultraMs) > 10 * 60000
  };
}

export function isUltraUpdateDue(sources = {}, nowMs = Date.now()) {
  const { ultra, vsrt10m } = getForecastFreshness({ sources }, nowMs).products;
  return ultra.state !== 'current' || (vsrt10m.state !== 'current' && vsrt10m.state !== 'unavailable');
}

async function loadHourlySnapshot() {
  const response = await fetch('./api/short-term-12.json?roster=15', { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error('단기예보 스냅샷 조회 실패');
  return response.json();
}

// A user-configured API can bypass the Pages gateway and still return the older roster.
async function completeHourlyView(data, force) {
  if (!missingForecastIds(data).length) return data;
  const roster = (await loadHourlySnapshot()).regions;
  const regions = await completeForecastRows(data, roster, new URL(apiUrl('/api/forecast'), location.href),
    url => fetch(url, { signal: AbortSignal.timeout(10000) }), force, summarizeRegionSlice);
  return { ...data, regions };
}

async function fetchShortTerm12Data(optsOrForce = false) {
  const opts = typeof optsOrForce === 'object' && optsOrForce !== null
    ? optsOrForce
    : { force: Boolean(optsOrForce) };
  const hard = Boolean(opts.hard);
  const revalidate = Boolean(opts.revalidate);
  const force = Boolean(opts.force || hard);
  const requestedSilent = Boolean(opts.silent && state.payload && !hard);
  if (hourlyFetchInFlight && !hard && !(force && !requestedSilent && hourlyFetchIsSilent)) {
    return hourlyFetchInFlight;
  }

  const gen = ++hourlyFetchGen;
  const silent = requestedSilent;
  hourlyFetchIsSilent = silent;
  const btn = $('reloadHourlyBtn');
  if (btn && !silent) btn.classList.add('is-busy');
  if (hard) {
    hourlyHardRefreshActive = true;
    if (state.payload) updateSourceStatus();
    else if ($('hourlyHeaderStampText')) $('hourlyHeaderStampText').textContent = '⚡ 강제 실시간 수신 중…';
  } else if (silent) {
    state.isRevalidating = true;
    updateSourceStatus();
  }

  const run = (async () => {
    let liveErr = '';
    try {
      const params = new URLSearchParams({ roster: '15' });
      if (force) params.set('force', '1');
      if (hard) params.set('hard', '1');
      if (revalidate) params.set('revalidate', '1');
      const refreshShort = hard ? true : opts.refreshShort;
      const refreshUltra = hard ? true : opts.refreshUltra;
      if (refreshShort !== undefined) params.set('refreshShort', refreshShort ? '1' : '0');
      if (refreshUltra !== undefined) params.set('refreshUltra', refreshUltra ? '1' : '0');
      const qs = params.toString();
      const endpoint = apiUrl('/api/short-term-12?' + qs);
      const r = await fetch(endpoint, {
        signal: AbortSignal.timeout(26000),
        cache: 'no-store'
      });
      if (r.ok) {
        const batch = await r.json();
        if (gen !== hourlyFetchGen) return;
        if (batch?.ok && Array.isArray(batch.regions)) {
          const data = await completeHourlyView(batch, force);
          if (gen !== hourlyFetchGen) return;
          clearTimeout(dwellRefreshTimer);
          dwellRefreshTimer = null;
          clearTimeout(lastGoodRevalidateTimer);
          lastGoodRevalidateTimer = null;
          const nowMs = Date.now();
          const prevComplete = !state.fromSnapshot && (state.payload?.regions || []).filter(reg => reg.hours?.length).length >= 15;
          if (prevComplete && (isOlderForecastEdition(data, state.payload) || data.sources?.mixedGeneration)) {
            hourlyHardRefreshActive = false;
            state.isRevalidating = false;
            state.fromLastGood = false;
            reportApiSuccess('hourly', nowMs);
            updateSourceStatus();
            return;
          }
          const freshness = getForecastFreshness(data, nowMs);
          const isEdgeLastGood = freshness.servedFromLastGood;
          const shouldRevalidate = !revalidate && !force && (isEdgeLastGood || freshness.stale);
          state.payload = data;
          state.fromSnapshot = false;
          state.fromCache = false;
          state.fromLastGood = isEdgeLastGood;
          state.isRevalidating = shouldRevalidate;
          state.cacheSavedAt = nowMs;
          state.lastLoadedAt = nowMs;
          lastLoadedHourKst = cacheHourKey(nowMs);
          if (hard) {
            hourlyHardRefreshActive = false;
            const hc = data?.hardCooldown || null;
            const lastHardAt = hc?.lastHardSuccessAt || data?.sources?.lastHardSuccessAt || null;
            const remainSec = Number(hc?.cooldownRemainingSec ?? data?.sources?.cooldownRemainingSec ?? 0);
            if (lastHardAt && remainSec > 0) {
              writeHourlyHardMeta({
                lastHardSuccessAt: lastHardAt,
                cooldownRemainingSec: remainSec,
                source: hc?.source || data?.sources?.hardSource || null,
                nowMs
              });
            }
            if (hc?.active) {
              hourlyHardBannerUntil = 0;
              showHourlyCooldownFeedback(6500);
            } else if (!hc?.failedFallback) {
              hourlyHardBannerUntil = nowMs + 4500;
              setTimeout(() => updateSourceStatus(), 4600);
            }
          }
          if (canPromoteForecastSnapshot(data) && !freshness.stale) {
            const generatedMs = Date.parse(data.updatedAt);
            const savedMs = Number.isFinite(generatedMs) && generatedMs <= nowMs ? generatedMs : nowMs;
            writePageCache(HOURLY_CACHE_KEY, { scope: hourlyCacheScope(), data, nowMs: savedMs });
          }
          reportApiSuccess('hourly', nowMs);
          updateSourceStatus();
          renderSheet();
          if ($('detailDialog')?.open && state.selectedRegionId) openRegionDetail(state.selectedRegionId);
          // 직전 발표 또는 저장본은 한 번만 일반 재검증한다.
          if (shouldRevalidate) {
            lastGoodRevalidateTimer = setTimeout(() => {
              lastGoodRevalidateTimer = null;
              fetchShortTerm12Data({ revalidate: true, silent: true });
            }, 250);
          }
          return;
        }
      } else {
        liveErr = `HTTP ${r.status}`;
      }
    } catch (err) {
      liveErr = String(err?.message || '네트워크 응답 없음');
    }

    if (gen !== hourlyFetchGen) return;
    reportApiFailure('hourly', liveErr || '단기예보 API 응답 실패');

    // 이미 실시간 예보가 화면에 표출 중이면 일시 오류/타임아웃 시 구 정적 스냅샷('저장 자료')으로 역행하지 않고 현재 자료 유지
    if (state.payload && (!state.fromSnapshot || silent)) {
      state.isRevalidating = false;
      hourlyHardRefreshActive = false;
      updateSourceStatus();
      return;
    }

    // Fallback to static snapshot JSON generated at build time (최초 콜드 로드 실패 시)
    try {
      const snap = await loadHourlySnapshot();
      if (gen !== hourlyFetchGen) return;
      if (snap?.ok && Array.isArray(snap.regions)) {
        state.payload = snap;
        state.fromSnapshot = true;
        state.fromCache = false;
        state.fromLastGood = false;
        state.isRevalidating = false;
        state.lastLoadedAt = Date.now();
        lastLoadedHourKst = cacheHourKey();
        updateSourceStatus();
        renderSheet();
        if ($('detailDialog')?.open && state.selectedRegionId) openRegionDetail(state.selectedRegionId);
        return;
      }
    } catch {}

    state.payload = null;
    state.fromCache = false;
    state.fromLastGood = false;
    state.isRevalidating = false;
    updateSourceStatus();
    $('sheet').innerHTML = '<div class="hr-loading">단기예보 API 서버에 연결하지 못했습니다. 상단 [API 연결]에서 Worker 주소를 확인한 뒤 다시 시도해 주세요.</div>';
  })().finally(() => {
    if (hourlyFetchInFlight === run) {
      hourlyFetchInFlight = null;
      hourlyFetchIsSilent = false;
      if (hard) hourlyHardRefreshActive = false;
      if (btn) btn.classList.remove('is-busy');
      if (state.payload) updateSourceStatus();
    }
  });
  hourlyFetchInFlight = run;
  return run;
}

export function msUntilNextTopOfHour(nowMs = Date.now(), marginMs = 1500) {
  return (3600000 - (nowMs % 3600000)) + marginMs;
}

export function msUntilNextUltraRelease(nowMs = Date.now(), minute = 36, second = 15) {
  const hourMs = 3600000;
  const hourStart = nowMs - (nowMs % hourMs);
  let target = hourStart + minute * 60000 + second * 1000;
  if (target <= nowMs) target += hourMs;
  return target - nowMs;
}

export function msUntilNextShortRelease(nowMs = Date.now(), minute = 11, second = 20) {
  const k = new Date(nowMs + 9 * 3600000);
  const slots = [2, 5, 8, 11, 14, 17, 20, 23];
  for (let dayOff = 0; dayOff <= 1; dayOff++) {
    for (const sh of slots) {
      const targetUtc = Date.UTC(
        k.getUTCFullYear(),
        k.getUTCMonth(),
        k.getUTCDate() + dayOff,
        sh - 9,
        minute,
        second
      );
      if (targetUtc > nowMs) return targetUtc - nowMs;
    }
  }
  return 3 * 3600000;
}

function isHourlyPageVisible() {
  return typeof document === 'undefined' || document.visibilityState === 'visible';
}

/**
 * 정각(HH:00)에는 기상청 새 발표 전 불필요한 원천 강제 조회(force=1)를 보내지 않고,
 * 보유 예보를 새 시간축으로 즉시 이동(alignClientHourlyPayload)한 뒤 실제로 도래한 회차만 요청한다.
 */
function applyTopOfHourShiftOrFetch(nowMs = Date.now()) {
  if (state.payload && !state.fromSnapshot) {
    const shifted = alignClientHourlyPayload(state.payload, nowMs);
    if (shifted) {
      state.payload = shifted;
      lastLoadedHourKst = cacheHourKey(nowMs);
      updateSourceStatus();
      renderSheet();
      const shortDue = isShortUpdateDue(shifted.sources, nowMs);
      const ultraDue = isUltraUpdateDue(shifted.sources, nowMs);
      const stale10m = state.lastLoadedAt > 0 && (nowMs - state.lastLoadedAt) >= HOURLY_REFRESH_MS;
      if (shortDue || ultraDue) {
        return fetchShortTerm12Data({
          force: true,
          refreshShort: shortDue,
          refreshUltra: ultraDue,
          silent: true
        });
      }
      if (stale10m) {
        return fetchShortTerm12Data({ force: false, silent: true });
      }
      return Promise.resolve();
    }
  }
  return fetchShortTerm12Data({ force: false, silent: !!state.payload });
}

function scheduleTopOfHourRefresh() {
  clearTimeout(topOfHourTimer);
  const waitMs = msUntilNextTopOfHour(Date.now(), 1500);
  topOfHourTimer = setTimeout(() => {
    if (!isHourlyPageVisible()) {
      scheduleTopOfHourRefresh();
      return;
    }
    applyTopOfHourShiftOrFetch(Date.now()).finally(scheduleTopOfHourRefresh);
  }, waitMs);
}

function scheduleShortPickupRefresh() {
  clearTimeout(shortPickupTimer);
  const waitMs = msUntilNextShortRelease(Date.now(), 11, 20);
  shortPickupTimer = setTimeout(() => {
    if (!isHourlyPageVisible()) {
      scheduleShortPickupRefresh();
      return;
    }
    const nowMs = Date.now();
    const shortDue = isShortUpdateDue(state.payload?.sources, nowMs);
    const ultraDue = isUltraUpdateDue(state.payload?.sources, nowMs);
    const task = shortDue
      ? fetchShortTerm12Data({ force: true, refreshShort: true, refreshUltra: ultraDue, silent: !!state.payload })
      : Promise.resolve();
    task.finally(scheduleShortPickupRefresh);
  }, waitMs);
}

function scheduleUltraPickupRefresh() {
  clearTimeout(ultraPickupTimer);
  const waitMs = msUntilNextUltraRelease(Date.now(), 36, 15);
  ultraPickupTimer = setTimeout(() => {
    if (!isHourlyPageVisible()) {
      scheduleUltraPickupRefresh();
      return;
    }
    const nowMs = Date.now();
    const shortDue = isShortUpdateDue(state.payload?.sources, nowMs);
    fetchShortTerm12Data({ force: true, refreshShort: shortDue, refreshUltra: true, silent: !!state.payload })
      .finally(scheduleUltraPickupRefresh);
  }, waitMs);
}

function triggerSmartManualRefresh() {
  refreshHourlyAws();
  clearTimeout(dwellRefreshTimer);
  dwellRefreshTimer = null;
  state.isRevalidating = false;
  const nowMs = Date.now();
  const { isHardForce } = registerManualRefreshClick('hourly', { nowMs });
  // 요청 성공 전 로컬 캐시를 먼저 지우지 않아, 네트워크 지연 시 직전 정상 예보가 구 스냅샷으로 역행하는 현상 차단
  if (isHardForce) {
    const localCd = computeLocalHardCooldown(readHourlyHardMeta(), nowMs);
    if (localCd.active && state.payload && !state.fromSnapshot) {
      showHourlyCooldownFeedback(6500);
      return Promise.resolve();
    }
    return fetchShortTerm12Data({ force: true, hard: true, refreshShort: true, refreshUltra: true });
  }
  const flags = computeManualRefreshFlags(state.payload?.sources, nowMs);
  return fetchShortTerm12Data(flags);
}

function bindEvents() {
  applyDarkMode(loadDarkMode(), false);

  $('themeToggleBtn').addEventListener('click', () => {
    applyDarkMode(!document.body.classList.contains('dark-mode'), true);
  });
  window.addEventListener('storage', e => {
    if (e.key === SETTINGS_KEY) applyDarkMode(loadDarkMode(), false);
    if (e.key === HOURLY_HARD_META_KEY && state.payload) updateSourceStatus();
  });

  $('shareHourly').onclick = () => openPngShare('기상청 시간별예보', () =>
    renderForecastBriefing(state.payload, { edition: state.fromSnapshot ? '저장 자료 · 향후 12시간' : '향후 12시간 · 노선 서→동' }));
  $('reloadHourlyBtn').addEventListener('click', triggerSmartManualRefresh);

  document.querySelectorAll('[data-kpi-flash]').forEach(card => {
    const trigger = () => flashKpiCells(card.dataset.kpiFlash, card);
    card.addEventListener('click', trigger);
    card.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        trigger();
      }
    });
  });

  document.querySelectorAll('[data-range]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.range = btn.dataset.range;
      document.querySelectorAll('[data-range]').forEach(b => b.classList.toggle('active', b === btn));
      renderSheet();
    });
  });

  document.querySelectorAll('[data-mode]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.mode = btn.dataset.mode;
      document.querySelectorAll('[data-mode]').forEach(b => b.classList.toggle('active', b === btn));
      renderSheet();
    });
  });

  document.querySelectorAll('[data-sort]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.sort = btn.dataset.sort;
      document.querySelectorAll('[data-sort]').forEach(b => {
        b.classList.toggle('active', b === btn);
        b.setAttribute('aria-pressed', String(b === btn));
      });
      renderSheet();
    });
  });

  const detailDlg = $('detailDialog');
  $('closeDetailBtn').addEventListener('click', () => detailDlg.close());
  detailDlg.addEventListener('click', e => {
    if (e.target === detailDlg) detailDlg.close();
  });

  const apiDlg = $('apiDialog');
  $('hourlyApiBtn').addEventListener('click', () => {
    $('hourlyApiInput').value = getApiBase() || DEFAULT_API_BASE;
    $('apiStatusDesc').textContent = state.fromSnapshot
      ? `현재 정적 스냅샷 Fallback 모드 (설정 주소: ${getApiBase() || '미설정'})`
      : `현재 연결됨: ${getApiBase() || '동일 도메인 로컬 서버 (/api/short-term-12)'}`;
    apiDlg.showModal();
  });
  $('closeApiDialogBtn').addEventListener('click', () => apiDlg.close());
  apiDlg.addEventListener('click', e => {
    if (e.target === apiDlg) apiDlg.close();
  });
  $('hourlyApiSaveBtn').addEventListener('click', () => {
    setApiBase($('hourlyApiInput').value.trim());
    clearPageCache(HOURLY_CACHE_KEY);
    refreshHourlyAws();
    apiDlg.close();
    fetchShortTerm12Data(true);
  });
  $('hourlyApiResetBtn').addEventListener('click', () => {
    setApiBase('');
    clearPageCache(HOURLY_CACHE_KEY);
    refreshHourlyAws();
    $('hourlyApiInput').value = getApiBase() || DEFAULT_API_BASE;
    apiDlg.close();
    fetchShortTerm12Data(true);
  });

  const hrScroll = document.querySelector('.hr-scroll');
  if (hrScroll) {
    hrScroll.addEventListener('scroll', () => {
      hrScroll.classList.toggle('is-scrolled-x', hrScroll.scrollLeft > 2);
    }, { passive: true });
  }

  // 1) 매 정시(시간축 즉시 시프트), 단기 발표 직후(+11분20초), 초단기 발표 직후(:36분15초) 스케줄링
  scheduleTopOfHourRefresh();
  scheduleShortPickupRefresh();
  scheduleUltraPickupRefresh();

  // 2) 백그라운드 스로틀/절전 복귀로 정시·단기·초단기 또는 10분 주기가 지난 경우 즉시 보정 새로고침 (숨김 탭에서는 네트워크 요청 생략)
  const checkHourOrStale = () => {
    if (!isHourlyPageVisible()) return;
    const nowMs = Date.now();
    const hourChanged = lastLoadedHourKst && cacheHourKey(nowMs) !== lastLoadedHourKst;
    const shortDue = state.payload?.sources ? isShortUpdateDue(state.payload.sources, nowMs) : false;
    const ultraDue = state.payload?.sources ? isUltraUpdateDue(state.payload.sources, nowMs) : false;
    const stale10m = state.lastLoadedAt > 0 && (nowMs - state.lastLoadedAt) >= HOURLY_REFRESH_MS;
    if (hourChanged) {
      scheduleTopOfHourRefresh();
      scheduleShortPickupRefresh();
      scheduleUltraPickupRefresh();
      applyTopOfHourShiftOrFetch(nowMs);
      return;
    }
    if (shortDue || ultraDue || stale10m) {
      fetchShortTerm12Data(buildBackgroundHourlyOpts(state.payload?.sources, nowMs));
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') checkHourOrStale();
  });
  setInterval(checkHourOrStale, 60000);

  // 3) 10분마다 주기적 자동 갱신 (1시간 예보 특성을 고려한 호출량·신선도 균형, 백그라운드 숨김 탭 제외)
  setInterval(() => {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    fetchShortTerm12Data(buildBackgroundHourlyOpts(state.payload?.sources, Date.now()));
  }, HOURLY_REFRESH_MS);
}

function restoreHourlyCacheAndBoot() {
  const nowMs = Date.now();
  const hit = readPageCache(HOURLY_CACHE_KEY, {
    expectedScope: hourlyCacheScope(),
    maxStaleMs: HOURLY_LAST_GOOD_MAX_MS,
    nowMs
  });
  const alignedCached = hit?.entry?.data ? alignClientHourlyPayload(hit.entry.data, nowMs) : null;
  const validPayload = Boolean(alignedCached);
  const shortDue = validPayload ? isShortUpdateDue(alignedCached.sources, nowMs) : false;
  const ultraDue = validPayload ? isUltraUpdateDue(alignedCached.sources, nowMs) : false;
  const policy = evaluateCachePolicy({
    cacheHit: validPayload ? hit : null,
    freshMs: DEFAULT_FRESH_MS,
    dwellMs: DEFAULT_DWELL_MS,
    forceImmediate: shortDue || ultraDue
  });

  if (policy.hasUsableCache && validPayload) {
    state.payload = alignedCached;
    state.fromSnapshot = false;
    state.fromCache = true;
    state.fromLastGood = false;
    state.cacheSavedAt = hit.entry.savedAt;
    state.lastLoadedAt = hit.entry.savedAt;
    lastLoadedHourKst = cacheHourKey(nowMs);
    state.isRevalidating = policy.shouldFetchNow;

    updateSourceStatus();
    renderSheet();

    if (policy.shouldFetchNow) {
      fetchShortTerm12Data({
        ...buildBackgroundHourlyOpts(alignedCached.sources, nowMs),
        revalidate: true,
        silent: true
      });
    } else if (policy.backgroundDwellDelayMs != null) {
      scheduleHourlyDwellRefresh(policy.backgroundDwellDelayMs);
    }
    return;
  }

  fetchShortTerm12Data(false);
}

if (typeof document !== 'undefined') {
  bindEvents();
  refreshHourlyAws = watchAwsObservations(updateHourlyObservations);
  mountNetHealthMonitor({ onRetry: () => triggerSmartManualRefresh() });
  mountTvGuard();
  restoreHourlyCacheAndBoot();
}
