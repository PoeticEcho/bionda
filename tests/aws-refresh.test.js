const assert = require('node:assert/strict');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');

const minute = 60000;
const start = Date.parse('2026-12-03T13:10:00+09:00');
const endpoint = 'https://bionda.pages.dev/api/short-term-12?view=aws';
const keyEnv = { KMA_SERVICE_KEY: 'mock-aws-key' };
const header = '# YYMMDDHHMI STN WD1 WS1 WDS WSS WD10 WS10 TA RE RN-15m RN-60m RN-12H RN-DAY HM PA PS TD';

function awsTable(tm = '202612031309', temp = 8.3) {
  return new Response(`${header}\n${tm},264,0,0,0,0,0,0,${temp},0,0.0,0.0,0.0,0.0,90,1000,1000,2,=`);
}

function coordinatorStorage(t) {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  return {
    waitUntil() {},
    storage: {
      sql: {
        exec(query, ...args) {
          const statement = database.prepare(query);
          return query.startsWith('SELECT') ? statement.all(...args) : statement.run(...args);
        }
      },
      transactionSync(callback) {
        database.exec('BEGIN');
        try {
          const result = callback();
          database.exec('COMMIT');
          return result;
        } catch (error) {
          database.exec('ROLLBACK');
          throw error;
        }
      }
    }
  };
}

test('빈 캐시의 1·2·10·20·100개 Pages/Worker 일반·강제 요청은 AWS 전국 조회를 한 번 공유한다', async t => {
  const { AwsRefresh, default: worker, __resetWorkerCaches } = await import('../cloudflare/worker.js');
  const { onRequest } = await import('../functions/api/[[path]].js');
  t.mock.method(Date, 'now', () => start);
  let originCalls = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    assert.ok(url.pathname.endsWith('/nph-aws2_min'));
    originCalls++;
    await new Promise(resolve => setTimeout(resolve, 20));
    return awsTable();
  });
  for (const viewers of [1, 2, 10, 20, 100]) {
    __resetWorkerCaches();
    originCalls = 0;
    const ctx = coordinatorStorage(t);
    let aws = new AwsRefresh(ctx, keyEnv);
    const env = { ...keyEnv, AWS_REFRESH: { getByName(name) {
      assert.equal(name, 'kma-aws-r15');
      return { fetch: url => aws.fetch(new Request(url)) };
    } } };
    const request = index => new Request(endpoint + (index % 3 === 0 ? '&hard=1' : index % 3 === 1 ? '' : '&force=1'));
    const results = await Promise.all(Array.from({ length: viewers }, (_, index) => index % 2
      ? onRequest({ request: request(index), env: {
        ...keyEnv, API_WORKER: { fetch: req => worker.fetch(req, env) }
      } })
      : worker.fetch(request(index), env)));
    assert.equal(originCalls, 1, `${viewers}개 동시 요청`);
    for (const response of results) {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('Cache-Control'), 'public, max-age=0, s-maxage=90');
      const payload = await response.json();
      assert.equal(payload.regions.length, 15);
      assert.equal(payload.regions.find(row => row.id === 'hamyang').obsTemp, 8.3);
      assert.equal(payload.refreshedAt, new Date(start).toISOString());
    }
    aws = new AwsRefresh(ctx, keyEnv);
    assert.equal((await worker.fetch(request(0), env)).status, 200);
    assert.equal(originCalls, 1, 'DO가 재시작해도 완료된 회차를 재사용');
  }
});

test('새 AWS 갱신 중 일반 요청은 직전 정상본, 강제 요청은 같은 원천 갱신 결과를 사용한다', async t => {
  const { AwsRefresh } = await import('../cloudflare/worker.js');
  let now = start;
  let calls = 0;
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1) return awsTable();
    await pending;
    return awsTable('202612031311', 9.1);
  });
  const aws = new AwsRefresh(coordinatorStorage(t), keyEnv);
  const read = (wait = false) => aws.fetch(new Request(`https://aws.internal/snapshot${wait ? '?wait=1' : ''}`));
  await read();
  now += 2 * minute;
  const owner = read();
  const follower = read(true);
  const stale = await read();
  assert.equal(stale.headers.get('Cache-Control'), 'no-store');
  const previous = await stale.json();
  assert.equal(previous.refreshing, true);
  assert.equal(previous.servedFromLastGood, true);
  assert.equal(previous.regions.find(row => row.id === 'hamyang').obsTemp, 8.3);
  assert.equal(calls, 2);
  release();
  const responses = await Promise.all([owner, follower]);
  const bodies = await Promise.all(responses.map(response => response.json()));
  assert.deepEqual(bodies[0], bodies[1]);
  assert.equal(bodies[0].regions.find(row => row.id === 'hamyang').obsTemp, 9.1);
  assert.equal(calls, 2);
});

