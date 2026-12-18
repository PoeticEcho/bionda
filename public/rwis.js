import { gayaMinimum, watchGayaGrids, mountIceHud, sectionRuns, mapSummaryGroups } from './rwis-display.js?v=compact4';
import { RWIS_LINK_GEOMETRY } from './rwis-link-geometry.js';
import { renderSharedAlerts, sharedIceAlertItems, sharedWarnings, startSharedAlertFeed } from './shared-alerts.js';
import { startOfficialWarningNotices, warningHealthSummary, warningHealthText } from './official-warning-notices.js?v=warning-details';
import { canReceiveRwisAlert, defaultAlertScope } from './rwis-browser-alerts.js';
import { corridorCatalog } from './cctv-catalog.js';
import { apiUrl, getApiBase } from './config.js';
import { getKmaIconInfo, renderKmaIconSvg } from './kma-icons.js';
import { fetchCctvDirectory, watchCameraProgress } from './cctv-request.js';
import { cameraDirectory, cameraId, catalogCameraEntry, findCameraEntry, updateCameraNavigation } from './cctv-order.js';
import {
  readPageCache,
  writePageCache,
  clearPageCache,
  evaluateCachePolicy,
  currentKstHourKey,
  registerManualRefreshClick,
  extractRoadObsTm,
  readSharedRoadObs,
  writeSharedRoadObs,
  currentRoadRows, SHARED_ROAD_OBS_KEY,
  DEFAULT_FRESH_MS,
  DEFAULT_DWELL_MS,
  OVERVIEW_REFRESH_MS
} from './page-cache.js';
import {
  mountNetHealthMonitor,
  reportApiSuccess,
  reportApiFailure
} from './net-health.js';
import { mountTvGuard } from './tv-guard.js';
import { alertChimeRepeatCount, getActiveAlertChimeCount, mountIceAlertModal, startRepeatingAlertChime, stopAlertChime } from './ice-alert-modal.js';
import {
  forecastArea, formatAwsSource, freshAwsObservation, renderForecastAwsRain, watchAwsObservations
} from './forecast-observations.js';
import {
  RWIS_MASTER,
  RWIS_ROUTE_GEO,
  LEVEL_NAME,
  PROVINCE_LABELS_FIXED,
  COUNTY_LABELS,
  ROUTE_NODES,
  CORRIDOR_MAP_STATIONS,
  trackRoadGaps,
  roadGapMessages,
  SHORT13_MAP_LOCATIONS,
  WATCH_WARNING_REGIONS,
  ZONE_INTEGRATION_MAP,
  indexStationRisks,
  normalizeZoneGrade,
  mergeRwisMetrics,
  parseKmaStampMs,
  advanceVisibilityAlerts,
  VISIBILITY_VALID_MS,
  selectFsmDisplay,
  enrichZonesWithBionda,
  branchAlertItems,
  buildCompactBulletin,
  forecastPrecipitationText,
  extractRegionWarningsMap,
  watchedWarningEntries,
  hasCompleteWarningCoverage,
  updateWarningHistory,
  alignShortTerm6hMatrix,
  buildSpecialBulletinCards,
  buildZoneTempTrendSeries,
  renderMicroSparklineSvg,
  formatStationBasisLabel,
  formatRwisCalloutLines,
  formatRwisSourceStampBits,
  computeMobileBigMapLayout,
  RWIS_MAP_SIZE
} from './rwis-data.js?v=tr1-coverage';

const RWIS_CACHE_KEY = 'weather-watch:cache:rwis:v2';
const RWIS_UI_KEY = 'weather-watch:rwis-ui:v1';
const SETTINGS_KEY = 'weather-watch:settings:v2';
const HOURLY_CACHE_KEY = 'weather-watch:cache:hourly:v4';
const OVERVIEW_CACHE_KEY = 'weather-watch:cache:overview:v2';
const WARN_HISTORY_KEY = 'weather-watch:rwis-warn-history:v1';
const ZONE_HIGHLIGHT_MS = 5000;
const CCTV_CLIENT_TTL_MS = 15 * 60 * 1000; // 서버 /api/cctv 15분 캐시와 정렬 (5분 루프 중복 호출 절감)
const ROAD_TREND_CLIENT_TTL_MS = 10 * 60 * 1000; // 서버 /api/road-obs-trend 10분 Edge 캐시와 정렬
const rwisCacheScope = () => getApiBase() || '__same_origin__';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));

const LEVEL_COLORS = ['#38dbf8', '#facc15', '#fb923c', '#f43f5e'];
const PROV_FILL = {
  '경상남도': '#122943',
  '경상북도': '#10243a',
  '전라북도': '#142d4a',
  '대구광역시': '#1a3754',
  '전라남도': '#10253a'
};
const PROV_FILL_LIGHT = {
  '경상남도': '#f5faf9',
  '경상북도': '#eff6f4',
  '전라북도': '#eaf3f1',
  '대구광역시': '#e3eeec',
  '전라남도': '#eef5f3'
};

function isRwisLightMode() {
  return typeof document !== 'undefined' && !document.body.classList.contains('dark-mode');
}

function loadRwisDarkMode() {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
    if (raw && typeof raw.darkMode === 'boolean') return raw.darkMode;
    return true; // 3개 상황판 공통 기본 모드: 야간모드(dark-mode)
  } catch {
    return true;
  }
}

function loadRwisSoundEnabled() {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || 'null');
    if (raw && typeof raw.sound === 'boolean') return raw.sound;
    return true;
  } catch {
    return true;
  }
}

function loadRwisSoundRepeat(stored) {
  try {
    return alertChimeRepeatCount(JSON.parse((stored === undefined ? localStorage.getItem(SETTINGS_KEY) : stored) || 'null'));
  } catch {
    return alertChimeRepeatCount();
  }
}

function applyRwisDarkMode(on, { persist = false, rerender = true } = {}) {
  const isDark = Boolean(on);
  document.body.classList.toggle('dark-mode', isDark);
  const lbl = $('rwisThemeLabel');
  if (lbl) lbl.textContent = isDark ? '주간모드' : '야간모드';
  const btn = $('rwisThemeBtn');
  if (btn) btn.setAttribute('aria-pressed', String(!isDark));
  if (persist) {
    try {
      const prev = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') || {};
      prev.darkMode = isDark;
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(prev));
    } catch {}
  }
  if (rerender && (state.lastEnriched || state.rwisStatus || state.roadStations.length)) {
    renderAll();
  }
}

function readWarnHistory() {
  try {
    return JSON.parse(localStorage.getItem(WARN_HISTORY_KEY) || 'null') || { activeByRegion: {}, lifted: [] };
  } catch {
    return { activeByRegion: {}, lifted: [] };
  }
}

function saveWarnHistory(hist) {
  try {
    localStorage.setItem(WARN_HISTORY_KEY, JSON.stringify(hist));
  } catch {}
}

function readRwisUiPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(RWIS_UI_KEY) || '{}') || {};
    return {
      showRoadTemps: typeof raw.showRoadTemps === 'boolean' ? raw.showRoadTemps : true,
      showShort13Map: typeof raw.showShort13Map === 'boolean' ? raw.showShort13Map : true
    };
  } catch {
    return { showRoadTemps: true, showShort13Map: true };
  }
}

function saveRwisUiPrefs() {
  try {
    localStorage.setItem(RWIS_UI_KEY, JSON.stringify({
      showRoadTemps: state.showRoadTemps,
      showShort13Map: state.showShort13Map
    }));
  } catch {}
}

const initialUi = readRwisUiPrefs();

let gayaReadings = null;
const state = {
  metric: 'fsm',          // 'fsm' (살얼음) | 'vir' (가시거리)
  dir: 'both',            // 'both' | 'E' (대구↑) | 'S' (광주↓)
  showRoadTemps: initialUi.showRoadTemps,
  showShort13Map: initialUi.showShort13Map,
  mapMode: 'default',
  mapZoom: null,
  mapRotZoom: 1.0,
  mapRotated: false,
  pushedMapViewHistory: false,
  suppressNextPopState: false,
  lastEnriched: null,
  sideTab: 'short6',      // 'short6' (기본 TV 메인) | 'telemetry' | 'cctv'
  showAllStations: false,
  selectedZoneSuffix: null,
  cctvZoneSuffix: null,
  cctvQuery: '',
  cctvFac: 'all',
  rwisStatus: null,
  roadStations: [],
  roadObsTm: '',
  lastRoadObsSyncAt: 0,
  roadTrend: null,
  roadTrendFetchedAt: 0,
  roadRisk: null,
  shortTerm13: null,
  awsByRegion: new Map(),
  warningsPayload: null,
  warningHistory: readWarnHistory(),
  cctvError: '',
  cctvPayload: null,
  cctvFetchedAt: 0,
  fromCache: false,
  lastSyncedAt: 0,
  lastSyncHourKey: null,
  isRevalidating: false,
  dwellTimer: null,
  loadPromise: null,
  hls: null,
  activeCamera: null
};

/* ───────────────────── 좌표 투영 & 노선 지오메트리 ───────────────────── */
const GEO = RWIS_ROUTE_GEO;
const mapX = lon => GEO.proj.x0 + (lon - GEO.proj.lonC) * GEO.proj.cosLat * GEO.proj.scale;
const mapY = lat => GEO.proj.y0 - (lat - GEO.proj.latC) * GEO.proj.scale;
const n1 = v => (Math.round(v * 10) / 10).toFixed(1);
const n2 = v => (Math.round(v * 100) / 100).toFixed(2);

let cachedTrack = null;
function getBaseTrack() {
  if (cachedTrack) return cachedTrack;
  const raw = RWIS_MASTER.points
    .map(p => ({ km: p.km, x: mapX(p.lon), y: mapY(p.lat) }))
    .sort((a, b) => (a.km - b.km) || (a.x - b.x));
  const verts = [];
  for (const v of raw) {
    const last = verts[verts.length - 1];
    if (last && Math.abs(last.km - v.km) < 1e-6 && Math.hypot(last.x - v.x, last.y - v.y) < 2) continue;
    verts.push({ km: v.km, x: v.x, y: v.y, pinned: false });
  }
  const bounds = [];
  for (const z of RWIS_MASTER.zones) { bounds.push(z.startKm, z.endKm); }
  for (const km of [...new Set(bounds)].sort((a, b) => a - b)) {
    const hit = verts.find(v => Math.abs(v.km - km) < 1e-6);
    if (hit) { hit.pinned = true; continue; }
    for (let i = 0; i < verts.length - 1; i++) {
      const a = verts[i], b = verts[i + 1];
      if (a.km < km && b.km > km) {
        const t = (km - a.km) / (b.km - a.km);
        verts.splice(i + 1, 0, { km, x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, pinned: true });
        break;
      }
    }
  }
  let cur = verts;
  for (let pass = 0; pass < 2; pass++) {
    const next = cur.map(v => ({ ...v }));
    for (let i = 1; i < cur.length - 1; i++) {
      if (cur[i].pinned) continue;
      next[i].x = cur[i - 1].x * 0.25 + cur[i].x * 0.5 + cur[i + 1].x * 0.25;
      next[i].y = cur[i - 1].y * 0.25 + cur[i].y * 0.5 + cur[i + 1].y * 0.25;
    }
    cur = next;
  }
  cachedTrack = cur;
  return cur;
}

function sceneHeight(stage) {
  const { width, height } = RWIS_MAP_SIZE;
  if (!stage?.clientWidth || !stage.clientHeight) return height;
  const fitStage = state.mapMode === 'only'
    ? stage.clientWidth >= 850
    : matchMedia('(min-width: 1321px) and (min-height: 768px)').matches;
  if (!fitStage) return height;
  return Math.max(340, Math.round(width * stage.clientHeight / stage.clientWidth));
}

function buildSceneTransform(h = RWIS_MAP_SIZE.height, calloutGutter = 0) {
  const { width: w, height: defaultHeight } = RWIS_MAP_SIZE;
  const head = 66, foot = 62;
  const compact = Math.min(1, (h - head - foot) / (defaultHeight - head - foot));
  const fit = {
    l: 156,
    r: 156,
    t: calloutGutter ? calloutGutter + 64 : Math.max(42, 94 * compact),
    b: calloutGutter ? calloutGutter + 64 : Math.max(42, 56 * compact)
  };
  const base = getBaseTrack();
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of base) {
    if (p.x < x0) x0 = p.x;
    if (p.x > x1) x1 = p.x;
    if (p.y < y0) y0 = p.y;
    if (p.y > y1) y1 = p.y;
  }
  const rect = { x: 0, y: head, w, h: h - head - foot };
  const availW = rect.w - fit.l - fit.r;
  const availH = rect.h - fit.t - fit.b;
  const sy = Math.min(availW / (x1 - x0), availH / (y1 - y0));
  const sx = calloutGutter || h < defaultHeight ? availW / (x1 - x0) : sy;
  const tx = rect.x + fit.l + availW / 2;
  const ty = rect.y + fit.t + availH / 2;
  const rcx = (x0 + x1) / 2;
  const rcy = (y0 + y1) / 2;
  const map = (x, y) => ({ x: tx + (x - rcx) * sx, y: ty + (y - rcy) * sy });
  const o = map(0, 0);
  const matrix = `matrix(${sx.toFixed(5)} 0 0 ${sy.toFixed(5)} ${n1(o.x)} ${n1(o.y)})`;
  const dockY = y => head + (y - head) * compact;
  return { w, h, head, foot, rect, compact, map, matrix, base, dockY };
}

function pointAtKm(km, track) {
  for (let i = 0; i < track.length - 1; i++) {
    const a = track[i], b = track[i + 1];
    if (km >= a.km - 1e-6 && km <= b.km + 1e-6) {
      const t = Math.min(1, Math.max(0, (km - a.km) / ((b.km - a.km) || 1)));
      return {
        x: a.x + (b.x - a.x) * t,
        y: a.y + (b.y - a.y) * t,
        tangent: Math.atan2(b.y - a.y, b.x - a.x)
      };
    }
  }
  const last = track[track.length - 1];
  return { x: last.x, y: last.y, tangent: 0 };
}

function zonePoints(zone, track) {
  const pts = [];
  for (const v of track) {
    if (v.km >= zone.startKm - 1e-6 && v.km <= zone.endKm + 1e-6) pts.push(v);
  }
  if (pts.length < 2) {
    pts.push(pointAtKm(zone.startKm, track), pointAtKm(zone.endKm, track));
  }
  return pts;
}

function offsetPolyline(screenPts, offsetPx) {
  if (!offsetPx || screenPts.length < 2) return screenPts;
  return screenPts.map((p, i) => {
    const prev = screenPts[Math.max(0, i - 1)];
    const next = screenPts[Math.min(screenPts.length - 1, i + 1)];
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    const len = Math.hypot(dx, dy) || 1;
    // Left-hand normal (-dy/len, dx/len)
    return { x: p.x + (-dy / len) * offsetPx, y: p.y + (dx / len) * offsetPx };
  });
}

