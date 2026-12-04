import assert from 'node:assert/strict';
import test from 'node:test';
import { onRequest } from '../functions/_middleware.js';

const origin = 'https://bionda.pages.dev';

test('Pages rejects malformed paths without rendering or reflecting the URL', async () => {
  for (const path of ['/%3C/h2%3E', '/bad%ZZ', '/bad%00', '/bad%5Cpath']) {
    const response = await onRequest({
      request: new Request(origin + path),
      next: () => assert.fail('malformed path reached the route handler')
    });
    assert.equal(response.status, 404);
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(await response.text(), 'Not Found\n');
  }
});

test('Pages returns plain 404 errors for missing assets and HTML 404 for missing pages', async () => {
  const missingPage = () => new Response('<h1>페이지를 찾을 수 없습니다</h1>', {
    status: 404,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  });
  for (const path of ['/not-found.css', '/nested/not-found.js', '/api/not-found.json', '/share/not-found.png']) {
    const response = await onRequest({ request: new Request(origin + path), next: missingPage });
    assert.equal(response.status, 404);
    assert.match(response.headers.get('Content-Type'), /^text\/plain\b/);
    assert.equal(await response.text(), 'Not Found\n');
  }
  const missingImage = await onRequest({
    request: new Request(origin + '/nested/missing', { method: 'HEAD', headers: { 'Sec-Fetch-Dest': 'image' } }),
    next: missingPage
  });
  assert.match(missingImage.headers.get('Content-Type'), /^text\/plain\b/);
  assert.equal(await missingImage.text(), '');
  for (const path of ['/not-found', '/nested/not-found.html']) {
    const response = missingPage();
    assert.equal(await onRequest({ request: new Request(origin + path), next: () => response }), response);
  }
});

test('Pages preserves successful assets, canonical redirects, and API responses', async () => {
  const cases = [
    [new Request(origin + '/hourly'), new Response('hourly')],
    [new Request(origin + '/rwis/?section=160'), Response.redirect(origin + '/rwis?section=160', 308)],
    [new Request(origin + '/styles.css'), new Response(null, { status: 304, headers: { ETag: '"style"' } })],
    [new Request(origin + '/api/short-term-12.json'), Response.json({ ok: true })],
    [new Request(origin + '/api/missing'), Response.json({ error: 'API를 찾지 못했습니다.' }, { status: 404 })],
    [new Request(origin + '/api/push/subscribe', { method: 'POST' }), Response.json({ ok: true })]
  ];
  for (const [request, response] of cases) {
    assert.equal(await onRequest({ request, next: () => response }), response);
  }
});
