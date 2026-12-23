/**
 * 비온다? × 날씨봇 — Cloudflare Workers 무료 티어(24시간 무슬립·일 10만 요청) API 프록시
 * - 비밀 인증키(KMA_SERVICE_KEY 등)는 Cloudflare Workers Secrets(환경변수)에만 보관합니다.
 * - GitHub Pages(poeticecho.github.io) 프론트엔드에서 CORS로 직접 호출해 5분 실시간 갱신을 수행합니다.
 */
import {
  DATA_GO_KR_BASE,
  APIHUB_FCST_BASE,
  SHORT_TERM_12_REGIONS,
  fetchAwsRegions,
  summarizeAwsHealth,
  SHORT_TERM_HARD_COOLDOWN_SEC,
  SHORT_TERM_HARD_META_URL,
  getServiceKey,
  getRadarKey,
  getRoadKey,
  getRoadLineCode,
  kst,
  datePart,
  timePart,
  isoKst,
  deEncodedKey,
  errMessage,
  baseUltra,
  baseShort,
  baseObservation,
  latlonToGrid,
  buildForecastResult,
  parseKmaForecastJson,
  parseRoadStations,
  matchRoadStation,
  parseNcstValues,
  mergeObservationResult,
  readWrnNowSnapshot,
  parseWarningNotices,
  sortWarnings,
  extractCapLinksFromRss,
  populateCapPolygons,
  warningMatchesPlace,
  detectRadarImageType,
  utcFiveMinSlot,
  extractZipTextEntries,
  parseZipEntryTimestamp,
  parseRoadRiskCsv,
  buildRoadRiskPayload,
  matchStationRiskForCoord,
  alignShortTermSnapshotToNow,
  withForecastFreshness,
  getForecastFreshness,
  isOlderForecastEdition,
  canPromoteForecastSnapshot,
  collectShortTerm12,
  collectWeatherNuriShortTerm12,
  evaluateHardRefreshCooldown,
  attachHardRefreshMeta,
  computeLatestVsrt10MinTmfc,
  parseVsrtGridValuesAtPoints,
  applyVsrt10MinOverlay,
  reconcileShortTerm12WithVsrt10Min,
  parseOverviewPlacesParam,
  canonicalOverviewPlacesKey,
  buildRoadTrendSlots,
  assembleRoadTrendPayload,
  CORRIDOR_WATCHED_PLACES,
  buildRoadHistoryWindowSlots,
  readRoadHistorySlots,
  assembleRoadHistoryChunk
} from '../lib/bionda-core.js';
import {
  CCTV_CACHE_TTL_SECONDS,
  CCTV_STALE_MAX_SECONDS,
  buildCctvPayload,
  isCctvConfigured
} from '../lib/cctv-its.js';
import { fetchFsmCollectionSlot, fetchVirCollectionSlot, handleRwisFetch } from './rwis-worker.js';
import { AlertCollection, WEATHER_ALERT_COLLECTION_NAME } from './weather-alert-collection.js';
import { CARTO_TILE_PATH, serveCartoTile } from '../lib/carto-tiles.mjs';
import { RoadPushStore } from './road-push-store.js';
import { separateWarningProbe, summarizeAlertCollector, summarizeRwisHealth, summarizeRoadObservations, summarizeRoadFetchFailure, mergeRoadReadings, summarizeServiceHealth } from '../public/rwis-scope.js';
import { AWS_REFRESH_NAME, AwsRefresh, freshAwsSnapshot } from './aws-refresh.js';

export { AwsRefresh };

/**
 * /rwis 프리픽스 — 광주대구선 RWIS·CCTV 대시보드 API (cloudflare/rwis-worker.js)
 *   /rwis              → rwis-worker 의 /
 *   /rwis/api/status   → rwis-worker 의 /api/status  (기존 bionda /api/* 와 충돌 없음)
 *
 * /api/rwis 도 같은 대상으로 위임합니다. (회사 PC 방화벽이 *.workers.dev 를 막는 환경에서
 * 이미 Service Binding 으로 연결된 Pages 게이트웨이 bionda.pages.dev/api/* 를 통과시키기 위함)
 *   /api/rwis              → /api/rwis
 *   /api/rwis/info         → /
 *   /api/rwis/api/status   → /api/status
 *   /api/rwis/api/cctv     → /api/cctv   (Pages functions 의 `/api/cctv` 정확 일치에도 걸리지 않음)
 */
const RWIS_PREFIXES = ['/api/rwis', '/rwis'];

function matchRwisPrefix(pathname) {
  return RWIS_PREFIXES.find(p => pathname === p || pathname.startsWith(`${p}/`)) || null;
}

function rewriteRwisRequest(request, url, prefix) {
  const suffix = url.pathname.slice(prefix.length);
  const stripped = prefix === '/api/rwis' && /^\/*$/.test(suffix) ? '/api/rwis'
    : suffix === '/info' ? '/' : suffix || '/';
  const target = new URL(url.toString());
  target.pathname = stripped.startsWith('/') ? stripped : `/${stripped}`;
  return new Request(target.toString(), request);
}

const SHARED_CACHE = new Map();
const INFLIGHT = new Map();
const REQUESTS = new Map();
const WORKER_HOURLY_LAST_GOOD_URL = 'https://bionda-edge-cache.internal/__worker_hourly_v3/last-good/r15';
const AWS_LAST_GOOD_PATH = '/__worker_aws/last-good/r15';
let workerHourlyRevalidateUntil = 0;

function shortTerm12FreshCacheKey(nowMs = Date.now()) {
  const sBase = baseShort(nowMs);
  const uBase = baseUltra(nowMs);
  const curHour = timePart(kst(nowMs)).slice(0, 2);
  const vSlot = computeLatestVsrt10MinTmfc(nowMs).tmfc;
  return `short12|${datePart(sBase)}|${timePart(sBase)}|${timePart(uBase)}|v${vSlot}|h${curHour}`;
}

function getCached(key) {
  const item = SHARED_CACHE.get(key);
  return item && item.expires > Date.now() ? item.value : null;
}

function setCached(key, value, ms) {
  if (SHARED_CACHE.size > 400) {
    for (const [k, v] of SHARED_CACHE) if (v.expires <= Date.now()) SHARED_CACHE.delete(k);
    if (SHARED_CACHE.size > 400) SHARED_CACHE.delete(SHARED_CACHE.keys().next().value);
  }
  SHARED_CACHE.set(key, { value, expires: Date.now() + ms });
}

/**
 * Cloudflare Workers(workerd, compatibility_date >= 2025)에서는 종료된 요청(Ended Request)이 만든
 * Promise를 다른 요청에서 await 하면 "This promise was created by a request that has since ended,
 * so it can never settle" 예외와 함께 해당 isolate가 영구 502 교착에 빠집니다.
 * 따라서 요청 간 캐싱은 순수 결과값(SHARED_CACHE) 및 Edge Cache(caches.default)만 사용하고,
 * 미결 Promise 인스턴스는 절대 요청 간에 공유하지 않습니다.
 */
function withInFlight(_key, loader) {
  return Promise.resolve().then(loader);
}

function allow(ip) {
  const now = Date.now();
  const hit = REQUESTS.get(ip) || { t: now, n: 0 };
  if (now - hit.t > 60000) { hit.n = 0; hit.t = now; }
  hit.n++;
  REQUESTS.set(ip, hit);
  if (REQUESTS.size > 5000) REQUESTS.clear();
  return hit.n <= 240;
}

export function buildCorsHeaders(request, env = {}) {
  const headers = new Headers();
  const allowList = String(env.CORS_ORIGINS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const reqOrigin = request.headers.get('Origin');
  if (!allowList.length) {
    headers.set('Access-Control-Allow-Origin', '*');
  } else if (reqOrigin && allowList.includes(reqOrigin)) {
    headers.set('Access-Control-Allow-Origin', reqOrigin);
    headers.set('Vary', 'Origin');
  }
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Content-Type, If-None-Match');
  headers.set('Access-Control-Max-Age', '600');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer-when-downgrade');
  return headers;
}

function jsonResponse(request, env, status, payload, extraHeaders = {}) {
  const headers = buildCorsHeaders(request, env);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
  return new Response(request.method === 'HEAD' ? null : JSON.stringify(payload), { status, headers });
}

function edgeCacheRequest(urlObj, stripT = false) {
  const u = new URL('https://bionda-edge-cache.internal' + urlObj.pathname + urlObj.search);
  if (u.pathname === '/api/road-obs-history') u.pathname += '-coverage-v2';
  if (stripT) u.searchParams.delete('t');
  if (u.pathname === '/api/short-term-12' && (!u.search || u.searchParams.get('roster') === '13')) {
    // The default route and roster=15 serve the same set of regions.
    u.searchParams.set('roster', '15');
  }
  if ((urlObj.pathname === '/api/overview-bundle' || urlObj.pathname === '/api/warnings') && u.searchParams.has('places')) {
    const rawPlaces = u.searchParams.get('places') || '';
    const canon = canonicalOverviewPlacesKey(parseOverviewPlacesParam(rawPlaces));
    if (canon) u.searchParams.set('places', canon);
  }
  return new Request(u.toString(), { method: 'GET' });
}

async function matchEdgeCache(request, env, cacheKeyReq) {
  try {
    const cache = globalThis.caches?.default;
    if (!cache) return null;
    const hit = await cache.match(cacheKeyReq);
    if (!hit) return null;
    const headers = new Headers(hit.headers);
    const cors = buildCorsHeaders(request, env);
    cors.forEach((v, k) => headers.set(k, v));
    return new Response(request.method === 'HEAD' ? null : hit.body, { status: hit.status, headers });
  } catch {
    return null;
  }
}

function putEdgeCache(ctx, cacheKeyReq, response) {
  try {
    const cache = globalThis.caches?.default;
    if (!cache || response.status !== 200) return;
    const promise = cache.put(cacheKeyReq, response.clone());
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(promise.catch(() => {}));
    }
  } catch {}
}

async function fetchWithTimeout(url, options = {}, ms = 10000) {
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
  return fetch(url, signal ? { ...options, signal } : options);
}

async function fetchKmaFromBase(baseUrl, resource, grid, base, rawKey, timeout = 7500) {
  const u = new URL(baseUrl + resource);
  const cleanKey = deEncodedKey(rawKey);
  u.searchParams.set('serviceKey', cleanKey);
  if (baseUrl.includes('apihub.kma.go.kr')) {
    u.searchParams.set('authKey', cleanKey);
  }
  u.searchParams.set('numOfRows', resource === 'getVilageFcst' ? '1000' : '800');
  u.searchParams.set('pageNo', '1');
  u.searchParams.set('dataType', 'JSON');
  u.searchParams.set('base_date', datePart(base));
  u.searchParams.set('base_time', timePart(base));
  u.searchParams.set('nx', String(grid.nx));
  u.searchParams.set('ny', String(grid.ny));
  const r = await fetchWithTimeout(u.toString(), { headers: { Accept: 'application/json' } }, timeout);
  if (!r.ok) {
    const err = new Error(`기상청 응답 오류 HTTP ${r.status}`);
    err.status = r.status;
    throw err;
  }
  return parseKmaForecastJson(await r.text());
}

async function fetchKma(env, resource, grid, base, timeout = 5000, bypassCache = false) {
  const apiKey = getServiceKey(env);
  if (!apiKey) throw new Error('KMA_SERVICE_KEY 미설정');
  const cacheKey = `kma|${resource}|${grid.nx}|${grid.ny}|${datePart(base)}|${timePart(base)}`;
  const staleKey = `kma-stale|${resource}|${grid.nx}|${grid.ny}`;
  const hit = !bypassCache ? getCached(cacheKey) : null;
  if (hit) return hit;

  return withInFlight(bypassCache ? `${cacheKey}|bypass` : cacheKey, async () => {
    const isApiHubKey = /^[A-Za-z0-9_-]{20,26}$/.test(apiKey.trim()) && !apiKey.includes('dummy');
    const skipDataGoKr = isApiHubKey && Boolean(getCached('skip-host|data.go.kr'));
    const bases = isApiHubKey
      ? (skipDataGoKr ? [APIHUB_FCST_BASE] : [APIHUB_FCST_BASE, DATA_GO_KR_BASE])
      : [DATA_GO_KR_BASE, APIHUB_FCST_BASE];

    let lastErr;
    for (let i = 0; i < bases.length; i++) {
      const baseUrl = bases[i];
      if (isApiHubKey && baseUrl.includes('data.go.kr') && getCached('skip-host|data.go.kr')) {
        continue;
      }
      const attemptTimeout = i > 0 ? Math.min(timeout, 3500) : timeout;
      try {
        const items = await fetchKmaFromBase(baseUrl, resource, grid, base, apiKey, attemptTimeout);
        const ttlMs = resource === 'getVilageFcst' ? 45 * 60000 : 5 * 60000;
        const staleTtlMs = resource === 'getVilageFcst' ? 6 * 3600000 : 90 * 60000;
        setCached(cacheKey, items, ttlMs);
        // 단조 증가(Monotonic) Stale 보호: 과거 발표회차 폴백 조회가 이미 보관된 최신 발표회차를 덮어쓰지 못하도록 차단
        const nextIso = isoKst(base);
        const prevStale = getCached(staleKey);
        if (!prevStale?.base || Date.parse(nextIso) >= Date.parse(prevStale.base)) {
          setCached(staleKey, { items, base: nextIso }, staleTtlMs);
        }
        return items;
      } catch (e) {
        lastErr = e;
        const hostTag = baseUrl.includes('apihub') ? 'apihub' : 'data.go.kr';
        if (isApiHubKey && hostTag === 'data.go.kr' && (e?.status === 401 || e?.status === 403 || /HTTP 40[13]/.test(errMessage(e)))) {
          setCached('skip-host|data.go.kr', true, 60 * 60000);
        }
        console.warn('[fetchKma]', resource, hostTag, grid.nx, grid.ny, errMessage(e));
      }
    }
    throw lastErr;
  });
}

async function fetchWithFallback(env, resource, grid, base, prevMinutes, bypassCache = false) {
  try {
    return { items: await fetchKma(env, resource, grid, base, 5000, bypassCache), base: isoKst(base) };
  } catch (error) {
    const previous = new Date(base.getTime() - prevMinutes * 60000);
    // 이미 직전 정상 수신본(stale)의 발표시각이 previous보다 최신(예: 17:00 보유 중 일시 타임아웃 시 14:00 역행 방지)이면 stale 우선 반환!
    const staleFirst = getCached(`kma-stale|${resource}|${grid.nx}|${grid.ny}`);
    if (staleFirst?.items?.length && staleFirst.base && Date.parse(staleFirst.base) > Date.parse(isoKst(previous))) {
      return {
        items: staleFirst.items,
        base: staleFirst.base,
        notice: '기상청 일시 지연으로 직전 수신 최신회차 유지',
        stale: true
      };
    }
    try {
      return {
        items: await fetchKma(env, resource, grid, previous, 5000, bypassCache),
        base: isoKst(previous),
        notice: '최신 발표분을 가져오지 못해 직전 발표분 사용'
      };
    } catch {
      const stale = getCached(`kma-stale|${resource}|${grid.nx}|${grid.ny}`);
      if (stale?.items?.length) {
        return {
          items: stale.items,
          base: stale.base,
          notice: '기상청 일시 지연으로 직전 수신 자료 사용',
          stale: true
        };
      }
      throw error;
    }
  }
}

async function forecast(env, lat, lon, bypassCache = false) {
  const grid = latlonToGrid(lat, lon);
  if (grid.nx < 1 || grid.nx > 149 || grid.ny < 1 || grid.ny > 253) {
    throw new Error('기상청 예보격자 범위를 벗어난 좌표입니다.');
  }
  const now = Date.now();
  const requests = await Promise.allSettled([
    fetchWithFallback(env, 'getUltraSrtFcst', grid, baseUltra(now), 60, bypassCache),
    fetchWithFallback(env, 'getVilageFcst', grid, baseShort(now), 180, bypassCache),
    fetchWithFallback(env, 'getUltraSrtNcst', grid, baseObservation(now), 60, bypassCache)
  ]);
  return buildForecastResult(grid, now, requests);
}

async function fetchShortTerm12(env, optionsOrForce = false, ctx = null) {
  const apiKey = getServiceKey(env);
  if (!apiKey) throw new Error('KMA_SERVICE_KEY 미설정');
  const opts = typeof optionsOrForce === 'object' && optionsOrForce !== null
    ? optionsOrForce
    : { force: Boolean(optionsOrForce) };
  const force = Boolean(opts.force);
  const refreshShort = opts.refreshShort !== undefined ? Boolean(opts.refreshShort) : force;
  const refreshUltra = opts.refreshUltra !== undefined ? Boolean(opts.refreshUltra) : force;
  const bypassTop = force || refreshShort || refreshUltra;

  const now = Date.now();
  const sBase = baseShort(now);
  const uBase = baseUltra(now);
  const curHour = timePart(kst(now)).slice(0, 2);
  const cacheKey = shortTerm12FreshCacheKey(now);
  const hit = !bypassTop ? getCached(cacheKey) : null;
  if (hit && (!opts.revalidate || (getForecastFreshness(hit, now).status === 'fresh'
      && !hit.sources?.servedFromLastGood))) return hit;

  return withInFlight(bypassTop ? `${cacheKey}|force` : cacheKey, async () => {
    let resolvedUBase = null;
    let probePromise = null;
    const fetchUltraSmart = async (grid) => {
      if (!resolvedUBase) {
        if (!probePromise) {
          probePromise = fetchWithFallback(env, 'getUltraSrtFcst', grid, uBase, 60, refreshUltra)
            .then(res => {
              resolvedUBase = res.base === isoKst(uBase) ? uBase : new Date(uBase.getTime() - 60 * 60000);
              return { firstKey: `${grid.nx},${grid.ny}`, res };
            })
            .catch(err => {
              probePromise = null;
              throw err;
            });
        }
        const probed = await probePromise;
        if (probed.firstKey === `${grid.nx},${grid.ny}`) return probed.res;
      }
      const activeBase = resolvedUBase || uBase;
      return { items: await fetchKma(env, 'getUltraSrtFcst', grid, activeBase, 6000, refreshUltra), base: isoKst(activeBase) };
    };

    const nuriPayload = await collectWeatherNuriShortTerm12({ now });
    let payload = nuriPayload || await collectShortTerm12({
      now,
      fetchShort: (grid) => fetchWithFallback(env, 'getVilageFcst', grid, sBase, 180, refreshShort),
      fetchUltra: fetchUltraSmart
    });
    if (!nuriPayload) {
      payload.sources = { ...payload.sources, provider: 'kma-api' };
    }
    const verifiedKey = `short12-last-verified|h${curHour}`;
    const lastVerified = getCached('short12-global-last-good') || getCached(verifiedKey);

    const completeRegions = (payload.regions || []).filter(r => Array.isArray(r.hours) && r.hours.length > 0).length;
    // 기상청 날씨누리(short-term.do)와 동일한 10분 간격 초단기예보(nph-dfs_vsrt_grd)로 +1h~+6h 정합화
    // - typ02(:30 1회/시간) 대비 최신 10분 슬롯(:40/:50/:00/:10/:20)이 발표된 경우 일반/강제 조회 모두 자동 반영
    if (!nuriPayload && completeRegions >= 15) {
      try {
        const overlaid = await tryFetchVsrt10MinOverlay(env, payload, now, {
          forceOverlay: Boolean(opts.hard),
          ctx
        });
        if (overlaid?.payload) {
          payload = overlaid.payload;
        }
      } catch {}
    }

    if (lastVerified && isOlderForecastEdition(payload, lastVerified)) {
      payload = alignShortTermSnapshotToNow(lastVerified, now) || payload;
    }
    payload = withForecastFreshness(payload, now);
    const isMixed = Boolean(payload.sources?.mixedGeneration);
    if (canPromoteForecastSnapshot(payload, lastVerified)) {
      setCached(verifiedKey, payload, 3 * 3600000);
      setCached('short12-global-last-good', payload, 12 * 3600000);
    }
    const pendingShort = !payload.sources?.shortBase || Date.parse(payload.sources.shortBase) < Date.parse(isoKst(sBase));
    const pendingUltra = !nuriPayload && (!resolvedUBase || resolvedUBase.getTime() < uBase.getTime());
    const ttlMs = (completeRegions < 15 || isMixed) ? 20000 : ((pendingShort || pendingUltra || payload.sources?.freshness?.stale) ? 45000 : 5 * 60000);
    setCached(cacheKey, payload, ttlMs);
    return payload;
  });
}

async function readWorkerHardMeta() {
  const mem = getCached('short12-hard-meta');
  if (mem?.lastHardSuccessAt && mem?.payload?.ok) return mem;
  try {
    const edgeCache = globalThis.caches?.default;
    if (!edgeCache) return null;
    const hit = await edgeCache.match(new Request(SHORT_TERM_HARD_META_URL));
    if (!hit) return null;
    const parsed = await hit.json();
    if (parsed?.lastHardSuccessAt && parsed?.payload?.ok) {
      setCached('short12-hard-meta', parsed, 12 * 3600000);
      return parsed;
    }
  } catch {}
  return null;
}

function storeWorkerHardMeta(ctx, meta) {
  if (!meta?.lastHardSuccessAt || !meta?.payload?.ok) return;
  setCached('short12-hard-meta', meta, 12 * 3600000);
  putEdgeCache(ctx, new Request(SHORT_TERM_HARD_META_URL), new Response(JSON.stringify(meta), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=43200, s-maxage=43200'
    }
  }));
}