function polyPath(pts) {
  return pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${n1(p.x)} ${n1(p.y)}`).join('');
}

function parseTm12ToMs(tmStr) {
  const clean = String(tmStr || '').replace(/\D/g, '').slice(0, 12);
  if (clean.length !== 12) return NaN;
  return Date.parse(`${clean.slice(0, 4)}-${clean.slice(4, 6)}-${clean.slice(6, 8)}T${clean.slice(8, 10)}:${clean.slice(10, 12)}:00+09:00`);
}

function getRoadObsAgeMs(nowMs = Date.now()) {
  const tm = state.roadObsTm || extractRoadObsTm(state.roadStations);
  const ms = parseTm12ToMs(tm);
  return Number.isFinite(ms) ? Math.max(0, nowMs - ms) : Infinity;
}

function applyIncomingRoadObs(list, explicitTm = '', { isLive = true } = {}) {
  if (!Array.isArray(list) || !list.length) return false;
  const synced = writeSharedRoadObs({ line: '14', tm1: explicitTm, stations: list });
  const bestStations = synced?.stations ?? currentRoadRows(list, explicitTm);
  if (!bestStations.length && !synced?.tm1) return false;
  const bestTm = synced?.tm1 || extractRoadObsTm(bestStations, explicitTm);
  const curTm = state.roadObsTm || extractRoadObsTm(state.roadStations);
  if (curTm && bestTm && bestTm < curTm) return false;
  const changed = !state.roadStations.length || bestTm !== curTm || bestStations !== state.roadStations;
  state.roadStations = bestStations;
  if (bestTm) state.roadObsTm = bestTm;
  if (isLive) state.lastRoadObsSyncAt = Date.now();
  return changed;
}

function formatKstHm(msOrIso) {
  if (!msOrIso) return '';
  if (typeof msOrIso === 'string' && /^\d{12}$/.test(msOrIso)) {
    return `${msOrIso.slice(4, 6)}-${msOrIso.slice(6, 8)} ${msOrIso.slice(8, 10)}:${msOrIso.slice(10, 12)}`;
  }
  const ms = typeof msOrIso === 'number' ? msOrIso : Date.parse(msOrIso);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms + 9 * 3600000);
  const p = v => String(v).padStart(2, '0');
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

let mapClockTimer;

function updateMapClock() {
  clearTimeout(mapClockTimer);
  if (state.mapMode !== 'only' || document.hidden) return;
  const now = Date.now();
  const clock = $('rwisMapClockTime');
  if (clock) clock.textContent = formatKstHm(now).slice(6);
  mapClockTimer = setTimeout(updateMapClock, 60000 - now % 60000);
}

function zoneSourcesLabel(zone) {
  if (state.metric === 'vir') {
    const { liveLevel, analysisLevel, mergedFrom } = zone.vir;
    const levels = level => Number.isFinite(level) ? `${LEVEL_NAME[level]}(${level})` : '자료 없음';
    const vrTime = formatKstHm(zone.vir.slot ?? zone.vir.heldSlot ?? getRwisCore()?.tm?.VR);
    const fogTime = formatKstHm(state.roadRisk?.sources?.fogTmKst);
    const used = mergedFrom ? '012 FOG 참고' : Number.isFinite(liveLevel) ? 'RWIS VIR 적용' : '등급 미수신';
    return `RWIS VIR ${levels(liveLevel)} ${vrTime} · 012 FOG ${levels(analysisLevel)} ${fogTime} · ${used}`;
  }
  const { liveLevel, analysisLevel } = zone.fsm;
  const collected = sharedReport?.zones[zone.suffix];
  const tm = getRwisCore()?.tm;
  const fsmSlot = currentFsmDisplay()?.slot ?? (collected ? collected.slot : typeof tm === 'string' ? tm : tm?.FR);
  const frgSlot = collected ? collected.frgSlot : state.roadRisk?.sources?.frgTmKst || state.roadRisk?.tmKst;
  const label = (level, slot) => Number.isFinite(level)
    ? `${LEVEL_NAME[level]}(${level}) ${formatKstHm(slot).slice(6) || '시각 미상'}` : '자료 없음';
  const frgLabel = ZONE_INTEGRATION_MAP[zone.suffix]?.stnIds.length
    ? Number.isFinite(analysisLevel) ? label(analysisLevel, frgSlot) : '미수신'
    : '비교 대상 없음';
  const source = Number.isFinite(liveLevel) ? 'FSM' : Number.isFinite(analysisLevel) ? 'FRG' : '';
  return `FSM ${label(liveLevel, fsmSlot)} · FRG ${frgLabel}${source ? ' · ' + source + ' 적용' : ''}`;
}

function getZoneLevel(zone) {
  const bucket = state.metric === 'vir' ? zone.vir : zone.fsm;
  if (state.dir === 'E') return bucket.E;
  if (state.dir === 'S') return bucket.S;
  return bucket.max;
}

function isHeldZone(zone, enriched) {
  if (state.metric === 'vir') return holdsVisibility(zone);
  return sharedReport ? !enriched.fsmDisplay && Boolean(sharedDelayed || sharedReport.zones[zone.suffix]?.held)
    : zone.fsm.hasLive && getRwisCore()?.sources?.FR?.status === 'held';
}

function getZoneRawLevel(zone) {
  const bucket = state.metric === 'vir' ? zone.vir : zone.fsm;
  if (!bucket || bucket.missing) return null;
  const delayed = state.metric === 'vir' ? holdsVisibility(zone) : sharedDelayed || sharedReport?.zones?.[zone.suffix]?.held;
  if (state.dir === 'E') return delayed && bucket.rawE === 0 ? null : bucket.rawE;
  if (state.dir === 'S') return delayed && bucket.rawS === 0 ? null : bucket.rawS;
  if (bucket.rawMax === 0 && (bucket.rawE == null || bucket.rawS == null || bucket.complete === false || delayed)) return null;
  return bucket.rawMax;
}

function holdsVisibility(zone) {
  if (!zone.vir.hasLive) return false;
  if (zone.vir.held) return true;
  return zone.vir.slot !== null
    ? sharedDelayed
    : ['held', 'fallback'].includes(getRwisCore()?.sources?.VR?.status) || getRwisCore()?.tmFallback?.VR === true;
}

function getRwisCore() {
  if (!state.rwisStatus) return null;
  if (state.rwisStatus.rwis) return state.rwisStatus.rwis;
  if (state.rwisStatus.kind === 'rwis' || Array.isArray(state.rwisStatus.zones)) return state.rwisStatus;
  return null;
}

function currentFsmDisplay() {
  return sharedReport ? selectFsmDisplay(getRwisCore(), sharedReport.fsmDisplay) : null;
}

function getEnriched({ forAlerts = false } = {}) {
  const core = getRwisCore();
  const rwisZones = core?.zones || [];
  const fsmDisplay = forAlerts ? null : currentFsmDisplay();
  return { ...enrichZonesWithBionda({
    rwisZones,
    roadStations: state.roadStations,
    roadObsTime: state.roadObsTm,
    roadRisk: state.roadRisk,
    shortTerm13: state.shortTerm13,
    collectedZones: fsmDisplay ? Object.fromEntries(Object.entries(fsmDisplay.zones).map(([id, zone]) =>
      [id, { ...zone, frgLevel: sharedReport.zones[id]?.frgLevel }])) : sharedReport?.zones,
    collectedVisibility: sharedReport?.visibilityZones
  }), fsmDisplay };
}

function showDetailedRwisMap(stage) {
  const zoom = state.mapRotated ? state.mapRotZoom : state.mapZoom;
  return isCompactBigMapActive() ? (zoom ?? 2) > 1.05 : stage.clientWidth >= 850;
}

function mapSceneLayout(stage) {
  const height = sceneHeight(stage);
  const detailedMap = showDetailedRwisMap(stage);
  const showClock = state.mapMode === 'only';
  const largeCallouts = showClock && stage.clientWidth >= 1100 && height >= 680
    && state.showRoadTemps && state.roadStations.length > 0;
  return { height, detailedMap, largeCallouts, showClock, key: `${height}:${detailedMap}:${largeCallouts}:${showClock}` };
}

function currentRwisLinks(enriched) {
  const core = getRwisCore();
  const metric = state.metric;
  const code = metric === 'vir' ? 'VR' : 'FR';
  const tm = typeof core?.tm === 'string' && code === 'FR' ? core.tm : core?.tm?.[code];
  const slot = /^\d{12}$/.test(tm) ? parseTm12ToMs(tm) : Date.parse(tm);
  const age = Date.now() - slot;
  const displayedFsm = metric === 'fsm' ? enriched.fsmDisplay : null;
  const official = metric === 'vir' ? sharedReport?.visibilityZones : displayedFsm?.zones ?? sharedReport?.zones;
  const maxAge = (metric === 'vir' ? 35 : 25) * 60000;
  const records = new Map();
  if (!Number.isFinite(age) || age < 0 || age > maxAge || (sharedDelayed && !displayedFsm) ||
      core?.sources?.[code]?.status === 'held' || core?.sources?.[code]?.status === 'unavailable') return records;

  const byZone = new Map(enriched.zones.map(zone => [zone.suffix, zone]));
  for (const row of core.zones || []) {
    const zone = byZone.get(row.suffix);
    const info = row[metric];
    const direction = row.dir;
    if (!zone || !['E', 'S'].includes(direction) || !info?.linkGrades?.length) continue;
    if (zone[metric].held || (metric === 'vir' && row.virHeldSlot)) continue;
    if (sharedReport) {
      const authority = official?.[zone.suffix];
      if (!authority || authority.source !== metric.toUpperCase() || authority.held ||
          authority.slot !== slot || authority[direction] !== info.level) continue;
    }
    const expected = direction === 'E' ? zone[metric].rawE : zone[metric].rawS;
    if (expected !== info.level) continue;
    const links = info.linkGrades.map(([id, level]) => ({ id, level, geometry: RWIS_LINK_GEOMETRY[id] }));
    if (links.some(link => !link.geometry)) continue;
    if (!records.has(zone.suffix)) records.set(zone.suffix, {});
    records.get(zone.suffix)[direction] = { links, slot };
  }
  return records;
}

function approximateLinkKm(coord, track) {
  const x = mapX(coord[0]);
  const y = mapY(coord[1]);
  let bestDistance = Infinity;
  let km = null;
  for (let i = 1; i < track.length; i++) {
    const a = track[i - 1];
    const b = track[i];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1)));
    const distance = Math.hypot(x - a.x - t * dx, y - a.y - t * dy);
    if (distance >= bestDistance) continue;
    bestDistance = distance;
    km = a.km + t * (b.km - a.km);
  }
  // 1900 투영 단위/위도 도, 약 111km/도. 본선 기준점에서 0.5km 넘으면 환산 생략.
  return bestDistance <= GEO.proj.scale * .5 / 111 ? km : null;
}

function linkMileageLabel(link, track) {
  const from = approximateLinkKm(link.geometry[0], track);
  const to = approximateLinkKm(link.geometry.at(-1), track);
  if (from === null || to === null) return '지도 환산 이정 없음';
  const start = Math.min(from, to).toFixed(1);
  const end = Math.max(from, to).toFixed(1);
  return `약 ${start}${start === end ? '' : '–' + end}km`;
}

function drawRwisLinkPaths({ links, slot }, direction, G, casing, selectedCasing, zone, isLight, drawnLinks) {
  const lane = state.dir === 'both' ? 8 : 16;
  const shapes = [];
  const details = [];
  const centerlines = [];
  for (const link of links) {
    const key = `${direction}:${link.id}`;
    if (drawnLinks.has(key)) continue;
    drawnLinks.add(key);
    const points = link.geometry.map(([lon, lat]) => G.map(mapX(lon), mapY(lat)));
    const d = polyPath(state.dir === 'both' ? offsetPolyline(points, -8) : points);
    centerlines.push(d);
    const color = link.level === null ? '#64748b' : isLight && link.level === 0 ? '#0891b2' : LEVEL_COLORS[link.level];
    shapes.push(`<path class="rwis-link-segment" data-link="${esc(link.id)}" data-direction="${direction}" data-level="${link.level ?? ''}" d="${d}" fill="none" stroke="${color}" stroke-width="${lane}" stroke-linejoin="round" pointer-events="none"/>`);
    if (link.level > 0) {
      const label = `${direction === 'E' ? '대구방향' : '광주방향'} ${LEVEL_NAME[link.level]} · ${linkMileageLabel(link, G.base)} · 링크 ${link.id} · ${formatKstHm(slot)} KST`;
      details.push(`<path class="rwis-link-hit" data-zone="${zone.suffix}" data-link="${esc(link.id)}" role="button" tabindex="0" aria-label="${esc(label)}" d="${d}" fill="none" stroke="transparent" stroke-width="${lane + 9}"><title>${esc(label)}</title></path>`);
    }
  }
  const casingPath = centerlines.join(' ');
  const highlight = selectedCasing ? ` class="rwis-zone-highlight" style="stroke:${selectedCasing};stroke-width:${lane + 7}"` : '';
  return [`<path${highlight} d="${casingPath}" fill="none" stroke="${casing}" stroke-width="${lane + 4}" stroke-linejoin="round" pointer-events="none"/>`, ...shapes, ...details];
}

function renderCompactSummary(heading, dirLabel, runs, allRuns) {
  const { entries, complete, payload } = currentWarningsForBulletin();
  const delayed = !complete || warningHealthSummary(bulletinHealth, bulletinHealthUnavailable).delayed;
  const { warnings, roads } = mapSummaryGroups(runs, delayed ? [] : entries);
  const groups = warnings.length ? warnings : roads;
  const summary = $('rwisCompactSummary');
  const icon = state.metric === 'vir' ? '👁️' : '❄️';
  const lines = groups.slice(0, 2).map(({ level, label, icon: symbol, names }, i) => {
    const title = !i && !warnings.length ? `<strong>${icon} ${heading}</strong>` : '';
    const badge = label ? `${symbol} ${esc(label)}` : LEVEL_NAME[level] || '미확인';
    const more = i === 1 && groups.length > 2 ? `<small>+${groups.length - 2}</small>` : '';
    return `<span class="summary-line">${title}<b class="grade-${level}">${badge}</b><span>${esc(names.join(', '))}</span>${more}</span>`;
  });
  summary.innerHTML = lines.join('');
  summary.setAttribute('aria-label', groups.map(g =>
    (g.label || LEVEL_NAME[g.level] || '미확인') + ' ' + g.names.join(', ')).join(' · ') + ' · 특보와 구간 전체 보기');
  const warningLines = entries.map(e => (delayed || e.held ? '직전 · ' : '') + e.line);
  if (delayed) warningLines.unshift(payload ? '특보 확인 지연' : '특보 확인 중');
  $('rwisSummaryWarnings').innerHTML = (warningLines.length ? warningLines : ['관할 발효 특보 없음'])
    .map(line => `<li>${esc(line)}</li>`).join('');
  $('rwisSummaryDirection').textContent = `${state.metric === 'vir' ? '가시거리' : '도로살얼음'} · ${dirLabel}`;
  $('rwisSummaryRoads').innerHTML = allRuns.map(({ start, end, level, held, fallback }) =>
    `<li>${LEVEL_NAME[level] || '미확인'} · ${esc(start)}↔${esc(end)}${held ? ' (직전)' : fallback ? ' (참고)' : ''}</li>`).join('');
  return warnings;
}

/* ───────────────────── 50인치 TV SVG 노선도 렌더 ───────────────────── */
function renderCorridorMap(enriched) {
  const stage = $('rwisMapStage');
  if (!stage) return;
  state.lastEnriched = enriched;
  const prevScrollLeft = stage.scrollLeft;
  const prevScrollTop = stage.scrollTop;
  const { height, detailedMap, largeCallouts, showClock, key } = mapSceneLayout(stage);
  const cardWidth = largeCallouts ? 204 : 224;
  const cardHeight = 58;
  const cardScale = largeCallouts ? 1.85 : 1;
  const cardGap = 16;
  const renderedCardWidth = cardWidth * cardScale;
  const renderedCardHeight = cardHeight * cardScale;
  const calloutGutter = largeCallouts ? renderedCardHeight + cardGap : 0;
  const weatherInset = calloutGutter + 24;
  const G = buildSceneTransform(height, calloutGutter);
  const sourceLinks = currentRwisLinks(enriched);
  state.mapRenderLayout = key;
  const metricLabel = state.metric === 'vir' ? '가시거리' : '살얼음';
  const dirLabel = state.dir === 'E' ? '대구 방향' : state.dir === 'S' ? '광주 방향' : '양방향 최고등급';
  const counts = [0, 0, 0, 0];
  const allRuns = sectionRuns(enriched.zones.map(zone => {
    const level = getZoneRawLevel(zone);
    if (level !== null) counts[level]++;
    return { name: zone.name, level, held: level !== null && isHeldZone(zone, enriched),
      fallback: level !== null && Boolean(zone[state.metric].mergedFrom) };
  }));
  const alerts = allRuns.filter(r => r.level >= 2 || r.level == null);
  const runs = alerts.length ? alerts : allRuns;
  const missingZones = enriched.zones.length - counts.reduce((sum, n) => sum + n, 0);

  const rwisCore = getRwisCore();
  const rwisTmObj = rwisCore?.tm;
  const sharedFrSlot = enriched.fsmDisplay?.slot ?? sharedReport?.sources.fsm.lastReceivedSlot;
  const frRaw = sharedReport
    ? (Number.isFinite(sharedFrSlot) ? new Date(sharedFrSlot).toISOString() : '')
    : typeof rwisTmObj === 'string' ? rwisTmObj
      : (rwisTmObj?.FR || state.roadRisk?.sources?.frgTmKst || state.roadRisk?.tmKst || '');
  const vrRaw = sharedReport?.sources.vir?.lastReceivedSlot ?? rwisTmObj?.VR ?? '';
  const rwisTmRaw = state.metric === 'vir' ? (vrRaw || frRaw) : (frRaw || vrRaw);
  const effectiveRoadTm = state.roadObsTm || extractRoadObsTm(state.roadStations);
  const syncStamp = formatKstHm(state.lastSyncedAt) || formatKstHm(effectiveRoadTm) || formatKstHm(rwisTmRaw);
  const roadHm = effectiveRoadTm ? formatKstHm(effectiveRoadTm).slice(6) : '';
  const frHm = frRaw ? formatKstHm(frRaw).slice(6) : '';
  const vrHm = vrRaw ? formatKstHm(vrRaw).slice(6) : '';
  const nowMs = Date.now();
  const roadAgeMin = Math.floor(getRoadObsAgeMs(nowMs) / 60000);
  const frMs = sharedReport ? (sharedFrSlot ?? NaN) : parseTm12ToMs(frRaw);
  const vrMs = typeof vrRaw === 'number' ? vrRaw : parseTm12ToMs(vrRaw);
  const frAgeMin = Number.isFinite(frMs) ? Math.max(0, Math.floor((nowMs - frMs) / 60000)) : Infinity;
  const vrAgeMin = Number.isFinite(vrMs) ? Math.max(0, Math.floor((nowMs - vrMs) / 60000)) : Infinity;
  const baseBits = formatRwisSourceStampBits({
    roadHm,
    roadAgeMin,
    frHm,
    frAgeMin,
    vrHm,
    vrAgeMin,
    metric: state.metric
  });
  const stampHeadline = syncStamp
    ? `갱신 ${syncStamp}${baseBits.length ? ` (${baseBits.join(' · ')})` : ''}`
    : '수신 중';
  const isLight = isRwisLightMode();
  const out = [];
  out.push('<div id="rwisSvgSizer" class="rwis-svg-sizer">');
  out.push(`<svg id="rwisCorridorSvg" xmlns="http://www.w3.org/2000/svg" width="${G.w}" height="${G.h}" viewBox="0 0 ${G.w} ${G.h}" data-map-detail="${detailedMap ? 'links' : 'ic'}" role="img" aria-label="광주대구선 ${metricLabel} 노선 지도">`);
  out.push(`<defs>
    <linearGradient id="rwPaper" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${isLight ? '#eef5f4' : '#0b1829'}"/><stop offset="100%" stop-color="${isLight ? '#e2eeec' : '#081322'}"/>
    </linearGradient>
    <linearGradient id="rwSea" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${isLight ? '#e4f0ee' : '#081424'}"/><stop offset="55%" stop-color="${isLight ? '#ecf5f3' : '#0c1d33'}"/><stop offset="100%" stop-color="${isLight ? '#dfece9' : '#091628'}"/>
    </linearGradient>
    <radialGradient id="rwAmbient" cx="52%" cy="46%" r="58%">
      <stop offset="0%" stop-color="${isLight ? '#ffffff' : '#1d446e'}" stop-opacity="${isLight ? '0.52' : '0.22'}"/>
      <stop offset="100%" stop-color="${isLight ? '#dfece9' : '#081424'}" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="rwCalloutBg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${isLight ? '#ffffff' : '#0f333d'}" stop-opacity="0.98"/>
      <stop offset="100%" stop-color="${isLight ? '#f2f8f7' : '#071b24'}" stop-opacity="0.99"/>
    </linearGradient>
    <linearGradient id="rwWeatherPillBg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${isLight ? '#ffffff' : '#0f2540'}" stop-opacity="0.98"/>
      <stop offset="100%" stop-color="${isLight ? '#f3f8f7' : '#081628'}" stop-opacity="0.99"/>
    </linearGradient>
    <clipPath id="rwClip"><rect x="0" y="${G.rect.y}" width="${G.rect.w}" height="${G.rect.h}"/></clipPath>
    <filter id="rwGlow" x="-20%" y="-20%" width="140%" height="140%">
      <feGaussianBlur stdDeviation="7" result="b"/>
      <feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>
    <filter id="rwShadow" x="-15%" y="-15%" width="130%" height="130%">
      <feDropShadow dx="0" dy="${isLight ? '2' : '2.5'}" stdDeviation="${isLight ? '2.5' : '3'}" flood-color="${isLight ? '#0f3436' : '#020813'}" flood-opacity="${isLight ? '0.18' : '0.88'}"/>
    </filter>
  </defs>`);

  // Canvas paper
  out.push(`<rect x="0" y="0" width="${G.w}" height="${G.h}" fill="url(#rwPaper)"/>`);

  // Summary and count strip for TV and PNG reports.
  out.push(`<rect x="0" y="0" width="${G.w}" height="${G.head}" fill="${isLight ? '#eef5f4' : '#0a1626'}"/>`);
  out.push(`<line x1="0" y1="${G.head}" x2="${G.w}" y2="${G.head}" stroke="${isLight ? '#bfd3cf' : '#1d3552'}" stroke-width="1.5"/>`);
  const stampColor = isLight ? '#35585b' : '#8fb2d4';
  const heading = (state.metric === 'vir' ? '가시거리' : '도로살얼음') +
    (alerts.some(r => r.level >= 2) ? ' 위험구간' : ' 구간 현황');
  const activeWarnings = renderCompactSummary(heading, dirLabel, runs, allRuns);
  const chipWidth = 96;
  const columns = Math.ceil(runs.length / 2);
  const leftWidth = G.w - 2 * 28 - 4 * (chipWidth + 9) - (showClock ? 190 : 0);
  const titleWidth = columns > 3 ? 0 : 218;
  const cell = Math.min(390, (leftWidth - titleWidth) / Math.max(1, columns));
  const textColor = isLight ? '#122f39' : '#ebf5ff';
  const summaryLabel = activeWarnings.length ? '관할 기상특보' : `${heading} · ${dirLabel}`;
  out.push(`<g id="rwisSectionSummary" aria-label="${summaryLabel}">`);
  if (activeWarnings.length) {
    activeWarnings.slice(0, 2).forEach(({ label, level, names }, i) => {
      const more = i === 1 && activeWarnings.length > 2 ? ` 외 ${activeWarnings.length - 2}건` : '';
      const text = `${label} · ${names.join(', ')}${more}`;
      const size = Math.min(23, leftWidth / text.length);
      const y = activeWarnings.length === 1 ? 41 : 25 + i * 29;
      const color = isLight ? (level === 3 ? '#be123c' : '#92400e') : (level === 3 ? '#fda4af' : '#fde047');
      out.push(`<text x="28" y="${y}" font-size="${size}" font-weight="900" fill="${color}">${esc(text)}</text>`);
    });
  } else if (titleWidth) out.push(`<text x="28" y="41" font-size="22" font-weight="900" fill="${textColor}">${heading}</text>`);
  if (!activeWarnings.length) runs.forEach(({ start, end, level, held, fallback }, index) => {
    const col = level == null ? '#64748b' : isLight && level === 0 ? '#0369a1' : LEVEL_COLORS[level];
    const label = LEVEL_NAME[level] || '미확인';
    const note = held ? '직전' : fallback ? (state.metric === 'vir' ? '참고' : '자체예측 참고') : '';
    const span = `${start}↔${end}${note ? ' · ' + note : ''}`;
    const x = 28 + titleWidth + Math.floor(index / 2) * cell;
    const y = runs.length === 1 ? 33 : index % 2 === 0 ? 18 : 48;
    const tag = level == null ? 64 : 50;
    const ink = level === 3 || level == null || (isLight && level === 0) ? '#fff' : '#102033';
    const size = Math.min(21, (cell - tag - 18) /
      Array.from(span).reduce((n, c) => n + (c === ' ' ? .3 : /[A-Z]/.test(c) ? .66 : 1), 0));
    out.push(`<g transform="translate(${x} ${y})"><title>${metricLabel} · ${dirLabel} · ${esc(span)} ${label}</title>
      <rect x="0" y="-12" width="${tag}" height="24" rx="6" fill="${col}"/>
      <text x="${tag/2}" y="6" font-size="17" font-weight="900" fill="${ink}" text-anchor="middle">${label}</text>
      <text x="${tag+9}" y="${size*.34}" font-size="${size}" font-weight="800" fill="${textColor}">${esc(span)}</text></g>`);
  });
  out.push('</g>');

  // Right-side TV level count pills inside SVG header
  const allMissing = missingZones === enriched.zones.length;
  const chipSpecs = [
    { lv: 3, label: '위험', count: counts[3] },
    { lv: 2, label: '주의', count: counts[2] },
    { lv: 1, label: '관심', count: counts[1] },
    { lv: 0, label: allMissing ? '미수신' : '안전', count: allMissing ? missingZones : counts[0], muted: allMissing }
  ];
  let cx = G.w - 28;
  for (let i = chipSpecs.length - 1; i >= 0; i--) {
    const cs = chipSpecs[i];
    const cw = chipWidth;
    cx -= cw;
    const col = cs.muted ? '#64748b' : (isLight && cs.lv === 0 ? '#0284c7' : isLight && cs.lv === 1 ? '#ca8a04' : LEVEL_COLORS[cs.lv]);
    const active = cs.count > 0 && !cs.muted;
    const blinkCls = active && cs.lv >= 3 ? ' class="rwis-zone-blink-danger"' : active && cs.lv === 2 ? ' class="rwis-zone-blink-caution"' : '';
    out.push(`<g${blinkCls}>`);
    out.push(`<rect x="${cx}" y="12" width="${cw}" height="42" rx="10" fill="${active ? col : (isLight ? '#ffffff' : '#0f2035')}" fill-opacity="${active ? (isLight ? '0.16' : '0.2') : (isLight ? '0.96' : '0.85')}" stroke="${active ? col : (isLight ? '#c2d5d1' : '#263f5d')}" stroke-width="${active ? '2' : '1.2'}"/>`);
    out.push(`<circle cx="${cx + 14}" cy="33" r="5" fill="${col}"/>`);
    out.push(`<text x="${cx + 25}" y="39" fill="${isLight ? '#0f292c' : '#d9e8f8'}" font-size="16" font-weight="800">${cs.label}</text>`);
    out.push(`<text x="${cx + cw - 10}" y="40" text-anchor="end" fill="${active ? col : (isLight ? '#5d7b7e' : '#7896b6')}" font-size="20" font-weight="900">${cs.count}</text>`);
    out.push(`</g>`);
    cx -= 9;
  }
  if (showClock) {
    const clockX = cx - 181;
    out.push(`<g id="rwisMapClock" role="timer" aria-label="현재 시각" transform="translate(${clockX} 0)">
      <rect x="0" y="12" width="174" height="42" rx="10" fill="${isLight ? '#ffffff' : '#111f30'}" stroke="${isLight ? '#c2d5d1' : '#34516d'}" stroke-width="1.2"/>
      <text x="14" y="37" fill="${stampColor}" font-size="12.5" font-weight="800">현재 시각</text>
      <text id="rwisMapClockTime" x="159" y="43" text-anchor="end" fill="${isLight ? '#0b2427' : '#f3f8ff'}" font-size="28" font-weight="850" style="font-variant-numeric:tabular-nums">${formatKstHm(nowMs).slice(6)}</text>
    </g>`);
  }

  // ── Precompute Overlay Items (지시선 하위 레이어 분리 렌더링을 위한 좌표 선계산) ──
  const LABEL_OFFSET = {
    '함양IC':   { dx: -82, dy: -48 },
    '함양JC':   { dx: 82,  dy: 28 },
    '거창IC':   { dx: -76, dy: -16 },
    '살피재TN': { dx: 10,  dy: 46 },
    '가조IC':   { dx: -24, dy: -46 },
    '가조TN':   { dx: 6,   dy: 48 },
    '가야1TN':  { dx: -12, dy: -50 },
    '가야3TN':  { dx: 44,  dy: -44 },
    '해인사IC': { dx: -16, dy: 52 },
    '고령IC':   { dx: 26,  dy: 54 },
    '동고령IC': { dx: -52, dy: -46 },
    '고령JC':   { dx: 92,  dy: 30 },
    '옥포JC':   { dx: 82,  dy: -34 }
  };

  const nodeRenderList = ROUTE_NODES.map(node => {
    const pb = pointAtKm(node.km, G.base);
    const q = G.map(pb.x, pb.y);
    const off = LABEL_OFFSET[node.name] || { dx: 0, dy: node.side > 0 ? -42 : 44 };
    const lx = Math.max(76, Math.min(G.w - 76, q.x + off.dx));
    const ly = Math.max(G.rect.y + 30, Math.min(G.rect.y + G.rect.h - 32, q.y + off.dy * Math.max(.72, G.compact)));
    const isTn = node.kind === 'tn';
    const isJc = node.kind === 'jc';
    const fontSize = isTn ? 17 : 22;
    const pillW = Math.max(84, node.name.length * (isTn ? 14.5 : 19) + 26);
    const pillH = node.sub ? 48 : (isTn ? 28 : 34);
    return { node, q, lx, ly, isTn, isJc, fontSize, pillW, pillH };
  });

  const short13RenderList = [];
  if (state.showShort13Map && Array.isArray(state.shortTerm13?.regions) && state.shortTerm13.regions.length) {
    const regMap = new Map(state.shortTerm13.regions.map(r => [String(r.id), r]));
    const curHourMs = Math.floor(Date.now() / 3600000) * 3600000;
    const pickCurHour = (hours = []) => {
      if (!hours.length) return null;
      let best = hours[0];
      let bestDiff = Infinity;
      for (const h of hours) {
        const ms = Date.parse(h?.time || '');
        if (Number.isFinite(ms)) {
          const diff = Math.abs(ms - curHourMs);
          if (diff < bestDiff) {
            bestDiff = diff;
            best = h;
          }
        }
      }
      return best;
    };

    for (const loc of SHORT13_MAP_LOCATIONS) {
      const reg = regMap.get(loc.id);
      const curH = reg ? pickCurHour(reg.hours) : null;
      if (!curH || curH.temp === null || curH.temp === undefined || curH.temp === '' || !Number.isFinite(Number(curH.temp))) continue;

      const forecastTemp = Number(curH.temp);
      const tVal = Math.round(forecastTemp);
      const iconInfo = getKmaIconInfo(curH);
      const q = G.map(mapX(loc.lon), mapY(loc.lat));
      const px = Math.max(54, Math.min(G.w - 54, q.x + (loc.dx || 0)));
      const py = Math.max(G.rect.y + weatherInset, Math.min(G.rect.y + G.rect.h - weatherInset, q.y + (loc.dy || 0) * Math.max(.68, G.compact)));

      const isWet = Boolean(curH.wet || Number(curH.rainMm) > 0 || Number(curH.snowCm) > 0);
      const isSnow = Number(curH.snowCm) > 0 || String(curH.pty) === '3' || String(curH.pty) === '2';
      const strokeCol = isLight
        ? (isSnow ? '#4f46e5' : isWet ? '#0284c7' : tVal < 0 ? '#e11d48' : tVal === 0 ? '#2563eb' : '#648f8c')
        : (isSnow ? '#818cf8' : isWet ? '#38dbf8' : tVal < 0 ? '#fb7185' : tVal === 0 ? '#60a5fa' : '#4674a3');
      const tempCol = isLight
        ? (tVal < 0 ? '#be123c' : tVal === 0 ? '#1d4ed8' : isWet ? '#0369a1' : '#0b2427')
        : (tVal < 0 ? '#fda4af' : tVal === 0 ? '#93c5fd' : isWet ? '#7ee8ff' : '#ffffff');
      const tempTxt = `${tVal}°`;
      const pillW = tempTxt.length >= 4 ? 92 : 86;
      const pillH = 38;
      const popVal = Number(curH.chance ?? curH.pop ?? 0);

      short13RenderList.push({ forecastAt: formatKstHm(curH.time), loc, q, px, py, forecastTemp, iconInfo, strokeCol, tempCol, tempTxt, pillW, pillH, popVal });
    }
  }

  const isVisibility = state.metric === 'vir';
  const rwisRenderList = [];
  if (state.showRoadTemps && state.roadStations.length) {
    const stnMap = new Map(state.roadStations.map(s => [String(s.stnId), s]));
    const stnRisks = indexStationRisks(state.roadRisk);
    // Four slots fit across the map so the enlarged cards have separate rows outside the route.
    const nextColumn = { top: 0, bottom: 0 };
    const columnStep = renderedCardWidth + cardGap;
    const firstCenter = (G.w - 3 * columnStep) / 2;
    for (const stn of CORRIDOR_MAP_STATIONS) {
      const obs = stnMap.get(stn.stnId) || null;
      const lines = formatRwisCalloutLines(stn, obs, state.metric);
      const isFault = Boolean(lines.isFault);

      const q = G.map(mapX(stn.lon), mapY(stn.lat));
      const dock = stn.dock || { cx: q.x, cy: q.y - 60, row: 'top' };
      const top = dock.row === 'top';
      const halfHeight = renderedCardHeight / 2;
      const inset = halfHeight + (largeCallouts ? cardGap : 5);
      const minY = G.rect.y + inset;
      const maxY = G.rect.y + G.rect.h - inset;
      let dcx = dock.cx;
      let dcy = Math.max(minY, Math.min(maxY, G.dockY(dock.cy)));
      if (largeCallouts) {
        dcx = firstCenter + nextColumn[dock.row] * columnStep;
        dcy = top ? minY : maxY;
        nextColumn[dock.row] += 1;
      }
      const anchorY = dcy + (top ? halfHeight : -halfHeight);

      const iceObs = isVisibility ? null : obs;
      const tr = Number.isFinite(iceObs?.roadTemp) ? iceObs.roadTemp : null;
      const iceLv = isVisibility ? 0 : (normalizeZoneGrade(stnRisks.get(stn.stnId)?.iceLevel) ?? 0);
      const surfCode = Number(iceObs?.surfaceCode) || 0;
      let barCol = isLight ? '#0284c7' : '#38dbf8';
      let subCol = isLight ? '#155e59' : '#a7e8dc';
      let strokeCol = isLight ? 'rgba(2, 132, 199, 0.42)' : 'rgba(56, 219, 248, 0.42)';
      if (isFault) {
        barCol = '#d97706';
        subCol = isLight ? '#92400e' : '#fde68a';
        strokeCol = 'rgba(217, 119, 6, 0.72)';
      } else if (iceLv >= 3 || [4, 5, 13, 15].includes(surfCode) || (tr !== null && tr <= 0.5)) {
        barCol = '#e11d48';
        subCol = isLight ? '#9f1239' : '#fecaca';
        strokeCol = '#e11d48';
      } else if (iceLv === 2 || [3, 6, 11].includes(surfCode) || (tr !== null && tr <= 2.5)) {
        barCol = isLight ? '#ea580c' : '#fb923c';
        subCol = isLight ? '#9a3412' : '#fed7aa';
        strokeCol = isLight ? '#ea580c' : '#fb923c';
      } else if (iceLv === 1 || [2, 7, 12].includes(surfCode) || (tr !== null && tr <= 4.0)) {
        barCol = isLight ? '#ca8a04' : '#facc15';
        subCol = isLight ? '#854d0e' : '#fde68a';
        strokeCol = isLight ? 'rgba(202, 138, 4, 0.58)' : 'rgba(250, 204, 21, 0.58)';
      }

      rwisRenderList.push({ stn, q, dcx, dcy, anchorY, barCol, subCol, strokeCol, lines, iceLv, isFault });
    }
  }

  // Clipped Map Area
  out.push(`<g clip-path="url(#rwClip)">`);
  out.push(`<rect x="0" y="${G.rect.y}" width="${G.rect.w}" height="${G.rect.h}" fill="url(#rwSea)"/>`);
  out.push(`<rect x="0" y="${G.rect.y}" width="${G.rect.w}" height="${G.rect.h}" fill="url(#rwAmbient)"/>`);

  // 1. KOSTAT Province & County Polygons
  out.push(`<g transform="${G.matrix}">`);
  out.push('<g class="provinces">');
  for (const prov of GEO.provinces || []) {
    const pFill = isLight ? (PROV_FILL_LIGHT[prov.name] || '#eff6f4') : (PROV_FILL[prov.name] || '#122840');
    out.push(`<path d="${prov.d}" fill="${pFill}" stroke="${isLight ? '#7ea7a4' : '#4877a8'}" stroke-width="2.6" stroke-opacity="${isLight ? '0.68' : '0.62'}"/>`);
  }
  out.push('</g>');
  out.push('<g class="counties">');
  for (const county of GEO.counties || []) {
    out.push(`<path d="${county.d}" fill="none" stroke="${isLight ? '#8eb3b0' : '#3c628a'}" stroke-width="1.25" stroke-opacity="${isLight ? '0.68' : '0.58'}" stroke-dasharray="4 3"/>`);
  }
  out.push('</g>');
  out.push('</g>');

  // 2. Verified 4 Province Watermarks (전북 · 경남 · 경북 · 대구 — 100% Point-in-Polygon!)
  out.push('<g class="province-labels" aria-hidden="true">');
  for (const [name, pos] of Object.entries(PROVINCE_LABELS_FIXED)) {
    const q = G.map(pos.x, pos.y);
    const px = Math.max(58, Math.min(G.w - 58, q.x));
    const py = Math.max(G.rect.y + 42, Math.min(G.rect.y + G.rect.h - 22, q.y));
    out.push(`<text x="${n1(px)}" y="${n1(py)}" text-anchor="middle" fill="${isLight ? '#4b7876' : '#6390bc'}" fill-opacity="${isLight ? '0.38' : '0.48'}" font-size="34" font-weight="900" letter-spacing="10">${esc(name)}</text>`);
  }
  out.push('</g>');

  // 3. Background Leader-Line Underlay (모든 지시선을 고속도로·이정·시군·15개지역·IC·RWIS 카드 아래 최하위 레이어로 배치!)
  out.push('<g class="map-leader-underlay" aria-hidden="true">');
  for (const item of rwisRenderList) {
    const dashAttr = item.isFault ? ' stroke-dasharray="4 3"' : '';
    out.push(`<line x1="${n1(item.q.x)}" y1="${n1(item.q.y)}" x2="${n1(item.dcx)}" y2="${n1(item.anchorY)}" stroke="${item.barCol}" stroke-width="1.35"${dashAttr} opacity="${isLight ? '0.62' : '0.48'}"/>`);
  }
  for (const s13 of short13RenderList) {
    out.push(`<line x1="${n1(s13.q.x)}" y1="${n1(s13.q.y)}" x2="${n1(s13.px)}" y2="${n1(s13.py)}" stroke="${s13.strokeCol}" stroke-width="1.15" stroke-dasharray="2.5 3" opacity="${isLight ? '0.58' : '0.42'}"/>`);
  }
  for (const nd of nodeRenderList) {
    out.push(`<line x1="${n1(nd.q.x)}" y1="${n1(nd.q.y)}" x2="${n1(nd.lx)}" y2="${n1(nd.ly)}" stroke="${isLight ? '#537e7c' : '#6e98c2'}" stroke-width="1.4" opacity="0.56"/>`);
  }
  out.push('</g>');

  // 4. Intersecting Expressway Branches (통영대전선 · 중부내륙선 · 중부내륙선지선)
  out.push('<g class="branches">');
  for (const node of ROUTE_NODES) {
    if (!node.branch) continue;
    const pb = pointAtKm(node.km, G.base);
    const [a1, a2] = node.branch.a;
    const len = 84;
    const q1 = G.map(pb.x + Math.cos((a1 * Math.PI) / 180) * len, pb.y + Math.sin((a1 * Math.PI) / 180) * len);
    const q2 = G.map(pb.x + Math.cos((a2 * Math.PI) / 180) * len, pb.y + Math.sin((a2 * Math.PI) / 180) * len);
    out.push(`<path d="M${n1(q1.x)} ${n1(q1.y)}L${n1(q2.x)} ${n1(q2.y)}" fill="none" stroke="${isLight ? '#18363a' : '#081322'}" stroke-width="13" stroke-linecap="round" opacity="0.9"/>`);
    out.push(`<path d="M${n1(q1.x)} ${n1(q1.y)}L${n1(q2.x)} ${n1(q2.y)}" fill="none" stroke="#2d8a68" stroke-width="7.5" stroke-linecap="round"/>`);
  }
  out.push('</g>');

  out.push('<g class="corridor-zones">');
  const directions = state.dir === 'both' ? ['E', 'S'] : [state.dir];
  const markers = [];
  const drawnLinks = new Set();
  for (const zone of enriched.zones) {
    const points = zonePoints(zone, G.base).map(p => G.map(p.x, p.y));
    const bucket = state.metric === 'vir' ? zone.vir : zone.fsm;
    const selected = state.selectedZoneSuffix === zone.suffix;
    const centerPath = polyPath(points);
    const linked = sourceLinks.get(zone.suffix);
    const hasSummaryLane = directions.some(direction => !detailedMap || !linked?.[direction]);

    const casing = isLight ? '#163138' : '#050d18';
    const selectedCasing = selected ? (isLight ? '#0f766e' : '#ffffff') : '';
    if (hasSummaryLane) {
      const highlight = selectedCasing ? ` class="rwis-zone-highlight" style="stroke:${selectedCasing};stroke-width:34"` : '';
      out.push(`<path${highlight} d="${centerPath}" fill="none" stroke="${casing}" stroke-width="29" stroke-linecap="round" stroke-linejoin="round"/>`);
    }

    out.push(`<path class="zone-hit" role="button" tabindex="0" aria-label="${esc(zone.name)} 구간 상세" data-zone="${esc(zone.suffix)}" d="${centerPath}" fill="none" stroke="transparent" stroke-width="36" stroke-linecap="round"><title>${esc(zone.name)} (${zone.startKm}–${zone.endKm}km) ${esc(zoneSourcesLabel(zone))}</title></path>`);
    for (const direction of directions) {
      const detail = linked?.[direction];
      const level = direction === 'E' ? bucket.rawE : bucket.rawS;
      if (detail && detailedMap) {
        out.push(...drawRwisLinkPaths(detail, direction, G, casing, selectedCasing, zone, isLight, drawnLinks));
      } else {
        const sideOffset = state.dir !== 'both' ? 0 : direction === 'E' ? -6.5 : 6.5;
        const color = level === null ? '#64748b' : LEVEL_COLORS[level];
        const blink = level >= 3 ? ' class="rwis-zone-blink-danger"' : level === 2 ? ' class="rwis-zone-blink-caution"' : '';
        const path = polyPath(offsetPolyline(points, sideOffset));
        if (level !== null && level >= 2) {
          out.push(`<path${blink} d="${path}" fill="none" stroke="${color}" stroke-width="${sideOffset ? 15 : 24}" stroke-linecap="round" opacity="0.36" pointer-events="none" filter="url(#rwGlow)"/>`);
          const midpoint = pointAtKm((zone.startKm + zone.endKm) / 2, G.base);
          const q = G.map(midpoint.x, midpoint.y);
          markers.push({ zone, direction, level, q, sideOffset });
        }
        out.push(`<path${blink} d="${path}" fill="none" stroke="${color}" stroke-width="${sideOffset ? 10.5 : 18}" stroke-linecap="round" stroke-linejoin="round" pointer-events="none"/>`);
      }
    }


  }
  out.push('</g>');
  for (const { zone, direction, level, q, sideOffset } of markers) {
    const y = q.y + (sideOffset <= 0 ? -19 : 19);
    out.push(`<g class="rwis-summary-marker" transform="translate(${n1(q.x)} ${n1(y)})" pointer-events="none">
      <title>${esc(zone.name)} ${direction === 'E' ? '대구방향' : '광주방향'} ${LEVEL_NAME[level]} · IC–IC 요약</title>
      <path d="M0 -9 9 7H-9Z" fill="${LEVEL_COLORS[level]}" stroke="#142238" stroke-width="2"/>
    </g>`);
  }

  // 6. Corridor Milepost Ticks (100, 110, 140, 150, 160, 170 — 가조IC 131.1k 인접 130k 생략 및 노선 법선 방향 이격)
  out.push('<g class="mileposts" aria-hidden="true">');
  for (const km of [100, 110, 140, 150, 160, 170]) {
    const p = pointAtKm(km, G.base);
    const q = G.map(p.x, p.y);
    const nx = -Math.sin(p.tangent || 0);
    const ny = Math.cos(p.tangent || 0);
    out.push(`<text x="${n1(q.x - nx * 24)}" y="${n1(q.y - ny * 24 + 4)}" text-anchor="middle" fill="${isLight ? '#2c585a' : '#7da3c8'}" font-size="13.5" font-weight="750">${km}k</text>`);
  }
  out.push('</g>');

  // 7. On-Map Origin Anchors (15개 읍·면·동 원점 도트 & 7개 RWIS 관측소 노선 위 센서 비콘)
  out.push('<g class="corridor-anchors" aria-hidden="true">');
  for (const s13 of short13RenderList) {
    out.push(`<circle cx="${n1(s13.q.x)}" cy="${n1(s13.q.y)}" r="3.2" fill="${s13.strokeCol}" stroke="${isLight ? '#ffffff' : '#071322'}" stroke-width="1.3"/>`);
  }
  for (const item of rwisRenderList) {
    out.push(`<circle cx="${n1(item.q.x)}" cy="${n1(item.q.y)}" r="9.5" fill="${item.barCol}" fill-opacity="0.22"/>`);
    out.push(`<circle cx="${n1(item.q.x)}" cy="${n1(item.q.y)}" r="5" fill="${item.barCol}" stroke="#f8fafc" stroke-width="1.7"/>`);
  }
  out.push('</g>');

  // 8. Verified 5 Core County Labels (함양군 · 거창군 · 합천군 · 고령군 · 달성군 — 지시선 위 불투명 마스킹)
  out.push('<g class="county-labels" aria-hidden="true">');
  for (const c of COUNTY_LABELS) {
    const q = G.map(c.x, c.y);
    const px = Math.max(54, Math.min(G.w - 54, q.x));
    const py = Math.max(G.rect.y + 28, Math.min(G.rect.y + G.rect.h - 18, q.y));
    const w = c.name.length * 16 + 22;
    out.push(`<rect x="${n1(px - w / 2)}" y="${n1(py - 20)}" width="${w}" height="28" rx="8" fill="${isLight ? '#ffffff' : '#091729'}" fill-opacity="${isLight ? '0.92' : '0.90'}" stroke="${isLight ? '#89b0ad' : '#3c628a'}" stroke-opacity="0.72" stroke-width="1.1"/>`);
    out.push(`<text x="${n1(px)}" y="${n1(py)}" text-anchor="middle" fill="${isLight ? '#174244' : '#a5cbf0'}" font-size="16.5" font-weight="800" letter-spacing="1">${esc(c.name)}</text>`);
  }
  out.push('</g>');

  // 9. 15개 단기예보 TV 고시인성 '날씨 아이콘 + 기온' 대형 캡슐 ([🌤️ 15개지역] 토글)
  if (short13RenderList.length) {
    out.push('<g class="short13-map-pins">');
    for (const s13 of short13RenderList) {
      const { loc, px, py, forecastTemp, iconInfo, strokeCol, tempCol, tempTxt, pillW, pillH, popVal } = s13;
      const forecast = `${s13.forecastAt} 예보 · ${iconInfo.label} ${forecastTemp}°C · 강수확률 ${popVal}%`;
      const place = `${loc.county} ${loc.name}`;
      out.push(`<g class="short13-hit" data-region="${esc(loc.id)}" data-place="${esc(place)}" data-forecast="${esc(forecast)}" style="cursor:pointer">`);
      out.push('<title></title>');
      out.push(`<rect x="${n1(px - pillW / 2)}" y="${n1(py - pillH / 2)}" width="${pillW}" height="${pillH}" rx="${pillH / 2}" fill="url(#rwWeatherPillBg)" stroke="${strokeCol}" stroke-width="1.5" filter="url(#rwShadow)"/>`);
      out.push(`<g transform="translate(${n1(px - pillW / 2 + 10)}, ${n1(py - 13)})">${renderKmaIconSvg(iconInfo, 26)}</g>`);
      out.push(`<text x="${n1(px + pillW / 2 - 12)}" y="${n1(py + 7)}" text-anchor="end" fill="${tempCol}" font-size="20" font-weight="900" letter-spacing="-0.4">${esc(tempTxt)}</text>`);
      out.push('</g>');
    }
    out.push('</g>');
  }

  // 10. IC / JC / TN Nodes & High-Contrast TV Labels (지시선 위 상위 레이어)
  out.push('<g class="route-nodes">');
  for (const nd of nodeRenderList) {
    const { node, q, lx, ly, isTn, isJc, fontSize, pillW, pillH } = nd;
    out.push(`<g class="node-hit" data-point="${esc(node.point || '')}" data-nodename="${esc(node.name)}" data-km="${node.km}">`);
    if (isTn) {
      out.push(`<rect x="${n1(q.x - 10)}" y="${n1(q.y - 7)}" width="20" height="14" rx="5" fill="${isLight ? '#17383c' : '#0b1a2d'}" stroke="#f8fafc" stroke-width="2.2"/>`);
    } else if (isJc) {
      out.push(`<polygon points="${n1(q.x)},${n1(q.y - 12)} ${n1(q.x + 12)},${n1(q.y)} ${n1(q.x)},${n1(q.y + 12)} ${n1(q.x - 12)},${n1(q.y)}" fill="${isLight ? '#10b981' : '#34d399'}" stroke="${isLight ? '#0f292c' : '#061423'}" stroke-width="3"/>`);
    } else {
      out.push(`<circle cx="${n1(q.x)}" cy="${n1(q.y)}" r="9.5" fill="#f8fbff" stroke="${isLight ? '#123136' : '#091525'}" stroke-width="3.2"/>`);
    }

    const nodeStroke = isLight
      ? (isJc ? '#059669' : isTn ? '#6c9390' : '#4a7c7a')
      : (isJc ? '#34d399' : isTn ? '#47688a' : '#7ba6d1');
    out.push(`<rect x="${n1(lx - pillW / 2)}" y="${n1(ly - pillH / 2)}" width="${n1(pillW)}" height="${pillH}" rx="8" fill="${isLight ? '#ffffff' : '#0b192c'}" fill-opacity="0.97" stroke="${nodeStroke}" stroke-width="${isTn ? '1.35' : '1.9'}" filter="url(#rwShadow)"/>`);
    if (node.sub) {
      out.push(`<text x="${n1(lx)}" y="${n1(ly - 3)}" text-anchor="middle" fill="${isLight ? '#0b2427' : '#f8fbff'}" font-size="${fontSize}" font-weight="850">${esc(node.name)}</text>`);
      out.push(`<text x="${n1(lx)}" y="${n1(ly + 16)}" text-anchor="middle" fill="${isLight ? '#386164' : '#8fb5d9'}" font-size="13.5" font-weight="700">${esc(node.sub)}</text>`);
    } else {
      out.push(`<text x="${n1(lx)}" y="${n1(ly + (isTn ? 6 : 8))}" text-anchor="middle" fill="${isLight ? (isTn ? '#285255' : '#0b2427') : (isTn ? '#cfe2f5' : '#f8fbff')}" font-size="${fontSize}" font-weight="850">${esc(node.name)}</text>`);
    }
    out.push('</g>');
  }
  out.push('</g>');

  // 11. 최상위 레이어: 7개 도로기상관측소(RWIS) 플래그십 콜아웃 카드 (상단좌측 2 · 하단중앙 2 · 상단 1 · 하단우측 2)
  if (rwisRenderList.length) {
    const left = -cardWidth / 2;
    const right = cardWidth / 2;
    out.push('<g class="road-temp-pins">');
    for (const item of rwisRenderList) {
      const { stn, dcx, dcy, anchorY, barCol, subCol, strokeCol, lines, iceLv } = item;
      const stnBlinkCls = iceLv >= 3 ? ' rwis-zone-blink-danger' : iceLv === 2 ? ' rwis-zone-blink-caution' : '';
      const calloutTitle = lines.isFault
        ? `[${lines.subLine}] 도로기상관측소(${stn.label}, ${stn.km.toFixed(1)}km) (클릭 시 인근 실시간 CCTV 확인)`
        : `[도로기상관측 ${stn.km.toFixed(1)}km · ${esc(stn.label)}] ${esc(lines.titleLeft)} ${esc(lines.titleRight)} · ${esc(lines.subLine)} (클릭 시 인근 실시간 CCTV 재생)`;
      out.push(`<g class="rwis-stn-hit${stnBlinkCls}${lines.isFault ? ' is-stn-fault' : ''}" data-km="${stn.km}" data-stn-id="${stn.stnId}" data-name="${esc(stn.shortName || stn.label)}" style="cursor:pointer">`);
      out.push(`<title>${esc(calloutTitle)}</title>`);
      out.push(`<circle cx="${n1(dcx)}" cy="${n1(anchorY)}" r="2.6" fill="${barCol}" opacity="0.88"/>`);
      out.push(`<g transform="translate(${n1(dcx)}, ${n1(dcy)}) scale(${cardScale})" filter="url(#rwShadow)">`);
      out.push(`<rect x="${left}" y="${-cardHeight / 2}" width="${cardWidth}" height="${cardHeight}" rx="11" fill="url(#rwCalloutBg)" stroke="${strokeCol}" stroke-width="1.45"/>`);
      out.push(`<line x1="${left + 12}" y1="${-cardHeight / 2 + 1}" x2="${right - 12}" y2="${-cardHeight / 2 + 1}" stroke="#ffffff" stroke-opacity="${isLight ? '0.6' : '0.09'}" stroke-width="1"/>`);
      out.push(`<rect x="${left + 7}" y="${-cardHeight / 2 + 8}" width="4.5" height="${cardHeight - 16}" rx="2.25" fill="${barCol}"/>`);
      out.push(`<text x="${left + 18}" y="-4.5" fill="${isLight ? '#0b2427' : '#eefcf9'}" font-size="15.5" font-weight="850" letter-spacing="-0.3">${esc(lines.titleLeft)}</text>`);
      if (lines.hasAir) {
        out.push(`<text x="${right - 12}" y="-3" text-anchor="end" fill="${isLight ? '#0b1e21' : '#ffffff'}" font-size="18.5" font-weight="900">${esc(lines.titleRight)}</text>`);
      } else if (lines.titleRight && lines.isFault) {
        out.push(`<text x="${right - 12}" y="-4.5" text-anchor="end" fill="${isLight ? '#b45309' : '#fbbf24'}" font-size="13.5" font-weight="850">${esc(lines.titleRight)}</text>`);
      } else if (lines.titleRight) {
        out.push(`<text x="${right - 12}" y="-5" text-anchor="end" fill="${isLight ? '#466f73' : '#8db4d9'}" font-size="12.5" font-weight="750">${esc(lines.titleRight)}</text>`);
      }
      out.push(`<text x="${left + 18}" y="17.5" fill="${subCol}" font-size="13.5" font-weight="750" letter-spacing="-0.2">${esc(lines.subLine)}</text>`);
      out.push('</g>');
      out.push('</g>');
    }
    out.push('</g>');
  }
  out.push('</g>'); // end clip

  // Footer Legend inside SVG
  const footY = G.h - G.foot;
  out.push(`<rect x="0" y="${footY}" width="${G.w}" height="${G.foot}" fill="${isLight ? '#eef5f4' : '#0a1626'}"/>`);
  out.push(`<line x1="0" y1="${footY}" x2="${G.w}" y2="${footY}" stroke="${isLight ? '#bfd3cf' : '#1d3552'}" stroke-width="1.5"/>`);

  const legItems = [
    { lv: 0, text: '0단계 안전' },
    { lv: 1, text: '1단계 관심' },
    { lv: 2, text: '2단계 주의' },
    { lv: 3, text: '3단계 위험' },
    { lv: -1, col: '#64748b', text: '미수신·결측' }
  ];
  let lx = 28;
  for (const li of legItems) {
    const legCol = li.col || (isLight && li.lv === 0 ? '#0284c7' : isLight && li.lv === 1 ? '#eab308' : LEVEL_COLORS[li.lv]);
    out.push(`<rect x="${lx}" y="${footY + 13}" width="30" height="9" rx="4.5" fill="${legCol}"/>`);
    out.push(`<text x="${lx + 38}" y="${footY + 23}" fill="${isLight ? '#0b2427' : '#e2eefb'}" font-size="16" font-weight="800">${li.text}</text>`);
    lx += 146;
  }
  out.push(`<text x="28" y="${footY + 48}" fill="${isLight ? '#35585b' : '#8fb2d4'}" font-size="16" font-weight="750">${esc(stampHeadline)} · ${dirLabel}</text>`);
  out.push(`<text x="${G.w - 28}" y="${footY + 24}" text-anchor="end" fill="${isLight ? '#2a5053' : '#9bb8d6'}" font-size="14.5" font-weight="700">출처 · 기상청 RWIS · 도로기상관측(14) · 단기예보(15개소) · CCTV 62지점</text>`);
  out.push(`<text x="${G.w - 28}" y="${footY + 48}" text-anchor="end" fill="${isLight ? '#4f7477' : '#6f91b4'}" font-size="13.5" font-weight="600">구간 클릭: 상세 · IC/터널 클릭: 인근 실시간 CCTV 재생</text>`);

  out.push('</svg>');
  out.push('</div>');
  stage.innerHTML = out.join('');
  syncMobileBigMapLayout({ centerInitial: false, prevScrollLeft, prevScrollTop });

  // Wire map interactive clicks
  stage.querySelectorAll('.zone-hit, .rwis-link-hit').forEach(el => {
    const showDetail = () => openSectionDetail(el.dataset.zone, '.zone-hit', null, el.dataset.link);
    el.addEventListener('click', showDetail);
    el.addEventListener('keydown', event => {
      if (!['Enter', ' '].includes(event.key)) return;
      event.preventDefault();
      showDetail();
    });
  });
  stage.querySelectorAll('.node-hit').forEach(el => {
    el.addEventListener('click', () => {
      const ptName = el.dataset.point || el.dataset.nodename || '';
      const km = Number(el.dataset.km);
      if (ptName || Number.isFinite(km)) openPointCctvByName(ptName, km);
    });
  });
  stage.querySelectorAll('.rwis-stn-hit').forEach(el => {
    el.addEventListener('click', () => {
      const km = Number(el.dataset.km);
      const name = el.dataset.name || '';
      if (el.dataset.stnId === '14208') {
        const id = 'cctv00005776';
        const playable = getMainCctvEntries().filter(entry => entry.camera.url);
        openMainCamera(findCameraEntry(playable, id) || catalogCameraEntry(id));
      } else if (Number.isFinite(km)) {
        openPointCctvByName(name, km);
      }
    });
  });
  stage.querySelectorAll('.short13-hit').forEach(el => {
    const updateDetail = () => {
      const { region, place, forecast } = el.dataset;
      const now = Date.now();
      const pair = region === 'gaya' ? gayaMinimum(gayaReadings, now) : null;
      const obs = freshAwsObservation(state.awsByRegion.get(region), now);
      const value = pair?.temp ?? obs?.obsTemp;
      const source = pair ? pair.label + '터널 격자' : `${obs?.obsStnName} AWS`;
      const time = formatKstHm(pair?.time ?? obs?.obsTimeKst).slice(6);
      const current = Number.isFinite(value)
        ? `현재 ${value.toFixed(1)}°C (${source} · ${time})` : '현재 기온 미수신';
      const detail = `${place} · ${current}\n${forecast}`;
      el.querySelector('title').textContent = detail;
      return detail;
    };
    updateDetail();
    el.addEventListener('pointerenter', updateDetail);
    el.addEventListener('observationupdate', updateDetail);
    el.addEventListener('click', () => {
      showMapForecast(updateDetail());
      const scrollToForecast = state.mapMode !== 'default' && isCompactMapBigViewport();
      setMapMode('default');
      setSideTab('short6');
      if (scrollToForecast) {
        $('sidePanelShort6')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    });
  });
}

let forecastDetailTimer;
function showMapForecast(detail) {
  const box = $('mapForecastDetail');
  box.textContent = detail;
  clearTimeout(forecastDetailTimer);
  forecastDetailTimer = setTimeout(() => { box.textContent = ''; }, 5000);
}

/* ───────────────────── 8개 구간 통합 카드 렌더 ───────────────────── */
function renderZoneCards(enriched) {
  const grid = $('rwisZonesGrid');
  if (!grid) return;
  const isVir = state.metric === 'vir';
  const title = isVir ? '8개 구간별 가시거리(VIR) · 시정 현황' : '8개 구간별 도로살얼음 · 노면 현황';
  grid.setAttribute('aria-label', title);
  grid.innerHTML = enriched.zones.map(z => {
    const bucket = state.metric === 'vir' ? z.vir : z.fsm;
    const rawLv = getZoneRawLevel(z);
    const lv = rawLv ?? 0;
    const isMissing = rawLv === null;
    const held = !isMissing && isHeldZone(z, enriched);
    const fmtDirLv = v => (v === null || v === undefined ? '정보 없음' : LEVEL_NAME[v]);
    const pending = !bucket.mergedFrom && sharedReport?.sources?.[isVir ? 'vir' : 'fsm']?.awaitingPublication;
    const badgeText = isMissing
      ? pending ? '발표 대기 · 판정불가' : '판정불가'
      : state.dir === 'both'
        ? (bucket.rawE === bucket.rawS
            ? `양방향 ${LEVEL_NAME[lv]}`
            : `대구 ${fmtDirLv(bucket.rawE)} · 광주 ${fmtDirLv(bucket.rawS)}`)
        : `${state.dir === 'E' ? '대구' : '광주'} ${LEVEL_NAME[lv]}`;

    // Road Obs + 6h 실측 · 2h 예측 초소형 인라인 스파크라인 (P2.5)
    const ro = z.cardRoadObs || z.roadObs;
    const isNearbyRef = Boolean(ro.isNearbyRef);
    const road = ro.roadTemperature;
    const air = ro.airTemperature;
    const tempCls = road.value === null
      ? (road.status === 'missing' ? 'is-fault' : '')
      : (road.value <= 0.5 ? 'is-freeze' : road.value <= 2.5 ? 'is-cold' : '');
    const airCls = air.value === null
      ? (air.status === 'missing' ? 'is-fault' : '')
      : (air.value < 0 ? 'is-freeze' : air.value <= 0.5 ? 'is-cold' : '');
    const formatTemp = observation => observation.value !== null
      ? `${observation.value.toFixed(1)}°`
      : (observation.status === 'missing' ? '결측' : '—');
    const roadTempVal = formatTemp(road);
    const airTempVal = formatTemp(air);

    const surfLabel = ro.surfaceState || '';
    const surfCode = Number(ro.surfaceCode);
    const isMoistChip = [2, 3, 4, 5, 6, 7, 11, 12, 13, 14, 15].includes(surfCode) || /습윤|습기|수막|젖음|결빙|적설|슬러시|서리/.test(surfLabel);
    const surfChip = surfLabel ? `<span class="rzc-surf-chip${isMoistChip ? ' is-wet' : ''}">${esc(surfLabel)}</span>` : '';
    const fixedSplitSources = Boolean(z.cardRoadObs && ro.airStationId !== ro.stationId);
    const dynamicSplitSources = Boolean(!fixedSplitSources && road.stationId && air.stationId && road.stationId !== air.stationId);
    const shortStation = observation => observation.stationName.replace(/\(도\)$/, '') || observation.stationId;
    const basisTxt = ro.obsStatus === 'unreceived'
      ? '지점 자료 미수신'
      : fixedSplitSources
        ? `노면 ${ro.stationName} · 기온 ${ro.airStationName}`
        : dynamicSplitSources
          ? `${isNearbyRef ? '인접 · ' : ''}노면 ${shortStation(road)} · 기온 ${shortStation(air)}`
          : formatStationBasisLabel(ro.stationName, { isNearbyRef, isFault: ro.isSensorFault && !isNearbyRef });
    const basisCls = isNearbyRef ? ' is-nearby' : (ro.isSensorFault || ro.obsStatus === 'unreceived') ? ' is-fault' : '';
    const basisTitle = isNearbyRef ? '인접 관측소 실측 참고값 · 경보 격상에는 미반영' : '';
    const basisHtml = basisTxt
      ? `<span class="rzc-stn-basis${basisCls}"${basisTitle ? ` title="${esc(basisTitle)}"` : ''}>${esc(basisTxt)}</span>`
      : '';

    const trend = buildZoneTempTrendSeries({
      zone: z,
      roadObs: ro,
      roadTrend: state.roadTrend,
      shortTerm13: state.shortTerm13,
      nowMs: Date.now()
    });

    const formatPredChip = (s, isRoad) => {
      if (!s || s.pred2h === null || s.curVal === null) return '';
      const diff = s.pred2h - s.curVal;
      const arrow = diff <= -0.7 ? '↘' : diff >= 0.7 ? '↗' : '→';
      const cls = isRoad
        ? (s.pred2h <= 0.5 ? 'is-freeze' : s.pred2h <= 2.5 ? 'is-cold' : diff <= -1.2 ? 'is-drop' : '')
        : (s.pred2h < 0 ? 'is-freeze' : s.pred2h <= 0.5 ? 'is-cold' : diff <= -1.2 ? 'is-drop' : '');
      return `<span class="rzc-pred-chip ${cls}">${arrow}${s.pred2h.toFixed(1)}°</span>`;
    };

    const formatTrendTitle = (label, series, observation, historyStation) => {
      const parts = [`[${label} · 6h 실측 + 2h 예측]`];
      if (observation.value !== null) {
        const observedAt = observation.observedAt;
        const hm = /^\d{12}$/.test(observedAt)
          ? `${observedAt.slice(8, 10)}:${observedAt.slice(10)}`
          : observedAt.slice(11, 16);
        const station = observation.stationName || observation.stationId;
        parts.push(`${isNearbyRef ? '인접 참고 ' : ''}${station} · ${hm ? `${hm} KST ` : ''}${observation.value.toFixed(1)}°C`);
      } else {
        parts.push(observation.status === 'missing' ? `${label} 결측`
          : observation.status === 'not-measured' ? `${label} 관측 항목 아님` : '지점 자료 미수신');
        if (historyStation && series.obs.length) parts.push(`과거 이력 · ${historyStation}`);
      }
      if (series.pred2h !== null) parts.push(`+2h 예상 ${series.pred2h.toFixed(1)}°C`);
      return parts.join(' · ');
    };

    const isLightSpark = isRwisLightMode();
    const roadSparkSvg = renderMicroSparklineSvg(trend.tr, { kind: 'road', uid: `z${z.suffix}-tr`, lightMode: isLightSpark });
    const airSparkSvg = renderMicroSparklineSvg(trend.ta, { kind: 'air', uid: `z${z.suffix}-ta`, lightMode: isLightSpark });
    const roadTitle = formatTrendTitle('노면', trend.tr, road, trend.stationName);
    const airTitle = formatTrendTitle('기온', trend.ta, air, trend.airStationName);

    // Short-term 15 forecast line
    const sf = z.shortForecast;
    let fcstText = '15개소 예보 확인 중';
    let fcstCls = '';
    if (sf.regions.length) {
      const bits = [];
      if (sf.hasOverlap) {
        bits.push('⚠️ 강수+영하 겹침');
        fcstCls = 'is-overlap';
      } else if (sf.firstWet) {
        bits.push(`🌧️ ${sf.firstWet.hour}시 ${sf.firstWet.type}`);
        fcstCls = 'is-warn';
      } else {
        bits.push('☀️ 12h 무강수');
      }
      if (sf.firstFreeze) {
        bits.push(`❄️ ${sf.firstFreeze.hour}시 영하`);
        if (!fcstCls) fcstCls = 'is-warn';
      } else if (sf.firstZeroOrBelow) {
        bits.push(`🧊 ${sf.firstZeroOrBelow.hour}시 0°C 주의`);
        if (!fcstCls) fcstCls = 'is-warn';
      } else if (sf.minTemp !== null) {
        bits.push(`최저 ${sf.minTemp.toFixed(0)}°C`);
      }
      fcstText = bits.join(' · ');
    }

    const comparison = zoneSourcesLabel(z);
    const sourcesDiffer = Number.isFinite(bucket.liveLevel) && Number.isFinite(bucket.analysisLevel)
      && bucket.liveLevel !== bucket.analysisLevel;
    const sourceId = `iceSource-${z.suffix}`;
    const selCls = (state.selectedZoneSuffix === z.suffix ? ' is-selected' : '') + (isMissing ? ' is-missing' : '');
    const iceAlertCls = isVir ? '' : (z.fsm?.rawMax ?? -1) >= 3
      ? ' is-ice-alert-danger'
      : (z.fsm?.rawMax ?? -1) === 2
        ? ' is-ice-alert-caution'
        : '';
    const badgeStyle = isMissing ? ' style="background:rgba(71,85,105,0.28);color:#cbd5e1;border-color:rgba(148,163,184,0.35);"' : '';
    return `
      <div class="rwis-zone-card lv-${lv}${selCls}${iceAlertCls}" data-zone="${esc(z.suffix)}">
        <div class="rzc-top">
          <button type="button" class="rzc-name rzc-open-detail" aria-label="${esc(z.name)} 구간 상세">${esc(z.name.replace('–', ' ↔ '))}</button>
          <span class="rzc-badge lv-${lv}"${badgeStyle} title="${esc(zoneSourcesLabel(z))}">● ${esc(badgeText)}${bucket.mergedFrom ? (isVir ? ' · 참고' : ' · 자체예측 참고') : ''}${held ? ' · 직전' : ''}</span>
          <div class="rzc-county">${esc(z.county)}${surfChip}${basisHtml}</div>
        </div>
        <div class="rzc-telemetry rzc-telemetry-dual">
          <div class="rzc-tcol rzc-tcol-road" title="${esc(roadTitle)}" aria-label="${esc(roadTitle)}">
            <div class="rzc-tcol-head">
              <span class="rzc-tlabel">노면</span>
              <strong class="rzc-road-temp ${tempCls}">${esc(roadTempVal)}</strong>
              ${formatPredChip(trend.tr, true)}
            </div>
            ${roadSparkSvg}
          </div>
          <div class="rzc-tcol rzc-tcol-air" title="${esc(airTitle)}" aria-label="${esc(airTitle)}">
            <div class="rzc-tcol-head">
              <span class="rzc-tlabel">기온</span>
              <strong class="rzc-air-val ${airCls}">${esc(airTempVal)}</strong>
              ${formatPredChip(trend.ta, false)}
            </div>
            ${airSparkSvg}
          </div>
        </div>
        <div class="rzc-fcst ${fcstCls}" ${isVir ? 'hidden style="display:none"' : ''}>
          <span>${esc(fcstText).replace(/(☀️|🌧️|⚠️|❄️|🧊) /gu, '<span class="fcst-icon">$&</span>')}</span>
          <span style="opacity:.78;font-size:11px;">${esc(sf.regionNames.slice(0, 2).join('·'))}</span>
        </div>
        <div class="rzc-foot">
          <span>${z.startKm.toFixed(1)}–${z.endKm.toFixed(1)} km</span>
          ${comparison ? `<button type="button" class="rzc-source-btn${sourcesDiffer ? ' is-different' : ''}" aria-label="${sourcesDiffer ? '원천 차이 상세' : isVir ? '가시거리 자료 출처' : '살얼음 자료 출처'}" aria-expanded="false" aria-controls="${sourceId}" aria-describedby="${sourceId}">${sourcesDiffer ? '원천 차이' : 'ⓘ'}</button>` : ''}
          <button type="button" class="rzc-cctv-btn" data-zone-cctv="${esc(z.suffix)}">📹 인근 CCTV</button>
        </div>
        ${comparison ? `<small class="rzc-source-tooltip" id="${sourceId}" role="tooltip">${esc(comparison)}</small>` : ''}
      </div>
    `;
  }).join('');

  grid.querySelectorAll('.rwis-zone-card').forEach(card => {
    const sourceButton = card.querySelector('.rzc-source-btn');
    sourceButton?.addEventListener('click', e => {
      e.stopPropagation();
      const open = sourceButton.getAttribute('aria-expanded') === 'true';
      sourceButton.setAttribute('aria-expanded', String(!open));
      card.classList.toggle('is-source-open', !open);
    });
    card.addEventListener('keydown', e => {
      if (e.key === 'Escape' && sourceButton) {
        sourceButton.setAttribute('aria-expanded', 'false');
        card.classList.remove('is-source-open');
        card.classList.add('is-source-dismissed');
        e.stopPropagation();
      }
    });
    card.addEventListener('pointerleave', () => card.classList.remove('is-source-dismissed'));
    card.addEventListener('focusout', e => {
      if (!card.contains(e.relatedTarget)) card.classList.remove('is-source-dismissed');
    });
    card.addEventListener('click', (e) => {
      const cctvBtn = e.target.closest('.rzc-cctv-btn');
      const suffix = card.dataset.zone;
      if (cctvBtn) {
        e.stopPropagation();
        selectZone(suffix);
        setSideTab('cctv');
        renderAll();
        return;
      }
      openSectionDetail(suffix, '.rzc-open-detail');
    });
  });
}

let sectionDetail = null;
let zoneHighlightTimer;

function selectZone(suffix) {
  clearTimeout(zoneHighlightTimer);
  state.selectedZoneSuffix = suffix;
  state.cctvZoneSuffix = suffix;
  if (!suffix) return;
  zoneHighlightTimer = setTimeout(() => {
    state.selectedZoneSuffix = null;
    $('rwisMapStage').querySelectorAll('.rwis-zone-highlight').forEach(path => {
      path.removeAttribute('style');
      path.classList.remove('rwis-zone-highlight');
    });
    $('rwisZonesGrid').querySelector('.rwis-zone-card.is-selected')?.classList.remove('is-selected');
  }, ZONE_HIGHLIGHT_MS);
}

function renderSectionDetail(enriched) {
  if (!sectionDetail) return;
  const zone = enriched.zones.find(item => item.suffix === sectionDetail.suffix);
  if (!zone) return;
  const level = getZoneRawLevel(zone);
  const direction = state.dir === 'E' ? '대구 방향' : state.dir === 'S' ? '광주 방향' : '양방향';
  const current = level === null ? '판정 불가' : `${LEVEL_NAME[level]}(${level})`;
  $('rwisSectionTitle').textContent = zone.name;
  const event = sectionDetail.event;
  const comparison = event ? `알림 당시 ${LEVEL_NAME[event.from]}(${event.from}) → ${LEVEL_NAME[event.to]}(${event.to}) · ${formatKstHm(event.at)} KST · ` : '';
  $('rwisSectionEvent').textContent = `${comparison}화면 적용 ${current} · ${direction} · 노선 이정 ${zone.startKm}–${zone.endKm}km`;
  const obs = zone.cardRoadObs || zone.roadObs;
  const observation = (name, reading) => {
    const temp = Number.isFinite(reading.value) ? `${reading.value.toFixed(1)}°C` : '자료 없음';
    const basis = reading.stationName || reading.stationId || '관측 지점 미확인';
    const time = formatKstHm(reading.observedAt);
    return `${name} ${temp} · ${obs.isNearbyRef ? '인접 참고 · ' : ''}${basis}${time ? ` · ${time} KST` : ''}`;
  };
  $('rwisSectionSources').replaceChildren(...[
    zoneSourcesLabel(zone), observation('노면', obs.roadTemperature), observation('기온', obs.airTemperature),
    `노면 상태 ${obs.surfaceState || '자료 없음'} · 추이 6시간 실측 / 2시간 예측`
  ].map(text => Object.assign(document.createElement('li'), { textContent: text })));
  const byDirection = currentRwisLinks(enriched).get(zone.suffix);
  const directions = state.dir === 'both' ? ['E', 'S'] : [state.dir];
  const details = directions.flatMap(direction => {
    const entry = byDirection?.[direction];
    return entry ? entry.links.filter(link => link.level > 0).map(link => ({ direction, slot: entry.slot, link })) : [];
  });
  details.sort((a, b) => Number(b.link.id === sectionDetail.linkId) - Number(a.link.id === sectionDetail.linkId)
    || b.link.level - a.link.level);
  const unknown = directions.filter(direction => !byDirection?.[direction])
    .map(direction => direction === 'E' ? '대구방향' : '광주방향');
  const notes = [];
  if (details.length) notes.push('이정은 지도 환산값입니다. 출동 위치는 현장 이정표와 대조하세요.');
  else if (unknown.length < directions.length) notes.push('수신한 세부 구간의 관심 이상 링크 없음');
  if (unknown.length) notes.push(`${unknown.join('·')} 세부 링크 회차 확인 불가 · IC–IC 기준 표시`);
  $('rwisSectionLinks').hidden = !notes.length;
  $('rwisSectionLinksNote').textContent = notes.join(' · ');
  $('rwisSectionLinkRows').replaceChildren(...details.map(({ direction, slot, link }) => {
    const label = `${direction === 'E' ? '대구방향' : '광주방향'} ${LEVEL_NAME[link.level]} · ${linkMileageLabel(link, getBaseTrack())} · 링크 ${link.id} · ${formatKstHm(slot)} KST`;
    return Object.assign(document.createElement('li'), {
      textContent: label, className: link.id === sectionDetail.linkId ? 'is-selected-link' : ''
    });
  }));
}

function openSectionDetail(suffix, trigger, event = null, linkId = null) {
  if (!Object.hasOwn(ZONE_INTEGRATION_MAP, suffix)) return;
  sectionDetail = { suffix, trigger, event, linkId };
  selectZone(suffix);
  renderAll();
  const dialog = $('rwisSectionDetail');
  if (!dialog.open) dialog.showModal();
}

$('rwisSectionDetail').addEventListener('close', () => {
  if (!sectionDetail) return;
  const { suffix, trigger } = sectionDetail;
  sectionDetail = null;
  if (!trigger) return;
  const card = document.querySelector(`.rwis-zone-card[data-zone="${suffix}"]`);
  const target = trigger === '.zone-hit'
    ? document.querySelector(`.zone-hit[data-zone="${suffix}"]`)
    : card?.querySelector(trigger);
  target?.focus({ preventScroll: true });
});

$('rwisSectionCctv').addEventListener('click', () => {
  if (sectionDetail) sectionDetail.trigger = null;
  $('rwisSectionDetail').close();
  setMapMode('default');
  setSideTab('cctv');
  $('sidePanelCctv').scrollIntoView({ block: 'nearest' });
  document.querySelector('[data-side-tab="cctv"]')?.focus({ preventScroll: true });
});

const SECTION_LINK = new URLSearchParams(location.search);
function openSectionDeepLink() {
  const suffix = SECTION_LINK.get('section');
  if (!suffix || !Object.hasOwn(ZONE_INTEGRATION_MAP, suffix)) return;
  const direction = SECTION_LINK.get('direction');
  if (direction === 'E' || direction === 'S') {
    const btn = $('rwisDirectionBtn');
    btn.click();
    if (direction === 'S') btn.click();
  }
  const from = SECTION_LINK.get('from');
  const to = SECTION_LINK.get('to');
  const at = Number(SECTION_LINK.get('at'));
  const id = SECTION_LINK.get('event');
  const event = /^[a-zA-Z0-9_-]{1,90}$/.test(id || '') && /^[0-3]$/.test(from || '') &&
    /^[0-3]$/.test(to || '') && Number.isSafeInteger(at) && at > 0 && at <= Date.now()
    ? { from: Number(from), to: Number(to), at } : null;
  openSectionDetail(suffix, '.rzc-open-detail', event);
}

const SHORT13_ROAD_LABELS = {
  hamyang: '함양IC', seongsan: '동고령IC', gajo: '가조IC', yaro: '해인사IC', okpo: '옥포JC'
};

function formatObservedRain(mm) {
  if (!Number.isFinite(mm) || mm < 0.1) return '—';
  return `${Number(mm.toFixed(1))}mm`;
}

/* ───────────────────── 우측 KPI + 도로관측 + 15개소 단기예보 + CCTV ───────────────────── */
let roadWatch = null;
let gapMessages = [];
function renderRoadGaps() {
  const box = $('roadObsGaps');
  if (!box) return;
  const key = 'bionda:tr1-watch:v1:' + rwisCacheScope();
  const tm = state.roadObsTm || extractRoadObsTm(state.roadStations);
  if (state.roadStations.length && tm && getRoadObsAgeMs() <= 12 * 60000) {
    if (!roadWatch) {
      try { roadWatch = JSON.parse(localStorage.getItem(key)); } catch {}
    }
    const next = trackRoadGaps(roadWatch, state.roadStations, tm);
    if (next && JSON.stringify(next) !== JSON.stringify(roadWatch)) {
      roadWatch = next;
      try { localStorage.setItem(key, JSON.stringify(roadWatch)); } catch {}
    }
  }
  gapMessages = roadWatch?.at === parseKmaStampMs(tm) ? roadGapMessages(roadWatch, formatKstHm) : [];
  box.hidden = !gapMessages.length;
  box.textContent = gapMessages.length ? '⚠ ' + gapMessages.join('\n') + '\n기준 ' + formatKstHm(tm) + ' KST · 인접 관측소와 CCTV를 확인하세요.' : '';
}

function renderSidePanel(enriched) {
  renderRoadGaps();
  // 1. 3 TV KPIs
  const isVisibility = state.metric === 'vir';
  const zeroLevelLabel = isVisibility ? '위험정보 없음' : LEVEL_NAME[0];
  $('kpiMaxRiskLabel').textContent = isVisibility ? '가시거리 최고등급' : '도로살얼음 최고등급';
  const counts = [0, 0, 0, 0];
  let missingZones = 0;
  let maxLv = 0;
  for (const z of enriched.zones) {
    const rawLv = getZoneRawLevel(z);
    if (rawLv === null) {
      missingZones++;
      continue;
    }
    counts[rawLv]++;
    if (rawLv > maxLv) maxLv = rawLv;
  }
  const kpiMax = $('kpiMaxRisk');
  if (missingZones === enriched.zones.length) {
    kpiMax.className = 'rwis-kpi';
    $('kpiMaxRiskVal').className = 'rk-val';
    $('kpiMaxRiskVal').textContent = '판정 불가';
    $('kpiMaxRiskSub').textContent = `판정불가 ${missingZones}/${enriched.zones.length}구간`;
  } else {
    kpiMax.className = `rwis-kpi lv-${maxLv}`;
    $('kpiMaxRiskVal').className = `rk-val c-${maxLv}`;
    const levelLabel = maxLv === 0 ? zeroLevelLabel : LEVEL_NAME[maxLv];
    $('kpiMaxRiskVal').textContent = `${levelLabel} (${maxLv}단계) · ${counts[maxLv]}/${enriched.zones.length}`;
    const missNote = missingZones > 0 ? ` · 판정불가 ${missingZones}` : '';
    $('kpiMaxRiskSub').textContent = `위험 ${counts[3]} · 주의 ${counts[2]} · 관심 ${counts[1]} · ${zeroLevelLabel} ${counts[0]}${missNote}`;
  }

  const coldest = enriched.coldestRoadStation;
  const kpiMin = $('kpiMinRoad');
  const kpiMinSub = $('kpiMinRoadSub');
  if (coldest && Number.isFinite(coldest.roadTemp)) {
    const rt = coldest.roadTemp;
    const lv = rt <= 0.5 ? 3 : rt <= 2.5 ? 2 : rt <= 4.0 ? 1 : 0;
    kpiMin.className = `rwis-kpi lv-${lv}`;
    $('kpiMinRoadVal').className = `rk-val c-${lv}`;
    $('kpiMinRoadVal').textContent = `${rt.toFixed(1)}°C`;
    const st = coldest.surfaceState && coldest.surfaceState !== '관측중' ? ` · ${coldest.surfaceState}` : '';
    const observed = formatKstHm(coldest.tm || coldest.tm1 || state.roadObsTm);
    const lastGood = getRoadObsAgeMs() > 6 * 60000;
    kpiMinSub.textContent = `${coldest.name}${st}${observed ? ` · ${observed.slice(6)} KST` : ''}${lastGood ? ' · 직전 관측' : ''}`;
  } else {
    kpiMin.className = 'rwis-kpi';
    $('kpiMinRoadVal').className = 'rk-val';
    $('kpiMinRoadVal').textContent = '—';
    kpiMinSub.textContent = state.roadStations.length ? '관내 TR1 실측값 없음' : '관내 도로기상관측 수신 중';
  }
  kpiMinSub.title = kpiMinSub.textContent;

  const s13 = enriched.short13Summary;
  const kpiS13 = $('kpiShort13');
  const s13Lv = s13.overlapCount > 0 ? 3 : (s13.freezeCount > 0 || s13.wetCount > 0) ? 2 : 0;
  kpiS13.className = `rwis-kpi lv-${s13Lv}`;
  $('kpiShort13Val').className = `rk-val c-${s13Lv}`;
  $('kpiShort13Val').textContent = s13.total
    ? `강수 ${s13.wetCount} · 영하 ${s13.freezeCount}`
    : '—';
  $('kpiShort13Sub').textContent = s13.total
    ? `15개 읍면동 중 강수 ${s13.wetCount} · 영하 ${s13.freezeCount} · 겹침 ${s13.overlapCount}`
    : '15개소 단기예보 수신 중';

  // 2. Road Weather Observation Table
  const tbody = $('roadObsTbody');
  if (tbody) {
    const stnRisks = indexStationRisks(state.roadRisk);
    const list = (state.roadStations || [])
      .filter(s => s && s.stnId)
      .filter(s => state.showAllStations || (Number(s.milepostKm) || 0) >= 94)
      .sort((a, b) => (Number(a.milepostKm) || 0) - (Number(b.milepostKm) || 0));

    if (!list.length) {
      tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:#7c9dbe;padding:14px;">실측 도로기상관측 대기 중…</td></tr>';
    } else {
      tbody.innerHTML = list.map(s => {
        const tr = Number.isFinite(s.roadTemp) ? s.roadTemp : null;
        const ta = Number.isFinite(s.temp) ? s.temp : null;
        const isStnFault = tr === null && ta === null;
        const isBridgeOnly = tr !== null && ta === null && Boolean(s.stationType?.includes('결빙'));
        const trCls = tr === null ? (isStnFault ? 'td-fault' : '') : tr <= 0.5 ? 'td-freeze' : tr <= 2.5 ? 'td-cold' : '';
        const taCls = isStnFault ? 'td-fault' : '';
        const kmTxt = Number.isFinite(s.milepostKm) ? `${s.milepostKm.toFixed(1)}k` : '';
        const typeBadge = s.stationType?.includes('결빙')
          ? '<span class="rwis-stn-type">결빙</span>'
          : s.stationType === '거점'
            ? '<span class="rwis-stn-type hub">거점</span>'
            : '';
        const risk = stnRisks.get(String(s.stnId));
        const iceLv = normalizeZoneGrade(risk?.iceLevel);
        const iceBadge = iceLv !== null
          ? `<span class="rzc-badge lv-${iceLv}" style="padding:1px 6px;font-size:11px;">${LEVEL_NAME[iceLv]}</span>`
          : '<span style="color:#6d8dad;font-size:11px;">정보 없음</span>';
        const stateHtml = isStnFault
          ? '<span class="rwis-stn-fault" title="수신한 관측 자료의 노면·기온 결측">⚠ 결측</span>'
          : esc(s.surfaceState && s.surfaceState !== '관측중' ? s.surfaceState : '—');
        const trHtml = tr !== null ? `${tr.toFixed(1)}°C` : '결측';
        const taHtml = ta !== null ? `${ta.toFixed(1)}°C` : (isBridgeOnly ? '—' : '결측');
        return `
          <tr>
            <td>${esc(s.name)} <span style="color:#7da0c4;font-size:11.5px;">${kmTxt}</span>${typeBadge}</td>
            <td class="td-num ${trCls}">${trHtml}</td>
            <td class="td-num ${taCls}">${taHtml}</td>
            <td>${stateHtml}</td>
            <td class="td-num">${iceBadge}</td>
          </tr>
        `;
      }).join('');
    }
  }

  // 3. 15-Region Short-Term Forecast Compact Grid
  const s13Grid = $('short13Grid');
  if (s13Grid) {
    if (!enriched.short13List.length) {
      s13Grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;color:#7c9dbe;padding:14px;">15개소 단기예보 수신 중…</div>';
    } else {
      const now = Date.now();
      const precipitationIcon = renderKmaIconSvg({ pty: '2' }, 16);
      s13Grid.innerHTML = enriched.short13List.map(r => {
        const cls = r.firstOverlap ? 'is-overlap' : r.firstFreeze ? 'is-freeze' : r.firstWet ? 'is-wet' : '';
        const tempCls = r.minTemp !== null && r.minTemp <= 0 ? 'is-subzero' : '';
        const area = forecastArea(r);
        const place = SHORT13_ROAD_LABELS[r.id] || area.label;
        const obs = freshAwsObservation(state.awsByRegion.get(r.id), now);
        const hasObservedTemp = Number.isFinite(obs?.obsTemp);
        const current = hasObservedTemp ? `현재 ${obs.obsTemp.toFixed(1)}°C` : '현재 —';
        const high = Number.isFinite(r.maxTemp) ? `${r.maxTemp.toFixed(0)}°C` : '—';
        const low = Number.isFinite(r.minTemp) ? `${r.minTemp.toFixed(0)}°C` : '—';
        const rainDetected = obs?.obsRainDetected;
        const observedDry = rainDetected === false && (!r.currentWeather || r.currentHour?.wet);
        const weatherLabel = rainDetected === true ? '강수' : observedDry ? '무강수' : r.currentWeather;
        const weatherIcon = rainDetected === true ? precipitationIcon : !observedDry && weatherLabel
          ? renderKmaIconSvg(r.currentHour, 14) : '';
        const weatherSource = rainDetected === true || observedDry ? 'AWS 강수 감지 센서' : '기상청 시간별 예보';
        const showRain = rainDetected === true && obs.obsRain15mMm >= 0.1;
        const rain = obs?.obsDayRainMm;
        const station = formatAwsSource(obs);
        const dayRainLabel = Number.isFinite(rain) ? `당일 누적 강수량 ${rain.toFixed(1)}mm` : '당일 누적 강수 관측값 없음';
        const eventLabels = r.precipEvents.map(event => Number.isFinite(event.hour) ? `${event.hour}시 ${event.type}` : event.type);
        const future = eventLabels.length
          ? `12h ${eventLabels[0]}${eventLabels.length > 1 ? ` 외 ${eventLabels.length - 1}` : ''}`
          : r.drySky ? `12h ${r.drySky}·무강수` : '12h 일부 수신';
        const fullFuture = eventLabels.length ? `12h ${eventLabels.join(' · ')}` : future;
        return `
          <div class="rwis-s13-card ${cls}">
            <div class="s13-top">
              <span class="s13-place"><span class="s13-cbar" style="background:${area.color}"></span><span class="s13-name">${esc(r.name)}</span> <span class="s13-grp">${esc(place)}</span></span>
              <span class="s13-current" title="${hasObservedTemp ? esc(station) : '기상청 AWS 최신 기온 관측값 없음'}">${esc(current)}</span>
              <span class="s13-temps ${tempCls}" title="향후 12시간 예보 최고 ${high} / 최저 ${low}">↑${high} / ↓${low}</span>
            </div>
            <div class="s13-bottom">
              <span class="s13-meta s13-outlook ${r.firstWet ? 'is-wet' : ''}">
                ${weatherLabel ? `<span class="s13-weather-now" title="현재 ${esc(weatherLabel)} · ${weatherSource}">${weatherIcon}<span>${esc(weatherLabel)}</span></span>` : ''}
                <span class="s13-future" title="${esc(fullFuture)}">${esc(future)}</span>
              </span>
              <span class="s13-rain s13-meta${rain > 0 || showRain ? ' is-wet' : ''}">
                ${showRain ? `<span title="AWS 최근 15분 누적 강수량">15분 ${formatObservedRain(obs.obsRain15mMm)}</span>` : ''}
                <span class="s13-day-rain" aria-label="${esc(dayRainLabel)}" title="${esc(dayRainLabel)} · ${esc(station)}">${precipitationIcon}<span>일 ${formatObservedRain(rain)}</span></span>
              </span>
            </div>
          </div>
        `;
      }).join('');
    }
  }

  // 4. Tab 1 (Default TV Main): 특이사항 속보 + 6H 15개소 단기예보 표
  renderShort6Tab(enriched);

  // 5. Tab 3: Mainpage-Aligned (/api/cctv) Highway CCTV Directory
  renderCctvList();
}

/* ───────────────────── Tab 1: 특이사항 속보 + 6H 15개소 단기예보 표 ───────────────────── */
let bulletinHealth = null;
let bulletinHealthUnavailable = false;
let lastWarningRegions = null;
let legacyIceEpisodes = [];
let bulletinDetailsData = null;

function currentWarningsForBulletin() {
  const payload = sharedReport ? sharedWarnings(sharedReport, sharedDelayed) : state.warningsPayload;
  const complete = hasCompleteWarningCoverage(payload);
  const incoming = extractRegionWarningsMap(payload);
  if (complete) lastWarningRegions = incoming;
  const previous = lastWarningRegions || new Map(Object.entries(state.warningHistory?.activeByRegion || {}));
  const byRegion = complete ? incoming : new Map([...incoming].map(([region, rows]) =>
    [region, (rows.length ? rows : previous.get(region) || []).map(warning => ({ ...warning, held: true }))]
  ));
  return { payload, complete, entries: watchedWarningEntries(byRegion) };
}

function updateBulletinDetails() {
  if (!bulletinDetailsData) return;
  const { cards, entries, payload, enriched, healthLines } = bulletinDetailsData;
  const additional = buildSpecialBulletinCards({
    shortTerm13: state.shortTerm13, warningsPayload: payload,
    warningHistory: sharedReport ? null : state.warningHistory,
    roadStations: state.roadStations, roadRisk: state.roadRisk, enrichedZones: enriched.zones
  }).filter(card => /^(measured-presalt|overlap-|warning-lifted)/.test(card.category));
  const lines = [
    ...entries.map(entry => entry.line),
    ...cards.flatMap(card => (card.details || []).map(line => card.title + ' · ' + line)),
    ...additional.map(card => card.title + ' · ' + card.detail)
  ];
  $('bulletinHealthDetail').textContent = healthLines.filter(Boolean).join(' · ');
  $('bulletinDetailList').innerHTML = (lines.length ? lines : ['표시할 속보 없음'])
    .map(line => '<li>' + esc(line) + '</li>').join('');
}

function renderBulletin(enriched) {
  const { complete, entries, payload } = currentWarningsForBulletin();
  const tm = getRwisCore()?.tm;
  const sources = branchAlertItems(enriched.zones, {
    fsmTime: enriched.fsmDisplay?.slot ?? (typeof tm === 'string' ? tm : tm?.FR),
    frgTime: state.roadRisk?.sources?.frgTmKst || state.roadRisk?.tmKst
  });
  const iceZones = sources.map((item, index) => {
    const zone = enriched.zones[index];
    const collected = sharedReport?.zones[zone.suffix];
    const episode = collected
      ? { fromLevel: collected.fromLevel, escalatedAt: collected.since, toLevel: collected.level }
      : legacyIceEpisodes.find(episode => episode.id === item.id);
    const confirmed = episode?.toLevel === item.iceLevel && Number.isFinite(episode.fromLevel)
      && episode.fromLevel < item.iceLevel;
    return {
      level: item.iceLevel, name: zone.name, referenceOnly: Boolean(collected?.referenceOnly && !enriched.fsmDisplay),
      reference: enriched.fsmDisplay?.slot ?? collected?.slot ?? parseKmaStampMs(item.referenceTime) ?? Date.parse(item.referenceTime || ''),
      escalatedAt: confirmed && (!enriched.fsmDisplay || collected?.slot === enriched.fsmDisplay.slot)
        ? (collected ? episode.escalatedAt : Date.parse(episode.escalatedAt.replace(' ', 'T') + ':00+09:00'))
        : null
    };
  });
  const cards = buildCompactBulletin({ warnings: entries, iceZones, shortTerm13: state.shortTerm13 });
  const visibility = enriched.zones.filter(zone => zone.vir.liveLevel >= 2);
  if (visibility.length) {
    visibility.sort((a, b) => b.vir.liveLevel - a.vir.liveLevel);
    const maxLevel = visibility[0].vir.liveLevel;
    const names = visibility.map(zone => zone.name.replace(/IC|JC/g, ''));
    const counts = [3, 2].flatMap(level => {
      const count = visibility.filter(zone => zone.vir.liveLevel === level).length;
      return count ? [`${LEVEL_NAME[level]} ${count}구간`] : [];
    });
    const title = `가시거리 ${counts.join(' · ')}`;
    const insertAt = cards.findIndex(card => card.id === 'wet' || card.id === 'freeze');
    cards.splice(insertAt < 0 ? cards.length : insertAt, 0, {
      id: 'visibility', title, tone: maxLevel === 3 ? 'crit' : 'warn',
      lines: [names.slice(0, 3).join(' · ') + (names.length > 3 ? ` 외 ${names.length - 3}구간` : ''),
        visibility.some(holdsVisibility)
          ? 'RWIS VIR · 직전 자료 포함' : 'RWIS VIR · 양방향 기준'],
      details: visibility.map(zone => `${zone.name} ${LEVEL_NAME[zone.vir.liveLevel]}`)
    });
  }
  const health = warningHealthSummary(bulletinHealth, bulletinHealthUnavailable);
  const delayed = health.delayed || Boolean(payload && !complete);
  const activeCount = entries.filter(entry => !entry.pending).length;
  const hasActive = activeCount > 0;
  $('kpiWarningVal').textContent = hasActive ? `발효 ${activeCount}건` : delayed ? '확인 지연' : complete ? '발효 없음' : '확인 중';
  $('kpiWarningSub').textContent = `${delayed && hasActive ? '직전 목록 · ' : ''}${health.last}`;
  $('kpiWarningSub').title = $('kpiWarningSub').textContent;
  const warningStatus = delayed ? (hasActive ? '수신 지연 · 직전 특보 표시' : '관할 특보 확인 지연')
    : !complete ? '관할 5개 지역 확인 중'
    : hasActive ? '관할 5개 지역 특보 감시' : '관할 5개 지역 발효 특보 없음';
  const stateCard = { id: 'health', title: '기상청 특보 수신 상태', tone: delayed ? 'warn' : 'info',
    lines: [health.last, warningStatus] };
  bulletinDetailsData = { cards, entries, enriched, payload, healthLines: [
    warningHealthText(bulletinHealth, bulletinHealthUnavailable), warningStatus
  ] };
  const meta = $('bulletinScopeMeta');
  const inline = cards.length >= 6;
  meta.textContent = inline
    ? (delayed ? '특보 지연 · ' : '') + health.last
    : '';
  meta.classList.toggle('is-delayed', delayed && inline);
  $('bulletinCards').innerHTML = (inline ? cards.slice(0, 6) : [...cards, stateCard]).map(card =>
    '<article class="rwis-bcard tone-' + esc(card.tone) + '" data-bulletin="' + esc(card.id) + '">' +
      '<h3 class="rwis-bcard-title">' + esc(card.title) + '</h3>' +
      card.lines.map(line => '<div class="rwis-bcard-detail" title="' + esc(line) + '">' + esc(line) + '</div>').join('') +
    '</article>'
  ).join('');
  if ($('bulletinDetails').open) updateBulletinDetails();
  iceAlertModal?.refreshWarningContext();
}

$('bulletinDetailsBtn').addEventListener('click', () => {
  updateBulletinDetails();
  $('bulletinDetails').showModal();
});

function renderShort6Tab(enriched) {
  renderBulletin(enriched);

  const matEl = $('short6Matrix');
  if (!matEl) return;
  const { headerHours, rows } = alignShortTerm6hMatrix(state.shortTerm13, { fillMissingHours: true });
  if (!rows.length || !headerHours.length) {
    matEl.innerHTML = '<div class="rwis-s6-loading">15개소 6시간 단기예보 수신 중…</div>';
    return;
  }

  const now = Date.now();
  const nowKstH = new Date(now + 9 * 3600000).getUTCHours();
  const fmtHm = iso => (iso ? String(iso).slice(11, 16) : '');

  let html = '<div class="rwis-s6-head">';
  html += '<div class="rwis-s6-th rwis-s6-th-name"><span>대상 지역</span><small>출처 · 기온</small></div>';
  html += '<div class="rwis-s6-th rwis-s6-th-aws"><span>관측시각</span><small>일강수량</small></div>';
  html += '<div class="rwis-s6-th rwis-s6-th-sum">요약 (24h)</div>';
  for (let i = 0; i < headerHours.length; i++) {
    const h = headerHours[i];
    const subTag = (i === 0 && h.hourKst === nowKstH)
      ? '현재'
      : (i === 0 ? '시작' : (h.isTomorrow ? '내일' : '오늘'));
    html += `<div class="rwis-s6-th ${i === 0 ? 'is-now' : ''}"><span>${String(h.hourKst).padStart(2, '0')}시</span><small>${esc(subTag)}</small></div>`;
  }
  html += '</div>';

  for (const row of rows) {
    const { region: r, cells6, sum24 } = row;
    const obs = freshAwsObservation(state.awsByRegion.get(r.id), now);
    const pair = r.id === 'gaya' ? gayaMinimum(gayaReadings, now) : null;
    const value = pair?.temp ?? obs?.obsTemp;
    const label = pair ? pair.label : obs?.obsStnName || 'AWS';
    const source = pair?.title || formatAwsSource(obs) || '기상청 AWS 최신 기온 미수신';
    const obsTime = formatKstHm(pair?.time ?? obs?.obsTimeKst).slice(6);
    const reading = Number.isFinite(value) ? value.toFixed(1) + '°' : '—';
    const observation = `<span title="${esc(source)}">${esc(label)}</span><span class="forecast-aws-temp s6-current-temp" title="${esc(source)}">현재 ${reading}</span>`;
    const awsRainHtml = renderForecastAwsRain(obs, { rainClass: 's6-current-rain' });
    const wetTxt = sum24.firstWetTime ? `강수 ${fmtHm(sum24.firstWetTime)}` : '무강수';
    const frzTxt = sum24.firstFreezingTime ? `영하 ${fmtHm(sum24.firstFreezingTime)}↓` : '영상';
    const rangeTxt = sum24.minTemp !== null ? `${sum24.minTemp}~${sum24.maxTemp}°` : '—';
    const measuredPop = cells6.map(hour => hour?.pop).filter(value => Number.isFinite(value) && value >= 0 && value <= 100);
    const botRight = sum24.overlapHours > 0
      ? `<span class="s6-tag-ovl">겹침 ${sum24.overlapHours}h</span>`
      : `<span class="s6-tag-dry" title="향후 6시간 최대 강수확률">6h ${measuredPop.length ? Math.max(...measuredPop) + '%' : '—'}</span>`;

    html += `<a class="rwis-s6-row" href="./hourly.html" title="${esc(r.county)} ${esc(r.name)} 1시간 상세 시간표 보기">`;
    html += `<div class="s6-name"><span class="s6-cbar" style="background:${forecastArea(r).color}"></span><div class="s6-geo"><div class="s6-geo-main">${esc(r.county)} ${esc(r.name)}</div><div class="s6-geo-sub">${observation}</div></div></div>`;
    html += `<div class="s6-aws"><span class="s6-obs-time" title="${esc(source)}">${obsTime || "—"}</span><span class="s6-aws-slot">${awsRainHtml}</span></div>`;
    html += `<div class="s6-sum"><div class="s6-sum-line"><span class="${sum24.wetHours > 0 ? 's6-tag-wet' : 's6-tag-dry'}">${esc(wetTxt)}</span><span class="${sum24.freezingHours > 0 ? 's6-tag-frz' : 's6-tag-dry'}">${esc(frzTxt)}</span></div><div class="s6-sum-line"><span class="s6-range-temp">${esc(rangeTxt)}</span>${botRight}</div></div>`;

    for (let j = 0; j < headerHours.length; j++) {
      const h = cells6[j];
      if (!h) {
        html += '<div class="s6-cell is-pop-missing"><div class="s6-c1"><span class="s6-temp">—</span><span class="s6-pop-main">—</span></div><div class="s6-c2">—</div></div>';
        continue;
      }
      const iconInfo = getKmaIconInfo({ sky: h.sky, pty: h.pty, isNight: h.isNight, lightning: h.lightning });
      const pop = Number.isFinite(h.pop) && h.pop >= 0 && h.pop <= 100 ? h.pop : null;
      const temp = Number.isFinite(h.temp) ? `${Math.round(h.temp)}°` : '—';
      const belowZero = Number.isFinite(h.temp) && h.temp < 0;
      const probability = pop === null ? '—' : `${pop}%`;
      const amount = forecastPrecipitationText(h);
      const origin = h.source ? ` · ${/초단기|ultra/i.test(h.source) ? '초단기' : /단기|short/i.test(h.source) ? '단기' : '기상청 예보'}` : '';
      const color = pop === null ? '' : ` style="--pop-alpha:${0.06 + 0.74 * pop / 100}"`;
      const description = `${iconInfo.label || h.type || ''} · 기온 ${temp} · 강수확률 ${probability}${amount ? ` · ${amount}` : ''}${origin}`;
      html += `<div class="s6-cell${pop === null ? ' is-pop-missing' : ''}${belowZero ? ' is-subzero' : ''}"${color} title="${esc(description)}">
        <div class="s6-c1">${renderKmaIconSvg(iconInfo, 20)}<span class="s6-temp">${esc(temp)}</span><span class="s6-pop-main">${esc(probability)}</span></div>
        <div class="s6-c2"><span>${esc(probability)}</span>${amount ? `<span class="s6-amount">${esc(amount)}</span>` : ''}</div></div>`;
    }
    html += '</a>';
  }

  const prevScrollLeft = matEl.scrollLeft;
  matEl.innerHTML = html;
  if (prevScrollLeft > 0) matEl.scrollLeft = prevScrollLeft;
  matEl.classList.toggle('is-scrolled-x', matEl.scrollLeft > 2);
}

/* ───────────────────── Tab 3: 메인페이지 기준(/api/cctv) CCTV 목록 & 모달 ───────────────────── */
function getMainCctvEntries() {
  if (state.cctvPayload?.cctvs?.length) {
    const live = cameraDirectory(state.cctvPayload);
    if (live.length) return live;
  }
  // /api/cctv 수신 전 임시 보조: RWIS status의 ITS 매칭 카메라만 사용
  const rwisPts = state.rwisStatus?.cctv?.points;
  if (Array.isArray(rwisPts) && rwisPts.length) {
    const fallback = [];
    for (const pt of rwisPts) {
      const its = Array.isArray(pt.its) ? pt.its.find(x => x?.url) : null;
      if (!its?.url) continue;
      fallback.push({
        camera: {
          id: pt.cctvId || pt.id,
          name: its.name || pt.name,
          url: its.url,
          format: its.format || 'HLS',
          x: pt.lon,
          y: pt.lat
        },
        displayName: pt.name,
        km: Number(pt.km),
        position: `${Number(pt.km).toFixed(2)}k`,
        record: { id: pt.cctvId || pt.id, name: pt.name, km: Number(pt.km), basis: pt.kmSource || '공식', directions: '대구·광주' }
      });
    }
    if (fallback.length) return fallback.sort((a, b) => a.km - b.km);
  }
  return corridorCatalog.map(record => catalogCameraEntry(record.id));
}

let cameraDirectoryRequest = 0;
async function loadCameraDirectory(refresh, onRetry = () => {}) {
  const request = ++cameraDirectoryRequest;
  const retry = $('cctvDirectoryRetry');
  retry.disabled = true;
  try {
    const res = await fetchCctvDirectory(apiUrl('/api/cctv' + (refresh ? '?refresh=1' : '')), {
      cache: refresh ? 'no-store' : 'default', signal: AbortSignal.timeout(18000), onRetry
    });
    const value = await res.json().catch(() => null);
    if (!res.ok) {
      const code = value?.code || value?.error;
      const reason = code === 'UPSTREAM_TIMEOUT' ? 'ITS 목록 응답 시간 초과'
        : code === 'CCTV_SERVICE_UNAVAILABLE' ? '목록 서비스 연결 실패' : `목록 API HTTP ${res.status}`;
      throw new Error(reason);
    }
    if (!value?.cctvs?.length || !cameraDirectory(value).length) throw new Error('관내 영상 없음');
    if (request !== cameraDirectoryRequest) return false;
    state.cctvError = '';
    state.cctvPayload = value;
    state.cctvFetchedAt = Date.now();
    const active = state.activeCamera;
    if (active) {
      const refreshed = findActiveCamera(active);
      if (!active.camera.url && refreshed) openMainCamera(refreshed);
      else renderModalNavigation();
    }
    return true;
  } catch (err) {
    if (request === cameraDirectoryRequest) {
      state.cctvError = ['AbortError', 'TimeoutError'].includes(err?.name)
        ? 'ITS 목록 응답 시간 초과' : err?.message || '목록 연결 실패';
    }
    return false;
  } finally {
    if (request === cameraDirectoryRequest) {
      retry.disabled = false;
      renderCctvList();
    }
  }
}

function classifyEntryFacility(entry) {
  const name = String(entry?.displayName || '');
  if (/(분기점|JC|IC$|함양$|거창$|가조$|해인사$|고령$)/i.test(name)) return 'icjc';
  if (/휴게소/.test(name)) return 'rest';
  if (/(터널|교\d*$|대교|육교)/.test(name)) return 'struct';
  return 'other';
}

function renderCctvList() {
  const listEl = $('cctvPointList');
  if (!listEl) return;
  const allEntries = getMainCctvEntries();
  const notice = $('cctvDirectoryNotice');
  const cached = state.cctvPayload?.cache === 'STALE';
  const mainList = Boolean(state.cctvPayload?.cctvs?.length);
  const fallback = mainList ? '직전 수신 목록'
    : allEntries.some(entry => entry.camera.url) ? 'RWIS 연계 목록' : '등록 지점 목록';
  const reason = state.cctvError || (cached ? 'ITS 목록 갱신 지연' : '실시간 목록 확인 중');
  notice.hidden = mainList && !state.cctvError && !cached;
  $('cctvDirectoryMessage').textContent = notice.hidden ? '' : `${reason} · ${fallback} · 영상 연결은 지점별 확인`;
  const cntEl = $('cctvTabCount');
  if (cntEl) cntEl.textContent = allEntries.length ? `(${allEntries.length})` : '';

  const clearBtn = $('clearZoneFilterBtn');
  let selectedZone = null;
  if (state.cctvZoneSuffix) {
    selectedZone = RWIS_MASTER.zones.find(x => x.suffix === state.cctvZoneSuffix) || null;
  }
  if (clearBtn) {
    clearBtn.hidden = !selectedZone;
    if (selectedZone) {
      clearBtn.textContent = `✕ ${selectedZone.name} 해제`;
    }
  }

  const q = state.cctvQuery.trim().toLowerCase();
  const filtered = allEntries.filter(entry => {
    if (selectedZone) {
      if (entry.km < selectedZone.startKm - 1.5 || entry.km > selectedZone.endKm + 1.5) return false;
    }
    if (state.cctvFac !== 'all' && classifyEntryFacility(entry) !== state.cctvFac) return false;
    if (q) {
      const hay = `${entry.displayName} ${entry.position} ${entry.camera?.name || ''} ${entry.record?.id || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!allEntries.length) {
    listEl.innerHTML = '<div style="text-align:center;color:#7c9dbe;padding:24px;">메인페이지 CCTV 목록(/api/cctv)을 불러오는 중입니다…</div>';
    return;
  }
  if (!filtered.length) {
    listEl.innerHTML = '<div style="text-align:center;color:#7c9dbe;padding:24px;">조건에 일치하는 CCTV 지점이 없습니다.</div>';
    return;
  }

  listEl.innerHTML = filtered.map(entry => {
    const cid = cameraId(entry.camera);
    const metaSub = entry.record ? `${entry.record.basis} · ${entry.record.directions}` : '광주대구선 실시간 ITS';
    return `
      <div class="rwis-cctv-row">
        <div class="rcr-info">
          <div class="rcr-title">
            <span class="rcr-km">${esc(entry.position)}</span>
            <span>${esc(entry.displayName)}</span>
          </div>
          <div class="rcr-addr">${esc(metaSub)}</div>
        </div>
        <div class="rcr-btns">
          <button type="button" class="rcr-play" data-cam-id="${esc(cid)}" ${entry.camera.url ? '' : 'disabled'}>${entry.camera.url ? '▶ 실시간 보기' : '영상 미수신'}</button>
        </div>
      </div>
    `;
  }).join('');

  listEl.querySelectorAll('.rcr-play').forEach(btn => {
    btn.addEventListener('click', () => {
      const entries = getMainCctvEntries();
      const entry = findCameraEntry(entries, btn.dataset.camId);
      if (entry?.camera.url) openMainCamera(entry);
    });
  });
}

