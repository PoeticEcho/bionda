const assert = require('node:assert/strict');
const test = require('node:test');
const { alignShortTermSnapshotToNow, applyVsrt10MinOverlay } = require('../lib/bionda-core');
const { getForecastFreshness, canPromoteForecastSnapshot } = require('../public/forecast-freshness');
const snapshot = require('../public/api/short-term-12.json');

test('reused 13:00 and midnight editions are evaluated at serving time', () => {
  const cases = [
    ['2026-12-01T13:00:52+09:00', '2026-12-01T05:00:00+09:00', '2026-12-01T06:30:00+09:00', '2026-12-01T07:20:52+09:00', '11:00', '12:30', 340],
    ['2026-12-02T00:00:39+09:00', '2026-12-01T11:00:00+09:00', '2026-12-01T13:30:00+09:00', '2026-12-01T13:37:04+09:00', '23:00', '23:30', 623],
    ['2026-12-02T08:00:00+09:00', '2026-12-02T02:00:00+09:00', '2026-12-02T02:30:00+09:00', '2026-12-02T03:16:52+09:00', '05:00', '07:30', 283],
    ['2026-12-02T08:11:00+09:00', '2026-12-02T02:00:00+09:00', '2026-12-02T02:30:00+09:00', '2026-12-02T03:16:52+09:00', '08:00', '07:30', 294]
  ];
  for (const [now, shortBase, ultraBase, updatedAt, expectedShort, expectedUltra, age] of cases) {
    const payload = {
      ...snapshot, updatedAt,
      sources: { shortBase, ultraBase, status: 'fresh' }
    };
    const result = alignShortTermSnapshotToNow(payload, Date.parse(now));
    assert(result?.ok);
    assert.equal(result.sources.status, 'stale-preserved');
    assert.equal(result.sources.freshness.stale, true);
    assert.equal(result.sources.servedFromLastGood, true);
    assert.equal(result.updatedAt, updatedAt);
    assert.equal(result.sources.freshness.ageMinutes, age);
    for (const [product, expected] of [['short', expectedShort], ['ultra', expectedUltra]]) {
      const clock = new Date(Date.parse(result.sources.freshness.products[product].expected) + 9 * 3600000);
      assert.equal(clock.toISOString().slice(11, 16), expected);
    }
  }
});

test('freshness respects individual releases and mixed editions cannot replace last-good', () => {
  const now = Date.parse('2026-12-02T00:06:40+09:00');
  const payload = {
    ...snapshot, updatedAt: new Date(now).toISOString(),
    sources: {
      shortBase: '2026-12-01T23:00:00+09:00',
      ultraBase: '2026-12-01T23:30:00+09:00',
      vsrt10mBase: '2026-12-01T23:50:00+09:00'
    }
  };
  assert.equal(getForecastFreshness(payload, now).status, 'fresh');
  const older = { ...payload, sources: { ...payload.sources, shortBase: '2026-12-01T20:00:00+09:00' } };
  const mixed = { ...payload, sources: { ...older.sources, mixedGeneration: true } };
  assert.equal(getForecastFreshness(older, now).status, 'stale', 'a newly rebuilt old edition is still stale');
  assert.equal(getForecastFreshness(mixed, now).status, 'mixed');
  assert.equal(canPromoteForecastSnapshot(mixed, payload), false);
  assert.equal(canPromoteForecastSnapshot(older, payload), false);
  assert.equal(canPromoteForecastSnapshot(payload, older), true);
  assert.equal(getForecastFreshness({ ...payload, regions: payload.regions.slice(1) }, now).status, 'partial');
  const nuri = { ...payload, sources: { provider: 'weather.go.kr', shortBase: payload.sources.shortBase,
    ultraBase: '2026-12-01T23:20:00+09:00' } };
  assert.equal(getForecastFreshness(nuri, now).status, 'fresh', '날씨누리 발표는 APIHub의 :30 회차를 따르지 않음');
  const diagnostics = require('../public/forecast-freshness');
  assert.equal(diagnostics.isOlderForecastEdition(nuri, payload), true, '같은 단기의 초단기 회귀 감지');
});