/**
 * 기상청 API허브 10분 간격 초단기 격자(nph-dfs_vsrt_grd) +1h~+6h 정합화 (일반 조회·강제 갱신 공용)
 * - KMA CGI 동시연결 제한 회피를 위해 순차 1연결로 호출하며, 발행된 불변 (tmfc, tmef, var) 12격자 값은
 *   메모리(SHARED_CACHE) + Edge Cache(caches.default)에 15분 캐싱해 중복 호출과 지연을 차단
 * - 실패·지연·결측 시 null 반환 → 상위 호출부가 typ02 최신 조회본을 무손실 유지
 */
async function tryFetchVsrt10MinOverlay(env, basePayload, nowMs = Date.now(), { forceOverlay = false, ctx = null } = {}) {
  const rawKey = getServiceKey(env) || getRoadKey(env);
  if (!rawKey) return null;
  const key = deEncodedKey(rawKey);
  const isApiHubKey = !rawKey.includes('%') && key.length <= 40;
  if (!isApiHubKey) return null;

  const uniquePts = [];
  const seen = new Set();
  for (const r of SHORT_TERM_12_REGIONS) {
    const gk = `${r.grid.nx},${r.grid.ny}`;
    if (!seen.has(gk)) {
      seen.add(gk);
      uniquePts.push(r.grid);
    }
  }

  const edgeCache = globalThis.caches?.default || null;
  const fetchVsrtVar = async (useTmfc, tmef, v) => {
    const memKey = `vsrt10m|${useTmfc}|${tmef}|${v}`;
    const memHit = getCached(memKey);
    if (memHit instanceof Map) return { map: memHit, fileMissing: false };

    const edgeReq = new Request(`https://bionda-edge-cache.internal/__vsrt10m/${useTmfc}/${tmef}/${v}`);
    if (edgeCache) {
      try {
        const edgeHit = await edgeCache.match(edgeReq);
        if (edgeHit) {
          const obj = await edgeHit.json();
          if (obj && typeof obj === 'object') {
            const restored = new Map(Object.entries(obj).map(([k, val]) => [k, Number(val)]));
            if (restored.size > 0) {
              setCached(memKey, restored, 15 * 60000);
              return { map: restored, fileMissing: false };
            }
          }
        }
      } catch {}
    }

    const u = new URL('https://apihub.kma.go.kr/api/typ01/cgi-bin/url/nph-dfs_vsrt_grd');
    u.searchParams.set('tmfc', useTmfc);
    u.searchParams.set('tmef', tmef);
    u.searchParams.set('vars', v);
    u.searchParams.set('disp', '0');
    u.searchParams.set('authKey', key);
    const r = await fetchWithTimeout(u.toString(), {}, 2200);
    if (!r.ok) return { map: null, fileMissing: false };
    const text = await r.text();
    if (!text || text.length > 1500000) return { map: null, fileMissing: false };
    if (/dfs_file_read\s+error/i.test(text.slice(0, 120))) {
      return { map: null, fileMissing: true };
    }
    const map = parseVsrtGridValuesAtPoints(text, uniquePts);
    if (map && map.size > 0) {
      setCached(memKey, map, 15 * 60000);
      if (edgeCache) {
        putEdgeCache(ctx, edgeReq, new Response(JSON.stringify(Object.fromEntries(map)), {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=900, s-maxage=900'
          }
        }));
      }
    }
    return { map, fileMissing: false };
  };

  return reconcileShortTerm12WithVsrt10Min({
    payload: basePayload,
    nowMs,
    fetchVsrtVar,
    forceOverlay,
    maxCalls: 14,
    timeBudgetMs: 4500
  });
}

async function fetchRoadStations(env, line = getRoadLineCode(env), bypassCache = false, ctx = null) {
  const key = getRoadKey(env);
  if (!key) throw new Error('KMA_ROAD_KEY 또는 KMA_SERVICE_KEY 미설정');
  const cacheKey = `road-obs|${line}`;
  const staleKey = `road-obs-last-good|${line}`;
  const edgeLastGoodReq = new Request(`https://bionda-edge-cache.internal/__last_good/road-obs/${encodeURIComponent(line)}`);
  const edgeRoadObsReq = edgeCacheRequest(new URL(`https://bionda-edge-cache.internal/api/road-obs?line=${encodeURIComponent(line)}`), false);
  const hit = !bypassCache ? getCached(cacheKey) : null;
  if (hit) return hit;

  return withInFlight(bypassCache ? `${cacheKey}|bypass` : cacheKey, async () => {
    const now = Date.now();
    // 1분 단위 KMA 도로기상관측 실시간 동기화 (1분 전부터 순차 탐색해 rwis.kma.go.kr와 1~2분 내 정합성 유지)
    let prior = getCached(staleKey);
    if (!prior && globalThis.caches?.default) {
      try { prior = await (await globalThis.caches.default.match(edgeLastGoodReq))?.json(); } catch {}
    }
    const isBranch = String(line) === '14';
    const deadline = now + 9000; // leave room for the 10s browser and 11s diagnostics deadlines
    let partial;
    const heldBatch = (data, extra = {}) => ({
      ...data, ...extra, stale: true, stations: data.stations.map(row => ({ ...row, held: true }))
    });
    const fallback = () => {
      const previous = getCached(staleKey) || prior;
      if (!previous) return null;
      if (isBranch) {
        const report = summarizeRoadFetchFailure(previous, '조회 지연');
        if (!report.servedFromLastGood || report.missingRoadStationIds.length) return null;
      }
      return heldBatch(previous, { servedFromLastGood: true,
        ...(partial ? { missingBatchTm: partial.tm1 } : {}) });
    };
    for (const off of [1, 2, 3, 5, 8]) {
      if (deadline - Date.now() < 500) break;
      try {
        const d = kst(now - off * 60000);
        const tm1 = datePart(d) + timePart(d);
        const u = new URL('https://apihub.kma.go.kr/api/typ01/url/road_stn_obs.php');
        u.searchParams.set('mode', '2');
        u.searchParams.set('tm1', tm1);
        u.searchParams.set('var', String(line));
        u.searchParams.set('disp', '1');
        u.searchParams.set('help', '2');
        u.searchParams.set('authKey', deEncodedKey(key));
        const read = async () => {
          const remaining = deadline - Date.now();
          if (remaining < 500) return [];
          const r = await fetchWithTimeout(u.toString(), {}, Math.min(remaining, 6500));
          if ([401, 403, 429].includes(r.status) || (!r.ok && r.headers?.has('Retry-After'))) return null;
          if (!r.ok) return [];
          return parseRoadStations(new TextDecoder('euc-kr').decode(await r.arrayBuffer()));
        };
        const batch = stations => ({ ok: true, line: String(line), tm1, updatedAt: new Date().toISOString(), stations });
        let parsed = await read();
        if (parsed === null) break;
        if (!parsed.length && (!isBranch || off !== 1)) continue;
        // A partially published minute can contain national rows but no branch TR1.
        // Retry this exact minute once before considering any older observation.
        let incoming = batch(parsed);
        if (isBranch && !summarizeRoadObservations(incoming).branchStationsActive) {
          const retry = !partial && deadline - Date.now() > 1000;
          partial ??= incoming;
          if (retry) {
            await new Promise(resolve => setTimeout(resolve, 350));
            parsed = await read();
            if (parsed === null) break;
            incoming = batch(parsed);
          }
          if (!summarizeRoadObservations(incoming).branchStationsActive) {
            const saved = fallback();
            if (saved) return saved;
            continue;
          }
        }
        const result = mergeRoadReadings(getCached(staleKey) || prior, incoming);
        if (result.stale) return heldBatch(result, { servedFromLastGood: true });
        const coverage = isBranch ? summarizeRoadObservations(result) : null;
        if (!isBranch && !parsed.some(row => row.roadTemp != null || row.temp != null)) continue;
        // Preserve real individual gaps, especially 14208. Never promote a partial
        // or old batch to the complete cache or mark an earlier minute as live.
        if (partial && tm1 < partial.tm1) return heldBatch(result, { missingBatchTm: partial.tm1 });
        if (coverage && coverage.status !== 'healthy') {
          const incomplete = { ...result, partial: true };
          setCached(cacheKey, incomplete, 8000);
          return incomplete;
        }
        setCached(cacheKey, result, 45000);
        setCached(staleKey, result, 15 * 60000);
        if (globalThis.caches?.default) {
          const body = JSON.stringify(result);
          for (const [req, ttl] of [[edgeLastGoodReq, 900], [edgeRoadObsReq, 45]]) {
            putEdgeCache(ctx, req, new Response(body, { headers: {
              'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': `public, max-age=${ttl}`
            } }));
          }
        }
        return result;
      } catch (e) {
        console.warn('[fetchRoadStations] err off=' + off, errMessage(e));
        if (partial) break;
      }
    }
    const saved = fallback();
    if (saved) return saved;
    if (partial?.stations.length) {
      const missing = { ...partial, partial: true };
      setCached(cacheKey, missing, 5000);
      return missing;
    }
    throw new Error('도로기상관측 자료를 가져오지 못했습니다.');
  });
}