test('AWS 실패 후 재시도를 제한하고 자정 이후 전날 관측을 재사용하지 않는다', async t => {
  const { AwsRefresh } = await import('../cloudflare/worker.js');
  let now = Date.parse('2026-12-03T23:57:55+09:00');
  let calls = 0;
  let fail = false;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return fail ? new Response(null, { status: 503 }) : awsTable('202612032357');
  });
  const aws = new AwsRefresh(coordinatorStorage(t), keyEnv);
  const read = () => aws.fetch(new Request('https://aws.internal/snapshot?wait=1'));
  assert.equal((await read()).status, 200);
  now += 2 * minute;
  fail = true;
  const fallback = await read();
  assert.equal(fallback.status, 200);
  assert.equal(fallback.headers.get('Cache-Control'), 'no-store');
  assert.equal((await fallback.json()).servedFromLastGood, true);
  await read();
  assert.equal(calls, 3, 'APIHub와 날씨누리의 실패 후 즉시 재시도하지 않음');
  now += 6000;
  const afterMidnight = await read();
  assert.equal(afterMidnight.status, 502);
  assert.equal((await afterMidnight.json()).upstreamStatus, 503);
  assert.equal(calls, 5, '새 날짜는 독립적으로 갱신');
});

test('만료된 AWS 작업을 인계하면 이전 작업이 늦게 끝나도 새 관측을 덮어쓰지 않는다', async t => {
  const { AwsRefresh } = await import('../cloudflare/worker.js');
  let now = start;
  let release;
  let calls = 0;
  const pending = new Promise(resolve => { release = resolve; });
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async () => {
    if (++calls === 1) {
      await pending;
      return awsTable('202612031309', 8.3);
    }
    return awsTable('202612031310', 9.1);
  });
  const ctx = coordinatorStorage(t);
  const request = () => new Request('https://aws.internal/snapshot');
  const old = new AwsRefresh(ctx, keyEnv).fetch(request());
  now += 16001;
  const current = new AwsRefresh(ctx, keyEnv);
  const newer = await (await current.fetch(request())).json();
  release();
  assert.deepEqual(await (await old).json(), newer);
  assert.deepEqual(await (await current.fetch(request())).json(), newer);
  assert.equal(newer.regions.find(row => row.id === 'hamyang').obsTemp, 9.1);
  assert.equal(calls, 2);
});

test('AWS 공통 저장소 연결 실패로 Pages와 Worker가 각각 원천을 호출하지 않는다', async t => {
  const { default: worker } = await import('../cloudflare/worker.js');
  t.mock.method(globalThis, 'fetch', async () => assert.fail('AWS 원천에 우회 요청'));
  const response = await worker.fetch(new Request(endpoint + '&force=1'), {
    ...keyEnv, AWS_REFRESH: { getByName() { throw new Error('mock storage unavailable'); } }
  });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'AWS_REFRESH_UNAVAILABLE');
});

test('HEAD 요청은 AWS GET 캐시를 빈 본문으로 채우지 않고 자정 전에 캐시가 만료된다', async t => {
  const { AwsRefresh, default: worker } = await import('../cloudflare/worker.js');
  t.mock.method(Date, 'now', () => Date.parse('2026-12-03T23:59:45+09:00'));
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return awsTable('202612032359');
  });
  const cached = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: { default: {
      async match(key) { return cached.get(key.url)?.clone(); },
      async put(key, response) { cached.set(key.url, response); }
    } }
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'caches', original);
    else delete globalThis.caches;
  });
  const aws = new AwsRefresh(coordinatorStorage(t), keyEnv);
  const env = { ...keyEnv, AWS_REFRESH: { getByName: () => ({ fetch: url => aws.fetch(new Request(url)) }) } };
  const head = await worker.fetch(new Request(endpoint, { method: 'HEAD' }), env);
  assert.equal(await head.text(), '');
  assert.equal(head.headers.get('Cache-Control'), 'public, max-age=0, s-maxage=15');
  assert.equal([...cached.keys()].some(url => url.includes('view=aws')), false);
  const get = await worker.fetch(new Request(endpoint), env);
  assert.equal((await get.json()).regions.length, 15);
  assert.equal(calls, 1);
});

