import {
  SHORT_TERM_12_REGIONS,
  SHORT_TERM_HARD_COOLDOWN_SEC,
  SHORT_TERM_HARD_META_URL,
  buildShortTerm12Payload,
  summarizeHourlyWindow,
  alignShortTermSnapshotToNow,
  withForecastFreshness,
  canPromoteForecastSnapshot,
  isOlderForecastEdition,
  evaluateHardRefreshCooldown,
  attachHardRefreshMeta,
  kst
} from './bionda-core.js';
import { completeForecastRows, missingForecastIds } from '../public/hourly-point.js';

const PAGES_HOURLY_FRESH_URL = 'https://bionda-edge-cache.internal/__pages_hourly_v3/fresh/r15';
const PAGES_HOURLY_LAST_GOOD_URL = 'https://bionda-edge-cache.internal/__pages_hourly_v3/last-good/r15';
const LAST_GOOD_TTL_SEC = 12 * 3600;
const FIRST_RESPONSE_WAIT_MS = 1200;
const HARD_UPSTREAM_DEADLINE_MS = 18000; // 브라우저 26초 타임아웃 전에 Edge Last-Good 안전 폴백 보장
let pagesRevalidateUntil = 0;
let pagesHardMetaMem = null;

export function __resetPagesHourlyState() {
  pagesRevalidateUntil = 0;
  pagesHardMetaMem = null;
}

async function readPagesHardMeta(edgeCache) {
  if (edgeCache) {
    try {
      const hit = await edgeCache.match(new Request(SHORT_TERM_HARD_META_URL));
      if (hit) {
        const parsed = await hit.json();
        if (parsed?.lastHardSuccessAt && parsed?.payload?.ok) {
          pagesHardMetaMem = parsed;
          return parsed;
        }
      }
    } catch {}
  }
  return pagesHardMetaMem;
}

async function storePagesHardMeta(edgeCache, context, meta) {
  if (!meta?.lastHardSuccessAt || !meta?.payload?.ok) return;
  pagesHardMetaMem = meta;
  if (!edgeCache) return;
  const res = new Response(JSON.stringify(meta), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': `public, max-age=${LAST_GOOD_TTL_SEC}, s-maxage=${LAST_GOOD_TTL_SEC}`,
      'Access-Control-Allow-Origin': '*'
    }
  });
  const p = edgeCache.put(new Request(SHORT_TERM_HARD_META_URL), res).catch(() => {});
  if (context && typeof context.waitUntil === 'function') {
    context.waitUntil(p);
  } else {
    await p;
  }
}

function computeFreshHourlyTtlSec(nowMs = Date.now(), isPending = false) {
  const kstNow = kst(nowMs);
  const kstMin = kstNow.getUTCMinutes();
  const kstSec = kstNow.getUTCSeconds();
  const secsToHour = Math.max(5, Math.ceil((3600000 - (nowMs % 3600000)) / 1000));
  const secsTo35 = kstMin < 35 ? (35 - kstMin) * 60 : 3600;
  const mod10 = kstMin % 10;
  const minsToNextVsrt = mod10 < 5 ? (5 - mod10) : (15 - mod10);
  const secsToVsrt = Math.max(30, minsToNextVsrt * 60 - kstSec);
  const cap = isPending ? 45 : 240;
  return Math.max(10, Math.min(cap, secsToHour, secsTo35, secsToVsrt));
}

async function storeVerifiedPagesHourly(edgeCache, context, data, nowMs = Date.now()) {
  if (!edgeCache || !canPromoteForecastSnapshot(data)) return;
  let previous;
  try { previous = await (await edgeCache.match(new Request(PAGES_HOURLY_LAST_GOOD_URL)))?.json(); } catch {}
  if (!canPromoteForecastSnapshot(data, previous)) return;

  const cleanPayload = {
    ...data,
    sources: {
      ...(data.sources || {}),
      servedFromLastGood: false,
      revalidating: false
    }
  };
  const body = JSON.stringify(cleanPayload);
  const freshTtl = computeFreshHourlyTtlSec(nowMs, Boolean(data.sources?.freshness?.stale));

  const freshRes = new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': `public, max-age=60, s-maxage=${freshTtl}, stale-while-revalidate=60`,
      'Access-Control-Allow-Origin': '*'
    }
  });
  const lastGoodRes = new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': `public, max-age=${LAST_GOOD_TTL_SEC}, s-maxage=${LAST_GOOD_TTL_SEC}`,
      'Access-Control-Allow-Origin': '*'
    }
  });

  const writes = Promise.allSettled([
    edgeCache.put(new Request(PAGES_HOURLY_FRESH_URL), freshRes),
    edgeCache.put(new Request(PAGES_HOURLY_LAST_GOOD_URL), lastGoodRes)
  ]);
  if (context && typeof context.waitUntil === 'function') {
    context.waitUntil(writes);
  } else {
    await writes;
  }
}

