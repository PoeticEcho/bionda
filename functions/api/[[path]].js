import { alignBoundForecast } from '../../lib/bound-forecast.mjs';
import { servePagesCctv } from '../../lib/cctv-pages.mjs';
import { getServiceKey, withForecastFreshness } from '../../lib/bionda-core.js';
import { completeBoundHourlyResponse, servePagesShortTerm12 } from '../../lib/hourly-roster.mjs';
import worker from '../../cloudflare/worker.js';
import { CARTO_TILE_PATH, getCartoKey, serveCartoTile } from '../../lib/carto-tiles.mjs';

const RETIRED_BRIEFING = new Set(['/api/briefing.json', '/api/briefing/index.json', '/api/latest.jpg']);

/**
 * Cloudflare Pages Functions (/api/*) 게이트웨이
 * - Service Binding(env.API_WORKER)이 연결되어 있으면 기존 bionda Worker(시크릿 보유)로 직접 0ms RPC 전달
 * - Pages 단독 환경변수만 설정된 경우 동일한 worker 모듈을 직접 실행
 */
export async function onRequest(context) {
  const url = new URL(context.request.url);
  if (RETIRED_BRIEFING.has(url.pathname)) {
    return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }
  if (url.pathname.startsWith(CARTO_TILE_PATH) && getCartoKey(context.env)) {
    return serveCartoTile(context.request, context.env, context);
  }
  const method = String(context.request?.method || 'GET').toUpperCase();
  if ((method === 'GET' || method === 'HEAD') && typeof context.next === 'function') {
    if (url.pathname === '/api/short-term-12.json') {
      const headers = new Headers(context.request.headers);
      for (const name of ['If-None-Match', 'If-Modified-Since', 'Range', 'If-Range']) headers.delete(name);
      const asset = await context.next(new Request(url, { method: 'GET', headers }));
      if (!asset.ok) return method === 'HEAD' ? new Response(null, asset) : asset;
      try {
        const body = withForecastFreshness(await asset.clone().json());
        const responseHeaders = new Headers(asset.headers);
        for (const name of ['content-length', 'content-encoding', 'etag', 'last-modified']) responseHeaders.delete(name);
        responseHeaders.set('Content-Type', 'application/json; charset=utf-8');
        responseHeaders.set('Cache-Control', 'no-store');
        return new Response(method === 'HEAD' ? null : JSON.stringify(body), { headers: responseHeaders });
      } catch {
        return method === 'HEAD' ? new Response(null, asset) : asset;
      }
    }
    if (/\.(?:json|png|jpe?g|webp|svg|txt)$/i.test(url.pathname)) return context.next();
  }
  if (method === 'GET' && url.pathname === '/api/cctv') {
    return servePagesCctv(context);
  }
  const hasBinding = typeof context.env?.API_WORKER?.fetch === 'function';
  if (hasBinding || ['/api/overview-bundle', '/api/forecast', '/api/short-term-12'].includes(url.pathname)) {
    const service = hasBinding ? context.env.API_WORKER : { fetch: req => worker.fetch(req, context.env, context) };
    if ((method === 'GET' || method === 'HEAD') && url.pathname === '/api/short-term-12' && url.searchParams.get('view') === 'aws') {
      return service.fetch(context.request);
    }
    const comparison = url.pathname === '/api/short-term-12';
    const bundle = url.pathname === '/api/overview-bundle';
    if (method === 'GET' && (comparison || bundle || url.pathname === '/api/forecast')) {
      async function loadComparison(request) {
        const params = new URL(request.url).searchParams;
        const explicitRefresh = ['force', 'hard', 'refresh', 'refreshShort', 'refreshUltra'].some(key => params.get(key) === '1');
        let bound;
        if (!explicitRefresh) {
          bound = await service.fetch(request).catch(() => null);
          if (bound?.ok) return completeBoundHourlyResponse(bound, request, service);
          if (!getServiceKey(context.env) && bound) return bound;
        }
        if (getServiceKey(context.env)) {
          const local = await worker.fetch(request, context.env, context);
          if (local.ok) return completeBoundHourlyResponse(local, request, service);
        }
        return completeBoundHourlyResponse(bound ?? await service.fetch(request), request, service);
      }
      if (comparison) return servePagesShortTerm12(context, loadComparison);
      let upstream;
      if (hasBinding && getServiceKey(context.env) && (!bundle || context.env.KMA_ROAD_KEY)) {
        upstream = await worker.fetch(context.request, context.env, context);
      }
      if (!upstream?.ok) upstream = await service.fetch(context.request);
      return alignBoundForecast(upstream, bundle, () => {
        const target = new URL('/api/short-term-12?roster=13', url);
        const request = new Request(target, { headers: context.request.headers });
        const load = servePagesShortTerm12({ ...context, request, waitUntil: context.waitUntil?.bind(context) }, loadComparison);
        // Do not hold up warnings or observations while the comparison cache is cold.
        context.waitUntil?.(load.catch(() => {}));
        let timer;
        const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), 2000); });
        return Promise.race([load, timeout]).finally(() => clearTimeout(timer));
      });
    }
    return service.fetch(context.request);
  }
  return worker.fetch(context.request, context.env, {
    waitUntil: p => context.waitUntil(p)
  });
}
