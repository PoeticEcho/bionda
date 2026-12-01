import { alignBoundForecast } from '../../lib/bound-forecast.mjs';
import { servePagesCctv } from '../../lib/cctv-pages.mjs';
import { getServiceKey } from '../../lib/bionda-core.js';
import { completeBoundHourlyResponse, servePagesShortTerm12 } from '../../lib/hourly-roster.mjs';
import worker from '../../cloudflare/worker.js';

const RETIRED_BRIEFING = new Set(['/api/briefing.json', '/api/briefing/index.json', '/api/latest.jpg']);

/**
 * Cloudflare Pages Functions (/api/*) 게이트웨이
 * - Service Binding(env.API_WORKER)이 연결되어 있으면 기존 bionda Worker(시크릿 보유)로 직접 0ms RPC 전달
 * - Pages 단독 환경변수만 설정된 경우 동일한 worker 모듈을 직접 실행
 */
export async function onRequest(context) {
  const method = String(context.request?.method || 'GET').toUpperCase();
  const url = new URL(context.request.url);
  if (RETIRED_BRIEFING.has(url.pathname)) {
    return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  if ((method === 'GET' || method === 'HEAD') && typeof context.next === 'function') {
    try {
      const { pathname } = url;
      if (/\.(?:json|png|jpe?g|webp|svg|txt)$/i.test(pathname)) {
        return context.next();
      }
    } catch {}
  }
  if (method === 'GET' && url.pathname === '/api/cctv') {
    return servePagesCctv(context);
  }
  if (context.env?.API_WORKER && typeof context.env.API_WORKER.fetch === 'function') {
    const service = context.env.API_WORKER;
    if (method === 'GET' && url.pathname === '/api/short-term-12' && url.searchParams.get('view') === 'aws') {
      if (getServiceKey(context.env)) return worker.fetch(context.request, context.env, context);
      const bypassAwsEdge = url.searchParams.get('force') === '1'
        || url.searchParams.get('refresh') === '1'
        || url.searchParams.get('hard') === '1';
      const edgeCache = globalThis.caches?.default;
      const awsCacheReq = new Request('https://bionda-edge-cache.internal/api/short-term-12?view=aws', { method: 'GET' });
      if (!bypassAwsEdge && edgeCache) {
        try {
          const hit = await edgeCache.match(awsCacheReq);
          if (hit) return new Response(hit.body, { status: hit.status, headers: hit.headers });
        } catch {}
      }
      const upstreamRes = await service.fetch(context.request);
      if (upstreamRes.ok && edgeCache) {
        try {
          const cloned = upstreamRes.clone();
          const parsed = await cloned.json();
          if (parsed?.ok !== false && Array.isArray(parsed?.regions) && parsed.regions.some(r => Boolean(r?.obsTimeKst))) {
            const headers = new Headers(upstreamRes.headers);
            headers.set('Cache-Control', 'public, max-age=0, s-maxage=90');
            const toStore = new Response(JSON.stringify(parsed), { status: 200, headers });
            const putTask = edgeCache.put(awsCacheReq, toStore.clone()).catch(() => {});
            if (typeof context.waitUntil === 'function') context.waitUntil(putTask);
            return toStore;
          }
        } catch {}
      }
      return upstreamRes;
    }
    const comparison = url.pathname === '/api/short-term-12';
    const bundle = url.pathname === '/api/overview-bundle';
    if (method === 'GET' && (comparison || bundle || url.pathname === '/api/forecast')) {
      async function loadComparison(request) {
        if (getServiceKey(context.env)) {
          const local = await worker.fetch(request, context.env, context);
          if (local.ok) return completeBoundHourlyResponse(local, request, service);
        }
        return completeBoundHourlyResponse(await service.fetch(request), request, service);
      }
      if (comparison) return servePagesShortTerm12(context, loadComparison);
      if (getServiceKey(context.env) && (!bundle || context.env.KMA_ROAD_KEY)) {
        const local = await worker.fetch(context.request, context.env, context);
        if (local.ok) return local;
      }
      const upstream = await service.fetch(context.request);
      return alignBoundForecast(upstream, bundle, () => {
        const target = new URL('/api/short-term-12?roster=13', url);
        return loadComparison(new Request(target, { headers: context.request.headers }));
      });
    }
    return service.fetch(context.request);
  }
  return worker.fetch(context.request, context.env, {
    waitUntil: p => context.waitUntil(p)
  });
}