async function fetchRoadStationsAtSlot(env, line, slot, bypassCache = false, ctx = null, { exactTime = false, edgeSlots = true } = {}) {
  const key = getRoadKey(env);
  if (!key) return null;
  if (!exactTime && slot.isLatest && !bypassCache) {
    const liveHit = getCached(`road-obs|${line}`);
    if (liveHit?.stations?.length) return liveHit.stations;
  }
  const slotCacheKey = `${exactTime ? "road-history-slot" : "road-slot"}|${line}|${slot.tm1}`;
  const edgeSlotReq = edgeSlots && slot.immutable
    ? new Request(`https://bionda-edge-cache.internal/${exactTime ? "__road_history_slot" : "__road_slot"}/${encodeURIComponent(line)}/${encodeURIComponent(slot.tm1)}`)
    : null;
  if (!bypassCache) {
    const hit = getCached(slotCacheKey);
    if (hit) return hit;
    if (edgeSlotReq) {
      try {
        const edgeHit = await globalThis.caches?.default?.match(edgeSlotReq);
        if (edgeHit) {
          const parsedEdge = await edgeHit.json();
          if (Array.isArray(parsedEdge) && parsedEdge.length) {
            setCached(slotCacheKey, parsedEdge, 6 * 3600000);
            return parsedEdge;
          }
        }
      } catch {}
    }
  }
  try {
    const u = new URL('https://apihub.kma.go.kr/api/typ01/url/road_stn_obs.php');
    u.searchParams.set('mode', '2');
    u.searchParams.set('tm1', slot.tm1);
    u.searchParams.set('var', String(line));
    u.searchParams.set('disp', '1');
    u.searchParams.set('help', '2');
    u.searchParams.set('authKey', deEncodedKey(key));
    const timeout = exactTime ? (bypassCache ? 12500 : 8000) : 4200;
    const r = await fetch(u, { signal: AbortSignal.timeout(timeout) });
    if (exactTime && r.status === 429) return { throttled: true };
    if (!r.ok) return null;
    const bytes = new Uint8Array(await r.arrayBuffer());
    const text = new TextDecoder('euc-kr').decode(bytes);
    const rows = parseRoadStations(text);
    const parsed = exactTime ? rows.filter(row => row.tm === slot.tm1) : rows;
    if (parsed.length && parsed.some(s => s.temp !== null || s.roadTemp !== null)) {
      setCached(slotCacheKey, parsed, slot.immutable ? 6 * 3600000 : 90000);
      if (edgeSlotReq) {
        putEdgeCache(ctx, edgeSlotReq, new Response(JSON.stringify(parsed), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=21600, s-maxage=21600' }
        }));
      }
      return parsed;
    }
  } catch (error) {
    if (exactTime) throw error;
  }
  return null;
}

async function fetchRoadStationsTrend(env, line = getRoadLineCode(env), hours = 6, force = false, ctx = null) {
  const key = getRoadKey(env);
  if (!key) throw new Error('KMA_ROAD_KEY 또는 KMA_SERVICE_KEY 미설정');
  const safeHours = Math.max(1, Math.min(12, Math.round(Number(hours) || 6)));
  const cacheKey = `road-obs-trend|${line}|${safeHours}`;
  const staleKey = `road-obs-trend-last-good|${line}|${safeHours}`;
  const hit = !force ? getCached(cacheKey) : null;
  if (hit) return hit;

  return withInFlight(force ? `${cacheKey}|force` : cacheKey, async () => {
    const nowMs = Date.now();
    const slots = buildRoadTrendSlots(nowMs, { hours: safeHours, stepMin: 30 });
    const slotResults = [];
    // Cloudflare Workers 동시 외부연결(6) 제한을 안전하게 지키기 위해 4개씩 분할 조회
    for (let i = 0; i < slots.length; i += 4) {
      const chunk = slots.slice(i, i + 4);
      const settled = await Promise.allSettled(
        chunk.map(async slot => ({
          slot,
          stations: await fetchRoadStationsAtSlot(env, line, slot, force && slot.isLatest, ctx)
        }))
      );
      for (const item of settled) {
        if (item.status === 'fulfilled' && item.value?.stations?.length) {
          slotResults.push(item.value);
        }
      }
    }
    const payload = assembleRoadTrendPayload({ line, hours: safeHours, stepMin: 30, slotResults, nowMs });
    if (payload.times.length > 0) {
      setCached(cacheKey, payload, 5 * 60000);
      setCached(staleKey, payload, 60 * 60000);
      return payload;
    }
    const stale = getCached(staleKey);
    if (stale) return stale;
    throw new Error('도로기상관측 6시간 추세 자료를 가져오지 못했습니다.');
  });
}

/**
 * STEP 5: 제설근무 매칭·CSV 추출용 도로기상관측 과거 구간 청크 조회 (수동 실행 전용 · 1회 최대 37슬롯)
 */
async function fetchRoadStationsHistoryChunk(env, { line = getRoadLineCode(env), endMs = Date.now(), hours = 12, stepMin = 30, force = false, slotsParam = null } = {}, ctx = null) {
  const key = getRoadKey(env);
  if (!key) throw new Error('KMA_ROAD_KEY 또는 KMA_SERVICE_KEY 미설정');
  const nowMs = Date.now();
  const slots = buildRoadHistoryWindowSlots({ endMs, hours, stepMin, nowMs, slotsParam });
  if (!slots) return null;
  // A cold slot may use cache.match, fetch and cache.put. The free plan shares a
  // 50-subrequest budget with the response cache, so large legacy windows use
  // the memory and whole-response caches.
  const edgeSlots = slots.length <= 15;
  const { slotResults, throttled, timedOutSlots } = await readRoadHistorySlots(slots, slot => {
    const bypass = force && (slotsParam !== null || !slot.immutable);
    return fetchRoadStationsAtSlot(env, line, slot, bypass, ctx, { exactTime: true, edgeSlots });
  });
  const result = assembleRoadHistoryChunk({ line, hours, stepMin, slotResults, requestedSlots: slots, nowMs });
  return { ...result, timedOutSlots, throttled };
}

const BRANCH_STN_ID_SET = new Set(['14206', '14409', '14207', '14208', '14209', '14103', '14410']);

function parseAnyTimeMs(val) {
  if (!val) return NaN;
  const s = String(val).trim();
  if (/^\d{12}$/.test(s)) {
    return Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:00+09:00`);
  }
  return Date.parse(s);
}

function withDeadline(promise, timeoutMs, label = '응답 시간 초과') {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} (${Math.round(timeoutMs / 1000)}초 초과)`)), timeoutMs);
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function readEdgeCachedJson(pathWithQuery) {
  try {
    const cache = globalThis.caches?.default;
    if (!cache) return null;
    const keyReq = edgeCacheRequest(new URL('https://bionda.pages.dev' + pathWithQuery), false);
    const hit = await cache.match(keyReq);
    if (!hit || !hit.ok) return null;
    return await hit.json();
  } catch {
    return null;
  }
}

/**
 * 도로관측, 012 위험정보, 15개소 단기예보와 특보의 실시간 요약
 */
async function buildLiveBriefingPayload(env, { force = false } = {}, ctx = null) {
  const nowMs = Date.now();
  const roadLine = getRoadLineCode(env);
  const [roadObsRes, roadRiskRes, short12Res, wrnRes] = await Promise.allSettled([
    getRoadKey(env)
      ? withDeadline(
          (!force ? readEdgeCachedJson(`/api/road-obs?line=${encodeURIComponent(roadLine)}`) : Promise.resolve(null))
            .then(hit => hit || fetchRoadStations(env, roadLine, force, ctx)),
          6500,
          '도로관측 조회 지연'
        )
      : Promise.resolve(null),
    getRoadKey(env)
      ? withDeadline(
          (!force ? readEdgeCachedJson('/api/road-risk?roadNum=012') : Promise.resolve(null))
            .then(hit => hit || fetchRoadRisk(env, '012', force)),
          7500,
          '012선 위험정보 조회 지연'
        )
      : Promise.resolve(null),
    getServiceKey(env)
      ? withDeadline(
          (!force ? readEdgeCachedJson('/api/short-term-12?roster=15') : Promise.resolve(null))
            .then(hit => getForecastFreshness(hit).status === 'fresh' ? hit : fetchShortTerm12(env, { force, refreshShort: force, refreshUltra: force })),
          11500,
          '15개소 단기예보 조회 지연'
        )
      : Promise.resolve(null),
    getServiceKey(env)
      ? withDeadline(fetchWrnNowList(env, force), 11000, '특보 조회 지연')
      : Promise.resolve([])
  ]);

  const roadObs = roadObsRes.status === 'fulfilled' ? roadObsRes.value : null;
  const roadRisk = roadRiskRes.status === 'fulfilled' ? roadRiskRes.value : null;
  const short12 = short12Res.status === 'fulfilled' ? short12Res.value : null;
  const wrnAll = wrnRes.status === 'fulfilled' && Array.isArray(wrnRes.value) ? wrnRes.value : [];

  const stations = (roadObs?.stations || [])
    .filter(s => BRANCH_STN_ID_SET.has(String(s?.stnId)))
    .sort((a, b) => (a.milepostKm || 0) - (b.milepostKm || 0))
    .map(s => ({
      stnId: String(s.stnId),
      name: s.name,
      km: s.milepostKm,
      tempC: s.temp,
      roadTempC: s.roadTemp,
      humidityPct: s.humidity,
      surfaceState: s.surfaceState || '건조'
    }));

  const activeWarnings = [];
  for (const p of CORRIDOR_WATCHED_PLACES) {
    const matched = sortWarnings(wrnAll.filter(w => warningMatchesPlace(w, p.name, p.lat, p.lon, new Map())));
    if (matched.length) {
      activeWarnings.push({ place: p.name, titles: matched.map(m => m.title) });
    }
  }

  const branch = roadRisk?.branchSummary || null;
  return {
    ok: true,
    schema: 'bionda-briefing-v2',
    mode: 'live-edge-cached',
    generatedAt: new Date(nowMs).toISOString(),
    generatedKst: isoKst(kst(nowMs)),
    corridor: '고속국도 제12호선 광주대구선 (고령지사 관할 함양IC 95.0k ~ 옥포JC 176.0k)',
    branchRoadRisk: branch ? {
      rangeLabel: branch.rangeLabel,
      maxIce: branch.maxIce,
      iceLabel: branch.iceLabel,
      iceCounts: branch.iceCounts,
      missingIceCount: branch.missingIceCount,
      frgTmKst: roadRisk?.sources?.frgTmKst || roadRisk?.tmKst || null,
      fogTmKst: roadRisk?.sources?.fogTmKst || null
    } : null,
    roadObsTm1: roadObs?.tm1 || null,
    corridorStations: stations,
    forecastSources: short12?.sources || null,
    windowKPIs: short12?.windowKPIs || null,
    activeWarnings
  };
}

/**
 * STEP 4: 전 데이터 파이프라인 신선도·불변식·시차 통합 진단 엔드포인트 (/api/data-health)
 * - 모바일·콜드 PoP에서도 단일 Worker 6소켓 경합으로 타임아웃되지 않도록 Edge Cache 우선 재사용 + 파이프라인별 개별 데드라인 적용
 */
async function serveAwsObservations(request, env, ctx, requestUrl) {
  const key = getServiceKey(env);
  if (!key) return jsonResponse(request, env, 503, { ok: false, code: 'KEY_MISSING' });
  const bypassAwsEdge = requestUrl.searchParams.get('force') === '1'
    || requestUrl.searchParams.get('refresh') === '1'
    || requestUrl.searchParams.get('hard') === '1';
  const awsCachePath = '/api/short-term-12?view=aws&roster=15';
  const awsCacheReq = new Request(`https://bionda-edge-cache.internal${awsCachePath}${env.AWS_REFRESH ? '&shared=1' : ''}`);
  if (!bypassAwsEdge) {
    const awsEdgeHit = await matchEdgeCache(request, env, awsCacheReq);
    if (awsEdgeHit) return awsEdgeHit;
  }
  if (env.AWS_REFRESH) {
    return serveSharedAwsObservations(request, env, ctx, awsCacheReq, bypassAwsEdge);
  }
  let data;
  let sourceError;
  try {
    data = await withInFlight('aws-observations', () => fetchAwsRegions(key, {
      getCached, setCached, force: bypassAwsEdge
    }));
  } catch (error) {
    sourceError = {
      code: error.code || 'AWS_UNAVAILABLE',
      error: error.code ? error.message : 'AWS 관측을 수신할 수 없습니다.',
      upstreamStatus: error.upstreamStatus ?? null
    };
  }
  if (data?.regions.some(row => row.obsTimeKst)) {
    const res = jsonResponse(request, env, 200, data, { 'Cache-Control': 'public, max-age=0, s-maxage=90' });
    if (request.method !== 'HEAD') putEdgeCache(ctx, awsCacheReq, res);
    const previousKey = new Request('https://bionda-edge-cache.internal' + AWS_LAST_GOOD_PATH);
    putEdgeCache(ctx, previousKey, Response.json(data, { headers: { 'Cache-Control': 'public, max-age=900' } }));
    return res;
  }
  const noStore = { 'Cache-Control': 'no-store' };
  if (!bypassAwsEdge) {
    const previous = freshAwsSnapshot(await readEdgeCachedJson(AWS_LAST_GOOD_PATH));
    if (previous?.regions.some(row => row.obsTimeKst)) {
      return jsonResponse(request, env, 200, {
        ...previous, servedFromLastGood: true,
        sourceError: sourceError || { code: 'AWS_NO_RECENT_OBSERVATIONS', error: '기상청 AWS 최신 관측 없음' }
      }, noStore);
    }
  }
  return sourceError
    ? jsonResponse(request, env, 502, { ok: false, ...sourceError }, noStore)
    : jsonResponse(request, env, 200, data, noStore);
}