test('10-minute rain-only overlays preserve the hour’s temperature edition', () => {
  const source = structuredClone(snapshot);
  const r = source.regions[0];
  const [first, second] = r.hours;
  first.source = second.source = '초단기예보';
  const grid = `${r.grid.nx},${r.grid.ny}`;
  const timeKey = h => h.time.replace(/\D/g, '').slice(0, 10);
  const tmfcIso = '2026-12-01T23:50:00+09:00';
  const result = applyVsrt10MinOverlay(source, new Map([
    [timeKey(first), { PTY: new Map([[grid, 0]]) }],
    [timeKey(second), { T1H: new Map([[grid, second.temp + 1]]) }]
  ]), { tmfcIso, nowMs: Date.parse('2026-12-02T00:06:40+09:00') });
  assert.equal(result.regions[0].hours[0].temp, first.temp);
  assert.equal(result.regions[0].hours[0].temperatureSource, '초단기예보');
  assert.equal(result.regions[0].hours[0].temperatureBase, r.sources.ultra);
  assert.equal(result.regions[0].hours[1].temp, second.temp + 1);
  assert.equal(result.regions[0].hours[1].temperatureSource, 'vsrt-10m');
  assert.equal(result.regions[0].hours[1].temperatureBase, tmfcIso);
});

test('현재 발표 회차의 저장본은 신선도와 전달 상태를 각각 진단한다', async () => {
  const { evaluateShort13Health } = await import('../public/diagnostics.js');
  const now = Date.parse('2026-12-03T13:00:00+09:00');
  const payload = {
    ...snapshot,
    sources: { shortBase: '2026-12-03T11:00:00+09:00', ultraBase: '2026-12-03T12:30:00+09:00' }
  };
  assert.equal(evaluateShort13Health(payload, now).status, 'healthy');
  const lastGood = { ...payload, sources: { ...payload.sources, status: 'stale-preserved', servedFromLastGood: true } };
  const diagnostics = evaluateShort13Health(lastGood, now);
  assert.equal(diagnostics.status, 'degraded');
  assert.equal(diagnostics.freshness.status, 'fresh');
  assert.equal(diagnostics.freshness.servedFromLastGood, true);
  assert.equal(diagnostics.freshness.stale, false);
});

test('기본 예보 경로와 roster=15은 같은 Worker 캐시 회차를 읽는다', async t => {
  const { default: worker } = await import('../cloudflare/worker.js');
  const now = Date.parse('2026-12-03T22:33:22+09:00');
  t.mock.timers.enable({ apis: ['Date'], now });
  const fallback = {
    ...snapshot,
    updatedAt: '2026-12-03T22:11:54+09:00',
    sources: { provider: 'weather.go.kr', shortBase: '2026-12-03T20:00:00+09:00',
      ultraBase: '2026-12-03T21:50:00+09:00', servedFromLastGood: true }
  };
  const fresh = {
    ...snapshot,
    updatedAt: '2026-12-03T22:33:15+09:00',
    sources: { provider: 'weather.go.kr', shortBase: '2026-12-03T20:00:00+09:00',
      ultraBase: '2026-12-03T22:10:00+09:00' }
  };
  const values = new Map([
    ['/api/short-term-12', fallback],
    ['/api/short-term-12?roster=15', fresh]
  ]);
  const seen = [];
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {
    async match(key) {
      const { pathname, search } = new URL(key.url);
      const path = pathname + search;
      seen.push(path);
      return values.has(path) ? Response.json(values.get(path)) : undefined;
    }
  } } });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, 'caches', descriptor);
    else delete globalThis.caches;
  });
  for (const route of values.keys()) {
    const response = await worker.fetch(new Request('https://test.local' + route));
    const payload = await response.json();
    assert.equal(payload.updatedAt, fresh.updatedAt);
    assert.equal(payload.sources.ultraBase, fresh.sources.ultraBase);
    assert.equal(payload.sources.status, 'fresh');
  }
  assert.deepEqual(seen, ['/api/short-term-12?roster=15', '/api/short-term-12?roster=15']);
});