/* ───────────────────── HLS 실시간 CCTV 모달 (메인페이지 cctv-player.js 기준) ───────────────────── */
let unwatchCamera;
let autoRetried = false;
function clearModalVideo() {
  unwatchCamera?.();
  unwatchCamera = null;
  if (state.hls) {
    try { state.hls.destroy(); } catch {}
    state.hls = null;
  }
  const v = $('rwisVideo');
  if (v) {
    try { v.pause(); v.removeAttribute('src'); v.load(); } catch {}
  }
}

function setModalOverlay(visible, title = '', text = '') {
  const ov = $('rwisModalOverlay');
  if (!ov) return;
  ov.hidden = !visible;
  if (visible) {
    $('rwisModalOverlayTitle').textContent = title;
    $('rwisModalOverlayText').textContent = text;
  }
}

function upgradeStreamUrl(u) {
  const raw = String(u || '').trim();
  if (window.location.protocol === 'https:') {
    return raw.replace(/^http:\/\/(cctvsec\.ktict\.co\.kr\/)/i, 'https://$1');
  }
  return raw;
}

function playMainCameraEntry(entry) {
  clearModalVideo();
  const video = $('rwisVideo');
  const cam = entry.camera;
  const safeUrl = upgradeStreamUrl(cam.url);
  const cid = cameraId(cam);

  $('rwisModalTitle').textContent = `📹 ${entry.displayName} · 노면 살얼음 CCTV`;
  $('rwisModalSub').textContent = `${entry.position} · 광주대구선 (${entry.record?.directions || '양방향'})`;
  const standaloneUrl = new URL('cctv.html', location.href);
  standaloneUrl.searchParams.set('id', cid);
  if (entry.record) standaloneUrl.searchParams.set('fallback', entry.record.id);
  $('rwisModalOpenUrl').href = standaloneUrl.href;
  $('rwisModalMeta').textContent = '로드플러스·ITS 실시간 CCTV (새로고침 시 최신 스트림 토큰 갱신)';
  setModalOverlay(false);
  if (!safeUrl) {
    setModalOverlay(true, '영상 미수신', `${entry.displayName} 영상 주소를 새로고침으로 다시 확인할 수 있습니다.`);
    return;
  }

  const recover = () => {
    if (state.activeCamera !== entry || $('rwisModalRetry').disabled) return;
    if (autoRetried) {
      setModalOverlay(true, '영상 재생 중단', '새로고침으로 다시 연결해 주세요.');
      return;
    }
    autoRetried = true;
    void refreshActiveModalCctv(true);
  };
  const unwatch = watchCameraProgress(video, recover);
  video.onerror = () => { if (video.error) recover(); };
  unwatchCamera = () => { unwatch(); video.onerror = null; };
  const isHls = /hls|m3u8/i.test(`${cam.format || ''} ${safeUrl}`) || /ktict\.co\.kr|hscdn\.com/i.test(safeUrl);
  if (isHls && !video.canPlayType('application/vnd.apple.mpegurl') && window.Hls?.isSupported()) {
    const hls = new window.Hls();
    state.hls = hls;
    hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
      video.play().catch(() => {});
    });
    hls.on(window.Hls.Events.ERROR, (_, data) => {
      if (data?.fatal && state.hls === hls) recover();
    });
    hls.loadSource(safeUrl);
    hls.attachMedia(video);
  } else {
    video.src = safeUrl;
    video.play().catch(() => {});
  }
}