// Isolate-local throttle plus an edge result shared only during coordinator outages.
// Never share a pending fetch promise across Worker requests.
async function emergencyAwsSnapshot(env, ctx) {
  const path = '/__worker_aws/emergency/r15';
  const hit = await readEdgeCachedJson(path);
  const cached = getCached(path) || hit;
  if (cached?.retryAt > Date.now()) return freshAwsSnapshot(cached.data);
  const retryAt = Date.now() + 120000;
  setCached(path, { retryAt }, 120000);
  let data = null;
  let until = retryAt;
  try {
    const latest = freshAwsSnapshot(await fetchAwsRegions(getServiceKey(env), {
      getCached, setCached, force: true
    }));
    if (latest?.regions.some(row => Number.isFinite(row.obsTemp))) data = latest;
  } catch (error) {
    if (Number.isFinite(error.retryAt)) until = Math.max(until, error.retryAt);
  }
  const entry = { data, retryAt: until };
  const ttl = Math.max(1, until - Date.now());
  setCached(path, entry, ttl);
  putEdgeCache(ctx, new Request('https://bionda-edge-cache.internal' + path),
    Response.json(entry, { headers: { 'Cache-Control': 'public, s-maxage=' + Math.ceil(ttl / 1000) } }));
  return freshAwsSnapshot(data);
}

async function serveSharedAwsObservations(request, env, ctx, awsCacheReq, waitForRefresh) {
  let status = 503;
  let payload = { ok: false, code: 'AWS_REFRESH_UNAVAILABLE', error: 'AWS 공통 갱신 상태 확인 지연' };
  try {
    const coordinator = env.AWS_REFRESH.getByName(AWS_REFRESH_NAME);
    const upstream = await coordinator.fetch(`https://aws.internal/snapshot${waitForRefresh ? '?wait=1' : ''}`);
    const data = await upstream.json();
    if (upstream.ok && data?.kind === 'aws-observations' && Array.isArray(data.regions)) {
      const cacheControl = upstream.headers.get('Cache-Control') || 'no-store';
      const response = jsonResponse(request, env, 200, data, { 'Cache-Control': cacheControl });
      if (!data.servedFromLastGood && /s-maxage=[1-9]/.test(cacheControl)) {
        if (request.method !== 'HEAD') putEdgeCache(ctx, awsCacheReq, response);
        const previousKey = new Request('https://bionda-edge-cache.internal' + AWS_LAST_GOOD_PATH);
        putEdgeCache(ctx, previousKey, Response.json(data, { headers: { 'Cache-Control': 'public, max-age=900' } }));
      }
      return response;
    }
    if (!upstream.ok && data?.code) {
      status = upstream.status;
      payload = data;
    }
  } catch {
    // A coordinator failure must not send every client back to KMA.
  }
  const previous = freshAwsSnapshot(await readEdgeCachedJson(AWS_LAST_GOOD_PATH));
  if (previous?.regions.some(row => row.obsTimeKst)) {
    const { code, error, upstreamStatus } = payload;
    return jsonResponse(request, env, 200, {
      ...previous, servedFromLastGood: true, sourceError: { code, error, upstreamStatus }
    });
  }
  if (env.AWS_EMERGENCY_READS === '1' && request.method === 'GET' && !waitForRefresh &&
      payload.code === 'AWS_REFRESH_UNAVAILABLE' && status === 503) {
    const fallback = await emergencyAwsSnapshot(env, ctx);
    if (fallback?.regions.some(row => Number.isFinite(row.obsTemp))) {
      return jsonResponse(request, env, 200, {
        ...fallback, emergencyRead: true,
        sourceError: { code: payload.code, error: '공통 갱신 지연 · 기상청 직접 조회' }
      });
    }
  }
  return jsonResponse(request, env, status, payload);
}

async function buildDataHealthPayload(env, request, { force = false } = {}, ctx = null) {
  const nowMs = Date.now();
  const roadLine = getRoadLineCode(env);

  const collector = alertCollectionStub(env);
  const [roadObsRes, roadRiskRes, rwisRes, short12Res, wrnRes, awsRes, collectorRes] = await Promise.allSettled([
    getRoadKey(env)
      ? withDeadline(
          (!force ? readEdgeCachedJson(`/api/road-obs?line=${encodeURIComponent(roadLine)}`) : Promise.resolve(null))
            .then(hit => hit || fetchRoadStations(env, roadLine, force, ctx)),
          11000,
          '도로관측 조회 지연'
        )
      : Promise.reject(new Error('ROAD_KEY_MISSING')),
    getRoadKey(env)
      ? withDeadline(
          (!force ? readEdgeCachedJson('/api/road-risk?roadNum=012') : Promise.resolve(null))
            .then(hit => hit || fetchRoadRisk(env, '012', force)),
          7500,
          '012선 위험정보 조회 지연'
        )
      : Promise.reject(new Error('ROAD_KEY_MISSING')),
    withDeadline(
      handleRwisFetch(new Request(`https://bionda.pages.dev/api/rwis${force ? '?refresh=1' : ''}`), env, ctx).then(r => r.json()),
      8000,
      'RWIS 조회 지연'
    ),
    getServiceKey(env)
      ? withDeadline(
          (!force
            ? readEdgeCachedJson('/api/short-term-12?roster=15')
            : Promise.resolve(null)
          ).then(hit => getForecastFreshness(hit, nowMs).status === 'fresh' ? hit
            : fetchShortTerm12(env, { force, refreshShort: false, refreshUltra: force })),
          11500,
          '15개소 단기예보 조회 지연'
        )
      : Promise.reject(new Error('SERVICE_KEY_MISSING')),
    getServiceKey(env)
      ? withDeadline(fetchWrnNowList(env, force), 11000, '특보 조회 지연')
      : Promise.reject(new Error('SERVICE_KEY_MISSING')),
    serveAwsObservations(request, env, ctx, new URL(request.url)).then(response => response.json()),
    collector ? withDeadline(collector.fetch('https://collector.internal/status').then(response => response.json()),
      4000, '예약 수집 상태 조회 지연') : null
  ]);

  const ageMinOf = raw => {
    const ms = parseAnyTimeMs(raw);
    return Number.isFinite(ms) ? Math.max(0, Math.round((nowMs - ms) / 60000)) : null;
  };

  // 1) 도로기상관측 (1분 주기)
  let roadObsPipe;
  if (roadObsRes.status === 'fulfilled') {
    roadObsPipe = summarizeRoadObservations(roadObsRes.value, nowMs);
  } else {
    let previous = getCached(`road-obs-last-good|${roadLine}`);
    if (!previous) {
      try {
        const key = new Request(`https://bionda-edge-cache.internal/__last_good/road-obs/${encodeURIComponent(roadLine)}`);
        previous = await (await globalThis.caches?.default?.match(key))?.json();
      } catch {}
    }
    roadObsPipe = summarizeRoadFetchFailure(previous, errMessage(roadObsRes.reason || '도로관측 미수신'));
  }

  // 2) 012선 도로살얼음 위험정보 ZIP (5분 주기)
  let roadRiskPipe;
  if (roadRiskRes.status === 'fulfilled' && roadRiskRes.value?.ok) {
    const rr = roadRiskRes.value;
    const br = rr.branchSummary || {};
    const frgTm = rr.sources?.frgTmKst || rr.tmKst || null;
    const fogTm = rr.sources?.fogTmKst || null;
    const frgMs = parseAnyTimeMs(frgTm);
    const fogMs = parseAnyTimeMs(fogTm);
    const fogLagMin = (Number.isFinite(frgMs) && Number.isFinite(fogMs)) ? Math.round((frgMs - fogMs) / 60000) : 0;
    const ageMin = ageMinOf(frgTm);
    const sumCnt = Array.isArray(br.iceCounts) ? br.iceCounts.reduce((a, b) => a + b, 0) : 0;
    const invariantOk = br.total1km === (sumCnt + (br.missingIceCount || 0));
    const status = (rr.stale || !invariantOk || (ageMin !== null && ageMin > 20)) ? 'degraded' : 'healthy';
    roadRiskPipe = {
      status,
      frgTmKst: frgTm,
      fogTmKst: fogTm,
      fogLagMinutes: fogLagMin,
      ageMinutes: ageMin,
      branchRange: br.rangeLabel || '함양IC(95.0k)~옥포JC(176.0k)',
      branchMaxFog: br.maxFog ?? null,
      approachFogLevel: rr.approachFogLevel ?? null,
      branchMaxIce: br.maxIce,
      branchIceLabel: br.iceLabel,
      total1km: br.total1km ?? 0,
      missingIceCount: br.missingIceCount ?? 0,
      invariantOk,
      stale: Boolean(rr.stale)
    };
  } else {
    roadRiskPipe = { status: 'critical', error: errMessage(roadRiskRes.reason || '012선 위험정보 미수신') };
  }

  // 3) 기상청 RWIS 실시간 (FR/VR)
  const rwisPipe = rwisRes.status === 'fulfilled'
    ? summarizeRwisHealth(rwisRes.value, nowMs)
    : { status: 'degraded', error: errMessage(rwisRes.reason || 'RWIS 지연') };

  // 4) 15개소 단기·초단기예보
  let short13Pipe;
  if (short12Res.status === 'fulfilled' && short12Res.value?.ok) {
    const s12 = short12Res.value;
    const complete = (s12.regions || []).filter(r => Array.isArray(r.hours) && r.hours.length > 0).length;
    const mixed = Boolean(s12.sources?.mixedGeneration);
    const isFb = Boolean(s12.sources?.isFallback);
    const freshness = getForecastFreshness(s12, nowMs);
    const status = freshness.status === 'fresh' && !freshness.servedFromLastGood ? 'healthy' : 'degraded';
    short13Pipe = {
      status,
      provider: s12.sources?.provider || null,
      shortBase: s12.sources?.shortBase || null,
      ultraBase: s12.sources?.ultraBase || null,
      shortAgeMinutes: ageMinOf(s12.sources?.shortBase),
      ultraAgeMinutes: ageMinOf(s12.sources?.ultraBase),
      freshness,
      completeRegions: complete,
      expectedRegions: 15,
      mixedGeneration: mixed,
      isFallback: isFb,
      snapshotId: s12.snapshotId || s12.sources?.snapshotId || null
    };
  } else {
    short13Pipe = { status: 'critical', error: errMessage(short12Res.reason || '15개소 단기예보 미수신') };
  }

  // 5) 기상특보
  let warningsPipe;
  if (wrnRes.status === 'fulfilled' && Array.isArray(wrnRes.value)) {
    const list = wrnRes.value;
    warningsPipe = {
      status: list._stale ? 'degraded' : 'healthy',
      confirmed: !list._stale,
      fromCollector: Boolean(list._fromCollector),
      checkedAt: list._checkedAt ?? null,
      nationalActiveCount: list.length,
      stale: Boolean(list._stale)
    };
  } else {
    warningsPipe = { status: 'degraded', error: errMessage(wrnRes.reason || '특보 조회 지연') };
  }

  const aws = summarizeAwsHealth(awsRes);
  const alertCollector = collector ? summarizeAlertCollector(collectorRes.value, nowMs) : null;
  warningsPipe = separateWarningProbe(warningsPipe, alertCollector, Date.now());
  const pipelines = { aws, roadObs: roadObsPipe, roadRisk012: roadRiskPipe, rwis: rwisPipe,
    shortTerm13: short13Pipe, warnings: warningsPipe, ...(alertCollector ? { alertCollector } : {}) };
  return {
    ok: true,
    checkedAt: new Date(nowMs).toISOString(),
    checkedKst: isoKst(kst(nowMs)),
    ...summarizeServiceHealth(pipelines),
    runtime: {
      platform: 'cloudflare-workers',
      forecastConfigured: Boolean(getServiceKey(env)),
      roadConfigured: Boolean(getRoadKey(env)),
      radarConfigured: Boolean(getRadarKey(env)),
      cctvConfigured: isCctvConfigured(env)
    },
    pipelines
  };
}

async function fetchRoadRiskFiles(key, roadNum, tmUtc, filter = /_(1KM)_(FRG|FOG)_/i) {
  const u = new URL('https://apihub.kma.go.kr/api/typ04/url/road_file_down.php');
  u.searchParams.set('tm', tmUtc);
  u.searchParams.set('roadNum', roadNum);
  u.searchParams.set('authKey', deEncodedKey(key));
  const r = await fetchWithTimeout(u.toString(), {}, 5500);
  if (!r.ok) throw upstreamAlertError(r, '기상청 012 노선 위험 ZIP');
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error('기상청 012 노선 위험 ZIP 미수신');
  return extractZipTextEntries(bytes, name => filter.test(name));
}

function upstreamAlertError(response, label) {
  const error = new Error(`${label} HTTP ${response.status}`);
  if (response.status === 429) {
    const retry = response.headers?.get('Retry-After') || '';
    const seconds = /^\d+$/.test(retry) ? Number(retry) : NaN;
    error.retryAt = Number.isFinite(seconds) ? Date.now() + seconds * 1000 : Date.parse(retry);
    if (!Number.isFinite(error.retryAt)) error.retryAt = Date.now() + 5 * 60000;
  }
  return error;
}

async function fetchFrgCollectionSlot(env, slot) {
  const key = getRoadKey(env);
  if (!key) throw new Error('기상청 도로 인증키 미설정');
  const { tmUtc, tmKst } = utcFiveMinSlot(slot);
  const files = await fetchRoadRiskFiles(key, '012', tmUtc, /_1KM_FRG_/i);
  const exact = Object.entries(files).find(([file]) => parseZipEntryTimestamp(file)?.tmUtc === tmUtc);
  const frgRows = exact ? parseRoadRiskCsv(exact[1]) : [];
  if (!frgRows.length) throw new Error('기상청 012 FRG 대상 회차 미수신');
  return buildRoadRiskPayload({ roadNum: '012', tmUtc, tmKst, frgRows }).stationRisks;
}

async function fetchRoadRisk(env, roadNum = '012', bypassCache = false) {
  const key = getRoadKey(env);
  if (!key) throw new Error('KMA_ROAD_KEY 또는 KMA_SERVICE_KEY 미설정');
  const cleanNum = String(roadNum || '012').replace(/\D/g, '').padStart(3, '0').slice(-3);
  const cacheKey = `road-risk|${cleanNum}`;
  const staleKey = `road-risk-last-good|${cleanNum}`;
  const hit = !bypassCache ? getCached(cacheKey) : null;
  if (hit) return hit;

  return withInFlight(bypassCache ? `${cacheKey}|bypass` : cacheKey, async () => {
    const now = Date.now();
    // KMA APIHub 도로살얼음 위험정보는 5분 주기로 생산되므로 3분 전부터 5분 슬롯을 탐색하고 4분 캐시로 최신성 유지
    const offsetsMinutes = [3, 5, 10, 15, 20];
    for (const off of offsetsMinutes) {
      try {
        const { tmUtc, tmKst } = utcFiveMinSlot(now - off * 60000);
        const files = await fetchRoadRiskFiles(key, cleanNum, tmUtc);
        const frgEntry = Object.entries(files).find(([k]) => /_FRG_/i.test(k));
        const fogEntry = Object.entries(files).find(([k]) => /_FOG_/i.test(k));
        if (!frgEntry && !fogEntry) continue;
        const frgRows = frgEntry ? parseRoadRiskCsv(frgEntry[1]) : [];
        const fogRows = fogEntry ? parseRoadRiskCsv(fogEntry[1]) : [];
        if (!frgRows.length && !fogRows.length) continue;
        const frgMeta = frgEntry ? parseZipEntryTimestamp(frgEntry[0]) : null;
        const fogMeta = fogEntry ? parseZipEntryTimestamp(fogEntry[0]) : null;
        const payload = buildRoadRiskPayload({
          roadNum: cleanNum,
          tmUtc,
          tmKst,
          frgTmUtc: frgMeta?.tmUtc || null,
          frgTmKst: frgMeta?.tmKst || null,
          fogTmUtc: fogMeta?.tmUtc || null,
          fogTmKst: fogMeta?.tmKst || null,
          frgRows,
          fogRows
        });
        // Keep the map view with the same ZIP cache entry without changing the existing JSON shape.
        Object.defineProperty(payload, 'mapLinks', { value: frgMeta && frgRows.length ? {
          tmKst: frgMeta.tmKst,
          updatedAt: payload.updatedAt,
          links: frgRows.map(row => [row.lat, row.lon, row.level])
        } : null });
        setCached(cacheKey, payload, 4 * 60000);
        setCached(staleKey, payload, 25 * 60000);
        return payload;
      } catch (e) {
        console.warn('[fetchRoadRisk] err off=' + off, errMessage(e));
      }
    }
    const stale = getCached(staleKey);
    if (stale) return { ...stale, stale: true, isFallback: true };
    throw new Error('도로 위험기상정보(FRG/FOG) ZIP 자료를 가져오지 못했습니다.');
  });
}