test('진단은 과거 특보 미복구와 현재 수신 또는 예약 실행 지연을 구별한다', async () => {
  const { summarizeAlertCollector } = await import('../public/rwis-scope.js');
  const now = Date.parse('2026-12-03T22:35:00+09:00');
  const report = {
    ok: true, scheduler: now, sources: { warnings: { status: 'complete' }, fsm: { status: 'complete' } },
    warningNotices: { status: 'complete', lastReceivedAt: now },
    warningHealth: { status: 'degraded', delayed: false, unresolved: 74 }
  };
  const latest = summarizeAlertCollector(report, now);
  assert.equal(latest.status, 'healthy');
  assert.equal(latest.backlogStatus, 'degraded');
  assert.equal(latest.warningBacklogOnly, true);
  for (const change of [
    { warningHealth: { ...report.warningHealth, delayed: true } },
    { warningNotices: { ...report.warningNotices, status: 'failed' } },
    { sources: { warnings: { status: 'failed' } } },
    { scheduler: now - 4 * 60000 }
  ]) {
    const summary = summarizeAlertCollector({ ...report, ...change }, now);
    assert.equal(summary.status, change.scheduler ? 'critical' : 'degraded');
    assert.equal(summary.warningBacklogOnly, false);
  }
});

test('retired assets return a real 404 without the HTML fallback', async () => {
  const api = await import('../functions/api/[[path]].js');
  const share = await import('../functions/share/[asset].js');
  const next = () => new Response('<html>Pages fallback</html>');
  for (const path of ['/api/briefing.json', '/api/briefing/index.json', '/api/latest.jpg']) {
    for (const method of ['GET', 'HEAD']) {
      const response = await api.onRequest({ request: new Request('https://test.local' + path, { method }), next });
      assert.equal(response.status, 404);
      assert.equal(await response.text(), '');
    }
  }
  for (const asset of ['morning.png', 'night.png', 'status.json']) {
    assert.equal(share.onRequest({ params: { asset }, next }).status, 404);
  }
  assert.equal(share.onRequest({ params: { asset: 'other.png' }, next }).status, 200);
});

test('Pages 정적 예보의 GET·HEAD는 발표시각을 유지하고 조회 시점의 신선도를 계산한다', async t => {
  const { onRequest } = await import('../functions/api/[[path]].js');
  t.mock.method(Date, 'now', () => Date.parse(snapshot.updatedAt) + 9 * 3600000);
  const invoke = method => onRequest({
    request: new Request('https://bionda.pages.dev/api/short-term-12.json?roster=15',
      { method, headers: { 'If-None-Match': '"legacy"' } }),
    env: {},
    next: request => {
      assert.equal(request.method, 'GET');
      assert.equal(request.headers.has('If-None-Match'), false);
      return Response.json(snapshot, { headers: { ETag: '"legacy"' } });
    }
  });
  const response = await invoke('GET');
  const payload = await response.json();
  assert.equal(payload.updatedAt, snapshot.updatedAt);
  assert.equal(payload.sources.shortBase, snapshot.sources.shortBase);
  assert.equal(payload.sources.freshness.status, 'stale');
  assert.equal(payload.sources.freshness.ageMinutes, 540);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.has('etag'), false);
  const head = await invoke('HEAD');
  assert.equal(head.headers.get('Cache-Control'), 'no-store');
  assert.equal(await head.text(), '');
});

test('특보 확인 10분 초과와 예약 수집 중단은 과거 복구 상태와 독립적인 중대 경고', async () => {
  const { summarizeAlertCollector, summarizeServiceHealth } = await import('../public/rwis-scope.js');
  const now = Date.now();
  const report = { ok: true, scheduler: now, sources: {}, warningNotices: { status: 'complete', lastReceivedAt: now },
    warningHealth: { delayed: false, unresolved: 82, lastCompleteAt: now } };
  const summarize = () => summarizeServiceHealth({ alertCollector: summarizeAlertCollector(report, now) });
  assert.equal(summarize().overallStatus, 'healthy');
  assert.equal(summarize().backlogStatus, 'degraded');
  report.warningHealth.lastCompleteAt -= 600001;
  assert.deepEqual(summarize().reasonCodes, ['WARNING_OVERDUE']);
  assert.equal(summarize().currentStatus, 'critical');
  report.scheduler -= 180001;
  assert.ok(summarize().reasonCodes.includes('SCHEDULER_OVERDUE'));
});