function findActiveCamera(entry) {
  const playable = getMainCctvEntries().filter(item => item.camera.url);
  return findCameraEntry(playable, cameraId(entry.camera)) || findCameraEntry(playable, entry.record?.id);
}

function renderModalNavigation() {
  updateCameraNavigation($('rwisModalPrev'), $('rwisModalNext'),
    getMainCctvEntries(), state.activeCamera, openMainCamera);
}

function openMainCamera(entry, recovering = false) {
  autoRetried = recovering === true;
  state.activeCamera = entry;
  $('rwisCctvModal').hidden = false;
  playMainCameraEntry(entry);
  renderModalNavigation();
}

async function refreshActiveModalCctv(recovering = false) {
  const active = state.activeCamera;
  if (!active) return;
  const retry = $('rwisModalRetry');
  retry.disabled = true;
  setModalOverlay(true, 'CCTV 스트림 주소 갱신 중…', '최신 스트림 주소를 받아오고 있습니다.');
  try {
    const loaded = await loadCameraDirectory(true, () => {
      if (state.activeCamera === active) {
        setModalOverlay(true, 'CCTV 재연결 중…', '응답이 지연되어 자동으로 다시 연결하고 있습니다.');
      }
    });
    // 새로고침 사이에 이동했거나 닫은 팝업의 선택을 복원하지 않는다.
    if (state.activeCamera !== active) return;
    if (loaded) {
      persistCache();
      openMainCamera(findActiveCamera(active) || { ...active, camera: { ...active.camera, url: '' } }, recovering);
    } else {
      setModalOverlay(true, 'CCTV 새로고침 실패', state.cctvError || '영상 주소를 받지 못했습니다.');
    }
  } finally {
    retry.disabled = false;
  }
}