async function getObservationForPlace(env, lat, lon, bypassCache = false) {
  const cacheKey = `obs|${lat.toFixed(3)}|${lon.toFixed(3)}`;
  const hit = !bypassCache ? getCached(cacheKey) : null;
  if (hit) return hit;

  let roadMatch = null;
  try {
    const roadData = await fetchRoadStations(env, getRoadLineCode(env), bypassCache);
    const m = matchRoadStation(lat, lon, roadData.stations);
    if (m && m.distanceKm <= 28) roadMatch = roadData.stale ? { ...m, held: true } : m;
  } catch {}

  let kmaNcst = null;
  const needsNcstFallback = !roadMatch || roadMatch.temp === null || roadMatch.humidity === null;
  try {
    const grid = latlonToGrid(lat, lon);
    const ncstBase = baseObservation(Date.now());
    const cachedNcstItems = !bypassCache ? getCached(`kma|getUltraSrtNcst|${grid.nx}|${grid.ny}|${datePart(ncstBase)}|${timePart(ncstBase)}`) : null;
    const res = cachedNcstItems
      ? { items: cachedNcstItems, base: isoKst(ncstBase) }
      : needsNcstFallback
        ? await fetchWithFallback(env, 'getUltraSrtNcst', grid, ncstBase, 60, bypassCache)
        : null;
    kmaNcst = parseNcstValues(res, grid);
  } catch {}

  const out = mergeObservationResult(roadMatch, kmaNcst);
  if (!roadMatch?.held) setCached(cacheKey, out, 90000);
  return out;
}

async function fetchOverviewBundle(env, { placesParam = '', line = getRoadLineCode(env), roadNum = '012', force = false, hard = false } = {}, ctx = null) {
  const places = parseOverviewPlacesParam(placesParam);
  if (!places.length) throw new Error('조회할 유효한 국내 좌표가 없습니다.');
  const now = Date.now();
  const sBase = baseShort(now);
  const uBase = baseUltra(now);
  const oBase = baseObservation(now);
  const bypassBundle = Boolean(force || hard);
  const bypassHeavy = Boolean(hard);
  const bundleKey = `bundle|${line}|${roadNum}|${canonicalOverviewPlacesKey(places)}|${timePart(uBase)}|${timePart(sBase)}`;
  const hit = !bypassBundle ? getCached(bundleKey) : null;
  if (hit) return hit;

  return withInFlight(bypassHeavy ? `${bundleKey}|hard` : bypassBundle ? `${bundleKey}|force` : bundleKey, async () => {
    const uniqueGrids = new Map();
    for (const p of places) {
      const gk = `${p.grid.nx},${p.grid.ny}`;
      if (!uniqueGrids.has(gk)) uniqueGrids.set(gk, p.grid);
    }
    const gridEntries = [...uniqueGrids.entries()];

    // 1) 도로관측 · 012위험 · 특보 · 첫 번째 격자(ultra probe) 병렬 시작 후 나머지 격자는 2개씩 분할 (Cloudflare 6연결 한도 내 타임아웃 방지)
    const roadPromise = getRoadKey(env) ? fetchRoadStations(env, line, bypassBundle, ctx).catch(() => null) : Promise.resolve(null);
    const riskPromise = getRoadKey(env) ? fetchRoadRisk(env, roadNum, bypassHeavy).catch(() => null) : Promise.resolve(null);
    const wrnPromise = fetchWrnNowList(env, bypassBundle).catch(() => null);

    const gridResults = new Map();
    let forecastPromise = Promise.resolve();
    if (getServiceKey(env) && gridEntries.length) {
      let resolvedUBase = null;
      let ultraProbePromise = null;
      const fetchBundleUltra = async (grid) => {
        if (!resolvedUBase) {
          if (!ultraProbePromise) {
            ultraProbePromise = fetchWithFallback(env, 'getUltraSrtFcst', grid, uBase, 60, bypassBundle)
              .then(res => {
                resolvedUBase = res.notice ? new Date(uBase.getTime() - 60 * 60000) : uBase;
                return { firstKey: `${grid.nx},${grid.ny}`, res };
              })
              .catch(err => {
                ultraProbePromise = null;
                throw err;
              });
          }
          const probed = await ultraProbePromise;
          if (probed.firstKey === `${grid.nx},${grid.ny}`) return probed.res;
        }
        const activeBase = resolvedUBase || uBase;
        return { items: await fetchKma(env, 'getUltraSrtFcst', grid, activeBase, 6000, bypassBundle), base: isoKst(activeBase) };
      };

      const roadMatchGate = roadPromise.then(roadData => {
        const placeRoadMatches = new Map();
        const gridNeedsNcst = new Set();
        for (const p of places) {
          const gk = `${p.grid.nx},${p.grid.ny}`;
          const rm = roadData?.stations?.length ? matchRoadStation(p.lat, p.lon, roadData.stations) : null;
          const validRm = rm && rm.distanceKm <= 28 ? rm : null;
          placeRoadMatches.set(p.key, validRm);
          if (!validRm || validRm.temp === null || validRm.humidity === null) {
            gridNeedsNcst.add(gk);
          }
        }
        return { roadData, placeRoadMatches, gridNeedsNcst };
      });

      const runGrid = async ([gk, grid]) => {
        const ncstPromise = roadMatchGate.then(({ gridNeedsNcst }) =>
          gridNeedsNcst.has(gk) ? fetchWithFallback(env, 'getUltraSrtNcst', grid, oBase, 60, bypassBundle) : null
        );
        const requests = await Promise.allSettled([
          fetchBundleUltra(grid),
          fetchWithFallback(env, 'getVilageFcst', grid, sBase, 180, bypassHeavy),
          ncstPromise
        ]);
        gridResults.set(gk, requests);
      };

      forecastPromise = (async () => {
        await runGrid(gridEntries[0]);
        const rest = gridEntries.slice(1);
        for (let idx = 0; idx < rest.length; idx += 2) {
          await Promise.allSettled(rest.slice(idx, idx + 2).map(runGrid));
        }
      })();
    }

    const [roadData, roadRisk, warningResult] = await Promise.all([roadPromise, riskPromise, wrnPromise, forecastPromise]);
    const allWarnings = warningResult || [];
    const hasSubZones = allWarnings.some(w => w.regUpKo && w.regKo !== w.regUpKo);
    const capPolyMap = hasSubZones ? await getCapPolygonMap(bypassHeavy) : new Map();

    const placeRoadMatches = new Map();
    for (const p of places) {
      const rm = roadData?.stations?.length ? matchRoadStation(p.lat, p.lon, roadData.stations) : null;
      placeRoadMatches.set(p.key, rm && rm.distanceKm <= 28 ? rm : null);
    }

    const items = {};
    for (const p of places) {
      const gk = `${p.grid.nx},${p.grid.ny}`;
      const reqs = gridResults.get(gk);
      const rm = placeRoadMatches.get(p.key) || null;
      const ncstSettled = reqs?.[2]?.status === 'fulfilled' && reqs[2].value ? reqs[2] : null;
      const kmaNcst = ncstSettled ? parseNcstValues(ncstSettled.value, p.grid) : null;
      const observation = (rm || kmaNcst) ? mergeObservationResult(rm, kmaNcst) : null;
      if (rm && roadData?.stale) observation.held = true;

      let fcst = null;
      if (reqs && (reqs[0].status === 'fulfilled' || reqs[1].status === 'fulfilled')) {
        try {
          fcst = buildForecastResult(p.grid, now, [
            reqs[0],
            reqs[1],
            ncstSettled || { status: 'rejected', reason: new Error('road obs matched') }
          ]);
        } catch {}
      }

      const matchedWrn = sortWarnings(allWarnings.filter(w => warningMatchesPlace(w, p.name, p.lat, p.lon, capPolyMap)));
      items[p.key] = {
        name: p.name,
        observation,
        forecast: fcst,
        warningsConfirmed: Boolean(getServiceKey(env)) && warningResult !== null && !allWarnings._stale,
        warnings: matchedWrn
      };
    }

    const payload = {
      ok: true,
      mode: 'overview-bundle',
      updatedAt: new Date(now).toISOString(),
      roadLine: String(line),
      roadObsTm: roadData?.tm1 || null,
      roadObsStale: Boolean(roadData?.stale || roadData?.partial),
      roadStations: roadData?.stations || [],
      roadRisk,
      items
    };
    if (!payload.roadObsStale) setCached(bundleKey, payload, roadData?.stations?.length ? 45000 : 15000);
    return payload;
  });
}

async function readWarningRows(url, channel, parse, timeoutMs = 10000) {
  const start = performance.now();
  const timing = { channel, timeoutMs, status: null, headersMs: null, bodyMs: null, phase: 'headers' };
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await fetch(url.toString(), { signal });
    timing.headersMs = Math.round(performance.now() - start);
    timing.status = response.status;
    timing.phase = 'http';
    if (!response.ok) throw upstreamAlertError(response, channel);
    timing.phase = 'body';
    const bytes = await response.arrayBuffer();
    timing.bodyMs = Math.max(0, Math.round(performance.now() - start) - timing.headersMs);
    timing.phase = 'parse';
    timing.remainingMs = Math.max(0, timeoutMs - timing.headersMs - timing.bodyMs);
    const rows = await parse(new TextDecoder('euc-kr').decode(bytes), signal, timing);
    timing.phase = 'complete';
    Object.defineProperty(rows, 'warningTiming', { value: timing });
    return rows;
  } catch (error) {
    timing.timeout = ['AbortError', 'TimeoutError'].includes(error.name);
    Object.defineProperty(error, 'warningTiming', { value: timing });
    throw error;
  } finally {
    timing.totalMs = Math.round(performance.now() - start);
    if (timing.timeout && timing.phase === 'headers') timing.headersMs = timing.totalMs;
  }
}

async function fetchWarningCollectionSnapshot(env, historicalSlot, timeoutMs) {
  const key = getServiceKey(env);
  if (!key) throw new Error('기상청 특보 인증키 미설정');
  const u = new URL('https://apihub.kma.go.kr/api/typ01/url/wrn_now_data.php');
  u.searchParams.set('fe', 'f');
  const tm = historicalSlot == null ? '' : datePart(kst(historicalSlot)) + timePart(kst(historicalSlot));
  u.searchParams.set('tm', tm);
  u.searchParams.set('disp', '0');
  u.searchParams.set('help', '2');
  u.searchParams.set('authKey', deEncodedKey(key));
  const parsed = await readWarningRows(u, tm ? 'warnings-backfill' : 'warnings-current', async (text, signal, timing) => {
    const rows = await readWrnNowSnapshot(text, historicalSlot, u, signal,
      response => upstreamAlertError(response, timing.channel + '-confirm'), timing);
    if (tm && rows.some(row => row.tmFc > tm)) throw new Error('대상 회차 이후의 특보 발표 수신');
    return rows;
  }, timeoutMs);
  Object.defineProperty(parsed, '_checkedAt', { value: new Date().toISOString() });
  return parsed;
}

async function fetchWrnNowList(env, bypassCache = false) {
  const key = getServiceKey(env);
  if (!key) return [];
  const cacheKey = 'kma-wrn-now';
  const staleKey = 'kma-wrn-now-last-good';
  const hit = !bypassCache ? getCached(cacheKey) : null;
  if (hit) return hit;
  return withInFlight(bypassCache ? `${cacheKey}|bypass` : cacheKey, async () => {
    try {
      const parsed = await fetchWarningCollectionSnapshot(env);
      setCached(cacheKey, parsed, 90000);
      setCached(staleKey, parsed, 20 * 60000);
      return parsed;
    } catch (e) {
      console.warn('[fetchWrnNowList]', errMessage(e));
      // The Durable Object holds only the most recent validated nationwide
      // list, never a historical recovery or the narrower dashboard subset.
      const local = getCached(staleKey);
      let previous = local && { checkedAt: Date.parse(local._checkedAt), rows: local };
      const collector = alertCollectionStub(env);
      if (collector) {
        try {
          const saved = await withDeadline(collector.fetch('https://collector.internal/warning-last-good')
            .then(res => res.status === 200 ? res.json() : null), 750);
          if (Array.isArray(saved?.rows) && Number.isFinite(saved.checkedAt) &&
              saved.checkedAt <= Date.now() && (!previous || saved.checkedAt > previous.checkedAt)) previous = { ...saved, fromCollector: true };
        } catch { /* A storage outage must not suppress the local fallback. */ }
      }
      const remaining = previous ? previous.checkedAt + 20 * 60000 - Date.now() : 0;
      if (!(remaining > 0 && remaining <= 20 * 60000)) throw e;
      const out = [...previous.rows];
      Object.defineProperties(out, { _stale: { value: true },
        _fromCollector: { value: previous.fromCollector === true },
        _checkedAt: { value: new Date(previous.checkedAt).toISOString() } });
      setCached(cacheKey, out, Math.min(45000, remaining));
      return out;
    }
  });
}

async function fetchCapXml(file = '', bypassCache = false) {
  const cleanFile = String(file || '').trim();
  if (cleanFile && !/^KR\.W\d+_\d{12}_[A-Z]{2,6}_\d+_(EN|KR)\.xml$/.test(cleanFile)) {
    throw new Error('유효하지 않은 CAP XML 파일명입니다.');
  }
  const cacheKey = `cap|${cleanFile || 'rss'}`;
  const hit = !bypassCache ? getCached(cacheKey) : null;
  if (hit) return hit;
  return withInFlight((bypassCache && !cleanFile) ? `${cacheKey}|bypass` : cacheKey, async () => {
    const targetUrl = cleanFile
      ? `https://www.weather.go.kr/w/repositary/xml/wrn/xml/${cleanFile}`
      : 'https://www.weather.go.kr/w/rss/cap/warning.do';
    const r = await fetchWithTimeout(targetUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 10000);
    if (!r.ok) throw new Error(`기상청 CAP 응답 오류 HTTP ${r.status}`);
    const xml = await r.text();
    setCached(cacheKey, xml, cleanFile ? 30 * 60000 : 60000);
    return xml;
  });
}

