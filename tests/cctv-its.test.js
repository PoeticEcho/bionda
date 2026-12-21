const test = require('node:test');
const assert = require('node:assert/strict');
const {
  CCTV_SITES,
  normalizeCctvName,
  findCctvArray,
  matchCctvLabel,
  buildCctvSites,
  buildItsCctvUrl,
  buildCctvPayload
} = require('../lib/cctv-its');

test('lib/cctv-its는 다양한 ITS JSON 구조(body.items.item, response.data, 평면 배열)를 해석하고 19개 지점을 매칭한다', () => {
  assert.equal(CCTV_SITES.length, 19);
  assert.equal(normalizeCctvName('논공교2 (상행)'), '논공교2');

  const sample1 = {
    response: {
      body: {
        items: {
          item: [
            { cctvname: '논공교2(상행)', cctvurl: 'https://live.example.com/a/playlist.m3u8', cctvformat: 'HLS', coordx: '128.42', coordy: '35.76' },
            { cctvname: '논공교2(하행)', cctvurl: 'https://live.example.com/b/playlist.m3u8', cctvformat: 'HLS', coordx: '128.42', coordy: '35.76' },
            { cctvname: '번암교', cctvurl: 'https://live.example.com/c/playlist.m3u8', cctvformat: 'HLS', coordx: '127.54', coordy: '35.47' },
            { cctvname: '가조터널(외부대구)', cctvurl: 'https://live.example.com/d/playlist.m3u8', cctvformat: 'HLS', coordx: '128.05', coordy: '35.70' }
          ]
        }
      }
    }
  };

  const arr = findCctvArray(sample1);
  assert.equal(arr.length, 4);

  const normalized = arr.map((x) => ({
    name: x.cctvname,
    url: x.cctvurl,
    format: x.cctvformat,
    x: Number(x.coordx),
    y: Number(x.coordy)
  }));

  const mExact = matchCctvLabel('논공교2', normalized);
  assert.equal(mExact.mode, 'exact');
  assert.equal(mExact.items.length, 2);

  const mPartial = matchCctvLabel('가조터널', normalized);
  assert.equal(mPartial.mode, 'exact');
  assert.equal(mPartial.items.length, 1);

  const built = buildCctvSites(normalized);
  assert.equal(built.sites.length, 19);
  assert.equal(built.stats.sites, 19);
  assert.ok(built.stats.matchedLabels >= 4);
  assert.ok(built.stats.unmatchedLabels.includes('우명교'));

  const { normalizeCctvItem } = require('../lib/cctv-its');
  const upgraded = normalizeCctvItem({
    cctvname: '[광주대구선] 논공교2',
    cctvurl: 'http://cctvsec.ktict.co.kr/2812/sampleToken',
    cctvformat: 'HLS',
    coordx: '128.427',
    coordy: '35.7683'
  });
  assert.equal(upgraded.url, 'https://cctvsec.ktict.co.kr/2812/sampleToken');

  const itsUrl = buildItsCctvUrl('TEST_KEY');
  assert.match(itsUrl, /^https:\/\/openapi\.its\.go\.kr:9443\/cctvInfo\?/);
  assert.match(itsUrl, /type=ex/);
  assert.match(itsUrl, /cctvType=1/);
  assert.match(itsUrl, /getType=json/);
});

test('buildCctvPayload는 키 누락 시 ITS_API_KEY_MISSING, ITS 오류 헤더 시 ITS_API_ERROR를 반환한다', async () => {
  await assert.rejects(
    () => buildCctvPayload({}, async () => { throw new Error('should not fetch'); }),
    (err) => err && err.code === 'ITS_API_KEY_MISSING'
  );

  const fakeErrorFetch = async () => new Response(JSON.stringify({
    response: { header: { resultCode: '99', resultMsg: 'INVALID_KEY' }, body: { items: [] } }
  }), { status: 200 });

  await assert.rejects(
    () => buildCctvPayload({ ITS_API_KEY: 'bad-key' }, fakeErrorFetch),
    (err) => err && err.code === 'ITS_API_ERROR' && err.detail.resultCode === '99'
  );
});

