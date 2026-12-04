const NON_ASSET_DESTINATIONS = new Set(['', 'empty', 'document', 'frame', 'iframe']);

function notFound(request) {
  return new Response(request.method === 'HEAD' ? null : 'Not Found\n', {
    status: 404,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    }
  });
}

function isAssetRequest(pathname, request) {
  const destination = request.headers.get('Sec-Fetch-Dest') || '';
  if (!NON_ASSET_DESTINATIONS.has(destination)) return true;
  const filename = pathname.replace(/\/$/, '').split('/').pop();
  return filename.includes('.') && !/\.html?$/i.test(filename);
}

export async function onRequest({ request, next }) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(request.url).pathname);
  } catch {
    return notFound(request);
  }
  if (/[<>\\\x00-\x1f\x7f]/.test(pathname)) return notFound(request);

  const response = await next();
  // Pages uses 404.html for all missing assets, including stylesheet and script requests.
  if (response.status === 404 && response.headers.get('Content-Type')?.startsWith('text/html') &&
      isAssetRequest(pathname, request)) {
    return notFound(request);
  }
  return response;
}
