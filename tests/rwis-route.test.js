/**
 * /rwis 프리픽스 라우팅 검증
 * ─ bionda/cloudflare/worker.js 가 /rwis, /rwis/api/* 를 cloudflare/rwis-worker.js 로
 *   프리픽스를 떼어 위임하는지, 기존 bionda 의 /api/* 가 전혀 영향받지 않는지 확인합니다.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

async function loadWorker() {
  const mod = await import(pathToFileURL(path.join(__dirname, '..', 'cloudflare', 'worker.js')).href);
  if (mod.__resetWorkerCaches) mod.__resetWorkerCaches();
  if (globalThis.__GDC_MEMO) globalThis.__GDC_MEMO.clear();
  return mod.default;
}

function jsonRes(data, status = 200) {
  const text = JSON.stringify(data);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => data,
    arrayBuffer: async () => Buffer.from(text, 'utf8'),
    headers: new Map(),
  };
}

const ITS_SAMPLE = {
  response: {
    header: { resultCode: '00', resultMsg: 'SUCCESS' },
    body: {
      items: {
        item: [
          { cctvname: '함양', cctvurl: 'https://cctvsec.ktict.co.kr/1/abc/master.m3u8', cctvformat: 'HLS', coordx: '127.748835', coordy: '35.533199' },
          { cctvname: '거창', cctvurl: 'https://cctvsec.ktict.co.kr/1/def/master.m3u8', cctvformat: 'HLS', coordx: '127.93523', coordy: '35.679166' },
          { cctvname: '고령', cctvurl: 'https://cctvsec.ktict.co.kr/1/ghi/master.m3u8', cctvformat: 'HLS', coordx: '128.244782', coordy: '35.700934' }
        ]
      }
    }
  }
};

const RWIS_SOURCE_SAMPLE = {
  generatedAt: '2026-11-25T01:20:00.000Z',
  tm: '202611250920',
  source: 'RWIS_SOURCE_URL(사전 계산)',
  zones: Array.from({ length: 16 }, (_, i) => ({
    id: `0120CZ${i % 2 === 0 ? 'E' : 'S'}${160 + Math.floor(i / 2) * 10}`,
    name: `구간${i}`,
    dir: i % 2 === 0 ? 'E' : 'S',
    fsm: { level: i === 3 ? 2 : 0 },
    vir: { level: 0 }
  })),
  summary: { fsmMax: 2, virMax: 0 }
};

function withFetch(mock, fn) {
  const before = global.fetch;
  global.fetch = mock;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      global.fetch = before;
    });
}

test('/rwis 는 rwis-worker 로 위임되어 광주대구선 안내(JSON)를 돌려준다', async () => {
  const worker = await loadWorker();
  const res = await worker.fetch(new Request('https://bionda.herego.workers.dev/rwis'), {});
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.match(body.service, /광주대구선/);
  assert.equal(body.version, '2.3.0');
  assert.equal(body.master.points, 62);
  assert.equal(body.master.cameras, 123);
  assert.equal(body.master.rwisZones, 16);
  // 기존 bionda 의 안내(JSON)가 아니라 rwis-worker 의 응답이어야 합니다.
  assert.equal(body.status, undefined);
});

test('/rwis/api/cctv 는 프리픽스를 떼고 ITS 호출 → 123대 마스터 매칭을 수행한다', async () => {
  const worker = await loadWorker();
  const called = [];
  await withFetch(
    async (input, init) => {
      const u = String(input);
      called.push({ url: u, method: (init && init.method) || 'GET' });
      if (u.includes('openapi.its.go.kr:9443/cctvInfo')) return jsonRes(ITS_SAMPLE);
      throw new Error(`unexpected upstream: ${u}`);
    },
    async () => {
      const res = await worker.fetch(
        new Request('https://bionda.herego.workers.dev/rwis/api/cctv', { headers: { Origin: 'https://poeticecho.github.io' } }),
        { ITS_API_KEY: 'test-its-key' }
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      const body = await res.json();
      assert.equal(body.kind, 'cctv');
      assert.equal(body.count, 3);
      assert.equal(body.points.length, 62);
      assert.ok(body.stats.matchedCctvItems >= 3, '함양·거창·고령이 마스터에 매칭되어야 합니다.');
    }
  );
  assert.equal(called.length, 1, '업스트림 호출은 한 번이어야 합니다.');
  assert.match(called[0].url, /openapi\.its\.go\.kr:9443\/cctvInfo/);
  assert.match(called[0].url, /apiKey=test-its-key/);
});

test('공개 RWIS 경로와 기존 경로는 동일한 등급 자료를 제공한다', async () => {
  const worker = await loadWorker();
  await withFetch(async () => jsonRes(RWIS_SOURCE_SAMPLE), async () => {
    for (const path of ['/api/rwis', '/api/rwis/', '/api/rwis/api/rwis']) {
      const url = 'https://bionda.pages.dev' + path + '?refresh=1';
      const res = await worker.fetch(new Request(url), { RWIS_SOURCE_URL: 'https://example.com/rwis' });
      assert.equal((await res.json()).zones.length, 16);
      assert.equal((await worker.fetch(new Request(url, { method: 'OPTIONS' }), {})).status, 204);
    }
  });
});

test('/rwis/api/rwis 는 RWIS_SOURCE_URL 사전 계산 JSON 을 그대로 중계한다', async () => {
  const worker = await loadWorker();
  let hit = '';
  await withFetch(
    async (input) => {
      hit = String(input);
      return jsonRes(RWIS_SOURCE_SAMPLE);
    },
    async () => {
      const res = await worker.fetch(new Request('https://bionda.herego.workers.dev/rwis/api/rwis'), {
        RWIS_SOURCE_URL: 'https://example.com/rwis_latest.json'
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.kind, 'rwis');
      assert.equal(body.via, 'source-url');
      assert.equal(body.zones.length, 16);
      assert.equal(body.tm, '202611250920');
    }
  );
  assert.equal(hit, 'https://example.com/rwis_latest.json');
});

test('FSM과 VIR 수집은 발행 대기 중 위험표를 생략하고 백필은 대상 회차를 직접 조회한다', async () => {
  const { fetchFsmCollectionSlot, fetchVirCollectionSlot } = await import('../cloudflare/rwis-worker.js');
  const tm = '202612012230';
  let latest = '202612012225';
  let resultCode = '03';
  const metadataCalls = [];
  const tableSlots = [];
  await withFetch(async (input, init) => {
    const url = new URL(input);
    if (url.pathname.endsWith('/getNrmRoadRiskTimeSet')) {
      metadataCalls.push(url.searchParams.get('riskCd'));
      return new Response(JSON.stringify({ body: { items: [{ nrmMaxTm: latest }] } }));
    }
    if (url.pathname.endsWith('/getConZoneByRoadNo.do')) {
      const dir = new URLSearchParams(init.body).get('cdpntTmnlDirDvCd');
      return new Response(JSON.stringify({ data: [{ conzoneId: `0120CZ${dir}160`, linkIdArrStr: `link-${dir}` }] }));
    }
    if (url.pathname.endsWith('/getNrmRiskRoadTableAll')) {
      tableSlots.push(url.searchParams.get('tm'));
      const field = url.searchParams.get('riskCd') === 'FR' ? 'FSM' : 'VIR';
      const items = resultCode === '00' ? ['E', 'S'].map(dir => ({ LINK_ID: `link-${dir}`, [field]: 2 })) : [];
      return new Response(JSON.stringify({ header: { resultCode }, body: { items } }));
    }
    throw new Error(`unexpected upstream: ${url}`);
  }, async () => {
    await assert.rejects(fetchFsmCollectionSlot({}, tm), { code: 'RWIS_NOT_PUBLISHED' });
    assert.deepEqual(tableSlots, []);
    latest = tm;
    await assert.rejects(fetchFsmCollectionSlot({}, tm), { code: 'RWIS_NOT_PUBLISHED' });
    resultCode = '00';
    const rows = await fetchFsmCollectionSlot({}, tm, { checkPublication: false });
    assert.deepEqual(tableSlots, [tm, tm]);
    assert.deepEqual(metadataCalls, ['FR', 'FR']);
    assert.deepEqual(rows.filter(row => row.suffix === '160').map(row => row.fsm.level), [2, 2]);
    latest = '202612012225';
    await assert.rejects(fetchVirCollectionSlot({}, tm), { code: 'RWIS_NOT_PUBLISHED' });
    assert.deepEqual(tableSlots, [tm, tm]);
    const visibility = await fetchVirCollectionSlot({}, tm, { checkPublication: false });
    assert.deepEqual(metadataCalls, ['FR', 'FR', 'VR']);
    assert.deepEqual(tableSlots, [tm, tm, tm]);
    assert.deepEqual(visibility.filter(row => row.suffix === '160').map(row => row.vir.level), [2, 2]);
  });
});

test('/rwis/api/status 는 CCTV·RWIS 를 한 번에 돌려주고 실패한 쪽만 errors 에 담는다', async () => {
  const worker = await loadWorker();
  await withFetch(
    async (input) => {
      const u = String(input);
      if (u.includes('openapi.its.go.kr:9443/cctvInfo')) return jsonRes(ITS_SAMPLE);
      if (u.includes('rwis_latest.json')) return jsonRes(RWIS_SOURCE_SAMPLE);
      throw new Error(`unexpected upstream: ${u}`);
    },
    async () => {
      const res = await worker.fetch(new Request('https://bionda.herego.workers.dev/rwis/api/status?refresh=1'), {
        ITS_API_KEY: 'test-its-key',
        RWIS_SOURCE_URL: 'https://example.com/rwis_latest.json'
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.version, '2.3.0');
      assert.equal(body.cctv.kind, 'cctv');
      assert.equal(body.rwis.kind, 'rwis');
      assert.equal(body.cctv.points.length, 62);
      assert.equal(body.master.zones.length, 8);
      assert.deepEqual(body.errors, {});
    }
  );
});

test('/rwis/api/stream 은 쿼리(cctvId)까지 그대로 전달한다', async () => {
  const worker = await loadWorker();
  const res = await worker.fetch(new Request('https://bionda.herego.workers.dev/rwis/api/stream?cctvId=bad-id'), {});
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error, 'INVALID_CCTV_ID');
  assert.match(body.message, /cctv/);
});

test('OPTIONS /rwis/api/status 는 rwis-worker 가 204 + CORS 로 응답한다', async () => {
  const worker = await loadWorker();
  const res = await worker.fetch(
    new Request('https://bionda.herego.workers.dev/rwis/api/status', { method: 'OPTIONS' }),
    {}
  );
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
});

test('기존 bionda /api/* 는 /rwis 와 겹치지 않는다 (health·cctv·404·prefix 경계)', async () => {
  const worker = await loadWorker();

  // 1. /api/health 는 그대로 bionda 자신
  const health = await worker.fetch(new Request('https://bionda.herego.workers.dev/api/health'), {});
  assert.equal(health.status, 200);
  const hb = await health.json();
  assert.equal(hb.runtime, 'cloudflare-workers');
  assert.equal(hb.status, 'ok');

  // 2. bionda 자신의 /api/cctv 는 ITS_API_KEY 가 없으면 500 ITS_API_KEY_MISSING
  //    (rwis-worker 의 /rwis/api/cctv 와 같은 경로가 아니라 다른 핸들러임을 증명)
  const ownCctv = await worker.fetch(new Request('https://bionda.herego.workers.dev/api/cctv'), {});
  assert.equal(ownCctv.status, 500);
  const ob = await ownCctv.json();
  assert.equal(ob.error, 'ITS_API_KEY_MISSING');

  // 3. /rwis 와 무관한 경로는 기존 404
  const notFound = await worker.fetch(new Request('https://bionda.herego.workers.dev/rwisfoo/api/status'), {});
  assert.equal(notFound.status, 404);
  const nf = await notFound.json();
  assert.equal(nf.error, 'API를 찾지 못했습니다.');

  // 4. /rwis 의 하위가 아닌 /rwisx 도 위임되지 않는다
  const rwisx = await worker.fetch(new Request('https://bionda.herego.workers.dev/rwis-other'), {});
  assert.equal(rwisx.status, 404);
});

test('/rwis 라우팅은 bionda 자체 rate limit·API 라우팅보다 먼저 처리된다', async () => {
  const worker = await loadWorker();
  // 같은 IP 로 여러 번 호출해도 /rwis 는 bionda 의 60초 카운터를 소모하지 않습니다.
  // (bionda 쪽 /api 호출이 429 로 막히지 않는지 함께 확인)
  const ip = { 'cf-connecting-ip': '203.0.113.7' };
  for (let i = 0; i < 5; i += 1) {
    const r = await worker.fetch(new Request('https://bionda.herego.workers.dev/rwis', { headers: ip }), {});
    assert.equal(r.status, 200);
  }
  const health = await worker.fetch(new Request('https://bionda.herego.workers.dev/api/health', { headers: ip }), {});
  assert.equal(health.status, 200);
});

// ─────────────────────────────────────────────────────────────
// /api/rwis — Pages 게이트웨이(bionda.pages.dev) 통과 경로
//   회사 PC 방화벽이 *.workers.dev 를 막는 환경을 위한 동일 위임.
// ─────────────────────────────────────────────────────────────

test('/api/rwis/info 는 rwis-worker 의 / 로 위임된다 (Pages 게이트웨이용)', async () => {
  const worker = await loadWorker();
  const res = await worker.fetch(new Request('https://bionda.pages.dev/api/rwis/info'), {});
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.match(body.service, /광주대구선/);
  assert.equal(body.version, '2.3.0');
  assert.equal(body.master.points, 62);
  assert.equal(body.master.cameras, 123);
});

test('/api/rwis/api/status 는 프리픽스를 떼고 CCTV·RWIS 를 함께 돌려준다', async () => {
  const worker = await loadWorker();
  await withFetch(
    async (input) => {
      const u = String(input);
      if (u.includes('openapi.its.go.kr:9443/cctvInfo')) return jsonRes(ITS_SAMPLE);
      if (u.includes('rwis_latest.json')) return jsonRes(RWIS_SOURCE_SAMPLE);
      throw new Error(`unexpected upstream: ${u}`);
    },
    async () => {
      const res = await worker.fetch(new Request('https://bionda.pages.dev/api/rwis/api/status?refresh=1'), {
        ITS_API_KEY: 'test-its-key',
        RWIS_SOURCE_URL: 'https://example.com/rwis_latest.json'
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      const body = await res.json();
      assert.equal(body.ok, true);
      assert.equal(body.cctv.kind, 'cctv');
      assert.equal(body.rwis.kind, 'rwis');
      assert.equal(body.cctv.points.length, 62);
      assert.equal(body.master.zones.length, 8);
      assert.deepEqual(body.errors, {});
    }
  );
});

test('/api/rwis/api/cctv 는 bionda 자신의 /api/cctv 핸들러가 아니라 rwis-worker 로 간다', async () => {
  const worker = await loadWorker();
  const called = [];
  await withFetch(
    async (input, init) => {
      const u = String(input);
      called.push({ url: u, method: (init && init.method) || 'GET' });
      if (u.includes('openapi.its.go.kr:9443/cctvInfo')) return jsonRes(ITS_SAMPLE);
      throw new Error(`unexpected upstream: ${u}`);
    },
    async () => {
      const res = await worker.fetch(
        new Request('https://bionda.pages.dev/api/rwis/api/cctv', { headers: { Origin: 'https://poeticecho.github.io' } }),
        { ITS_API_KEY: 'test-its-key' }
      );
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('access-control-allow-origin'), '*');
      const body = await res.json();
      // rwis-worker 응답 형태(kind: 'cctv', 62지점 매칭) — bionda 자신의 sites[] 응답이 아님
      assert.equal(body.kind, 'cctv');
      assert.equal(body.points.length, 62);
      assert.equal(body.sites, undefined);
    }
  );
  assert.equal(called.length, 1);
  assert.match(called[0].url, /openapi\.its\.go\.kr:9443\/cctvInfo/);
});

test('/api/rwis/api/stream 은 쿼리(cctvId)를 그대로 넘긴다', async () => {
  const worker = await loadWorker();
  const res = await worker.fetch(new Request('https://bionda.pages.dev/api/rwis/api/stream?cctvId=bad-id'), {});
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error, 'INVALID_CCTV_ID');
});

test('OPTIONS /api/rwis/api/status 는 204 + CORS 로 응답한다', async () => {
  const worker = await loadWorker();
  const res = await worker.fetch(
    new Request('https://bionda.pages.dev/api/rwis/api/status', { method: 'OPTIONS' }),
    {}
  );
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), '*');
});

test('/api/rwis 경계는 bionda 의 /api/* 와 섞이지 않는다 (rwisfoo·rwis-other)', async () => {
  const worker = await loadWorker();
  for (const p of ['/api/rwisfoo/api/status', '/api/rwis-other', '/api/rwisx']) {
    const res = await worker.fetch(new Request(`https://bionda.pages.dev${p}`), {});
    assert.equal(res.status, 404, `${p} 는 위임되면 안 됩니다.`);
    const body = await res.json();
    assert.equal(body.error, 'API를 찾지 못했습니다.');
  }
  // bionda 자신의 /api/cctv 는 여전히 자기 핸들러 (ITS_API_KEY 없음 → 500)
  const own = await worker.fetch(new Request('https://bionda.pages.dev/api/cctv'), {});
  assert.equal(own.status, 500);
  assert.equal((await own.json()).error, 'ITS_API_KEY_MISSING');
});

test('P3-1: /api/rwis/api/rwis 는 5.6MB 대용량 위험표를 ReadableStream 청크 경계 분할 상태에서도 대상 링크만 스트리밍 추출한다', async () => {
  const worker = await loadWorker();
  const makeStreamRes = (jsonObj, chunkSize = 17) => {
    const raw = Buffer.from(JSON.stringify(jsonObj), 'utf8');
    const stream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < raw.length; i += chunkSize) {
          controller.enqueue(raw.subarray(i, i + chunkSize));
        }
        controller.close();
      }
    });
    return {
      ok: true,
      status: 200,
      body: stream,
      text: async () => raw.toString('utf8'),
      headers: new Map()
    };
  };

  const conzoneResp = {
    data: [
      { conzoneId: '0120CZE160', conzoneNm: '함양IC-함양JC', conzoneLen: '2300', linkIdArrStr: '1570000100' },
      { conzoneId: '0120CZS160', conzoneNm: '함양JC-함양IC', conzoneLen: '2300', linkIdArrStr: '1570000200' }
    ]
  };
  const frTable = {
    header: { resultCode: '00' },
    body: {
      items: [
        { LINK_ID: '9999999999', FSM: 3 },
        { LINK_ID: '1570000100', FSM: 2.0 },
        { LINK_ID: '8888888888', FSM: 1 },
        { LINK_ID: '1570000200', FSM: 1.0 }
      ]
    }
  };
  const vrTable = {
    header: { resultCode: '00' },
    body: {
      items: [
        { LINK_ID: '1570000100', VIR: 0.0 },
        { LINK_ID: '1570000200', VIR: 2.0 }
      ]
    }
  };
  let unavailable = null;
  let fallback = false;

  await withFetch(
    async (input) => {
      const u = String(input);
      if (u.includes('getConZoneByRoadNo')) return jsonRes(conzoneResp);
      if (u.includes('getNrmRoadRiskTimeSet')) return jsonRes({ body: { items: [{ nrmMaxTm: '202611251810' }] } });
      if (fallback && u.includes('riskCd=VR&tm=202611251810')) {
        return makeStreamRes({ header: { resultCode: '03' }, body: { items: [] } });
      }
      if (unavailable && u.includes('getNrmRiskRoadTableAll') && u.includes(`riskCd=${unavailable}`)) {
        throw new DOMException('timeout', 'AbortError');
      }
      if (u.includes('getNrmRiskRoadTableAll') && u.includes('riskCd=FR')) return makeStreamRes(frTable, 19);
      if (u.includes('getNrmRiskRoadTableAll') && u.includes('riskCd=VR')) return makeStreamRes(vrTable, 13);
      throw new Error(`unexpected url: ${u}`);
    },
    async () => {
      const res = await worker.fetch(new Request('https://bionda.pages.dev/api/rwis/api/rwis'), {});
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.ok, true);
      const e160 = body.zones.find(z => z.id === '0120CZE160');
      const s160 = body.zones.find(z => z.id === '0120CZS160');
      assert.equal(e160.fsm.level, 2, '청크 경계로 쪼개진 FR 스트림에서 대상 링크 FSM=2를 정확히 추출해야 함');
      assert.equal(s160.fsm.level, 1);
      assert.equal(s160.vir.level, 2);
      assert.deepEqual(e160.fsm.linkGrades, [['1570000100', 2]]);
      assert.deepEqual(s160.vir.linkGrades, [['1570000200', 2]]);
      assert.deepEqual(e160.vir.linkGrades, [['1570000100', 0]]);
      assert.equal(body.summary.fsmMax, 2);

      fallback = true;
      const older = await worker.fetch(new Request('https://bionda.pages.dev/api/rwis/api/rwis?refresh=1'), {});
      const replacement = await older.json();
      assert.equal(replacement.sources.VR.status, 'fallback');
      assert.equal(replacement.tm.VR, '202611251805');
      assert.equal(replacement.tm.FR, '202611251810');
      assert.equal(older.headers.get('cache-control'), 'public, max-age=45');
      assert.equal(replacement.cacheTtlSeconds, 45);
      fallback = false;

      for (const [lost, retained, field, level] of [['VR', 'FR', 'fsm', 2], ['FR', 'VR', 'vir', 0]]) {
        unavailable = lost;
        const partial = await worker.fetch(new Request('https://bionda.pages.dev/api/rwis/api/rwis?refresh=1'), {});
        assert.equal(partial.status, 200);
        assert.equal(partial.headers.get('cache-control'), 'public, max-age=15');
        const data = await partial.json();
        assert.equal(data.tm[lost], null);
        assert.equal(data.tm[retained], '202611251810');
        assert.deepEqual(data.sources[lost], { status: 'unavailable', error: 'UPSTREAM_TIMEOUT' });
        const row = data.zones.find(z => z.id === '0120CZE160');
        assert.equal(row[field].level, level);
        assert.deepEqual(row[lost === 'FR' ? 'fsm' : 'vir'].linkGrades, [['1570000100', null]]);
      }
    }
  );
});

test('단독 Worker 번들(dist/bionda-worker.standalone.js)이 최신 원본 모듈과 정확히 일치한다', () => {
  const { execFileSync } = require('node:child_process');
  const path = require('node:path');
  const out = execFileSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'check-worker-bundle.js')], {
    encoding: 'utf8'
  });
  assert.match(out, /일치 확인/);
});

test('전국 RWIS 요청이 한 회차의 위험표를 공유하며 정상과 결측을 구분한다', async () => {
  const worker = await loadWorker();
  let metadataReads = 0;
  let tableReads = 0;
  const url = 'https://bionda.pages.dev/api/rwis/nationwide';
  await withFetch(async input => {
    const target = new URL(input);
    if (target.pathname.endsWith('getNrmRoadRiskTimeSet')) {
      metadataReads++;
      return Response.json({ body: { items: [{ nrmMaxTm: '202612051140' }] } });
    }
    assert.ok(target.pathname.endsWith('getNrmRiskRoadTableAll'));
    assert.equal(target.searchParams.get('tm'), '202612051140');
    assert.equal(target.searchParams.get('riskCd'), 'FR');
    tableReads++;
    const text = '{"header":{"resultCode":"00"},"body":{"items":[{"LINK_ID":"2160016200","FSM":0.0},' +
      '{"LINK_ID":"3960014500","FSM":2.0},{"LINK_ID":"1250123400","FSM":null}]}}';
    const chunks = text.match(/.{1,11}/g);
    return new Response(new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      }
    }));
  }, async () => {
    const results = await Promise.all(Array.from({ length: 3 }, () => worker.fetch(new Request(url), {})));
    for (const response of results) {
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        ok: true,
        tmKst: '2026-12-05T11:40:00+09:00',
        levels: { 2160016200: 0, 3960014500: 2 },
      });
    }
    assert.equal(metadataReads, 1);
    assert.equal(tableReads, 1);
    assert.equal((await worker.fetch(new Request(url), {})).status, 200);
    assert.equal(tableReads, 1);
  });
});

test('전국 지도 관측은 관측소명과 노면·기온·습도를 보존하고 결측값을 구분한다', async () => {
  const worker = await loadWorker();
  const row = { stnId: '14206', stnKo: '함양(도)', roadNm: '무안광주대구선', lat: 35.54, lon: 127.75, tm: '202612051305' };
  await withFetch(async (input, init) => {
    assert.match(String(input), /\/ops\/gis\/getRoadTxtDataList\.do$/);
    assert.equal(init.method, 'POST');
    assert.equal(new URLSearchParams(init.body).get('excludeNamhae'), 'false');
    return jsonRes({ success: true, data: [
      { ...row, tr1: '0', ta: -999, hm: '90.4' },
      { ...row, stnId: '14207', tr1: null, ta: null, hm: 0 },
      { ...row, stnId: '14208', tr1: -999, ta: -999, hm: 999 },
    ] });
  }, async () => {
    const response = await worker.fetch(new Request('https://bionda.pages.dev/api/rwis/observations'), {});
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.deepEqual(data.stations.map(({ id, name, roadTemp, airTemp, humidity, observedAt }) =>
      [id, name, roadTemp, airTemp, humidity, observedAt]), [
      ['14206', '함양(도)', 0, null, 90.4, '2026-12-05T13:05:00+09:00'],
      ['14207', '함양(도)', null, null, 0, '2026-12-05T13:05:00+09:00'],
    ]);
  });
});

test('전국 RWIS는 재시도 후 직전 자료를 지연으로만 반환하고 기한 초과 시 502를 유지한다', async t => {
  const worker = await loadWorker();
  let now = Date.parse('2026-12-16T11:50:00+09:00');
  t.mock.method(Date, 'now', () => now);
  const read = () => worker.fetch(new Request('https://bionda.pages.dev/api/rwis/nationwide'), {});
  let queries = 0;
  await withFetch(async input => {
    if (String(input).includes('getNrmRoadRiskTimeSet')) {
      return Response.json({ body: { items: [{ nrmMaxTm: queries ? '202612161145' : '202612161140' }] } });
    }
    queries++;
    if (queries > 1) return Response.json({ header: {resultCode: '03'}, body: {items: []} });
    return Response.json({header: {resultCode: '00'}, body: {items: [{LINK_ID:'2160016200', FSM:2}]}});
  }, async () => {
    const first = await (await read()).json();
    assert.equal(first.ok, true);
    now += 61000;
    const res = await read();
    assert.equal(queries, 3);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const fallback = await res.json();
    assert.equal(fallback.tmKst, first.tmKst);
    assert.equal(fallback.stale, true);
    assert.deepEqual(fallback.levels, first.levels);
    now += 35 * 60000;
    assert.equal((await read()).status, 502);
  });
});