test('Cloudflare Worker /api/cctv는 키 미설정 500, MISS→HIT 15분 캐시, ?refresh=1 갱신, CCTV_SOURCE_URL 및 health cctvConfigured를 정확히 처리한다', async () => {
  const { default: worker, __resetWorkerCaches } = await import('../cloudflare/worker.js');
  __resetWorkerCaches();

  // 1. /api/health without key
  const h0 = await worker.fetch(new Request('https://bionda.pages.dev/api/health'), {});
  const h0Json = await h0.json();
  assert.equal(h0Json.cctvConfigured, false);

  // 2. /api/cctv without key -> 500 ITS_API_KEY_MISSING
  const missingRes = await worker.fetch(new Request('https://bionda.pages.dev/api/cctv'), {});
  assert.equal(missingRes.status, 500);
  const missingJson = await missingRes.json();
  assert.equal(missingJson.ok, false);
  assert.equal(missingJson.error, 'ITS_API_KEY_MISSING');
  assert.equal(missingRes.headers.get('X-Cache'), 'BYPASS');

  // 3. Mock global fetch for CCTV_SOURCE_URL & verify MISS -> HIT -> REFRESH
  const origFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = async (url) => {
    fetchCalls += 1;
    assert.equal(String(url), 'https://example.internal/its.json');
    return new Response(JSON.stringify({
      response: {
        data: [
          { cctvname: '번암교', cctvurl: 'https://live14.exmobile.hscdn.com/livehttp/test/playlist.m3u8', cctvformat: 'HLS', coordx: 127.54, coordy: 35.47 },
          { cctvname: '논공교2(상행)', cctvurl: 'https://live14.exmobile.hscdn.com/livehttp/n1/playlist.m3u8', cctvformat: 'HLS', coordx: 128.42, coordy: 35.76 },
          { cctvname: '논공교2(하행)', cctvurl: 'https://live14.exmobile.hscdn.com/livehttp/n2/playlist.m3u8', cctvformat: 'HLS', coordx: 128.42, coordy: 35.76 }
        ]
      }
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  try {
    const env = { CCTV_SOURCE_URL: 'https://example.internal/its.json' };

    const h1 = await worker.fetch(new Request('https://bionda.pages.dev/api/health'), env);
    assert.equal((await h1.json()).cctvConfigured, true);

    const r1 = await worker.fetch(new Request('https://bionda.pages.dev/api/cctv'), env);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('X-Cache'), 'MISS');
    const j1 = await r1.json();
    assert.equal(j1.ok, true);
    assert.equal(j1.cache, 'MISS');
    assert.equal(j1.count, 3);
    assert.equal(j1.sites.length, 19);
    assert.equal(fetchCalls, 1);

    const r2 = await worker.fetch(new Request('https://bionda.pages.dev/api/cctv'), env);
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('X-Cache'), 'HIT');
    const j2 = await r2.json();
    assert.equal(j2.cache, 'HIT');
    assert.equal(fetchCalls, 1);

    const r3 = await worker.fetch(new Request('https://bionda.pages.dev/api/cctv?refresh=1'), env);
    assert.equal(r3.status, 200);
    assert.equal(r3.headers.get('X-Cache'), 'REFRESH');
    const j3 = await r3.json();
    assert.equal(j3.cache, 'REFRESH');
    assert.equal(fetchCalls, 2);
  } finally {
    globalThis.fetch = origFetch;
    __resetWorkerCaches();
  }
});

test('configured ITS source recovers from a failed custom mirror', async () => {
  let calls = 0;
  const payload = await buildCctvPayload({ CCTV_SOURCE_URL: 'https://example.org/mirror', ITS_API_KEY: 'test' }, async input => {
    calls++;
    if (new URL(input).hostname === 'example.org') return new Response(null, { status: 502 });
    assert.equal(new URL(input).hostname, 'openapi.its.go.kr');
    return Response.json({ response: { data: [{ cctvname: '야로대교1', cctvurl: 'https://example.org/live.m3u8' }] } });
  });
  assert.equal(calls, 2);
  assert.equal(payload.count, 1);
  assert.equal(payload.sites.find(s => s.id === 'hapcheon-seobuk').nearest.items.length, 1);
});

test('Pages serves the recent directory during a 502 and rejects expired or rate-limited fallback', async t => {
  const { onRequest } = await import('../functions/api/[[path]].js');
  const stored = new Map();
  const pending = [];
  t.mock.method(Date, 'now', () => now);
  let now = Date.parse('2026-11-20T18:00:00Z');
  const live = { ok: true, cctvs: [{ name: '야로대교1', url: 'https://example.org/live.m3u8' }],
    fetchedAt: new Date(now).toISOString() };
  let code = 200;
  const original = globalThis.caches;
  globalThis.caches = { default: {
    put: (key, res) => stored.set(key.url, res),
    match: async key => stored.get(key.url)?.clone(),
  } };
  t.after(() => { if (original) globalThis.caches = original; else delete globalThis.caches; });
  const ctx = {
    request: new Request('https://bionda.pages.dev/api/cctv'),
    env: { API_WORKER: { fetch: async () => Response.json(code === 200 ? live : {}, { status: code }) } },
    waitUntil: p => pending.push(p),
  };
  assert.equal((await onRequest(ctx)).status, 200);
  await Promise.all(pending);
  code = 502;
  ctx.request = new Request('https://bionda.pages.dev/api/cctv?refresh=1');
  const result = await onRequest(ctx);
  assert.equal(result.headers.get('X-Cache'), 'STALE');
  assert.equal((await result.json()).fetchedAt, live.fetchedAt);
  code = 429;
  assert.equal((await onRequest(ctx)).status, 429);
  code = 502;
  now += 30 * 60 * 1000;
  assert.equal((await onRequest(ctx)).status, 502);
});

test('Pages retries a failed binding using its configured CCTV source on the first visit', async t => {
  const { onRequest } = await import('../functions/api/[[path]].js');
  const { __resetWorkerCaches } = await import('../cloudflare/worker.js');
  __resetWorkerCaches();
  t.after(__resetWorkerCaches);
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(String(url), 'https://example.org/its.json');
    return Response.json([{ cctvname: '야로대교1', cctvurl: 'https://example.org/live.m3u8' }]);
  });
  const res = await onRequest({
    request: new Request('https://bionda.pages.dev/api/cctv'),
    env: { CCTV_SOURCE_URL: 'https://example.org/its.json',
      API_WORKER: { fetch: async () => new Response(null, { status: 502 }) } },
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).cctvs[0].name, '야로대교1');
});