function openPointCctvByName(name, km = NaN) {
  const entries = getMainCctvEntries();
  if (!entries.length) {
    setSideTab('cctv');
    return;
  }
  const norm = s => String(s || '').replace(/\s+/g, '').replace(/(IC|JC|TN)$/i, '').toLowerCase();
  const target = norm(name);
  let idx = target
    ? entries.findIndex(e => norm(e.displayName) === target || norm(e.displayName).includes(target) || target.includes(norm(e.displayName)))
    : -1;
  if (idx < 0 && Number.isFinite(km)) {
    let bestD = Infinity;
    entries.forEach((e, i) => {
      const d = Math.abs(e.km - km);
      if (d < bestD) { bestD = d; idx = i; }
    });
  }
  if (idx < 0) idx = 0;
  if (entries[idx].camera.url) openMainCamera(entries[idx]);
  else setSideTab('cctv');
}

function closeCctvModal() {
  clearModalVideo();
  $('rwisCctvModal').hidden = true;
  state.activeCamera = null;
}

/* ───────────────────── PNG 리포트 저장 ───────────────────── */
function exportMapPng() {
  const svg = $('rwisCorridorSvg');
  if (!svg) return;
  const cloned = svg.cloneNode(true);
  cloned.removeAttribute('style');
  const xml = new XMLSerializer().serializeToString(cloned);
  const blob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.onload = () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1920;
    canvas.height = Math.round(canvas.width * svg.viewBox.baseVal.height / svg.viewBox.baseVal.width);
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    URL.revokeObjectURL(url);
    canvas.toBlob(pngBlob => {
      if (!pngBlob) return;
      const dlUrl = URL.createObjectURL(pngBlob);
      const a = document.createElement('a');
      a.href = dlUrl;
      a.download = `gwangju-daegu-rwis-${new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 16).replace(/[:T]/g, '-')}.png`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(dlUrl), 3000);
    }, 'image/png');
  };
  img.src = url;
}

