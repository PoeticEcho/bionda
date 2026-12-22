const test = require('node:test');
const assert = require('node:assert/strict');

test('예약 수집 최신본과 특보 개별 조회 지연을 구분하고 시각 불일치와 장기 지연은 숨기지 않는다', async () => {
  const { separateWarningProbe, summarizeServiceHealth } = await import('../public/rwis-scope.js');
  const now = Date.now();
  const probe = { fromCollector: true, stale: true, status: 'degraded', checkedAt: new Date(now).toISOString() };
  const head = { status: 'complete', stale: false, lastCompleteAt: now };
  const collector = { currentStatus: 'healthy', status: 'healthy', backlogStatus: 'healthy', sources: { warnings: head } };
  const warnings = separateWarningProbe(probe, collector, now);
  const health = summarizeServiceHealth({ warnings, alertCollector: collector });
  assert.equal(health.overallStatus, 'healthy');
  assert.equal(health.readStatus.warnings, 'degraded');
  assert.equal(warnings.stale, true);
  assert.match(health.impact, /개별 조회 지연/);
  assert.equal(separateWarningProbe(probe, collector, now + 180001), probe);
  assert.equal(separateWarningProbe({ ...probe, fromCollector: false }, collector, now).status, 'degraded');
  for (const change of [{ stale: true }, { status: 'failed' }, { lastCompleteAt: now - 1 }]) {
    assert.equal(separateWarningProbe(probe, { ...collector, sources: { warnings: { ...head, ...change } } }, now), probe);
  }
});

test('도로관측 동일 회차 0/7 재확인, 실제 시각 보존, 14208 단독 결측, 15분 경과 보호', async t => {
  const { default: worker, __resetWorkerCaches } = await import('../cloudflare/worker.js');
  const { summarizeRoadObservations } = await import('../public/rwis-scope.js');
  __resetWorkerCaches();
  t.after(__resetWorkerCaches);
  let now = Date.parse('2026-12-22T10:41:12+09:00');
  t.mock.method(Date, 'now', () => now);
  const ids = ['14206','14409','14207','14208','14209','14103','14410'];
  const stamps = [];
  let mode = 'recover';
  t.mock.method(globalThis, 'fetch', async url => {
    const tm = new URL(url).searchParams.get('tm1');
    stamps.push(tm);
    if (mode === 'rate-limit') return new Response(null, { status: 429 });
    const missing = mode === 'empty' || stamps.length === 1;
    return new Response(ids.map(id => {
      const temp = missing || (mode === 'partial' && id === '14208') ? -999 : 2.3;
      return [tm,id,'N','route','base',35.6,127.9,220,1,temp,3000,77,0,0,4.1,211,1,212,2,1014].join(',');
    }).join('\n'));
  });
  const get = async () => {
    const response = await worker.fetch(new Request('https://test/api/road-obs?line=14&force=1'), { KMA_ROAD_KEY: 'test' });
    return response.json();
  };
  const good = await get();
  assert.deepEqual(stamps, ['202612221040','202612221040']);
  assert.equal(summarizeRoadObservations(good).branchStationsActive, 7);
  now += 60000;
  mode = 'partial';
  const partial = await get();
  assert.deepEqual(summarizeRoadObservations(partial).missingRoadStationIds, ['14208']);
  now += 60000;
  mode = 'empty';
  const held = await get();
  assert.equal(held.tm1, good.tm1);
  assert.equal(held.missingBatchTm, '202612221042');
  assert.equal(held.servedFromLastGood, true);
  assert.ok(held.stations.every(row => row.held));
  assert.equal(summarizeRoadObservations(held).latestBranchStationsActive, 0);
  assert.equal(summarizeRoadObservations(held).status, 'degraded');
  const before = stamps.length;
  mode = 'rate-limit';
  assert.equal((await get()).servedFromLastGood, true);
  assert.equal(stamps.length, before + 1);
  mode = 'empty';
  now += 16 * 60000;
  const expired = await get();
  assert.equal(summarizeRoadObservations(expired).status, 'critical');
  assert.equal(expired.servedFromLastGood, undefined);
});

