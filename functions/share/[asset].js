const RETIRED_SHARE = new Set(['morning.png', 'night.png', 'status.json']);

export function onRequest(context) {
  if (!RETIRED_SHARE.has(context.params.asset)) return context.next();
  return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
}