/* ───────────────────── 데이터 로딩 & 5분 탭 캐싱 ───────────────────── */
let tvGuard = null;
let iceAlertModal = null;
let alertInputs = null;
let branchAlertMode = 'checking';
let sharedReport = null;
let sharedDelayed = false;
let visibilityAlertMemory = {};
let visibilityNoticeTimer;

function updateVisibilityAlerts(zones) {
  const core = getRwisCore();
  const directSlot = parseKmaStampMs(core?.tm?.VR) ?? Date.parse(core?.tm?.VR || '');
  const directCurrent = !core?.sources?.VR || core.sources.VR.status === 'current';
  const now = Date.now();
  const readings = {};
  for (const zone of zones) {
    const { liveLevel, slot, complete, held } = zone.vir;
    const reference = slot ?? directSlot;
    const age = now - reference;
    if (held || (slot !== null ? sharedDelayed : !directCurrent) || !(age >= 0 && age <= VISIBILITY_VALID_MS)) continue;
    readings[zone.suffix] = { level: liveLevel, slot: reference, complete: Boolean(complete) };
  }
  if (!Object.keys(readings).length) return;
  const key = `weather-watch:visibility-alert:v1:${rwisCacheScope()}`;
  const commit = () => {
    let previous = visibilityAlertMemory;
    try { previous = JSON.parse(localStorage.getItem(key)) || previous; } catch {}
    const { state: next, escalated } = advanceVisibilityAlerts(previous, readings);
    visibilityAlertMemory = next;
    try { localStorage.setItem(key, JSON.stringify(next)); } catch {}
    if (!escalated.length) return;
    const level = Math.max(...escalated.map(zone => next[zone].level));
    const parts = [3, 2].flatMap(grade => {
      const names = zones.filter(zone => escalated.includes(zone.suffix) && next[zone.suffix].level === grade).map(zone => zone.name);
      return names.length ? [`${LEVEL_NAME[grade]} 격상 · ${names.join('·')}`] : [];
    });
    const notice = $('rwisVisibilityNotice');
    notice.textContent = `가시거리 ${parts.join(' / ')} · 기상청 RWIS VIR`;
    notice.hidden = false;
    clearTimeout(visibilityNoticeTimer);
    visibilityNoticeTimer = setTimeout(() => { notice.hidden = true; }, 60000);
    tvGuard?.setAlertActive(true);
    if (loadRwisSoundEnabled() && !getActiveAlertChimeCount() && $('kecIceAlertBackdrop')?.hidden) {
      startRepeatingAlertChime({ kind: 'warning', level, repeat: false, canPlay: loadRwisSoundEnabled });
    }
  };
  if (navigator.locks) navigator.locks.request(key, commit).catch(() => {});
  else commit();
}

function syncBranchIceAlertModal() {
  if (!iceAlertModal || branchAlertMode === 'checking') return;
  if (sharedReport) {
    const { zones } = getEnriched({ forAlerts: true });
    iceAlertModal.update({ items: sharedIceAlertItems(zones, sharedReport, sharedDelayed), roadStations: state.roadStations });
    return;
  }
  if (!alertInputs) return;
  const evaluation = iceAlertModal.update({ ...alertInputs, roadStations: state.roadStations });
  legacyIceEpisodes = evaluation.activeItems || [];
}

function updateBurnInBtnUI(status) {
  const btn = $('rwisBurnInBtn');
  const lbl = $('rwisBurnInLabel');
  if (!btn || !status) return;
  btn.setAttribute('aria-pressed', String(Boolean(status.enabled)));
  if (lbl) lbl.textContent = status.enabled ? '잔상방지 ON' : '잔상방지 OFF';
  btn.title = status.enabled
    ? `TV 잔상방지 ON (3분마다 1px 미세이동 · 45분 스캔 · 현재 휘도 ${Math.round((status.brightness || 1) * 100)}%)`
    : 'TV 잔상방지 OFF (클릭 시 3종 보호 켜기)';
}

function updateStampUI(isError = false) {
  const screenTime = formatKstHm(state.lastSyncedAt);
  $('rwisFooterUpdate').textContent = screenTime
    ? `${state.fromCache ? '저장 화면' : '화면 갱신'} ${screenTime} KST${isError ? ' · 연결 지연' : ''}` : '화면 갱신 —';
  const core = getRwisCore();
  const tm = core?.tm;
  const collected = sharedReport?.sources;
  const display = currentFsmDisplay();
  const sources = [
    [gapMessages.length ? `노면 실측(결측 ${gapMessages.length}곳)` : '노면 실측', state.roadObsTm || extractRoadObsTm(state.roadStations), getRoadObsAgeMs() >= 6 * 60000],
    ['살얼음 FSM', display?.slot ?? (collected ? collected.fsm?.lastReceivedSlot : typeof tm === 'string' ? tm : tm?.FR),
      !display && (collected ? collected.fsm?.stale : core?.tmFallback?.FR || core?.sources?.FR?.status === 'held')],
    ['가시거리 VIR', collected?.vir?.lastReceivedSlot ?? tm?.VR,
      collected?.vir ? collected.vir.stale : core?.tmFallback?.VR || core?.sources?.VR?.status === 'held'],
    ['012 FRG', collected ? collected.frg?.lastReceivedSlot : state.roadRisk?.sources?.frgTmKst || state.roadRisk?.tmKst,
      collected?.frg?.stale || state.roadRisk?.stale]
  ];
  if ($('rwisSourceStatus').open) renderRwisSourceStatus(sources);
  $('rwisFooterSources').textContent = sources.map(([name, time, held], index) => {
    const waiting = index === 1 ? !display && collected?.fsm?.awaitingPublication
      : index === 2 && collected?.vir?.awaitingPublication;
    return `${name} ${formatKstHm(time) || '—'}${waiting ? ' (발표 대기 · 직전)' : held && time ? ' (직전)' : ''}`;
  }).join(' · ');


  const pill = $('rwisReloadBtn');
  const txt = $('rwisStampText');
  if (!pill || !txt) return;
  const showHard = !isError && Boolean(state.hardRefreshActive || (state.hardBannerUntil && Date.now() < state.hardBannerUntil));
  pill.classList.toggle('is-cached', state.fromCache && !isError && !showHard);
  pill.classList.toggle('is-error', isError);
  pill.classList.toggle('is-hard-refresh', showHard);
  const hm = formatKstHm(state.lastSyncedAt) || '대기';
  if (state.hardRefreshActive) {
    txt.textContent = '⚡ 강제 실시간 수신 중…';
  } else if (isError) {
    txt.textContent = `연결 지연 · 마지막 ${hm}`;
  } else if (state.hardBannerUntil && Date.now() < state.hardBannerUntil) {
    txt.textContent = `⚡ 강제갱신 ${hm}`;
  } else if (state.fromCache) {
    txt.textContent = `캐시 즉시표출 · ${hm}`;
  } else {
    txt.textContent = `자동 갱신 ON · ${hm}`;
  }
}

function renderRwisSourceStatus(sources) {
  const collected = sharedReport?.sources;
  const observations = [...state.awsByRegion.values()].map(entry => entry.obsTimeKst).filter(Boolean).sort();
  const forecast = state.shortTerm13?.sources;
  const lastBySource = [state.lastRoadObsSyncAt, collected?.fsm?.lastCompleteAt,
    collected?.vir?.lastCompleteAt, collected?.frg?.lastCompleteAt];
  const status = (isDelayed, timestamp) => isDelayed ? '지연 · 마지막 정상값'
    : timestamp ? '자료 있음' : '미확인';
  const date = value => value ? `${formatKstHm(value) || '—'} KST` : '—';
  const rows = sources.map(([name, timestamp, held], index) =>
    `${name} · ${status(held || (index === 0 && getRoadObsAgeMs() >= 6 * 60000), timestamp)} · 기준 ${date(timestamp)} · 마지막 정상 수신 ${date(lastBySource[index])}`);
  rows.push(...gapMessages);
  const directVr = getRwisCore()?.sources?.VR;
  if (directVr && directVr.status !== 'current') {
    const detail = directVr.status === 'unavailable' ? '미수신' :
      directVr.status === 'held' ? '직전 수신값 유지' : '이전 회차 사용';
    rows.push('가시거리 직접 조회 · ' + detail + (directVr.error === 'UPSTREAM_TIMEOUT' ? ' · 응답 시간 초과' : ''));
  }
  rows.push(
    `AWS 1분 실측 · ${observations.length ? '최신 관측 ' + date(observations.at(-1)) : '미확인'} · 지역별 시각은 예보 표에서 확인`,
    `기상청 예보 · 단기 발표 ${date(forecast?.shortBase)} · 초단기 발표 ${date(forecast?.ultraBase)}${forecast?.servedFromLastGood || forecast?.status === 'stale' ? ' · 저장본' : ''}`,
    '공식 기상특보 · ' + warningHealthText(bulletinHealth, bulletinHealthUnavailable)
  );
  $('rwisSourceStatusRows').replaceChildren(...rows.map(text =>
    Object.assign(document.createElement('li'), { textContent: text })));
}

$('rwisSourceStatusBtn').addEventListener('click', () => {
  $('rwisSourceStatus').showModal();
  updateStampUI(false);
});

