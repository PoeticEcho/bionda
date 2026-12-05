export const CARTO_TILE_PATH = '/api/rwis-map-tile/';
const cartoKeyRequiredHash = '69be4aecf9f814ba45d585801a5aa41e79b16fc88eafec5b1954a9f06a69e6be';
const cartoCacheControl = 'public, max-age=86400';

export function getCartoKey(env = {}) {
  return String(env.CARTO_API_KEY || env.carto_api_key || '').trim();
}

const cartoError = (status, error, upstreamStatus) => Response.json({ error, upstreamStatus }, {
  status, headers: { 'Cache-Control': 'no-store' },
});

export async function serveCartoTile(request, env, ctx) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  const url = new URL(request.url);
  const match = /^(?:(color)\/)?(0|[1-9]\d?)\/(0|[1-9]\d{0,5})\/(0|[1-9]\d{0,5})$/.exec(url.pathname.slice(CARTO_TILE_PATH.length));
  if (!url.pathname.startsWith(CARTO_TILE_PATH) || !match) return cartoError(404, 'TILE_NOT_FOUND');
  const [z, x, y] = match.slice(2).map(Number);
  if (z > 19 || x >= 2 ** z || y >= 2 ** z) return cartoError(404, 'TILE_NOT_FOUND');
  const key = getCartoKey(env);
  if (!key) return cartoError(503, 'CARTO_KEY_MISSING');

  const cache = globalThis.caches?.default;
  const cacheKey = new Request(url.origin + url.pathname);
  const cached = await cache?.match(cacheKey).catch(() => null);
  if (cached) return request.method === 'HEAD' ? new Response(null, { headers: cached.headers }) : cached;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const style = match[1] === 'color' ? 'rastertiles/voyager' : 'light_all';
    const tileUrl = new URL(`https://basemaps.cartocdn.com/${style}/${z}/${x}/${y}.png`);
    tileUrl.searchParams.set('key', key);
    const upstream = await fetch(tileUrl.toString(), {
      headers: { Accept: 'image/png', Referer: url.origin + '/' },
      signal: controller.signal,
      redirect: 'manual',
    });
    if (!upstream.ok || !/^image\/png(?:$|;)/i.test(upstream.headers.get('Content-Type') || '')) {
      await upstream.body?.cancel().catch(() => {});
      return cartoError(502, 'CARTO_TILE_UNAVAILABLE', upstream.status);
    }

    const body = await upstream.arrayBuffer();
    // CARTO returns the same 200 image at every coordinate when a key is missing or rejected.
    if (body.byteLength === 2049) {
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', body));
      const hash = [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
      if (hash === cartoKeyRequiredHash) return cartoError(502, 'CARTO_KEY_REJECTED');
    }
    const result = new Response(body, { headers: {
      'Content-Type': 'image/png',
      'Cache-Control': cartoCacheControl,
      'X-Content-Type-Options': 'nosniff',
    } });
    if (cache) {
      const write = cache.put(cacheKey, result.clone()).catch(() => {});
      if (ctx?.waitUntil) ctx.waitUntil(write);
      else await write;
    }
    return request.method === 'HEAD' ? new Response(null, { headers: result.headers }) : result;
  } catch {
    return cartoError(502, controller.signal.aborted ? 'CARTO_TILE_TIMEOUT' : 'CARTO_TILE_FETCH_FAILED');
  } finally {
    clearTimeout(timer);
  }
}