test('AWS 429 이후 대체 조회가 실패하면 원천 Retry-After를 지킨다', async t => {
  const { AwsRefresh } = await import('../cloudflare/worker.js');
  let now = start;
  let calls = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async url => {
    calls++;
    return url.hostname === 'apihub.kma.go.kr'
      ? new Response(null, { status: 429, headers: { 'Retry-After': '180' } })
      : new Response(null, { status: 503 });
  });
  const aws = new AwsRefresh(coordinatorStorage(t), keyEnv);
  const refresh = () => aws.fetch(new Request('https://aws.internal/snapshot?wait=1'));
  assert.equal((await (await refresh()).json()).upstreamStatus, 429);
  now += 2 * minute;
  await refresh();
  assert.equal(calls, 2);
  now += minute;
  await refresh();
  assert.equal(calls, 4);
});

test('공유 AWS는 지역별로 이전 관측시각을 보존하고 15분이 지나면 제거한다', async t => {
  const { AwsRefresh } = await import('../cloudflare/worker.js');
  const { evaluateAwsHealth } = await import('../public/diagnostics.js');
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const batches = [
    [['264', '202612031309', 8.3], ['284', '202612031308', 7.7]],
    [['264', '202612031307', 7.4], ['284', '202612031311', 8.0]],
    [['284', '202612031324', 9.1]]
  ];
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => new Response([header, ...batches[calls++].map(([id, tm, temp]) =>
    `${tm},${id},0,0,0,0,0,0,${temp},0,0.0,0.0,0.0,0.0,90,1000,1000,2,=`)].join('\n')));
  const aws = new AwsRefresh(coordinatorStorage(t), keyEnv);
  const load = async () => (await aws.fetch(new Request('https://aws.internal/snapshot'))).json();
  await load();
  now += 2 * minute;
  const mixed = await load();
  assert.deepEqual(mixed.preservedRegionIds, ['hamyang']);
  assert.equal(mixed.regions.find(row => row.id === 'hamyang').obsTemp, 8.3);
  assert.equal(mixed.regions.find(row => row.id === 'hamyang').obsTimeKst, '2026-12-03T13:09:00+09:00');
  assert.equal(mixed.regions.find(row => row.id === 'geochang').obsTemp, 8.0);
  assert.deepEqual(evaluateAwsHealth(mixed, now).preservedRegions, ['함양읍']);
  now += 13 * minute;
  const expired = await load();
  assert.equal(expired.regions.find(row => row.id === 'hamyang').obsTemp, null);
  assert.equal(expired.preservedRegionIds, undefined);
  assert.equal(calls, 3);
});

test('공통 저장소만 장애일 때 실측을 제한 조회하고 강제·동시 요청과 자정 경계를 보호한다', async t => {
  const { default: worker, __resetWorkerCaches } = await import('../cloudflare/worker.js');
  const { evaluateAwsHealth } = await import('../public/diagnostics.js');
  __resetWorkerCaches();
  t.after(__resetWorkerCaches);
  let now = Date.parse('2026-12-03T23:59:20+09:00');
  t.mock.method(Date, 'now', () => now);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return awsTable('202612032359', 1.7); });
  const env = { ...keyEnv, AWS_EMERGENCY_READS: '1',
    AWS_REFRESH: { getByName() { throw new Error('storage unreachable'); } } };
  const read = (suffix = '') => worker.fetch(new Request(endpoint + suffix), env);
  assert.equal((await read('&force=1')).status, 503);
  assert.equal(calls, 0);
  await Promise.all(Array.from({ length: 25 }, () => read()));
  const body = await (await read()).json();
  assert.equal(calls, 1);
  assert.equal(body.emergencyRead, true);
  assert.equal(body.regions.find(row => row.id === 'hamyang').obsTemp, 1.7);
  assert.equal(evaluateAwsHealth(body, now).status, 'degraded');
  assert.equal(evaluateAwsHealth({ ...body, regions: body.regions.map(r =>
    ({ ...r, obsTemp: 1, obsTimeKst: '2026-12-03T23:59:00+09:00' })) }, now).status, 'degraded');
  now += minute;
  assert.equal((await read()).status, 503);
  assert.equal(calls, 1);
});