function renderAll() {
  state.roadStations = currentRoadRows(state.roadStations, state.roadObsTm);
  const enriched = getEnriched();
  renderCorridorMap(enriched);
  renderZoneCards(enriched);
  renderSectionDetail(enriched);
  syncBranchIceAlertModal();
  renderSidePanel(enriched);
  updateStampUI(false);
  updateVisibilityAlerts(enriched.zones);

  // 주의(2)·위험(3) 또는 기상특보·6h 결빙겹침 시 잔상방지 휘도를 즉시 100%로 복귀
  if (tvGuard) {
    const maxLv = enriched.zones.reduce((m, z) => Math.max(m, getZoneLevel(z)), 0);
    const cards = buildSpecialBulletinCards({
      shortTerm13: state.shortTerm13,
      warningsPayload: sharedReport ? sharedWarnings(sharedReport, sharedDelayed) : state.warningsPayload,
      warningHistory: sharedReport ? null : state.warningHistory,
      roadStations: state.roadStations,
      roadRisk: state.roadRisk,
      enrichedZones: enriched.zones,
      nowMs: Date.now()
    });
    const hasUrgent = maxLv >= 2 || enriched.zones.some(zone => zone.vir.liveLevel >= 2)
      || cards.some(c => c.tone === 'crit' || c.category === 'kec-ice-escalation' || c.category === 'warning-issued' || c.category === 'measured-presalt');
    tvGuard.setAlertActive(hasUrgent);
  }
}

function seedSharedCrossTabCaches(scope) {
  let seeded = false;
  if (!state.shortTerm13 || (state.shortTerm13.regions || []).filter(r => Array.isArray(r.hours) && r.hours.length > 0).length < 15) {
    const hourlyHit = readPageCache(HOURLY_CACHE_KEY, { expectedScope: scope });
    const hourlyRegions = hourlyHit?.entry?.data?.regions;
    if (Array.isArray(hourlyRegions) && hourlyRegions.filter(r => Array.isArray(r.hours) && r.hours.length > 0).length >= 15) {
      state.shortTerm13 = hourlyHit.entry.data;
      seeded = true;
    } else if (!state.shortTerm13 && Array.isArray(hourlyRegions) && hourlyRegions.length) {
      state.shortTerm13 = hourlyHit.entry.data;
      seeded = true;
    }
  }

  // 1) 단일 진실 공급원(SHARED_ROAD_OBS_KEY): 기존 배열이 있더라도 tm1이 더 최신이면 무조건 채택해 페이지 간 수치 불일치 원천 제거
  const sharedRoad = readSharedRoadObs({ line: '14' });
  if (sharedRoad?.stations?.length) {
    const curTm = state.roadObsTm || extractRoadObsTm(state.roadStations);
    if (!state.roadStations.length || (sharedRoad.tm1 && sharedRoad.tm1 > curTm)) {
      state.roadStations = sharedRoad.stations;
      state.roadObsTm = sharedRoad.tm1 || curTm;
      seeded = true;
    }
  }

  // 2) overview 캐시 보완: roadStations(더 최신 tm1일 때) 및 roadRisk 시딩
  const ovHit = readPageCache(OVERVIEW_CACHE_KEY, { expectedScope: null });
  const ovScope = String(ovHit?.entry?.scope || '');
  const ovData = ovHit?.entry?.data;
  if (ovData && (ovScope === scope || ovScope.startsWith(`${scope}|`))) {
    if (Array.isArray(ovData.roadStations) && ovData.roadStations.length) {
      const ovTm = extractRoadObsTm(ovData.roadStations);
      const curTm = state.roadObsTm || extractRoadObsTm(state.roadStations);
      if (!state.roadStations.length || (ovTm && ovTm > curTm)) {
        applyIncomingRoadObs(ovData.roadStations, ovTm, { isLive: false });
        seeded = true;
      }
    }
    if (!state.roadRisk && ovData.roadRiskData?.ok) {
      state.roadRisk = ovData.roadRiskData;
      seeded = true;
    }
  }
  return seeded;
}

function countCompleteShort13Regions(payload = state.shortTerm13) {
  return (payload?.regions || []).filter(r => Array.isArray(r.hours) && r.hours.length > 0).length;
}

function hydrateFromCache() {
  const scope = rwisCacheScope();
  const rwisHit = readPageCache(RWIS_CACHE_KEY, { expectedScope: scope });
  if (rwisHit?.entry?.data) {
    const d = rwisHit.entry.data;
    state.rwisStatus = d.rwisStatus || null;
    state.roadStations = Array.isArray(d.roadStations) ? d.roadStations : [];
    state.roadObsTm = d.roadObsTm || extractRoadObsTm(state.roadStations);
    state.roadTrend = d.roadTrend || null;
    state.roadTrendFetchedAt = Number.isFinite(d.roadTrendFetchedAt) ? d.roadTrendFetchedAt : (d.roadTrend ? (rwisHit.entry.savedAt || 0) : 0);
    state.roadRisk = d.roadRisk || null;
    state.shortTerm13 = d.shortTerm13 || null;
    state.warningsPayload = d.warningsPayload || null;
    state.cctvPayload = d.cctvPayload || null;
    state.cctvFetchedAt = Number.isFinite(d.cctvFetchedAt) ? d.cctvFetchedAt : (d.cctvPayload ? (rwisHit.entry.savedAt || 0) : 0);
    seedSharedCrossTabCaches(scope);
    state.fromCache = true;
    state.lastSyncedAt = rwisHit.entry.savedAt || 0;
    state.lastSyncHourKey = rwisHit.entry.hourKey || null;
    renderAll();
    const policy = evaluateCachePolicy({ cacheHit: rwisHit, freshMs: DEFAULT_FRESH_MS, dwellMs: DEFAULT_DWELL_MS });
    // 핵심 소스 누락, 15개소 불완전, 또는 도로관측(tm1)이 3분 이상 경과한 경우 즉시 백그라운드 재수신!
    if (
      !state.roadStations.length ||
      getRoadObsAgeMs() >= 3 * 60000 ||
      countCompleteShort13Regions() < 15 ||
      !state.warningsPayload?.ok ||
      !state.cctvPayload?.cctvs?.length
    ) {
      return { ...policy, shouldFetchNow: true };
    }
    return policy;
  }

  // Fallback: seed 15-region forecast & road-obs instantly from shared caches!
  if (seedSharedCrossTabCaches(scope)) {
    renderAll();
  }
  return { shouldFetchNow: true, backgroundDwellDelayMs: null };
}

function persistCache() {
  writePageCache(RWIS_CACHE_KEY, {
    scope: rwisCacheScope(),
    data: {
      rwisStatus: state.rwisStatus,
      roadStations: state.roadStations,
      roadObsTm: state.roadObsTm,
      roadTrend: state.roadTrend,
      roadTrendFetchedAt: state.roadTrendFetchedAt,
      roadRisk: state.roadRisk,
      shortTerm13: state.shortTerm13,
      warningsPayload: state.warningsPayload,
      cctvPayload: state.cctvPayload,
      cctvFetchedAt: state.cctvFetchedAt
    }
  });
}

async function fetchJsonSafe(path, timeoutMs = 11000, retries = 1) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const r = await fetch(apiUrl(path), { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' });
      if (r.ok) return r.json();
      lastErr = new Error(`HTTP ${r.status}`);
      // 502/503/504 일시적 상류 오류는 1회 재시도
      if (attempt < retries && (r.status === 502 || r.status === 503 || r.status === 504)) {
        await new Promise(res => setTimeout(res, 1200));
        continue;
      }
      throw lastErr;
    } catch (e) {
      lastErr = e;
      if (attempt < retries) {
        await new Promise(res => setTimeout(res, 1200));
        continue;
      }
      throw lastErr;
    }
  }
  throw lastErr || new Error('API fetch failed');
}

function buildFiveCountyWarningsQuery() {
  return WATCH_WARNING_REGIONS
    .map(r => `${r.name}|${r.lat.toFixed(4)},${r.lon.toFixed(4)}`)
    .join(';');
}

let rwisLoadGen = 0;
let roadObsRealtimeInFlight = null;
let roadObsSharedFetchPromise = null;
let roadObsRetryTimer = null;
let short13RetryTimer = null;

/**
 * 2분 실시간 도로관측 폴링과 5분 전체 조회가 같은 시점에 겹칠 때 동일 진행 중 요청(Promise)을 공유한다.
 */
function fetchRoadObsShared({ force = false, hard = false, timeoutMs = 12000 } = {}) {
  const bypass = Boolean(force || hard);
  if (!bypass && roadObsSharedFetchPromise) return roadObsSharedFetchPromise;
  const forceQs = `${bypass ? '&force=1' : ''}${hard ? '&hard=1' : ''}`;
  const req = fetchJsonSafe(`/api/road-obs?line=14${forceQs}`, timeoutMs, 1).finally(() => {
    if (roadObsSharedFetchPromise === req) roadObsSharedFetchPromise = null;
  });
  if (!bypass) roadObsSharedFetchPromise = req;
  return req;
}

async function pollRoadObsRealtime({ force = false } = {}) {
  if (roadObsRealtimeInFlight) return roadObsRealtimeInFlight;
  clearTimeout(roadObsRetryTimer);
  roadObsRetryTimer = null;
  roadObsRealtimeInFlight = (async () => {
    try {
      const v = await fetchRoadObsShared({ force, timeoutMs: 10000 });
      const list = Array.isArray(v) ? v : (Array.isArray(v?.stations) ? v.stations : []);
      if (list.length) {
        const changed = applyIncomingRoadObs(list, v?.tm1 || '', { isLive: true });
        if (changed || !v?.stale) {
          state.fromCache = false;
          if (!v?.stale && getRoadObsAgeMs() < 10 * 60000) {
            state.lastSyncedAt = Date.now();
            state.lastSyncHourKey = currentKstHourKey();
            reportApiSuccess('rwis');
          }
          persistCache();
          renderAll();
        }
        return true;
      }
    } catch {}
    return false;
  })().finally(() => {
    roadObsRealtimeInFlight = null;
  });
  return roadObsRealtimeInFlight;
}

async function loadAllData({ force = false, hard = false, silent = false } = {}) {
  const bypass = Boolean(force || hard);
  if (state.loadPromise && !hard) return state.loadPromise;
  const gen = ++rwisLoadGen;
  clearTimeout(state.dwellTimer);
  state.dwellTimer = null;
  clearTimeout(roadObsRetryTimer);
  roadObsRetryTimer = null;
  clearTimeout(short13RetryTimer);
  short13RetryTimer = null;

  const btn = $('rwisReloadBtn');
  if (btn && (!silent || hard)) btn.classList.add('loading');
  if (hard) {
    state.hardRefreshActive = true;
    updateStampUI(false);
  }

  const run = (async () => {
    const refreshParam = bypass ? '?refresh=1' : '';
    const forceQs = `${bypass ? '&force=1' : ''}${hard ? '&hard=1' : ''}`;
    let okCount = 0;
    let roadObsSucceeded = false;
    const errors = [];

    // 핵심 노면·도로관측 수신 성공 시에만 스탬프 및 캐시 시각을 전진시켜 과거 데이터 위장(Stale Masking) 방지
    const markCoreLive = ({ fromRoadObs = false, isStale = false } = {}) => {
      if (gen !== rwisLoadGen) return;
      okCount++;
      state.fromCache = false;
      const roadFreshEnough = getRoadObsAgeMs() < 10 * 60000;
      if ((fromRoadObs && !isStale) || roadFreshEnough) {
        state.lastSyncedAt = Date.now();
        state.lastSyncHourKey = currentKstHourKey();
        persistCache();
        reportApiSuccess('rwis');
      }
      renderAll();
    };

    const markAuxLive = () => {
      if (gen !== rwisLoadGen) return;
      okCount++;
      if (getRoadObsAgeMs() < 10 * 60000) {
        persistCache();
      }
      renderAll();
    };

    const warnQuery = encodeURIComponent(buildFiveCountyWarningsQuery());
    const needCctv = hard || force || !state.cctvPayload?.cctvs?.length || (Date.now() - state.cctvFetchedAt >= CCTV_CLIENT_TTL_MS);
    const needTrend = hard || force || !state.roadTrend?.times?.length || (Date.now() - state.roadTrendFetchedAt >= ROAD_TREND_CLIENT_TTL_MS);
    const staggerAux = Boolean(silent && !bypass);

    const roadObsTask = fetchRoadObsShared({ force, hard, timeoutMs: 12000 })
      .then(v => {
        if (gen !== rwisLoadGen) return;
        const list = Array.isArray(v) ? v : (Array.isArray(v?.stations) ? v.stations : []);
        if (list.length) {
          roadObsSucceeded = !v?.stale;
          applyIncomingRoadObs(list, v?.tm1 || '', { isLive: !v?.stale });
          markCoreLive({ fromRoadObs: true, isStale: Boolean(v?.stale) });
        }
      })
      .catch(e => { errors.push(`도로관측(${e?.message || 'err'})`); });

    alertInputs = null;
    let fsm = null;
    let frg = null;
    let fsmSettled = false;
    const publishAlerts = () => {
      if (gen !== rwisLoadGen || !fsmSettled || (!fsm && !frg)) return;
      const fsmTime = fsm?.tm?.FR || (typeof fsm?.tm === 'string' ? fsm.tm : '');
      const frgTime = frg?.sources?.frgTmKst || frg?.tmKst;
      const { zones } = enrichZonesWithBionda({ rwisZones: fsm?.zones, roadRisk: frg });
      alertInputs = { items: branchAlertItems(zones, { fsmTime, frgTime }), tmKst: fsmTime || frgTime };
      syncBranchIceAlertModal();
      renderBulletin(getEnriched());
    };
    const receiveRwis = response => {
      const incoming = response.rwis || response;
      const combined = mergeRwisMetrics(getRwisCore(), incoming);
      state.rwisStatus = { ...response, rwis: combined };
      fsm = combined.sources?.FR?.status === 'held' ? null : combined;
      fsmSettled = true;
      publishAlerts();
    };
    const holdRwisOnFailure = () => {
      state.rwisStatus = mergeRwisMetrics(getRwisCore(), {
        zones: [], partial: true,
        sources: { FR: { status: 'unavailable' }, VR: { status: 'unavailable' } }
      });
      fsmSettled = true;
      publishAlerts();
      renderAll();
    };
    const rwisTask = fetchJsonSafe(`/api/rwis/api/rwis${refreshParam}`, 14000)
      .then(async v => {
        if (gen !== rwisLoadGen) return;
        if (!v?.ok) return holdRwisOnFailure();
        receiveRwis(v);
        markCoreLive({ fromRoadObs: false });
        // RWIS 슬롯이 12분 이상 뒤처지면 이미 받은 격상을 먼저 알리고 새 회차를 확인한다.
        if (!bypass) {
          const core = getRwisCore();
          const tmStr = core?.tm?.FR || core?.tm?.VR || (typeof core?.tm === 'string' ? core.tm : '');
          const slotMs = parseTm12ToMs(tmStr);
          if (Number.isFinite(slotMs) && (Date.now() - slotMs) >= 12 * 60000) {
            try {
              const fresh = await fetchJsonSafe('/api/rwis/api/rwis?refresh=1', 14000, 0);
              if (gen === rwisLoadGen && fresh?.ok) {
                receiveRwis(fresh);
                if (getRoadObsAgeMs() < 10 * 60000) persistCache();
                renderAll();
              }
            } catch {}
          }
        }
      })
      .catch(e => {
        if (gen !== rwisLoadGen) return;
        errors.push(`RWIS(${e?.message || 'err'})`);
        holdRwisOnFailure();
      });
    const riskTask = fetchJsonSafe(`/api/road-risk?roadNum=012${forceQs}`, 12000)
      .then(v => {
        if (gen !== rwisLoadGen || !v?.ok) return;
        state.roadRisk = v;
        if (!v.stale && !v.isFallback) {
          frg = v;
          publishAlerts();
        }
        markAuxLive();
      })
      .catch(e => { errors.push(`도로위험(${e?.message || 'err'})`); });
    const tasks = [
      rwisTask,
      riskTask,
      roadObsTask,
      ...(needTrend ? [
        // P2.5 + P4: 6시간 노면·기온 추세 스파크라인 — 실시간 road-obs 완료 직후 출발(자동 배경 주기에서는 1.5~5.5초 분산해 5분 경계 순간 집중 완화)
        roadObsTask.finally(async () => {
          if (gen !== rwisLoadGen) return null;
          if (staggerAux) {
            await new Promise(res => setTimeout(res, 1500 + Math.floor(Math.random() * 4000)));
            if (gen !== rwisLoadGen || document.hidden) return null;
          }
          return fetchJsonSafe(`/api/road-obs-trend?line=14&hours=6${forceQs}`, 14000, 0)
            .then(v => {
              if (gen !== rwisLoadGen) return;
              if (v?.ok && Array.isArray(v.times) && v.times.length) {
                state.roadTrend = v;
                state.roadTrendFetchedAt = Date.now();
                if (getRoadObsAgeMs() < 10 * 60000) persistCache();
                renderAll();
              }
            })
            .catch(() => {});
        })
      ] : []),
      fetchJsonSafe(`/api/warnings?places=${warnQuery}${forceQs}`, 12000)
        .then(v => {
          if (gen !== rwisLoadGen) return;
          if (v?.ok && v?.items) {
            state.warningsPayload = !hasCompleteWarningCoverage(v) && state.warningsPayload?.items
              ? { ...state.warningsPayload, stale: true, warningsConfirmed: false }
              : v;
            state.warningHistory = updateWarningHistory(state.warningHistory, v, Date.now());
            saveWarnHistory(state.warningHistory);
            markAuxLive();
          }
        })
        .catch(e => {
          if (gen !== rwisLoadGen) return;
          errors.push(`기상특보(${e?.message || 'err'})`);
          state.warningsPayload = { ...state.warningsPayload, stale: true, warningsConfirmed: false };
          renderAll();
        }),
      ...(needCctv ? [(async () => {
        if (staggerAux) {
          await new Promise(res => setTimeout(res, 2500 + Math.floor(Math.random() * 5000)));
          if (gen !== rwisLoadGen || document.hidden) return;
        }
        const loaded = await loadCameraDirectory(bypass);
        if (gen !== rwisLoadGen) return;
        if (loaded) markAuxLive();
        else if (state.cctvError) errors.push(`CCTV(${state.cctvError})`);
      })()] : []),
      fetchJsonSafe(`/api/short-term-12?roster=15${forceQs}${hard ? '&refreshShort=1&refreshUltra=1' : ''}`, 30000)
        .then(v => {
          if (gen !== rwisLoadGen) return;
          if (v?.ok && Array.isArray(v.regions)) {
            const curShortMs = Date.parse(state.shortTerm13?.sources?.shortBase || '');
            const inShortMs = Date.parse(v?.sources?.shortBase || '');
            if (!hard && Number.isFinite(curShortMs) && Number.isFinite(inShortMs) && inShortMs < curShortMs && countCompleteShort13Regions() >= 15) {
              return;
            }
            state.shortTerm13 = v;
            // hourly.html과 5분 탭 캐시 양방향 공유 (15개소 완전본 + 단일 세대일 때만)
            if (countCompleteShort13Regions(v) >= 15 && v.regions.some(r => r.id === 'gaya') && !v?.sources?.mixedGeneration) {
              writePageCache(HOURLY_CACHE_KEY, { scope: rwisCacheScope(), data: v });
            }
            markAuxLive();
          }
        })
        .catch(async e => {
          errors.push(`15개소예보(${e?.message || 'err'})`);
          // 정적 스냅샷 보조 폴백 (단, reportApiSuccess는 호출하지 않아 실제 단절 감지를 방해하지 않음)
          if (gen === rwisLoadGen && !state.shortTerm13) {
            try {
              const snapRes = await fetch('./api/short-term-12.json?roster=15', { signal: AbortSignal.timeout(5000) });
              if (snapRes.ok) {
                const snap = await snapRes.json();
                if (gen === rwisLoadGen && snap?.ok && Array.isArray(snap.regions)) {
                  state.shortTerm13 = snap;
                  renderAll();
                }
              }
            } catch {}
          }
        })
    ];

    await Promise.allSettled(tasks);
    if (gen !== rwisLoadGen) return;

    // 도로관측이 실패했거나 관측시각(tm1)이 6분 이상 지연된 경우 12초 후 단독 강제 재수신으로 즉시 정합성 회복
    if (!roadObsSucceeded || getRoadObsAgeMs() >= 6 * 60000) {
      roadObsRetryTimer = setTimeout(() => {
        if (!document.hidden) pollRoadObsRealtime({ force: true });
      }, 12000);
    }

    // 15개 지역 단기예보 중 일부 격자가 일시 결측된 경우 10초 후 1회 보완 조회
    if (countCompleteShort13Regions() < 15) {
      short13RetryTimer = setTimeout(async () => {
        if (document.hidden) return;
        try {
          const retryV = await fetchJsonSafe('/api/short-term-12?roster=15&force=1&refreshUltra=1', 28000, 0);
          if (retryV?.ok && countCompleteShort13Regions(retryV) > countCompleteShort13Regions()) {
            state.shortTerm13 = retryV;
            if (countCompleteShort13Regions(retryV) >= 15 && retryV.regions.some(r => r.id === 'gaya')) {
              writePageCache(HOURLY_CACHE_KEY, { scope: rwisCacheScope(), data: retryV });
            }
            if (getRoadObsAgeMs() < 10 * 60000) persistCache();
            renderAll();
          }
        } catch {}
      }, 10000);
    }

    if (hard) {
      state.hardRefreshActive = false;
      if (okCount > 0) {
        state.hardBannerUntil = Date.now() + 4500;
        setTimeout(() => updateStampUI(false), 4600);
      }
      updateStampUI(okCount === 0);
    }

    if (okCount === 0) {
      reportApiFailure('rwis', errors.join(', ') || 'API 연결 실패');
      updateStampUI(true);
    }
  })().finally(() => {
    if (state.loadPromise === run) {
      state.loadPromise = null;
      if (hard) state.hardRefreshActive = false;
      if (btn) btn.classList.remove('loading');
      updateStampUI(false);
    }
  });

  state.loadPromise = run;
  return run;
}

/* ───────────────────── UI 이벤트 바인딩 ───────────────────── */
function setSideTab(tabName) {
  state.sideTab = tabName;
  document.querySelectorAll('.rwis-side-tab').forEach(b => {
    b.setAttribute('aria-selected', b.dataset.sideTab === tabName ? 'true' : 'false');
  });
  $('sidePanelShort6').hidden = tabName !== 'short6';
  $('sidePanelTelemetry').hidden = tabName !== 'telemetry';
  $('sidePanelCctv').hidden = tabName !== 'cctv';
}

$('cctvDirectoryRetry').addEventListener('click', () => loadCameraDirectory(true));

document.querySelectorAll('[data-metric]').forEach(btn => {
  btn.addEventListener('click', () => {
    state.metric = btn.dataset.metric;
    document.querySelectorAll('[data-metric]').forEach(b => b.setAttribute('aria-pressed', b === btn ? 'true' : 'false'));
    const isVisibility = state.metric === 'vir';
    const overlay = $('toggleRoadTempOverlay');
    overlay.querySelector('.rwis-tool-emoji').textContent = isVisibility ? '👁️' : '🌡️';
    $('rwisRoadOverlayLabel').textContent = isVisibility ? '시정 실측' : '노면온도';
    overlay.title = isVisibility ? '지도 위 도로기상관측소 가시거리 실측값 표시' : '지도 위 도로기상관측소 기온·노면온도 표시';
    renderAll();
  });
});

const directions = { both: { label: '양방향', next: 'E' }, E: { label: '대구', next: 'S' }, S: { label: '광주', next: 'both' } };
$('rwisDirectionBtn').addEventListener('click', ({ currentTarget: btn }) => {
  state.dir = directions[state.dir].next;
  const { label, next } = directions[state.dir];
  btn.dataset.direction = state.dir;
  $('rwisDirectionLabel').textContent = label;
  btn.setAttribute('aria-label', `표시 방향 ${label}. 다음 ${directions[next].label}`);
  renderAll();
});

if ($('toggleRoadTempOverlay')) {
  $('toggleRoadTempOverlay').setAttribute('aria-pressed', String(state.showRoadTemps));
}
if ($('toggleShort13Overlay')) {
  $('toggleShort13Overlay').setAttribute('aria-pressed', String(state.showShort13Map));
}

$('toggleRoadTempOverlay')?.addEventListener('click', () => {
  state.showRoadTemps = !state.showRoadTemps;
  $('toggleRoadTempOverlay').setAttribute('aria-pressed', String(state.showRoadTemps));
  saveRwisUiPrefs();
  renderAll();
});

$('toggleShort13Overlay')?.addEventListener('click', () => {
  state.showShort13Map = !state.showShort13Map;
  $('toggleShort13Overlay').setAttribute('aria-pressed', String(state.showShort13Map));
  saveRwisUiPrefs();
  renderAll();
});

function isCompactMapBigViewport() {
  return typeof window !== 'undefined' && window.innerWidth <= 1320;
}