test('전국 지도 첫 로드만 일시 실패 시 1회 자동 재조회하고 429와 직전 지도는 재요청하지 않는다', async t => {
  const { loadNationwideRisk } = await import('../public/rwis-map-risk.js');
  const data = { ok: true, tmKst: new Date().toISOString(), levels: { a: 3 } };
  let code = 502, calls = 0, retries = 0;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, './api/rwis/nationwide');
    if (++calls === 2) {
      assert.equal(opts.cache, 'no-store');
      return Response.json(data);
    }
    return new Response(null, { status: code });
  });
  assert.deepEqual(await loadNationwideRisk(null, false, () => retries++), data);
  assert.equal(retries, 1);
  assert.equal(await loadNationwideRisk(data, false), null);
  code = 429;
  assert.equal(await loadNationwideRisk(null, false), null);
  assert.equal(calls, 4);
});

test('CCTV 502는 같은 서버의 30분 미만 목록만 재사용하고 만료 시각을 연장하지 않는다', async t => {
  const { fetchCctvDirectory } = await import('../public/cctv-request.js');
  let now = Date.now();
  const fresh = { ok: true, cctvs: [{ url: 'https://example.org/live' }], fetchedAt: new Date(now).toISOString() };
  t.mock.method(Date, 'now', () => now);
  let status = 200;
  t.mock.method(globalThis, 'fetch', async () => Response.json(status === 200 ? fresh : {}, { status }));
  const url = 'https://test/api/cctv';
  await fetchCctvDirectory(url);
  status = 502;
  now += 1799999;
  const restored = await (await fetchCctvDirectory(url + '?refresh=1')).json();
  assert.equal(restored.cache, 'STALE');
  assert.equal(restored.fetchedAt, fresh.fetchedAt);
  assert.equal((await fetchCctvDirectory('https://other/api/cctv')).status, 502);
  status = 429;
  assert.equal((await fetchCctvDirectory(url)).status, 429);
  status = 502;
  now++;
  assert.equal((await fetchCctvDirectory(url)).status, 502);
});

test('Pages 재확인에서 초단기 발표가 10분 뒤처지면 저장된 최신 15개소를 보존한다', async t => {
  const { servePagesShortTerm12 } = await import('../lib/hourly-roster.mjs');
  const snap = require('../public/api/short-term-12.json');
  const now = Date.parse(snap.regions[0].hours[0].time);
  t.mock.method(Date, 'now', () => now);
  const latest = { ...snap, updatedAt: new Date(now).toISOString(), sources: {
    ...snap.sources, ultraBase: new Date(now-600000).toISOString(), vsrt10mBase: null
  }};
  const old = { ...latest, sources: { ...latest.sources, ultraBase: new Date(now-1200000).toISOString() } };
  const context = { request: new Request('https://test/api/short-term-12?roster=15&revalidate=1') };
  const original = globalThis.caches;
  t.after(() => { if (original) globalThis.caches = original; else delete globalThis.caches; });
  globalThis.caches = { default: { match: async () => Response.json(latest) } };
  const response = await servePagesShortTerm12(context, async () => Response.json(old));
  const result = await response.json();
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(result.sources.ultraBase, latest.sources.ultraBase);
  assert.equal(result.sources.servedFromLastGood, true);
});

test('직전 실측 표시는 정상 관측이 들어오면 해제되고 상태 결측은 그대로 남는다', async () => {
  const { refreshObservationWithStations } = await import('../public/observations.js');
  const row = { stnId: '14208', tm: '202612221040', roadTemp: 2, surfaceState: null };
  const saved = refreshObservationWithStations({stnId: '14208'}, [{...row, held: true}]);
  assert.equal(saved.held, true);
  assert.equal(saved.surfaceState, null);
  assert.equal(refreshObservationWithStations(saved, [row]).held, false);
});