test('CCTV 핫픽스: 18초 상류 타임아웃, Worker 30분 STALE 백업, UPSTREAM_TIMEOUT 시 Pages 중복 대기 차단을 검증한다', async t => {
  const { CCTV_UPSTREAM_TIMEOUT_MS, CCTV_STALE_MAX_SECONDS } = require('../lib/cctv-its');
  assert.equal(CCTV_UPSTREAM_TIMEOUT_MS, 18000);
  assert.equal(CCTV_STALE_MAX_SECONDS, 1800);

  const { default: worker, __resetWorkerCaches } = await import('../cloudflare/worker.js');
  const { onRequest } = await import('../functions/api/[[path]].js');
  __resetWorkerCaches();
  t.after(__resetWorkerCaches);

  let now = Date.parse('2026-11-28T15:00:00Z');
  t.mock.method(Date, 'now', () => now);

  // 1) Worker /api/cctv: 정상 수신 후 16분 경과(15분 fresh 만료) 시 상류 타임아웃 발생 -> 30분 내 Last-Good STALE 즉시 복구!
  let failUpstream = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    if (failUpstream) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    return Response.json({
      response: {
        data: [
          { cctvname: '야로대교1', cctvurl: 'https://cctvsec.ktict.co.kr/live/yaro1.m3u8', cctvformat: 'HLS', coordx: 128.17, coordy: 35.70 }
        ]
      }
    });
  };
  try {
    const env = { ITS_API_KEY: 'test-key' };
    const r1 = await worker.fetch(new Request('https://bionda.pages.dev/api/cctv'), env);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('X-Cache'), 'MISS');

    now += 13 * 60 * 1000;
    failUpstream = true;
    const renewals = [];
    const ctx = { waitUntil: promise => renewals.push(promise) };
    for (let i = 0; i < 2; i++) {
      const hit = await worker.fetch(new Request('https://bionda.pages.dev/api/cctv'), env, ctx);
      assert.equal(hit.headers.get('X-Cache'), 'HIT');
      assert.equal(hit.headers.get('Cache-Control'), 'public, max-age=120');
    }
    assert.equal(renewals.length, 1);
    await Promise.all(renewals);
    // 실패한 사전 갱신이 15분/30분 기한을 연장하지 않는다.
    now += 3 * 60 * 1000;
    const r2 = await worker.fetch(new Request('https://bionda.pages.dev/api/cctv'), env);
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('X-Cache'), 'STALE');
    const j2 = await r2.json();
    assert.equal(j2.cache, 'STALE');
    assert.equal(j2.count, 1);

    // 31분 경과 시 ITS 스트림 토큰 만료 보호를 위해 STALE 거부(502)
    now += 16 * 60 * 1000;
    const r3 = await worker.fetch(new Request('https://bionda.pages.dev/api/cctv'), env);
    assert.equal(r3.status, 502);

    // 2) Pages servePagesCctv: bound가 UPSTREAM_TIMEOUT 반환 & CCTV_SOURCE_URL 미설정 시 local() 중복 호출 생략
    let localFetchCount = 0;
    globalThis.fetch = async () => {
      localFetchCount++;
      return Response.json({});
    };
    const pRes = await onRequest({
      request: new Request('https://bionda.pages.dev/api/cctv'),
      env: {
        ITS_API_KEY: 'same-key',
        API_WORKER: { fetch: async () => Response.json({ ok: false, error: 'UPSTREAM_TIMEOUT' }, { status: 502 }) }
      }
    });
    assert.equal(pRes.status, 502);
    assert.equal(localFetchCount, 0, 'bound가 이미 UPSTREAM_TIMEOUT일 때 동일 ITS로 local 중복 대기하면 안 됨');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('CCTV 재생 정지 감시는 사용자 일시정지·백그라운드·종료를 제외한다', async t => {
  const { watchCameraProgress } = await import('../public/cctv-request.js');
  let now = 0, tick, stopped = false, calls = 0;
  const doc = globalThis.document;
  globalThis.document = new EventTarget();
  t.after(() => { if (doc) globalThis.document = doc; else delete globalThis.document; });
  t.mock.method(globalThis, 'setInterval', fn => { tick = fn; return 42; });
  t.mock.method(globalThis, 'clearInterval', id => { stopped = id === 42; });
  t.mock.method(performance, 'now', () => now);
  const video = Object.assign(new EventTarget(), { currentTime: 1.25, paused: true });
  const cleanup = watchCameraProgress(video, () => calls++);
  now = 20000; tick();
  video.paused = false;
  document.hidden = true;
  now = 40000; tick();
  document.hidden = false;
  video.currentTime++;
  now = 50000; tick();
  now = 64999; tick();
  assert.equal(calls, 0);
  now++; tick();
  assert.equal(calls, 1);
  video.ended = true;
  now += 30000; tick();
  assert.equal(calls, 1);
  cleanup();
  assert.equal(stopped, true);
});