function isCompactBigMapActive() {
  return state.mapMode === 'big' && isCompactMapBigViewport();
}

function resolveInitialBigMapFocusRatio() {
  let targetKm = 131.1;
  if (state.selectedZoneSuffix) {
    const sel = RWIS_MASTER.zones.find(z => z.suffix === state.selectedZoneSuffix);
    if (sel) targetKm = (sel.startKm + sel.endKm) / 2;
  } else if (state.lastEnriched?.zones?.length) {
    let bestLv = 0;
    let bestZone = null;
    for (const z of state.lastEnriched.zones) {
      const lv = getZoneRawLevel(z) ?? 0;
      if (lv > bestLv) {
        bestLv = lv;
        bestZone = z;
      }
    }
    if (bestZone && bestLv >= 1) {
      targetKm = (bestZone.startKm + bestZone.endKm) / 2;
    }
  }
  const G = buildSceneTransform();
  const pt = pointAtKm(targetKm, G.base);
  const q = G.map(pt.x, pt.y);
  return Math.min(0.92, Math.max(0.08, q.x / G.w));
}

function syncMobileBigMapLayout({ centerInitial = false, prevScrollLeft = null, prevScrollTop = null } = {}) {
  const stage = $('rwisMapStage');
  const sizer = $('rwisSvgSizer');
  const svg = $('rwisCorridorSvg');
  const zoomBar = $('rwisMapZoomBar');
  const compactActive = isCompactBigMapActive();

  if (zoomBar) zoomBar.hidden = !compactActive;
  if (!stage || !sizer || !svg) return;

  if (!compactActive) {
    sizer.removeAttribute('style');
    svg.removeAttribute('style');
    stage.scrollLeft = 0;
    stage.scrollTop = 0;
    return;
  }

  const stageW = stage.clientWidth || window.innerWidth || 390;
  const stageH = stage.clientHeight || Math.max(260, (window.innerHeight || 760) - 130);
  const layout = computeMobileBigMapLayout({
    stageW,
    stageH,
    zoom: state.mapZoom,
    rotZoom: state.mapRotZoom,
    rotated: state.mapRotated
  });

  if (!state.mapRotated && state.mapZoom === null) {
    state.mapZoom = layout.activeZoom;
  }

  sizer.style.cssText = `width:${layout.sizerW}px;height:${layout.sizerH}px;margin:${layout.padY}px ${layout.padX}px;position:relative;flex-shrink:0;`;
  if (layout.rotated) {
    svg.style.cssText = `position:absolute;width:${layout.renderW}px;height:${layout.renderH}px;left:50%;top:50%;transform:translate(-50%,-50%) rotate(90deg);display:block;`;
  } else {
    svg.style.cssText = `width:${layout.renderW}px;height:${layout.renderH}px;display:block;`;
  }

  const resetBtn = $('rwisZoomResetBtn');
  if (resetBtn) {
    resetBtn.textContent = layout.activeZoom <= 1.05 ? '맞춤' : `${layout.scalePct}%`;
  }
  const rotBtn = $('rwisRotateMapBtn');
  if (rotBtn) {
    rotBtn.setAttribute('aria-pressed', String(state.mapRotated));
    rotBtn.textContent = state.mapRotated ? '↻ 세로슬라이드' : '↻ 가로한눈에';
  }

  if (centerInitial) {
    if (layout.rotated) {
      stage.scrollLeft = Math.max(0, Math.round((layout.sizerW - stageW) / 2));
      stage.scrollTop = Math.max(0, Math.round((layout.sizerH - stageH) / 2));
    } else {
      const focusRatio = resolveInitialBigMapFocusRatio();
      stage.scrollLeft = Math.max(0, Math.round(layout.renderW * focusRatio - stageW / 2));
      stage.scrollTop = Math.max(0, Math.round((layout.renderH - stageH) / 2));
    }
  } else if (typeof prevScrollLeft === 'number') {
    stage.scrollLeft = prevScrollLeft;
    stage.scrollTop = prevScrollTop || 0;
  }
}

const mapViewButtons = document.querySelectorAll('.rwis-map-views button');

const cycleView = $('rwisCycleView');
function syncCycleView() {
  const current = [...mapViewButtons].findIndex(btn => btn.dataset.mapMode === state.mapMode);
  const next = mapViewButtons[(current + 1) % mapViewButtons.length];
  cycleView.dataset.next = next.dataset.mapMode;
  cycleView.textContent = next.textContent;
  cycleView.title = `현재 ${mapViewButtons[current].textContent} · 다음 ${next.textContent}`;
  cycleView.setAttribute('aria-label', cycleView.title);
}
syncCycleView();
cycleView.addEventListener('click', () => setMapMode(cycleView.dataset.next));
$('rwisCompactSummary').addEventListener('click', () => $('rwisSummaryDetails').showModal());

function setMapMode(mode, { fromPopState = false } = {}) {
  if (state.mapMode === mode) return;
  state.mapMode = mode;
  syncCycleView();
  if (mode === 'big') {
    state.mapZoom = null;
    state.mapRotZoom = 1.0;
    state.mapRotated = false;
  }
  if (mode !== 'default') {
    if (isCompactMapBigViewport() && !state.pushedMapViewHistory) {
      try {
        history.pushState({ rwisMapView: true }, '');
        state.pushedMapViewHistory = true;
      } catch {}
    }
  } else {
    if (!fromPopState && state.pushedMapViewHistory) {
      state.suppressNextPopState = true;
      try { history.back(); } catch { state.suppressNextPopState = false; }
    }
    state.pushedMapViewHistory = false;
  }

  document.body.classList.toggle('rwis-map-big', mode === 'big');
  document.body.classList.toggle('rwis-map-only', mode === 'only');
  mapViewButtons.forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.mapMode === mode));
  });
  refreshMapScene();
  updateMapClock();

  if (isCompactBigMapActive()) {
    requestAnimationFrame(() => syncMobileBigMapLayout({ centerInitial: true }));
  } else {
    syncMobileBigMapLayout();
  }
}

function refreshMapScene() {
  const stage = $('rwisMapStage');
  if (state.lastEnriched && state.mapRenderLayout !== mapSceneLayout(stage).key) {
    renderCorridorMap(state.lastEnriched);
  }
}

function setBigMapZoomAnchored(nextVal) {
  const stage = $('rwisMapStage');
  const sizer = $('rwisSvgSizer');
  if (!stage || !sizer || !isCompactBigMapActive()) return;
  const oldW = Math.max(1, sizer.offsetWidth);
  const oldH = Math.max(1, sizer.offsetHeight);
  const ratioX = (stage.scrollLeft + stage.clientWidth / 2) / oldW;
  const ratioY = (stage.scrollTop + stage.clientHeight / 2) / oldH;

  if (state.mapRotated) {
    state.mapRotZoom = Math.round(Math.min(3.0, Math.max(1.0, nextVal)) * 100) / 100;
  } else {
    state.mapZoom = Math.round(Math.min(4.5, Math.max(1.0, nextVal)) * 100) / 100;
  }
  refreshMapScene();
  syncMobileBigMapLayout({ centerInitial: false });
  stage.scrollLeft = Math.max(0, Math.round(sizer.offsetWidth * ratioX - stage.clientWidth / 2));
  stage.scrollTop = Math.max(0, Math.round(sizer.offsetHeight * ratioY - stage.clientHeight / 2));
}

mapViewButtons.forEach(button => {
  button.addEventListener('click', () => setMapMode(button.dataset.mapMode));
});

$('rwisCloseBigMapBtn')?.addEventListener('click', () => {
  setMapMode('default');
});

$('rwisZoomInBtn')?.addEventListener('click', () => {
  const cur = state.mapRotated ? (state.mapRotZoom || 1.0) : (state.mapZoom || 2.6);
  setBigMapZoomAnchored(cur + 0.5);
});

$('rwisZoomOutBtn')?.addEventListener('click', () => {
  const cur = state.mapRotated ? (state.mapRotZoom || 1.0) : (state.mapZoom || 2.6);
  setBigMapZoomAnchored(cur - 0.5);
});

$('rwisZoomResetBtn')?.addEventListener('click', () => {
  if (state.mapRotated) {
    setBigMapZoomAnchored(state.mapRotZoom > 1.05 ? 1.0 : 1.8);
  } else if ((state.mapZoom || 1.0) > 1.05) {
    setBigMapZoomAnchored(1.0);
  } else {
    state.mapZoom = null;
    syncMobileBigMapLayout({ centerInitial: true });
    refreshMapScene();
  }
});

$('rwisRotateMapBtn')?.addEventListener('click', () => {
  state.mapRotated = !state.mapRotated;
  state.mapRotZoom = 1.0;
  refreshMapScene();
  syncMobileBigMapLayout({ centerInitial: true });
});

// 모바일 두 손가락 핀치줌 지원 (1손가락은 브라우저 네이티브 관성 스크롤 유지)
let pinchStartDist = 0;
let pinchStartZoom = 1;
$('rwisMapStage')?.addEventListener('touchstart', e => {
  if (!isCompactBigMapActive() || e.touches.length !== 2) return;
  const dx = e.touches[0].clientX - e.touches[1].clientX;
  const dy = e.touches[0].clientY - e.touches[1].clientY;
  pinchStartDist = Math.hypot(dx, dy);
  pinchStartZoom = state.mapRotated ? (state.mapRotZoom || 1.0) : (state.mapZoom || 2.6);
}, { passive: true });

$('rwisMapStage')?.addEventListener('touchmove', e => {
  if (!isCompactBigMapActive() || e.touches.length !== 2 || pinchStartDist <= 0) return;
  e.preventDefault();
  const dx = e.touches[0].clientX - e.touches[1].clientX;
  const dy = e.touches[0].clientY - e.touches[1].clientY;
  const dist = Math.hypot(dx, dy);
  if (dist > 8) {
    setBigMapZoomAnchored(pinchStartZoom * (dist / pinchStartDist));
  }
}, { passive: false });

$('rwisMapStage')?.addEventListener('touchend', e => {
  if (e.touches.length < 2) pinchStartDist = 0;
}, { passive: true });

window.addEventListener('resize', () => {
  if (state.mapMode === 'big') {
    if (window.innerWidth > window.innerHeight && state.mapRotated) {
      // 실제 기기를 가로로 돌린 경우 수동 90° 회전을 해제하고 자연 가로 뷰포트로 맞춤
      state.mapRotated = false;
      state.mapZoom = null;
    }
    syncMobileBigMapLayout({ centerInitial: false, prevScrollLeft: $('rwisMapStage')?.scrollLeft, prevScrollTop: $('rwisMapStage')?.scrollTop });
  }
});

window.addEventListener('popstate', () => {
  if (state.suppressNextPopState) {
    state.suppressNextPopState = false;
    return;
  }
  setMapMode('default', { fromPopState: true });
});

document.querySelectorAll('.rwis-side-tab').forEach(btn => {
  btn.addEventListener('click', () => setSideTab(btn.dataset.sideTab));
});

$('toggleAllStationsBtn')?.addEventListener('click', () => {
  state.showAllStations = !state.showAllStations;
  $('toggleAllStationsBtn').setAttribute('aria-pressed', String(state.showAllStations));
  renderAll();
});

$('cctvSearchInput')?.addEventListener('input', e => {
  state.cctvQuery = e.target.value;
  renderCctvList();
});

document.querySelectorAll('[data-cctv-fac]').forEach(btn => {
  btn.addEventListener('click', () => {
    state.cctvFac = btn.dataset.cctvFac;
    document.querySelectorAll('[data-cctv-fac]').forEach(b => b.setAttribute('aria-pressed', b === btn ? 'true' : 'false'));
    renderCctvList();
  });
});

$('clearZoneFilterBtn')?.addEventListener('click', () => {
  selectZone(null);
  renderAll();
});

$('rwisReloadBtn')?.addEventListener('click', () => {
  const { isHardForce } = registerManualRefreshClick('rwis');
  clearPageCache(RWIS_CACHE_KEY);
  if (isHardForce) {
    clearPageCache(HOURLY_CACHE_KEY);
    if ($('rwisCctvModal') && !$('rwisCctvModal').hidden) {
      refreshActiveModalCctv();
    }
  }
  loadAllData({ force: true, hard: isHardForce, silent: false });
});

$('rwisPngBtn')?.addEventListener('click', exportMapPng);

const tvMenu = $('rwisTvMenuBtn');
const tvHeader = $('rwisToolbar');
let resizeSceneFrame = 0;
new ResizeObserver(() => {
  cancelAnimationFrame(resizeSceneFrame);
  resizeSceneFrame = requestAnimationFrame(refreshMapScene);
}).observe($('rwisMapStage'));

function setTvMenuOpen(open) {
  document.body.classList.toggle('rwis-tv-menu-open', open);
  tvMenu.setAttribute('aria-expanded', String(open));
  tvMenu.textContent = open ? '메뉴 닫기' : 'TV 메뉴';
}

tvMenu.addEventListener('click', () => {
  const open = tvMenu.getAttribute('aria-expanded') !== 'true';
  setTvMenuOpen(open);
  if (open) $('rwisTvBtn').focus({ preventScroll: true });
});
$('rwisTvBtn').addEventListener('click', () => {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
});
document.addEventListener('fullscreenchange', () => {
  const active = document.fullscreenElement === document.documentElement;
  const focused = document.activeElement;
  document.body.classList.toggle('rwis-tv-fullscreen', active);
  tvMenu.hidden = !active;
  setTvMenuOpen(false);
  $('rwisTvLabel').textContent = active ? '전체화면 종료' : 'TV 전체화면';
  if (active && tvHeader.contains(focused)) tvMenu.focus({ preventScroll: true });
  if (!active && focused === tvMenu) $('rwisTvBtn').focus({ preventScroll: true });
});

$('rwisModalClose')?.addEventListener('click', closeCctvModal);
$('rwisCctvModal')?.addEventListener('click', e => {
  if (e.target === $('rwisCctvModal')) closeCctvModal();
});
$('rwisModalRetry')?.addEventListener('click', () => {
  refreshActiveModalCctv();
});
document.addEventListener('keydown', e => {
  if ($('rwisCctvModal').hidden) {
    if (e.key === 'Escape' && !document.querySelector('dialog[open]')) setMapMode('default');
    return;
  }
  if (e.key === 'Escape') closeCctvModal();
  else if (e.key === 'ArrowLeft') $('rwisModalPrev').click();
  else if (e.key === 'ArrowRight') $('rwisModalNext').click();
});

/* ───────────────────── 초기화 ───────────────────── */
mountNetHealthMonitor({
  onRetry: () => loadAllData({ force: true, silent: false })
});

function focusZoneFromIceAlert(item) {
  const rawId = String(item?.id || '');
  let suffix = /^(?:frg-|warn-)?zone:/.test(rawId) ? rawId.split(':')[1] : '';
  if (!suffix && Array.isArray(item?.stnIds) && item.stnIds.length) {
    const matched = Object.entries(ZONE_INTEGRATION_MAP).find(([, cfg]) =>
      (cfg.stnIds || []).some(sid => item.stnIds.includes(String(sid)))
    );
    if (matched) suffix = matched[0];
  }
  if (suffix) {
    selectZone(suffix);
    renderAll();
  }
  const mapStage = $('rwisMapStage');
  if (mapStage) {
    mapStage.scrollIntoView({
      behavior: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      block: 'center'
    });
  }
  if (suffix) {
    const escaped = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(suffix) : suffix;
    const card = document.querySelector(`.rwis-zone-card[data-zone="${escaped}"]`);
    card?.focus?.({ preventScroll: true });
  }
}

iceAlertModal = mountIceAlertModal({
  soundEnabled: loadRwisSoundEnabled,
  soundRepeat: loadRwisSoundRepeat,
  onAcknowledge: () => renderAll(),
  onSelectItem: focusZoneFromIceAlert,
  onShow: () => $('bulletinDetails').close(),
  getSectorWarnings: () => bulletinDetailsData?.entries || []
});
startSharedAlertFeed(({ report, mode, delayed }) => {
  sharedReport = report;
  sharedDelayed = delayed;
  branchAlertMode = mode;
  renderSharedAlerts($('sharedAlertPanel'), report, delayed, { showWarningTime: false });
  renderAll();
});
if (typeof window !== 'undefined') {
  window.__biondaIceAlertModal = iceAlertModal;
}

applyRwisDarkMode(loadRwisDarkMode(), { persist: false, rerender: false });
$('rwisThemeBtn')?.addEventListener('click', () => {
  applyRwisDarkMode(!document.body.classList.contains('dark-mode'), { persist: true, rerender: true });
});

tvGuard = mountTvGuard({
  onStateChange: updateBurnInBtnUI
});
$('rwisBurnInBtn')?.addEventListener('click', () => {
  tvGuard?.toggle();
});

mountIceHud($('rwisIceHud'));
watchGayaGrids(apiUrl, rows => {
  gayaReadings = rows;
  document.querySelector('.short13-hit[data-region="gaya"]')?.dispatchEvent(new Event('observationupdate'));
  if (state.shortTerm13) renderShort6Tab(getEnriched());
});
watchAwsObservations(rows => {
  state.awsByRegion = rows;
  document.querySelectorAll('.short13-hit').forEach(el => el.dispatchEvent(new Event('observationupdate')));
  if (state.shortTerm13) renderSidePanel(getEnriched());
});
$('short6Matrix')?.addEventListener('scroll', event => {
  const el = event.currentTarget;
  el.classList.toggle('is-scrolled-x', el.scrollLeft > 2);
}, { passive: true });
const policy = hydrateFromCache();
if (!state.rwisStatus && !state.roadStations.length) {
  renderAll();
}
if (policy.shouldFetchNow) {
  loadAllData({ force: false, silent: state.fromCache });
} else {
  if (policy.backgroundDwellDelayMs != null) {
    state.dwellTimer = setTimeout(() => {
      if (!document.hidden) loadAllData({ force: false, silent: true });
    }, policy.backgroundDwellDelayMs);
  }
}

// 타 탭(도로기상 상황판 index.html / 단기예보 hourly.html)에서 설정 테마 또는 최신 분(tm1) 도로관측 수신 시 실시간 동기화
window.addEventListener('storage', e => {
  if (e.key === SETTINGS_KEY) {
    if (!loadRwisSoundEnabled() || loadRwisSoundRepeat(e.oldValue) !== loadRwisSoundRepeat()) stopAlertChime();
    applyRwisDarkMode(loadRwisDarkMode(), { persist: false, rerender: true });
    return;
  }
  if (e.key === SHARED_ROAD_OBS_KEY) {
    const shared = readSharedRoadObs({ line: '14' });
    const curTm = state.roadObsTm || extractRoadObsTm(state.roadStations);
    if (shared?.stations?.length && (!state.roadStations.length || (shared.tm1 && shared.tm1 > curTm))) {
      state.roadStations = shared.stations;
      state.roadObsTm = shared.tm1 || curTm;
      persistCache();
      renderAll();
    }
  } else if (e.key === HOURLY_CACHE_KEY && countCompleteShort13Regions() < 15) {
    const hourlyHit = readPageCache(HOURLY_CACHE_KEY, { expectedScope: rwisCacheScope() });
    if (hourlyHit?.entry?.data?.regions && countCompleteShort13Regions(hourlyHit.entry.data) > countCompleteShort13Regions()) {
      state.shortTerm13 = hourlyHit.entry.data;
      renderAll();
    }
  }
});

// KMA 1분 단위 도로기상관측(노면온도·기온) 실시간 하트비트 (2분 주기 — rwis.kma.go.kr 및 도로기상 상황판과 상시 정합성 유지)
setInterval(() => {
  if (!document.hidden && !state.loadPromise) {
    pollRoadObsRealtime({ force: false });
  }
}, 2 * 60000);

// 50인치 TV 24시간 무인 표출용 정각 5분 슬롯(:01, :06, :11...) 동기화 갱신 + 미세 지터(0~3.5초, 다수 접속 시 Edge 캐시 선적중 유도)
function scheduleAlignedFiveMinRefresh() {
  const now = Date.now();
  const fiveMin = 5 * 60 * 1000;
  // 매 5분 슬롯 직후 +65초(:01:05, :06:05...) 기준 + 0~3.5초 분산으로 순간 동시 폭주 완화
  const targetOffset = 65 * 1000;
  const microJitter = Math.floor(Math.random() * 3500);
  const nextMs = Math.floor((now - targetOffset) / fiveMin + 1) * fiveMin + targetOffset + microJitter;
  const waitMs = Math.max(15000, nextMs - now);
  setTimeout(() => {
    if (!document.hidden) loadAllData({ force: false, silent: true });
    scheduleAlignedFiveMinRefresh();
  }, waitMs);
}
scheduleAlignedFiveMinRefresh();
startOfficialWarningNotices($('officialWarningNotices'), {
  deviceAlerts: () => canReceiveRwisAlert(defaultAlertScope.id, 'warning'),
  onHealth: (health, unavailable) => {
    const wasDelayed = warningHealthSummary(bulletinHealth, bulletinHealthUnavailable).delayed;
    // Keep the last confirmed timestamp visible during a failed read, with the delay flag intact.
    bulletinHealth = Number.isFinite(health?.lastCompleteAt) ? health :
      { ...health, lastCompleteAt: bulletinHealth?.lastCompleteAt ?? sharedReport?.sources?.warnings?.lastCompleteAt };
    bulletinHealthUnavailable = unavailable;
    const enriched = getEnriched();
    if (wasDelayed !== warningHealthSummary(bulletinHealth, unavailable).delayed) renderCorridorMap(enriched);
    renderBulletin(enriched);
  },
  onNotice: events => {
    iceAlertModal?.showWarningNotices(events, {
      warningsPayload: sharedReport ? sharedWarnings(sharedReport, sharedDelayed) : state.warningsPayload
    });
    if (tvGuard) tvGuard.setAlertActive(true);
    fetchJsonSafe(`/api/warnings?places=${encodeURIComponent(buildFiveCountyWarningsQuery())}&force=1`, 12000, 0)
      .then(w => {
        if (w?.ok) {
          state.warningsPayload = w;
          state.warningHistory = updateWarningHistory(state.warningHistory, w, Date.now());
          persistCache();
          renderAll();
        }
      })
      .catch(() => {});
  }
});

setInterval(() => {
  if (!document.hidden && (!state.lastSyncedAt || Date.now() - state.lastSyncedAt >= OVERVIEW_REFRESH_MS + 30000 || getRoadObsAgeMs() >= 5 * 60000)) {
    loadAllData({ force: false, silent: true });
  }
}, OVERVIEW_REFRESH_MS);

document.addEventListener('visibilitychange', () => {
  updateMapClock();
  if (!document.hidden) {
    const now = Date.now();
    // 백그라운드에 있는 동안 타 탭에서 갱신된 도로관측이 있으면 즉시 반영
    if (seedSharedCrossTabCaches(rwisCacheScope())) {
      renderAll();
    }
    const fullStale = !state.lastSyncedAt || (now - state.lastSyncedAt >= DEFAULT_FRESH_MS) || (state.lastSyncHourKey !== currentKstHourKey(now));
    const roadStale = getRoadObsAgeMs(now) >= 3 * 60000;
    if (fullStale) {
      loadAllData({ force: false, silent: state.lastSyncedAt > 0 });
    } else if (roadStale) {
      pollRoadObsRealtime({ force: true });
    }
  }
});

$('short6View').addEventListener('change', event => {
  $('short6Matrix').dataset.view = event.currentTarget.value;
});
openSectionDeepLink();

const compactLayout = matchMedia('(max-width: 1320px)');
const mobileLayout = matchMedia('(max-width: 1024px)');
const mapPanel = $('rwisMapPanel');
const placeDashboardPanels = () => {
  const mapAnchor = $(mobileLayout.matches ? 'rwisVisibilityNotice' : 'rwisZonesGrid');
  if (mapPanel.nextElementSibling !== mapAnchor) {
    const focused = document.activeElement;
    mapAnchor.before(mapPanel);
    if (mapPanel.contains(focused)) focused.focus({ preventScroll: true });
  }
  const box = document.querySelector('.rwis-bulletin-box');
  const anchor = document.querySelector(compactLayout.matches ? '.rwis-grid' : '.rwis-side-col > .rwis-panel');
  if (box && anchor && box.nextElementSibling !== anchor) anchor.before(box);
};
compactLayout.addEventListener('change', placeDashboardPanels);
mobileLayout.addEventListener('change', placeDashboardPanels);
placeDashboardPanels();