async function getCapPolygonMap(bypassCache = false) {
  const cached = !bypassCache ? getCached('kma-cap-polygons') : null;
  if (cached) return cached;
  const polyMap = new Map();
  try {
    const rssXml = await fetchCapXml('', bypassCache);
    const links = extractCapLinksFromRss(rssXml, 8);
    const docs = await Promise.allSettled(links.map(f => fetchCapXml(f, false)));
    for (const res of docs) {
      if (res.status === 'fulfilled') populateCapPolygons(res.value, polyMap);
    }
  } catch {}
  setCached('kma-cap-polygons', polyMap, 120000);
  return polyMap;
}

async function radarImage(env, bypassCache = false) {
  const radarKey = getRadarKey(env);
  if (!radarKey) throw new Error('KMA_RADAR_KEY 미설정');
  const cacheKey = 'radar-visual';
  const cache = !bypassCache ? getCached(cacheKey) : null;
  if (cache) return cache;
  return withInFlight(bypassCache ? `${cacheKey}|bypass` : cacheKey, async () => {
    const u = new URL('https://apihub.kma.go.kr/api/typ03/cgi/rdr/nph-rdr_cmp1_img');
    const p = { cmp: 'HSR', qcd: 'HSLP', obs: 'ECHD', color: 'C4', aws: '0', map: 'HR', grid: '2', legend: '1', size: '800', itv: '5', zoom_level: '0', zoom_x: '0000000', zoom_y: '0000000', gov: '', authKey: deEncodedKey(radarKey) };
    for (const [k, v] of Object.entries(p)) u.searchParams.set(k, v);
    const r = await fetchWithTimeout(u.toString(), {}, 12000);
    if (!r.ok) throw new Error(`레이더 서버 오류 HTTP ${r.status}`);
    const bytes = new Uint8Array(await r.arrayBuffer());
    const type = detectRadarImageType(bytes);
    const out = { bytes, type };
    setCached(cacheKey, out, 4 * 60000);
    return out;
  });
}

export function __resetWorkerCaches() {
  SHARED_CACHE.clear();
  INFLIGHT.clear();
  REQUESTS.clear();
  workerHourlyRevalidateUntil = 0;
}

async function fetchOfficialWarningNotices(env, from, until, backfill = false, timeoutMs) {
  const key = getServiceKey(env);
  if (!key) throw new Error('기상청 특보 인증키 미설정');
  const u = new URL('https://apihub.kma.go.kr/api/typ01/url/wrn_met_data.php');
  const stamp = ms => datePart(kst(ms)) + timePart(kst(ms));
  u.search = new URLSearchParams({ stn: '0', tmfc1: stamp(from), tmfc2: stamp(until),
    disp: '0', help: '2', authKey: deEncodedKey(key) });
  return readWarningRows(u, backfill ? 'notices-backfill' : 'notices-current', parseWarningNotices, timeoutMs);
}

function collectionSources(env) {
  const rwisSlot = (fetchSlot, slot, late) => fetchSlot(env,
    new Date(slot + 9 * 3600000).toISOString().slice(0, 16).replace(/\D/g, ''),
    { checkPublication: !late });
  return {
    // Keep the public request deadline at 10s. Cron has room for a slower
    // first response, one quick retry and (after live success) one gap.
    warnings: (slot, late, attempt) => fetchWarningCollectionSnapshot(env, late ? slot : undefined,
      late ? 15000 : attempt === 1 ? 25000 : 10000),
    officialWarnings: (from, until, backfill, timeoutMs) => fetchOfficialWarningNotices(env, from, until, backfill, timeoutMs),
    fsm: (slot, late) => rwisSlot(fetchFsmCollectionSlot, slot, late),
    vir: (slot, late) => rwisSlot(fetchVirCollectionSlot, slot, late),
    frg: slot => fetchFrgCollectionSlot(env, slot)
  };
}

export class WeatherAlertCollection extends AlertCollection {
  constructor(ctx, env) {
    super(ctx, collectionSources(env));
    this.pushEnvironment = env;
  }

  async pushWeather(now, ids, includePrecipitation) {
    const dashboard = this.dashboardHeads(now);
    const warnings = dashboard.sources.warnings.status === 'complete' && !dashboard.sources.warnings.stale
      ? dashboard.warnings : null;
    if (!ids.length) return { warnings };
    const line = getRoadLineCode(this.pushEnvironment);
    const cached = getCached('road-obs|' + line) || await readEdgeCachedJson('/api/road-obs?line=' + encodeURIComponent(line));
    const fresh = data => data && !data.stale && data.stations?.some(row => now - Date.parse(row.time) <= 600000);
    const road = fresh(cached) ? cached : await withDeadline(fetchRoadStations(this.pushEnvironment, line), 3500).catch(() => null);
    const stations = fresh(road) ? road.stations : [];
    let precipitation = null;
    const station = stations.find(row => ids.includes(String(row.stnId)) && Number.isFinite(row.lat) && Number.isFinite(row.lon));
    if (includePrecipitation && station) {
      const grid = latlonToGrid(station.lat, station.lon);
      const key = 'push-precip|' + grid.nx + '|' + grid.ny;
      precipitation = await withDeadline(withInFlight(key, async () => {
        const hit = getCached(key);
        if (hit) return hit;
        const obs = parseNcstValues(await fetchWithFallback(this.pushEnvironment, 'getUltraSrtNcst', grid, baseObservation(now), 60), grid);
        if (obs) setCached(key, obs, 60000);
        return obs;
      }), 2200).catch(() => null);
    }
    return { warnings, stations, precipitation };
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === '/tick' || pathname.startsWith('/push/') ||
        (pathname === '/dashboard' && this.pushEnvironment.ROAD_WEB_PUSH === 'live')) {
      this.roadPush ??= new RoadPushStore(this.storage, this.pushEnvironment, now => this.dashboardHeads(now).zones,
        undefined, (now, ids, precipitation) => this.pushWeather(now, ids, precipitation));
    }
    if (pathname === '/push/ops') {
      const token = this.pushEnvironment.ROAD_WEB_PUSH_ADMIN_TOKEN;
      if (request.method !== 'GET' || !token || request.headers.get('Authorization') !== `Bearer ${token}`) {
        return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
      }
      return Response.json(this.roadPush.status(Date.now()), { headers: { 'Cache-Control': 'no-store' } });
    }
    if (pathname.startsWith('/push/')) return this.roadPush.route(request, request.headers.get('CF-Connecting-IP') || 'unknown');
    return super.fetch(request);
  }
}

function alertCollectionStub(env) {
  return env.WEATHER_ALERT_COLLECTION?.getByName(WEATHER_ALERT_COLLECTION_NAME);
}