test('CCTV cold ITS timeout retries once, caches the recovery and never promotes an empty directory', async t => {
  const { default: worker, __resetWorkerCaches } = await import('../cloudflare/worker.js');
  __resetWorkerCaches();
  t.after(__resetWorkerCaches);
  const get = (suffix = '') => worker.fetch(new Request('https://bionda.pages.dev/api/cctv' + suffix), { ITS_API_KEY: 'test' });
  let calls = 0;
  const timeout = () => { throw new DOMException('timeout', 'AbortError'); };
  const upstream = t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1) timeout();
    return Response.json([{ cctvname: '야로대교1', cctvurl: 'https://example.org/test.m3u8' }]);
  });
  const retry = await get();
  assert.equal(retry.headers.get('X-CCTV-Retry'), '1');
  assert.equal((await retry.json()).count, 1);
  assert.equal((await get()).headers.get('X-Cache'), 'HIT');
  assert.equal(calls, 2);
  upstream.mock.mockImplementation(async () => Response.json([]));
  assert.equal((await get('?refresh=1')).headers.get('X-Cache'), 'STALE');
  assert.equal((await (await get()).json()).count, 1);

  __resetWorkerCaches();
  upstream.mock.mockImplementation(async () => timeout());
  upstream.mock.resetCalls();
  assert.equal((await get('?refresh=1')).status, 502);
  assert.equal(upstream.mock.callCount(), 1);
  assert.equal((await get()).status, 502);
  assert.equal(upstream.mock.callCount(), 3);
  assert.equal((await get()).status, 502);
  assert.equal(upstream.mock.callCount(), 4, 'retry suppressed within a minute');
});

test('상황판은 원본 수신 시각으로 만료 5분 전부터 갱신하고 STALE 수신 시 유효시간을 연장하지 않는다', async t => {
  const { cctvDirectoryAge } = await import('../public/cctv-request.js');
  const { default: worker, __resetWorkerCaches } = await import('../cloudflare/worker.js');
  __resetWorkerCaches();
  t.after(__resetWorkerCaches);
  const start = Date.parse('2026-12-20T18:15:11+09:00');
  let now = start;
  t.mock.method(Date, 'now', () => now);
  let hits = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json([
    { cctvname: '야로대교1', cctvurl: 'https://example.org/' + (++hits) + '.m3u8' }
  ]));
  const pending = [];
  const get = async () => (await worker.fetch(new Request('https://bionda.pages.dev/api/cctv'),
    { ITS_API_KEY: 'test' }, { waitUntil: task => pending.push(task) })).json();
  const initial = await get();
  now += 10 * 60000 - 1;
  assert.equal(cctvDirectoryAge(initial).refreshDue, false);
  now++;
  assert.equal(cctvDirectoryAge(initial).refreshDue, true);
  const hit = await get();
  assert.equal(hit.cache, 'HIT');
  assert.equal(hit.fetchedAt, initial.fetchedAt);
  assert.equal(pending.length, 1);
  await Promise.all(pending);
  assert.equal(hits, 2);
  now = start + 16.5 * 60000;
  const fresh = await get();
  assert.equal(cctvDirectoryAge(fresh).refreshDue, false);
  assert.notEqual(fresh.fetchedAt, initial.fetchedAt);
  const stale = { ...initial, cache: 'STALE' };
  assert.deepEqual(cctvDirectoryAge(stale), { refreshDue: true, stale: true, expired: false });
  now = start + 30 * 60000;
  assert.equal(cctvDirectoryAge(stale).expired, true);
  assert.equal(cctvDirectoryAge({ ...initial, fetchedAt: null }).expired, true);
});