export async function servePagesShortTerm12(context, loadFresh) {
  const request = context.request;
  const url = new URL(request.url);
  const isHard = url.searchParams.get('hard') === '1';
  const isForced = url.searchParams.get('force') === '1' || isHard || url.searchParams.get('refresh') === '1';
  const isBypass = isForced || url.searchParams.get('refreshShort') === '1' || url.searchParams.get('refreshUltra') === '1';
  const isRevalidate = url.searchParams.get('revalidate') === '1';
  const ua = request.headers.get('user-agent') || '';
  const isArchivalBot = /Bionda-(Night-Weather|Briefing)/i.test(ua);
  const edgeCache = globalThis.caches?.default || null;

  // 0) 강제 업데이트(hard=1) 10분 쿨타임 게이트: Edge Cache 전용 메타 키 확인 후 10분 이내면 KMA 재호출 없이 즉시 반환
  if (isHard) {
    const nowMs = Date.now();
    const hardMeta = await readPagesHardMeta(edgeCache);
    const cd = evaluateHardRefreshCooldown(hardMeta, nowMs, SHORT_TERM_HARD_COOLDOWN_SEC);
    if (cd.active && hardMeta?.payload) {
      const aligned = alignShortTermSnapshotToNow(hardMeta.payload, nowMs, { maxAgeMs: LAST_GOOD_TTL_SEC * 1000 }) || hardMeta.payload;
      const body = attachHardRefreshMeta(aligned, cd);
      return new Response(request.method === 'HEAD' ? null : JSON.stringify(body), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Bionda-Cache': 'HARD-COOLDOWN',
          'Access-Control-Allow-Origin': '*'
        }
      });
    }

    const deadlineMs = Math.max(50, Number(context?.hardUpstreamDeadlineMs) || HARD_UPSTREAM_DEADLINE_MS);
    const loadTask = Promise.resolve().then(() => loadFresh(request));
    let timerId = null;
    const raceResult = await Promise.race([
      loadTask.then(
        response => ({ timedOut: false, response }),
        error => ({ timedOut: false, response: null, error })
      ),
      new Promise(resolve => {
        timerId = setTimeout(() => resolve({ timedOut: true, response: null }), deadlineMs);
      })
    ]);
    if (timerId) clearTimeout(timerId);

    const persistHardResponse = async (resObj) => {
      const freshData = await resObj.clone().json();
      const doneMs = Date.now();
      const upstreamCd = freshData?.hardCooldown || null;
      const lastHardSuccessAt = upstreamCd?.lastHardSuccessAt || new Date(doneMs).toISOString();
      const hardSource = upstreamCd?.source || freshData?.sources?.hardSource || 'typ02-force';
      const vsrt10mBase = upstreamCd?.vsrt10mBase || freshData?.sources?.vsrt10mBase || null;
      const isUpstreamCooldown = Boolean(upstreamCd?.active);
      const remainSec = isUpstreamCooldown
        ? Math.max(1, Number(upstreamCd?.cooldownRemainingSec || SHORT_TERM_HARD_COOLDOWN_SEC))
        : SHORT_TERM_HARD_COOLDOWN_SEC;

      if (canPromoteForecastSnapshot(freshData, hardMeta?.payload)) {
        await storePagesHardMeta(edgeCache, context, {
          lastHardSuccessAt,
          source: hardSource,
          vsrt10mBase,
          payload: freshData
        });
        await storeVerifiedPagesHourly(edgeCache, context, freshData, doneMs);
      }
      return { freshData, lastHardSuccessAt, hardSource, vsrt10mBase, isUpstreamCooldown, remainSec };
    };

    if (!raceResult.timedOut && raceResult.response?.ok) {
      try {
        const { freshData, lastHardSuccessAt, hardSource, vsrt10mBase, isUpstreamCooldown, remainSec } = await persistHardResponse(raceResult.response);
        const outPayload = attachHardRefreshMeta(freshData, {
          active: isUpstreamCooldown,
          cooldownSec: SHORT_TERM_HARD_COOLDOWN_SEC,
          cooldownRemainingSec: remainSec,
          lastHardSuccessAt,
          source: hardSource,
          vsrt10mBase
        });
        const outHeaders = new Headers(raceResult.response.headers);
        for (const key of ['content-length', 'content-encoding', 'etag']) outHeaders.delete(key);
        outHeaders.set('Content-Type', 'application/json; charset=utf-8');
        outHeaders.set('Cache-Control', 'no-store');
        outHeaders.set('X-Bionda-Cache', isUpstreamCooldown ? 'HARD-COOLDOWN' : 'HARD-REFRESHED');
        return new Response(request.method === 'HEAD' ? null : JSON.stringify(outPayload), {
          status: 200,
          headers: outHeaders
        });
      } catch {}
      return raceResult.response;
    }

    // 상류 KMA가 18초 데드라인을 초과한 경우: 백그라운드(waitUntil)로 수신 완료·메타 저장을 이어가고 즉시 직전 정상본 반환
    if (raceResult.timedOut && context && typeof context.waitUntil === 'function') {
      context.waitUntil(
        loadTask
          .then(async lateRes => {
            if (lateRes?.ok) await persistHardResponse(lateRes);
          })
          .catch(() => {})
      );
    }

    // hard=1 상류 일시 지연 시에도 마지막 성공 강제갱신 기록 또는 Last-Good 스냅샷을 유지해 구 스냅샷 폴백 방지
    let fallbackSnap = hardMeta?.payload || null;
    if (!fallbackSnap && edgeCache) {
      try {
        const lg = await edgeCache.match(new Request(PAGES_HOURLY_LAST_GOOD_URL));
        if (lg) fallbackSnap = await lg.json();
      } catch {}
    }
    if (fallbackSnap) {
      const aligned = alignShortTermSnapshotToNow(fallbackSnap, Date.now(), { maxAgeMs: LAST_GOOD_TTL_SEC * 1000 }) || fallbackSnap;
      const body = attachHardRefreshMeta(aligned, {
        active: false,
        cooldownSec: SHORT_TERM_HARD_COOLDOWN_SEC,
        cooldownRemainingSec: 0,
        lastHardSuccessAt: hardMeta?.lastHardSuccessAt || null,
        source: raceResult.timedOut ? 'fallback-last-good-timeout' : 'fallback-last-good',
        failedFallback: true
      });
      return new Response(request.method === 'HEAD' ? null : JSON.stringify(body), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Bionda-Cache': 'HARD-FALLBACK-LAST-GOOD',
          'Access-Control-Allow-Origin': '*'
        }
      });
    }
    if (raceResult.response) return raceResult.response;
    return new Response(JSON.stringify({ ok: false, error: '기상청 단기예보 강제 갱신 응답이 지연되고 있습니다.' }), {
      status: 504,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*'
      }
    });
  }

  if (!edgeCache) {
    return loadFresh(request);
  }

  // 1) 유효 시간(:00 / :35 경계 내) Fresh Edge Cache 적중 시 즉시 반환 (~15ms)
  if (!isBypass && !isRevalidate) {
    try {
      const freshHit = await edgeCache.match(new Request(PAGES_HOURLY_FRESH_URL));
      if (freshHit) {
        const headers = new Headers(freshHit.headers);
        headers.set('X-Bionda-Cache', 'HIT-FRESH');
        const data = withForecastFreshness(await freshHit.json());
        if (data.sources?.freshness?.status === 'fresh' && !data.sources.freshness.servedFromLastGood) {
          // The shared cache is checked against the publication clock above.
          // Browser caches must not carry a previous edition through a boundary.
          headers.set('Cache-Control', 'no-store');
          for (const key of ['content-length', 'content-encoding', 'etag']) headers.delete(key);
          return new Response(request.method === 'HEAD' ? null : JSON.stringify(data), {
            status: freshHit.status,
            headers
          });
        }
      }
    } catch {}
  }

  // 2) 이미 시작하는 갱신을 잠시 기다린다. 늦으면 직전 발표를 표시하고 백그라운드에서 갱신한다.
  if (!isBypass && !isRevalidate && !isArchivalBot) {
    try {
      const lastGoodHit = await edgeCache.match(new Request(PAGES_HOURLY_LAST_GOOD_URL));
      if (lastGoodHit) {
        const snap = await lastGoodHit.json();
        const nowMs = Date.now();
        const aligned = alignShortTermSnapshotToNow(snap, nowMs, { maxAgeMs: LAST_GOOD_TTL_SEC * 1000 });
        if (aligned) {
          if (typeof context.waitUntil === 'function' && nowMs >= pagesRevalidateUntil) {
            pagesRevalidateUntil = nowMs + 25000;
            const bgUrl = new URL(request.url);
            bgUrl.searchParams.set('roster', '15');
            bgUrl.searchParams.set('revalidate', '1');
            const bgReq = new Request(bgUrl.toString(), { method: 'GET', headers: { Accept: 'application/json' } });
            const update = (async () => {
              const response = await loadFresh(bgReq);
              if (!response.ok) return null;
              const data = withForecastFreshness(await response.json());
              if (!canPromoteForecastSnapshot(data, snap) || data.sources.freshness.status !== 'fresh'
                  || data.sources.freshness.servedFromLastGood
                  || !SHORT_TERM_12_REGIONS.every(({ id }) => data.regions.some(r => r.id === id && r.hours?.length >= 6))) {
                return null;
              }
              return data;
            })().catch(() => null);
            context.waitUntil(update.then(data => data && storeVerifiedPagesHourly(edgeCache, null, data)));
            let timer;
            const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(null), FIRST_RESPONSE_WAIT_MS); });
            const fresh = await Promise.race([update, deadline]).finally(() => clearTimeout(timer));
            if (fresh) {
              return Response.json(fresh, { headers: {
                'Cache-Control': 'no-store',
                'X-Bionda-Cache': 'REVALIDATED',
                'Access-Control-Allow-Origin': '*'
              } });
            }
          }
          return new Response(request.method === 'HEAD' ? null : JSON.stringify(aligned), {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
              'X-Bionda-Cache': 'HIT-LAST-GOOD-SWR',
              'Access-Control-Allow-Origin': '*'
            }
          });
        }
      }
    } catch {}
  }

  // 3) 최초 콜드 시드 / 백그라운드 revalidate=1 / 수동 강제 갱신 시 원천 조회 후 Fresh + Last-Good 동시 갱신
  const response = await loadFresh(request);
  if (response.ok) {
    try {
      const freshData = withForecastFreshness(await response.clone().json());
      // A cold Worker may return a complete but older edition than Pages has.
      // Select by actual release times, including the ten-minute overlay.
      if (!isBypass && freshData?.ok && freshData.sources) {
        const saved = await edgeCache.match(new Request(PAGES_HOURLY_LAST_GOOD_URL));
        const previous = saved && await saved.json();
        if (previous && isOlderForecastEdition(freshData, previous)) {
          const aligned = alignShortTermSnapshotToNow(previous, Date.now(), { maxAgeMs: LAST_GOOD_TTL_SEC * 1000 });
          if (aligned) return Response.json(aligned, { headers: {
            'Cache-Control': 'no-store', 'X-Bionda-Cache': 'NEWER-LAST-GOOD',
            'Access-Control-Allow-Origin': '*'
          } });
        }
      }
      await storeVerifiedPagesHourly(edgeCache, context, freshData, Date.now());
    } catch {}
    const outHeaders = new Headers(response.headers);
    outHeaders.set('Cache-Control', 'no-store');
    outHeaders.set('X-Bionda-Cache', isRevalidate ? 'REVALIDATED' : (isBypass ? 'BYPASS' : 'MISS-SEED'));
    return new Response(request.method === 'HEAD' ? null : response.body, {
      status: response.status,
      headers: outHeaders
    });
  }

  // 상류 일시 502 장애 시에도 비강제 요청은 Last-Good 스냅샷으로 무중단 복구
  if (!isForced) {
    try {
      const fallbackHit = await edgeCache.match(new Request(PAGES_HOURLY_LAST_GOOD_URL));
      if (fallbackHit) {
        const snap = await fallbackHit.json();
        const aligned = alignShortTermSnapshotToNow(snap, Date.now(), { maxAgeMs: LAST_GOOD_TTL_SEC * 1000 });
        if (aligned) {
          return new Response(request.method === 'HEAD' ? null : JSON.stringify(aligned), {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
              'X-Bionda-Cache': 'FALLBACK-LAST-GOOD',
              'Access-Control-Allow-Origin': '*'
            }
          });
        }
      }
    } catch {}
  }

  return response;
}

export async function completeBoundHourlyResponse(response, request, service) {
  if (!response.ok) return response;
  const batch = await response.clone().json();
  if (!batch.ok || !Array.isArray(batch.regions) || !missingForecastIds(batch).length) return response;
  const url = new URL(request.url);
  const isForced = url.searchParams.get('force') === '1' || url.searchParams.get('hard') === '1';
  const regions = await completeForecastRows(batch, SHORT_TERM_12_REGIONS, new URL('/api/forecast', url),
    target => service.fetch(new Request(target, { headers: request.headers })), isForced, summarizeHourlyWindow);
  const result = buildShortTerm12Payload({ now: Date.parse(batch.updatedAt), regionResults: regions });
  const merged = {
    ...batch,
    ...result,
    sources: {
      ...(batch.sources || {}),
      ...(result.sources || {})
    }
  };
  const headers = new Headers(response.headers);
  for (const key of ['content-length', 'content-encoding', 'etag']) headers.delete(key);
  headers.set('Cache-Control', isForced ? 'no-store' : 'public, max-age=60, s-maxage=180, stale-while-revalidate=60');
  return new Response(JSON.stringify(withForecastFreshness(merged)), { headers });
}