export default {
  async scheduled(_controller, env) {
    const collector = alertCollectionStub(env);
    if (!collector) throw new Error('재난경보 수집 저장소 미설정');
    const response = await collector.fetch('https://collector.internal/tick', {
      method: 'POST'
    });
    if (!response.ok) throw new Error(`재난경보 수집 실행 실패 HTTP ${response.status}`);
  },

  async fetch(request, env = {}, ctx = null) {
    const requestUrl = new URL(request.url);
    const pathname = requestUrl.pathname;
    if (pathname.startsWith(CARTO_TILE_PATH)) return serveCartoTile(request, env, ctx);
    if (pathname.startsWith('/api/push/')) {
      const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
      const origin = request.headers.get('Origin');
      if (env.ROAD_WEB_PUSH_ORIGIN && requestUrl.origin !== env.ROAD_WEB_PUSH_ORIGIN) {
        return Response.json({ ok: false, code: 'ORIGIN_MISMATCH' }, { status: 403, headers });
      }
      if ((origin && origin !== requestUrl.origin) || request.headers.get('Sec-Fetch-Site') === 'cross-site'
          || (request.method !== 'GET' && origin !== requestUrl.origin)) {
        return Response.json({ ok: false, code: 'ORIGIN_MISMATCH' }, { status: 403, headers });
      }
      const collector = alertCollectionStub(env);
      if (!collector) return Response.json({ ok: false, code: 'PUSH_UNAVAILABLE' }, { status: 503, headers });
      try {
        const internal = new URL('https://collector.internal');
        internal.pathname = pathname.slice(4);
        internal.search = requestUrl.search;
        return await collector.fetch(new Request(internal, request));
      } catch {
        return Response.json({ ok: false, code: 'PUSH_UNAVAILABLE' }, { status: 503, headers });
      }
    }
    const alertDashboard = pathname === '/api/alert-collection/dashboard';
    if ((alertDashboard || ['/api/alert-collection', '/api/alert-collection/history', '/api/alert-collection/warning-notices'].includes(pathname)) && request.method !== 'OPTIONS') {
      if (request.method !== 'GET') return jsonResponse(request, env, 405, { ok: false }, { Allow: 'GET' });
      if (alertDashboard && env.ALERT_COLLECTION_READS !== '1') {
        const headers = buildCorsHeaders(request, env);
        headers.set('Cache-Control', 'no-store');
        return new Response(null, { status: 204, headers });
      }
      const collector = alertCollectionStub(env);
      if (!collector) return jsonResponse(request, env, 503, { ok: false, code: 'COLLECTION_UNAVAILABLE' });
      const view = pathname === '/api/alert-collection' ? 'status' : pathname.split('/').at(-1);
      try {
        const response = await collector.fetch(`https://collector.internal/${view}${requestUrl.search}`, {
          headers: { 'If-None-Match': request.headers.get('If-None-Match') || '' }
        });
        const headers = buildCorsHeaders(request, env);
        headers.set('Cache-Control', 'no-store');
        if (response.headers.get('ETag')) headers.set('ETag', response.headers.get('ETag'));
        if (response.status !== 304) headers.set('Content-Type', 'application/json; charset=utf-8');
        return new Response(response.body, { status: response.status, headers });
      } catch {
        return jsonResponse(request, env, 503, { ok: false, code: 'COLLECTION_UNAVAILABLE' }, { 'Cache-Control': 'no-store' });
      }
    }

    // 광주대구선 RWIS·CCTV 대시보드는 /rwis, /api/rwis 아래로 위임합니다. (프리픽스 제거 후 전달)
    const rwisPrefix = matchRwisPrefix(pathname);
    if (rwisPrefix) {
      return handleRwisFetch(rewriteRwisRequest(request, requestUrl, rwisPrefix), env, ctx);
    }

    if (request.method === 'OPTIONS') {
      if (pathname.startsWith('/api/') || pathname === '/') {
        return new Response(null, { status: 204, headers: buildCorsHeaders(request, env) });
      }
      return jsonResponse(request, env, 405, { error: '허용되지 않는 요청' });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse(request, env, 405, { error: '허용되지 않는 요청' });
    }

    const roadLine = getRoadLineCode(env);

    if (pathname === '/' || pathname === '/api/health') {
      return jsonResponse(request, env, 200, {
        status: 'ok',
        runtime: 'cloudflare-workers',
        forecastConfigured: !!getServiceKey(env),
        radarConfigured: !!getRadarKey(env),
        roadConfigured: !!getRoadKey(env),
        cctvConfigured: isCctvConfigured(env),
        roadLine
      });
    }

    if (!pathname.startsWith('/api/')) {
      return jsonResponse(request, env, 404, { error: 'API를 찾지 못했습니다.' });
    }

    const clientIp = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';
    if (!allow(clientIp)) {
      return jsonResponse(request, env, 429, { error: '요청이 너무 많습니다. 잠시 후 다시 이용해 주세요.' });
    }

    if (pathname === '/api/cctv') {
      const refresh =
        requestUrl.searchParams.get('refresh') === '1' ||
        requestUrl.searchParams.get('refresh') === 'true' ||
        requestUrl.searchParams.get('hard') === '1';
      const cctvCacheKey = 'its-cctv-corridor';
      const cctvLastGoodKey = 'its-cctv-corridor-last-good';
      const cctvEdgeReq = edgeCacheRequest(new URL(requestUrl.origin + '/api/cctv'), false);
      const cctvLastGoodEdgeReq = new Request('https://bionda-edge-cache.internal/__last_good/cctv');
      const edgeCache = globalThis.caches?.default || null;

      const renew = (timeoutMs) => withInFlight(cctvCacheKey, async () => {
        const payload = await buildCctvPayload(env, fetch, timeoutMs);
        if (!payload.cctvs?.length) {
          throw Object.assign(new Error('ITS CCTV 목록이 비어 있습니다.'), { code: 'UPSTREAM_EMPTY' });
        }
        setCached(cctvCacheKey, payload, CCTV_CACHE_TTL_SECONDS * 1000);
        setCached(cctvLastGoodKey, payload, CCTV_STALE_MAX_SECONDS * 1000);
        if (edgeCache) {
          const bodyStr = JSON.stringify(payload);
          putEdgeCache(ctx, cctvEdgeReq, new Response(bodyStr, {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': `public, max-age=${CCTV_CACHE_TTL_SECONDS}`
            }
          }));
          putEdgeCache(ctx, cctvLastGoodEdgeReq, new Response(bodyStr, {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': `public, max-age=${CCTV_STALE_MAX_SECONDS}`
            }
          }));
        }
        return payload;
      });

      if (!refresh) {
        let cached = getCached(cctvCacheKey);
        if (!cached && edgeCache) {
          try { cached = await (await edgeCache.match(cctvEdgeReq))?.json(); } catch {}
        }
        const age = Math.floor((Date.now() - Date.parse(cached?.fetchedAt)) / 1000);
        const left = CCTV_CACHE_TTL_SECONDS - age;
        if (cached?.ok && age >= 0 && left > 0) {
          setCached(cctvCacheKey, cached, left * 1000);
          setCached(cctvLastGoodKey, cached, (CCTV_STALE_MAX_SECONDS - age) * 1000);
          // The dashboard checks every five minutes. Renew on the last poll before expiry.
          if (left <= 300 && ctx?.waitUntil && !getCached('cctv-renew-after')) {
            setCached('cctv-renew-after', true, 60000);
            ctx.waitUntil(renew().catch(() => {}));
          }
          return jsonResponse(request, env, 200, { ...cached, cache: 'HIT' }, {
            'X-Cache': 'HIT', 'Cache-Control': `public, max-age=${left}`
          });
        }
      }

      let payload;
      try {
        payload = await renew();
      } catch (err) {
        const code = (err && err.code) || 'UNKNOWN_ERROR';
        const status = code === 'ITS_API_KEY_MISSING' ? 500 : 502;
        if (code !== 'ITS_API_KEY_MISSING') {
          // Another isolate can have a newer directory. An expired memory
          // entry must never hide an eligible edge entry or extend a token.
          const candidates = [getCached(cctvLastGoodKey)];
          if (edgeCache) {
            for (const key of [cctvLastGoodEdgeReq, cctvEdgeReq]) {
              try { candidates.push(await (await edgeCache.match(key))?.json()); } catch {}
            }
          }
          const stalePayload = candidates.filter(data => {
            const ageMs = Date.now() - Date.parse(data?.fetchedAt);
            return data?.ok && data.cctvs?.some(c => c?.url) && ageMs >= 0 && ageMs < CCTV_STALE_MAX_SECONDS * 1000;
          }).sort((a, b) => Date.parse(b.fetchedAt) - Date.parse(a.fetchedAt))[0];
          if (stalePayload) {
            return jsonResponse(request, env, 200, { ...stalePayload, cache: 'STALE' }, {
              'X-Cache': 'STALE',
              'Cache-Control': 'no-store'
            });
          }
        }
        // 만료된 영상 주소를 재사용하지 않고, 직접 ITS 조회가 시간 초과된 경우에만 한 번 더 시도한다.
        if (!refresh && code === 'UPSTREAM_TIMEOUT' && !String(env.CCTV_SOURCE_URL || '').trim()
            && !getCached('cctv-retry-after')) {
          setCached('cctv-retry-after', true, 60000);
          try {
            const recovered = await renew(4000);
            return jsonResponse(request, env, 200, { ...recovered, cache: 'MISS' }, {
              'X-Cache': 'MISS', 'X-CCTV-Retry': '1', 'Cache-Control': `public, max-age=${CCTV_CACHE_TTL_SECONDS}`
            });
          } catch { /* 원래 시간 초과를 반환해 Pages의 동일 원천 재요청을 막는다. */ }
        }
        return jsonResponse(
          request,
          env,
          status,
          {
            ok: false,
            error: code,
            message: (err && err.message) || '알 수 없는 오류',
            detail: (err && err.detail) || null,
            hint:
              code === 'ITS_API_KEY_MISSING'
                ? 'Worker 시크릿 ITS_API_KEY를 설정한 뒤 다시 호출하세요. (wrangler secret put ITS_API_KEY)'
                : 'Cloudflare Workers에서 openapi.its.go.kr:9443 연결이 막히는 경우가 있습니다. 그때는 NAS나 GitHub Actions에서 같은 JSON을 주기적으로 받아 KV/R2/정적 호스팅에 올리고, Worker 환경변수 CCTV_SOURCE_URL 에 그 주소를 지정하세요. (README_cctv.md 참고)',
            at: new Date().toISOString()
          },
          { 'X-Cache': 'BYPASS' }
        );
      }

      const mode = refresh ? 'REFRESH' : 'MISS';
      return jsonResponse(request, env, 200, { ...payload, cache: mode }, {
        'X-Cache': mode,
        'Cache-Control': `public, max-age=${CCTV_CACHE_TTL_SECONDS}`
      });
    }

    if (pathname === '/api/short-term-12' && requestUrl.searchParams.get('view') === 'aws') {
      return serveAwsObservations(request, env, ctx, requestUrl);
    }

    // Check Edge Cache API (normalized radar key unless force / hard / refresh / refreshShort / refreshUltra / revalidate)
    const isForced = requestUrl.searchParams.get('force') === '1' || requestUrl.searchParams.get('refresh') === '1';
    const isHard = requestUrl.searchParams.get('hard') === '1';
    const isRevalidate = requestUrl.searchParams.get('revalidate') === '1';
    const bypassNow = isForced || isHard;
    const bypassEdge = bypassNow || isRevalidate || requestUrl.searchParams.get('refreshShort') === '1' || requestUrl.searchParams.get('refreshUltra') === '1';
    const cacheKeyReq = edgeCacheRequest(requestUrl, pathname === '/api/radar');
    if (!bypassEdge) {
      const edgeHit = await matchEdgeCache(request, env, cacheKeyReq);
      if (edgeHit && pathname === '/api/road-obs' && request.method === 'GET') {
        const line = requestUrl.searchParams.get('line') || roadLine;
        const cached = await edgeHit.clone().json().catch(() => null);
        if (cached?.stations) {
          const best = mergeRoadReadings(getCached('road-obs-last-good|' + line), cached);
          return jsonResponse(request, env, 200, best, { 'Cache-Control': 'no-store' });
        }
      }
      if (edgeHit && (pathname !== '/api/short-term-12' || request.method === 'HEAD')) return edgeHit;
      if (edgeHit) {
        try {
          const cached = withForecastFreshness(await edgeHit.json());
          if (cached.sources?.freshness?.status === 'fresh' && !cached.sources.freshness.servedFromLastGood) {
            return jsonResponse(request, env, edgeHit.status, cached, {
              'Cache-Control': edgeHit.headers.get('Cache-Control') || 'no-store',
              'X-Bionda-Cache': 'HIT-FRESH'
            });
          }
        } catch { /* Re-fetch when the cached body is invalid. */ }
      }
    }

    if (pathname === '/api/forecast') {
      const lat = Number(requestUrl.searchParams.get('lat'));
      const lon = Number(requestUrl.searchParams.get('lon'));
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < 32 || lat > 39.5 || lon < 124 || lon > 132) {
        return jsonResponse(request, env, 400, { error: '유효한 국내 위도·경도를 입력해 주세요.' });
      }
      if (!getServiceKey(env)) {
        return jsonResponse(request, env, 503, { code: 'KEY_MISSING', error: '운영자가 기상청 예보 API 키를 등록하지 않았습니다.' });
      }
      try {
        const value = await forecast(env, lat, lon, bypassNow);
        const res = jsonResponse(request, env, 200, value, {
          'Cache-Control': bypassNow ? 'no-store' : 'public, max-age=60, s-maxage=300, stale-while-revalidate=600'
        });
        if (!bypassNow) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/overview-bundle') {
      if (!getServiceKey(env) && !getRoadKey(env)) {
        return jsonResponse(request, env, 503, { code: 'KEY_MISSING', error: '운영자가 기상청 API 키를 등록하지 않았습니다.' });
      }
      try {
        const line = requestUrl.searchParams.get('line') || roadLine;
        const roadNum = requestUrl.searchParams.get('roadNum') || '012';
        const placesParam = requestUrl.searchParams.get('places') || '';
        const value = await fetchOverviewBundle(env, { placesParam, line, roadNum, force: bypassNow, hard: isHard }, ctx);
        const noCacheBundle = bypassNow || value.roadObsStale || !value.roadStations?.length;
        const res = jsonResponse(request, env, 200, value, {
          'Cache-Control': noCacheBundle ? 'no-store' : 'public, max-age=30, s-maxage=45'
        });
        if (!noCacheBundle) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/short-term-12') {
      if (!getServiceKey(env)) {
        return jsonResponse(request, env, 503, { code: 'KEY_MISSING', error: '운영자가 기상청 예보 API 키를 등록하지 않았습니다.' });
      }
      const ua = request.headers.get('user-agent') || '';
      const isArchivalBot = /Bionda-(Night-Weather|Briefing)/i.test(ua);
      const lastGoodEdgeReq = new Request(WORKER_HOURLY_LAST_GOOD_URL);
      const computeAndCacheFreshShort12 = async ({ force = false, refreshShort = false, refreshUltra = false, hard = false } = {}) => {
        const fetched = await fetchShortTerm12(env, { force, refreshShort, refreshUltra, hard, revalidate: isRevalidate }, ctx);
        const nowMs = Date.now();
        const value = withForecastFreshness(fetched, nowMs);
        const kstNow = kst(nowMs);
        const kstMin = kstNow.getUTCMinutes();
        const kstSec = kstNow.getUTCSeconds();
        const secsToHour = Math.max(5, Math.ceil((3600000 - (nowMs % 3600000)) / 1000));
        // 35분(HH:35:00) 및 매 10분 초단기 격자 개방 경계(:05, :15, :25, :35, :45, :55)에 맞춰 Edge/Browser 캐시 상한 제한
        const minsPast35 = kstMin < 35 ? (35 - kstMin) * 60 : 3600;
        const mod10 = kstMin % 10;
        const minsToNextVsrt = mod10 < 5 ? (5 - mod10) : (15 - mod10);
        const secsToNextVsrt = Math.max(30, minsToNextVsrt * 60 - kstSec);
        const expectedShortIso = isoKst(baseShort(nowMs));
        const expectedUltraIso = isoKst(baseUltra(nowMs));
        const pendingShortRelease = !value?.sources?.shortBase || Date.parse(value.sources.shortBase) < Date.parse(expectedShortIso);
        const pendingUltraRelease = value?.sources?.provider !== 'weather.go.kr'
          && (!value?.sources?.ultraBase || Date.parse(value.sources.ultraBase) < Date.parse(expectedUltraIso));
        const completeRegions = (value?.regions || []).filter(r => Array.isArray(r.hours) && r.hours.length > 0).length;
        const isMixed = Boolean(value?.sources?.mixedGeneration);
        const capSec = (pendingShortRelease || pendingUltraRelease || isMixed || value.sources?.freshness?.stale) ? 45 : 300;
        const maxAge = Math.min(isMixed ? 30 : 180, secsToHour, minsPast35, secsToNextVsrt, capSec);
        const sMaxAge = Math.min(300, secsToHour, minsPast35, secsToNextVsrt, capSec);
        if (canPromoteForecastSnapshot(value)) {
          let previous;
          try { previous = await (await globalThis.caches?.default?.match(lastGoodEdgeReq))?.json(); } catch {}
          if (canPromoteForecastSnapshot(value, previous)) putEdgeCache(ctx, lastGoodEdgeReq, new Response(JSON.stringify(value), {
            status: 200,
            headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=43200, s-maxage=43200' }
          }));
        }
        return { value, maxAge, sMaxAge, completeRegions, isMixed };
      };

      // 강제 업데이트(hard=1) 10분 쿨타임 게이트: Edge Cache 전용 메타 키 확인 -> 10분 이내면 KMA 재호출 없이 즉시 반환
      if (isHard) {
        const nowMs = Date.now();
        const hardMeta = await readWorkerHardMeta();
        const cd = evaluateHardRefreshCooldown(hardMeta, nowMs, SHORT_TERM_HARD_COOLDOWN_SEC);
        if (cd.active && hardMeta?.payload) {
          const aligned = alignShortTermSnapshotToNow(hardMeta.payload, nowMs, { maxAgeMs: 12 * 3600000 }) || hardMeta.payload;
          return jsonResponse(request, env, 200, attachHardRefreshMeta(aligned, cd), {
            'Cache-Control': 'no-store',
            'X-Bionda-Cache': 'HARD-COOLDOWN'
          });
        }

        try {
          const refreshed = await withInFlight('short12|hard-refresh', async () => {
            const { value, maxAge, sMaxAge, completeRegions, isMixed } = await computeAndCacheFreshShort12({
              force: true,
              refreshShort: true,
              refreshUltra: true,
              hard: true
            });
            const finalValue = value;
            const vsrt10mBase = finalValue?.sources?.vsrt10mBase || null;
            const hardSource = finalValue.sources?.provider === 'weather.go.kr'
              ? 'weather.go.kr' : (vsrt10mBase ? 'typ01-vsrt-10m+typ02' : 'typ02-force');
            const lastHardSuccessAt = new Date().toISOString();
            if (canPromoteForecastSnapshot(finalValue, hardMeta?.payload)) {
              storeWorkerHardMeta(ctx, {
                lastHardSuccessAt,
                source: hardSource,
                vsrt10mBase,
                payload: finalValue
              });
              if (!isMixed) {
                const freshEdgeKey = edgeCacheRequest(new URL('https://bionda-edge-cache.internal/api/short-term-12?roster=15'), false);
                putEdgeCache(ctx, freshEdgeKey, jsonResponse(request, env, 200, finalValue, {
                  'Cache-Control': `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=60`
                }));
              }
            }
            return attachHardRefreshMeta(finalValue, {
              active: false,
              cooldownSec: SHORT_TERM_HARD_COOLDOWN_SEC,
              cooldownRemainingSec: SHORT_TERM_HARD_COOLDOWN_SEC,
              lastHardSuccessAt,
              source: hardSource,
              vsrt10mBase
            });
          });
          return jsonResponse(request, env, 200, refreshed, {
            'Cache-Control': 'no-store',
            'X-Bionda-Cache': 'HARD-REFRESHED'
          });
        } catch (e) {
          let fallbackSnap = hardMeta?.payload || getCached('short12-global-last-good');
          if (!fallbackSnap) {
            try {
              const edgeSnap = await globalThis.caches?.default?.match(lastGoodEdgeReq);
              if (edgeSnap) fallbackSnap = await edgeSnap.json();
            } catch {}
          }
          if (fallbackSnap) {
            const aligned = alignShortTermSnapshotToNow(fallbackSnap, Date.now(), { maxAgeMs: 12 * 3600000 }) || fallbackSnap;
            return jsonResponse(request, env, 200, attachHardRefreshMeta(aligned, {
              active: false,
              cooldownSec: SHORT_TERM_HARD_COOLDOWN_SEC,
              cooldownRemainingSec: 0,
              lastHardSuccessAt: hardMeta?.lastHardSuccessAt || null,
              source: 'fallback-last-good',
              failedFallback: true
            }), {
              'Cache-Control': 'no-store',
              'X-Bionda-Cache': 'HARD-FALLBACK-LAST-GOOD'
            });
          }
          return jsonResponse(request, env, 502, { error: errMessage(e) });
        }
      }

      // Fresh 캐시 미적중 시: 직전 성공 공유 스냅샷(Last-Good)을 즉시 반환(<50ms)하고 백그라운드에서 KMA 최신화
      const freshMem = !bypassEdge && getCached(shortTerm12FreshCacheKey(Date.now()));
      const hasFreshMem = Boolean(freshMem && getForecastFreshness(freshMem).status === 'fresh' && !freshMem.sources?.servedFromLastGood);
      if (!bypassEdge && !hasFreshMem && !isArchivalBot) {
        let lastGood = getCached('short12-global-last-good');
        if (!lastGood) {
          try {
            const edgeSnap = await globalThis.caches?.default?.match(lastGoodEdgeReq);
            if (edgeSnap) {
              lastGood = await edgeSnap.json();
              if (lastGood?.ok) setCached('short12-global-last-good', lastGood, 12 * 3600000);
            }
          } catch {}
        }
        const nowMs = Date.now();
        const aligned = lastGood ? alignShortTermSnapshotToNow(lastGood, nowMs, { maxAgeMs: 12 * 3600000 }) : null;
        if (aligned) {
          if (ctx && typeof ctx.waitUntil === 'function' && nowMs >= workerHourlyRevalidateUntil) {
            workerHourlyRevalidateUntil = nowMs + 25000;
            const freshEdgeKey = edgeCacheRequest(new URL('https://bionda-edge-cache.internal/api/short-term-12?roster=15'), false);
            ctx.waitUntil((async () => {
              try {
                const { value, maxAge, sMaxAge, completeRegions, isMixed } = await computeAndCacheFreshShort12({ force: false });
                if (completeRegions >= 15 && !isMixed && value.sources?.freshness?.status === 'fresh' && canPromoteForecastSnapshot(value, lastGood)) {
                  putEdgeCache(null, freshEdgeKey, jsonResponse(request, env, 200, value, {
                    'Cache-Control': `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=60`
                  }));
                }
              } catch { /* Keep the retry interval when the source is still delayed. */ }
            })());
          }
          return jsonResponse(request, env, 200, aligned, {
            'Cache-Control': 'no-store',
            'X-Bionda-Cache': 'HIT-LAST-GOOD-SWR'
          });
        }
      }

      try {
        const rsParam = requestUrl.searchParams.get('refreshShort');
        const ruParam = requestUrl.searchParams.get('refreshUltra');
        const refreshShort = isHard ? true : (rsParam !== null ? rsParam === '1' : isForced);
        const refreshUltra = isHard ? true : (ruParam !== null ? ruParam === '1' : isForced);
        const { value, maxAge, sMaxAge, completeRegions, isMixed } = await computeAndCacheFreshShort12({
          force: bypassNow,
          refreshShort,
          refreshUltra,
          hard: isHard
        });
        const bypassAllCache = bypassNow || refreshShort || refreshUltra || completeRegions < 15
          || value.sources?.freshness?.status !== 'fresh' || value.sources?.servedFromLastGood;
        const freshCacheReq = isRevalidate
          ? edgeCacheRequest(new URL('https://bionda-edge-cache.internal/api/short-term-12?roster=15'), false)
          : cacheKeyReq;
        const res = jsonResponse(request, env, 200, value, {
          'Cache-Control': bypassAllCache ? 'no-store' : `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=60`,
          'X-Bionda-Cache': isRevalidate ? 'REVALIDATED' : (bypassAllCache ? 'BYPASS' : 'MISS-SEED')
        });
        if (!bypassAllCache) putEdgeCache(ctx, freshCacheReq, res);
        return res;
      } catch (e) {
        if (!bypassNow) {
          const fallbackSnap = getCached('short12-global-last-good');
          const aligned = fallbackSnap ? alignShortTermSnapshotToNow(fallbackSnap, Date.now(), { maxAgeMs: 12 * 3600000 }) : null;
          if (aligned) {
            return jsonResponse(request, env, 200, aligned, {
              'Cache-Control': 'no-store',
              'X-Bionda-Cache': 'FALLBACK-LAST-GOOD'
            });
          }
        }
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/road-obs') {
      if (!getRoadKey(env)) {
        return jsonResponse(request, env, 503, { code: 'ROAD_KEY_MISSING', error: '도로기상관측 API 키가 설정되지 않았습니다.' });
      }
      const line = requestUrl.searchParams.get('line') || roadLine;
      try {
        const value = await fetchRoadStations(env, line, bypassNow, ctx);
        const skipCache = bypassNow || Boolean(value?.stale || value?.partial);
        const res = jsonResponse(request, env, 200, value, {
          'Cache-Control': skipCache ? 'no-store' : 'public, max-age=30, s-maxage=45'
        });
        if (!skipCache) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/road-obs-trend') {
      if (!getRoadKey(env)) {
        return jsonResponse(request, env, 503, { code: 'ROAD_KEY_MISSING', error: '도로기상관측 API 키가 설정되지 않았습니다.' });
      }
      const line = requestUrl.searchParams.get('line') || roadLine;
      const hours = Number(requestUrl.searchParams.get('hours')) || 6;
      try {
        const value = await fetchRoadStationsTrend(env, line, hours, bypassNow, ctx);
        const res = jsonResponse(request, env, 200, value, {
          'Cache-Control': bypassNow ? 'no-store' : 'public, max-age=300, s-maxage=600, stale-while-revalidate=300'
        });
        if (!bypassNow) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/road-obs-history') {
      if (!getRoadKey(env)) {
        return jsonResponse(request, env, 503, { code: 'ROAD_KEY_MISSING', error: '도로기상관측 API 키가 설정되지 않았습니다.' });
      }
      const line = requestUrl.searchParams.get('line') || roadLine;
      const hours = Number(requestUrl.searchParams.get('hours')) || 12;
      const stepMin = Number(requestUrl.searchParams.get('stepMin')) || 30;
      const endMsRaw = requestUrl.searchParams.get('endMs');
      const endMs = endMsRaw !== null ? Number(endMsRaw) : Date.now();
      try {
        const value = await fetchRoadStationsHistoryChunk(env, { line, endMs, hours, stepMin, force: bypassNow, slotsParam: requestUrl.searchParams.get('slots') }, ctx);
        if (!value) return jsonResponse(request, env, 400, { code: 'ROAD_HISTORY_SLOTS_INVALID', error: '조회 시각을 확인해 주세요.' });
        const cacheable = !bypassNow && value.complete;
        const res = jsonResponse(request, env, 200, value, {
          'Cache-Control': cacheable ? 'public, max-age=120, s-maxage=300' : 'no-store'
        });
        if (cacheable) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/briefing') {
      try {
        const value = await buildLiveBriefingPayload(env, { force: bypassNow }, ctx);
        const res = jsonResponse(request, env, 200, value, {
          'Cache-Control': bypassNow ? 'no-store' : 'public, max-age=300, s-maxage=1800, stale-while-revalidate=600'
        });
        if (!bypassNow) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/data-health') {
      try {
        const value = await buildDataHealthPayload(env, request, { force: bypassNow }, ctx);
        const cacheHealth = !bypassNow && value.pipelines.roadObs.status === 'healthy' && !value.pipelines.warnings.stale;
        const res = jsonResponse(request, env, 200, value, {
          'Cache-Control': cacheHealth ? 'public, max-age=30, s-maxage=45' : 'no-store'
        });
        if (cacheHealth) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/road-risk' || pathname === '/api/rwis-map-risk') {
      if (!getRoadKey(env)) {
        return jsonResponse(request, env, 503, { code: 'ROAD_KEY_MISSING', error: '도로 위험기상정보 API 키가 설정되지 않았습니다.' });
      }
      const linksView = pathname === '/api/rwis-map-risk';
      const roadNum = requestUrl.searchParams.get('roadNum') || '012';
      if (linksView && roadNum !== '012') return jsonResponse(request, env, 400, { error: '지도 ZIP 지원 노선: 012' });
      try {
        const value = await fetchRoadRisk(env, roadNum, bypassNow);
        if (linksView) {
          const data = value.mapLinks;
          const headers = { 'Cache-Control': data ? 'public, max-age=45, s-maxage=60' : 'no-store' };
          const payload = data ? { ok: true, ...data } : { ok: false, code: 'FRG_UNAVAILABLE' };
          const status = data ? 200 : 503;
          const response = jsonResponse(request, env, status, payload, headers);
          if (data && !bypassNow) putEdgeCache(ctx, cacheKeyReq, response);
          return response;
        }
        const latRaw = requestUrl.searchParams.get('lat');
        const lonRaw = requestUrl.searchParams.get('lon');
        let out = value;
        if (latRaw !== null && lonRaw !== null) {
          const lat = Number(latRaw), lon = Number(lonRaw);
          if (Number.isFinite(lat) && Number.isFinite(lon)) {
            out = { ...value, customPlaceRisk: matchStationRiskForCoord(lat, lon, value.stationRisks, null, null, 6) };
          }
        }
        const skipRiskCache = bypassNow || Boolean(out?.stale);
        const res = jsonResponse(request, env, 200, out, {
          'Cache-Control': skipRiskCache ? 'no-store' : 'public, max-age=120, s-maxage=210'
        });
        if (!skipRiskCache) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/observation') {
      const lat = Number(requestUrl.searchParams.get('lat'));
      const lon = Number(requestUrl.searchParams.get('lon'));
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < 32 || lat > 39.5 || lon < 124 || lon > 132) {
        return jsonResponse(request, env, 400, { error: '유효한 국내 위도·경도를 입력해 주세요.' });
      }
      try {
        const precipView = requestUrl.searchParams.get('view') === 'precipitation';
        const grid = precipView ? latlonToGrid(lat, lon) : null;
        const obs = grid
          ? parseNcstValues(await fetchWithFallback(env, 'getUltraSrtNcst', grid, baseObservation(Date.now()), 60), grid)
          : await getObservationForPlace(env, lat, lon, bypassNow);
        const res = jsonResponse(request, env, 200, obs, {
          'Cache-Control': bypassNow ? 'no-store' : 'public, max-age=60, s-maxage=90'
        });
        if (!bypassNow) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/kma-cap') {
      const file = requestUrl.searchParams.get('file') || '';
      try {
        const xml = await fetchCapXml(file, bypassNow && !file);
        const headers = buildCorsHeaders(request, env);
        headers.set('Content-Type', 'application/xml; charset=utf-8');
        headers.set('Cache-Control', bypassNow ? 'no-store' : (file ? 'public, max-age=1800, s-maxage=1800' : 'public, max-age=60, s-maxage=60'));
        const res = new Response(request.method === 'HEAD' ? null : xml, { status: 200, headers });
        if (!bypassNow) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/warnings') {
      const placesParam = (requestUrl.searchParams.get('places') || '').trim();
      const name = (requestUrl.searchParams.get('name') || '').trim();
      const latRaw = requestUrl.searchParams.get('lat');
      const lonRaw = requestUrl.searchParams.get('lon');
      const lat = latRaw !== null ? Number(latRaw) : NaN;
      const lon = lonRaw !== null ? Number(lonRaw) : NaN;
      try {
        const parsedPlaces = placesParam ? parseOverviewPlacesParam(placesParam) : null;
        if (placesParam && (!parsedPlaces || !parsedPlaces.length)) {
          return jsonResponse(request, env, 400, { error: '조회할 유효한 국내 좌표가 없습니다.' });
        }
        const all = await fetchWrnNowList(env, bypassNow);
        const isStale = Boolean(all._stale);
        const hasSubZones = all.some(w => w.regUpKo && w.regKo !== w.regUpKo);
        const capPolyMap = (parsedPlaces || name) && hasSubZones ? await getCapPolygonMap(isHard) : new Map();
        const cacheCtrl = bypassNow || !all._checkedAt || isStale ? 'no-store' : 'public, max-age=55, s-maxage=90';

        if (parsedPlaces) {
          const items = {};
          for (const p of parsedPlaces) {
            items[p.key] = {
              name: p.name,
              warnings: sortWarnings(all.filter(w => warningMatchesPlace(w, p.name, p.lat, p.lon, capPolyMap)))
            };
          }
          const res = jsonResponse(
            request,
            env,
            200,
            { ok: true, mode: 'batch', warningsConfirmed: Boolean(all._checkedAt) && !isStale, updatedAt: all._checkedAt || null, stale: isStale, fromCollector: Boolean(all._fromCollector), items, totalNational: all.length },
            { 'Cache-Control': cacheCtrl }
          );
          if (all._checkedAt && !isStale && !bypassNow) putEdgeCache(ctx, cacheKeyReq, res);
          return res;
        }

        const matched = name
          ? all.filter(w => warningMatchesPlace(w, name, lat, lon, capPolyMap))
          : all;
        const res = jsonResponse(
          request,
          env,
          200,
          { ok: true, warningsConfirmed: Boolean(all._checkedAt) && !isStale, updatedAt: all._checkedAt || null, stale: isStale, fromCollector: Boolean(all._fromCollector), warnings: sortWarnings(matched), totalNational: all.length },
          { 'Cache-Control': cacheCtrl }
        );
        if (all._checkedAt && !isStale && !bypassNow) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/open-meteo') {
      const endpoint = requestUrl.searchParams.get('endpoint') === 'ensemble' ? 'ensemble' : 'forecast';
      const upstream = new URL(endpoint === 'ensemble' ? 'https://ensemble-api.open-meteo.com/v1/ensemble' : 'https://api.open-meteo.com/v1/forecast');
      for (const [k, v] of requestUrl.searchParams.entries()) {
        if (k !== 'endpoint' && k !== 'force' && k !== 'hard' && k !== 'refresh' && k !== 't') {
          upstream.searchParams.set(k, v);
        }
      }
      const cacheKey = `om|${upstream.toString()}`;
      const maxAge = endpoint === 'ensemble' ? 1800 : 180;
      const ttlMs = endpoint === 'ensemble' ? 30 * 60000 : 4 * 60000;
      const hit = !bypassNow ? getCached(cacheKey) : null;
      if (hit) {
        return jsonResponse(request, env, 200, hit, { 'Cache-Control': `public, max-age=${maxAge}, s-maxage=${maxAge}` });
      }
      try {
        const data = await withInFlight(bypassNow ? `${cacheKey}|bypass` : cacheKey, async () => {
          const r = await fetchWithTimeout(upstream.toString(), {}, 12000);
          if (r.status === 429) {
            const err = new Error('Open-Meteo 요청 한도 초과(429)');
            err.status = 429;
            throw err;
          }
          if (!r.ok) throw new Error(`Open-Meteo HTTP ${r.status}`);
          const parsed = await r.json();
          setCached(cacheKey, parsed, ttlMs);
          return parsed;
        });
        const res = jsonResponse(request, env, 200, data, {
          'Cache-Control': bypassNow ? 'no-store' : `public, max-age=${maxAge}, s-maxage=${maxAge}`
        });
        if (!bypassNow) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, e?.status === 429 ? 429 : 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/search') {
      const q = (requestUrl.searchParams.get('name') || '').trim();
      if (!q) return jsonResponse(request, env, 200, { results: [] });
      const cacheKey = `search|${q}`;
      const hit = getCached(cacheKey);
      if (hit) return jsonResponse(request, env, 200, hit, { 'Cache-Control': 'public, max-age=1800, s-maxage=1800' });
      try {
        const u = new URL('https://geocoding-api.open-meteo.com/v1/search');
        u.searchParams.set('name', q);
        u.searchParams.set('count', '12');
        u.searchParams.set('language', 'ko');
        u.searchParams.set('format', 'json');
        const r = await fetchWithTimeout(u.toString(), {}, 7000);
        const data = r.ok ? await r.json() : { results: [] };
        setCached(cacheKey, data, 30 * 60000);
        const res = jsonResponse(request, env, 200, data, { 'Cache-Control': 'public, max-age=1800, s-maxage=1800' });
        putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch {
        return jsonResponse(request, env, 200, { results: [] });
      }
    }

    if (pathname === '/api/radar') {
      if (!getRadarKey(env)) {
        return jsonResponse(request, env, 503, { code: 'RADAR_KEY_MISSING', error: '레이더 API 키가 설정되지 않았습니다.' });
      }
      const radarForce = bypassNow || requestUrl.searchParams.has('t') && isHard;
      try {
        const x = await radarImage(env, radarForce);
        const headers = buildCorsHeaders(request, env);
        headers.set('Content-Type', x.type);
        headers.set('Cache-Control', radarForce ? 'no-store' : 'public, max-age=240, s-maxage=240');
        const res = new Response(request.method === 'HEAD' ? null : x.bytes, { status: 200, headers });
        if (!radarForce) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    return jsonResponse(request, env, 404, { error: 'API를 찾지 못했습니다.' });
  }
};
