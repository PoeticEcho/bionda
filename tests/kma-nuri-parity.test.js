const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const core = require('../lib/bionda-core');

function make2330BugPayload() {
  // 2026-11-29 00:03 KST 실제 재현: 단기 23:00, 초단기 typ02 23:30
  // 남상면(77,85) 01시 PTY=7(눈날림) RN1="1mm 미만" POP=40, 옥포읍(87,89) 02시 PTY=6(빗방울눈날림) RN1="1mm 미만" POP=40
  const nowMs = Date.parse('2026-11-29T00:03:00+09:00');
  const startK = core.forecastWindowStart(nowMs); // 2026-11-29 00:00 KST
  const regionResults = core.SHORT_TERM_12_REGIONS.map(r => {
    const hours = [];
    for (let i = 0; i < 24; i++) {
      const d = new Date(startK.getTime() + i * 3600000);
      const hKst = d.getUTCHours();
      const isNs01 = r.id === 'namsang' && i === 1;
      const isOkpo02 = r.id === 'okpo' && i === 2;
      const pty = isNs01 ? '7' : (isOkpo02 ? '6' : '0');
      const wet = pty !== '0';
      hours.push({
        offset: i,
        time: core.isoKst(d),
        dateLabel: `${core.pad(d.getUTCMonth() + 1)}-${core.pad(d.getUTCDate())}`,
        dayNum: d.getUTCDate(),
        isTomorrow: false,
        hourKst: hKst,
        isNight: hKst >= 18 || hKst < 6,
        temp: isNs01 ? 3 : 4,
        humidity: 65,
        pop: wet ? 40 : 20,
        pty,
        lightning: false,
        sky: isNs01 ? '1' : '3',
        skyLabel: isNs01 ? '눈날림' : (isOkpo02 ? '빗방울·눈날림' : '구름많음'),
        type: core.precipType(pty),
        wet,
        rainMm: wet ? 0.1 : 0,
        snowCm: 0,
        amount: wet ? '1mm 미만' : '강수없음',
        snow: '적설없음',
        wind: 2.5,
        vec: 300,
        windDir: '서북서',
        source: i < 6 ? '초단기예보' : '단기예보',
        popSource: '단기예보'
      });
    }
    return {
      id: r.id,
      windowStart: core.isoKst(startK),
      admin: r.admin,
      fullAdmin: r.fullAdmin,
      county: r.county,
      name: r.name,
      dongCode: r.dongCode,
      group: r.group,
      color: r.color,
      routeOrder: r.routeOrder,
      lat: r.lat,
      lon: r.lon,
      grid: r.grid,
      sources: {
        short: '2026-11-28T23:00:00+09:00',
        ultra: '2026-11-28T23:30:00+09:00',
        shortFallback: false,
        ultraFallback: false
      },
      hours,
      summaries: {
        h6: core.summarizeHourlyWindow(hours.slice(0, 6)),
        h12: core.summarizeHourlyWindow(hours.slice(0, 12)),
        h24: core.summarizeHourlyWindow(hours.slice(0, 24)),
        tomorrow: core.summarizeHourlyWindow(hours)
      }
    };
  });
  return core.buildShortTerm12Payload({ now: nowMs, regionResults });
}

test('10분 초단기 정합화(reconcileShortTerm12WithVsrt10Min): 23:30 남상면·옥포읍 취소 강수를 23:40 VSRT로 완전 해소', async () => {
  const basePayload = make2330BugPayload();
  assert.equal(basePayload.windowKPIs.h24.wetRegions, 2, '정합화 전 typ02 23:30에는 남상면·옥포읍 2곳 오표출');

  const uniqueKeys = [...new Set(core.SHORT_TERM_12_REGIONS.map(r => `${r.grid.nx},${r.grid.ny}`))];
  const makeUniformMap = (val, overrides = {}) => new Map(uniqueKeys.map(k => [k, overrides[k] ?? val]));
  const callLog = [];

  const res = await core.reconcileShortTerm12WithVsrt10Min({
    payload: basePayload,
    nowMs: Date.parse('2026-11-29T00:03:00+09:00'),
    fetchVsrtVar: async (tmfc, tmef, varName) => {
      callLog.push({ tmfc, tmef, varName });
      if (varName === 'PTY') return { map: makeUniformMap(0), fileMissing: false };
      if (varName === 'POP') {
        if (tmef === '2026112901') return { map: makeUniformMap(20, { '77,85': 20 }), fileMissing: false };
        if (tmef === '2026112902') return { map: makeUniformMap(30, { '87,89': 30 }), fileMissing: false };
      }
      if (varName === 'SKY') {
        if (tmef === '2026112901') return { map: makeUniformMap(3, { '77,85': 3 }), fileMissing: false };
        if (tmef === '2026112902') return { map: makeUniformMap(4, { '87,89': 4 }), fileMissing: false };
      }
      if (varName === 'T1H') return { map: makeUniformMap(3, { '77,85': 3, '87,89': 4 }), fileMissing: false };
      return { map: null, fileMissing: false };
    }
  });

  assert.ok(res && res.payload, '10분 초단기 정합화 결과가 반환되어야 함');
  assert.equal(res.tmfcIso, '2026-11-28T23:40:00+09:00');
  assert.equal(res.payload.sources.vsrt10mBase, '2026-11-28T23:40:00+09:00');
  assert.equal(res.payload.windowKPIs.h24.wetRegions, 0, '날씨누리 23:40과 동일하게 24시간 강수 0/13곳이어야 함');

  const namsang = res.payload.regions.find(r => r.id === 'namsang');
  const ns01 = namsang.hours.find(h => h.time === '2026-11-29T01:00:00+09:00');
  assert.equal(ns01.pty, '0');
  assert.equal(ns01.wet, false);
  assert.equal(ns01.rainMm, 0);
  assert.equal(ns01.amount, '강수없음');
  assert.equal(ns01.pop, 20);
  assert.equal(ns01.sky, '3');
  assert.equal(ns01.skyLabel, '구름많음');
  assert.equal(ns01.source, 'vsrt-10m');

  const okpo = res.payload.regions.find(r => r.id === 'okpo');
  const ok02 = okpo.hours.find(h => h.time === '2026-11-29T02:00:00+09:00');
  assert.equal(ok02.pty, '0');
  assert.equal(ok02.wet, false);
  assert.equal(ok02.rainMm, 0);
  assert.equal(ok02.amount, '강수없음');
  assert.equal(ok02.pop, 30);
  assert.equal(ok02.sky, '4');
  assert.equal(ok02.skyLabel, '흐림');

  // 무강수 구간이므로 불필요한 RN1 호출이 0회여야 하며 총 호출이 예산(14) 내여야 함
  assert.equal(callLog.filter(c => c.varName === 'RN1').length, 0);
  assert.ok(callLog.length <= 14, `호출 수 예산 준수 (${callLog.length})`);
});

test('10분 초단기 정합화: 동일 슬롯(:30) 생략, 미생성 시 prevTmfc 폴백, 신규 강수 발생 시 RN1 보강', async () => {
  const basePayload = make2330BugPayload();
  const uniqueKeys = [...new Set(core.SHORT_TERM_12_REGIONS.map(r => `${r.grid.nx},${r.grid.ny}`))];
  const makeMap = (val, overrides = {}) => new Map(uniqueKeys.map(k => [k, overrides[k] ?? val]));

  // 1) 23:46 KST -> tmfc=23:30 == ultraBase 23:30 -> 불필요 호출 0회로 즉시 null 반환
  let callsAtSameSlot = 0;
  const skipped = await core.reconcileShortTerm12WithVsrt10Min({
    payload: basePayload,
    nowMs: Date.parse('2026-11-28T23:46:00+09:00'),
    fetchVsrtVar: async () => { callsAtSameSlot++; return { map: makeMap(0), fileMissing: false }; }
  });
  assert.equal(skipped, null);
  assert.equal(callsAtSameSlot, 0);

  // 2) 00:15 KST -> tmfc=00:00 미생성(fileMissing) 시 prevTmfc=23:50으로 자동 폴백 + 신규 비(PTY=1, RN1=2.5) 반영
  const resFallback = await core.reconcileShortTerm12WithVsrt10Min({
    payload: basePayload,
    nowMs: Date.parse('2026-11-29T00:15:00+09:00'),
    fetchVsrtVar: async (tmfc, tmef, varName) => {
      if (tmfc === '202611290000') return { map: null, fileMissing: true };
      if (varName === 'PTY') {
        return { map: makeMap(0, tmef === '2026112903' ? { '83,87': 1 } : {}), fileMissing: false };
      }
      if (varName === 'RN1') return { map: makeMap(0, { '83,87': 2.5 }), fileMissing: false };
      if (varName === 'POP') return { map: makeMap(20, { '83,87': 70 }), fileMissing: false };
      if (varName === 'SKY') return { map: makeMap(4), fileMissing: false };
      if (varName === 'T1H') return { map: makeMap(2), fileMissing: false };
      return { map: null, fileMissing: false };
    }
  });
  assert.ok(resFallback && resFallback.payload);
  assert.equal(resFallback.tmfcIso, '2026-11-28T23:50:00+09:00');
  const daegaya = resFallback.payload.regions.find(r => r.id === 'daegaya');
  const dg03 = daegaya.hours.find(h => h.time === '2026-11-29T03:00:00+09:00');
  assert.equal(dg03.pty, '1');
  assert.equal(dg03.wet, true);
  assert.equal(dg03.rainMm, 2.5);
  assert.equal(dg03.pop, 70);
  assert.equal(dg03.skyLabel, '비');
});

test('기상청 날씨누리 13개 읍·면·동 지역별 딥링크(buildKmaShortTermUrl) 및 강수량/초단기 시각 표기 검증', async () => {
  const hourly = await import('../public/hourly.js');

  assert.equal(core.SHORT_TERM_12_REGIONS.length, 13);
  for (const r of core.SHORT_TERM_12_REGIONS) {
    assert.match(r.dongCode, /^\d{10}$/, `${r.id} 공식 10자리 동코드 존재`);
    const coreUrl = core.buildKmaShortTermUrl(r);
    const frontUrl = hourly.buildKmaShortTermUrl(r);
    assert.equal(frontUrl, coreUrl, `${r.id} 백엔드/프런트 딥링크 URL 완전 일치`);
    assert.ok(coreUrl.startsWith(`https://www.weather.go.kr/w/forecast/overall/short-term.do#dong/${r.dongCode}/`));

    // 구 스냅샷/캐시처럼 dongCode·fullAdmin이 누락된 region 객체여도 id 기준 10자리 코드로 자동 연계되어야 함
    const legacyRegion = { id: r.id, admin: r.admin, county: r.county, name: r.name, lat: r.lat, lon: r.lon };
    const legacyUrl = hourly.buildKmaShortTermUrl(legacyRegion);
    assert.ok(legacyUrl.includes(`#dong/${r.dongCode}/`), `${r.id} 구 캐시 객체 폴백 딥링크 동작`);
  }

  // 거창군 남상면 & 달성군 옥포읍 대표 딥링크 정밀 검증
  const namsangUrl = hourly.buildKmaShortTermUrl({ id: 'namsang', admin: '경남', county: '거창군', name: '남상면', lat: 35.6402, lon: 127.9122 });
  assert.ok(namsangUrl.includes('#dong/4888037000/35.6402/127.9122/'));
  assert.ok(decodeURI(namsangUrl).endsWith('/경상남도 거창군 남상면/SEL/남상면'));

  const okpoUrl = hourly.buildKmaShortTermUrl({ id: 'okpo', admin: '대구', county: '달성군', name: '옥포읍', lat: 35.7866, lon: 128.466 });
  assert.ok(okpoUrl.includes('#dong/2771026200/'));
  assert.ok(decodeURI(okpoUrl).endsWith('/대구광역시 달성군 옥포읍/SEL/옥포읍'));

  // openRegionDetail 내 dKmaOriginLink 연동 확인
  const hourlySrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'hourly.js'), 'utf8');
  assert.ok(hourlySrc.includes("kmaOriginLink.href = buildKmaShortTermUrl(region)"), '지역 상세 모달에서 dKmaOriginLink를 동적 지역 링크로 갱신해야 함');

  // 강수량 표기(formatPrecipLabel): "1mm 미만"을 가짜 "0.1mm"로 오표기 금지
  assert.equal(hourly.formatPrecipLabel({ pty: '7', amount: '1mm 미만', rainMm: 0.1, wet: true }, { compact: true }), '눈날림');
  assert.equal(hourly.formatPrecipLabel({ pty: '7', amount: '1mm 미만', rainMm: 0.1, wet: true }, { compact: false }), '0.1mm 미만');
  assert.equal(hourly.formatPrecipLabel({ pty: '5', amount: '1mm 미만', rainMm: 0.1, wet: true }, { compact: true }), '빗방울');
  assert.equal(hourly.formatPrecipLabel({ pty: '1', amount: '1mm 미만', rainMm: 0.1, wet: true }, { compact: true }), '<1mm');
  assert.equal(hourly.formatPrecipLabel({ pty: '1', amount: '1mm 미만', rainMm: 0.1, wet: true }, { compact: false }), '1mm 미만');
  assert.equal(hourly.formatPrecipLabel({ pty: '1', amount: '2.5mm', rainMm: 2.5, wet: true }, { compact: true }), '2.5mm');
  assert.equal(hourly.formatPrecipLabel({ pty: '0', amount: '강수없음', rainMm: 0, wet: false }, { compact: true }), null);

  // resolveEffectiveUltraBase: 최신 10분 초단기 시각 우선 표기
  assert.equal(
    hourly.resolveEffectiveUltraBase({
      ultraBase: '2026-11-28T23:30:00+09:00',
      vsrt10mBase: '2026-11-28T23:40:00+09:00'
    }),
    '2026-11-28T23:40:00+09:00'
  );
  assert.equal(
    hourly.resolveEffectiveUltraBase({
      ultraBase: '2026-11-28T23:30:00+09:00',
      vsrt10mBase: null
    }),
    '2026-11-28T23:30:00+09:00'
  );
});

test('날씨누리 시간별 표의 6시간 초단기와 이후 단기예보를 원본 회차·자정과 함께 보존한다', async () => {
  const now = Date.parse('2026-12-02T14:23:00+09:00');
  const makeItem = (hour, type = 'S') => ({
    time: hour + '시', type, temp: String(hour + 1), reh: '55', pop: '30',
    pty: 0, weatherText: '흐림', wdKor: '북동', wsValue: 1, pcp: '-', sno: '-'
  });
  const items = Array.from({ length: 9 }, (_, i) => makeItem(i + 15, i < 6 ? 'V' : 'S'));
  items.push({ ...makeItem(0), pty: 1, pcp: '~1' });
  const next = Array.from({ length: 24 }, (_, i) => makeItem((i + 1) % 24));
  const days = [{ date: '2026-12-02', items }, { date: '2026-12-03', items: next }];
  const calls = [];
  const get = (mixed = false, forecastDays = days) => async url => {
    const code = url.searchParams.get('code');
    calls.push(code);
    const release = mixed && code === '4887035000' ? '14:10' : '14:00';
    return new Response(`
      초단기예보(현재부터 +6시간까지): <b>12.02.(수) ${release}</b>
      단기예보(현재부터 +<span>3</span>일까지): <b>12.02.(수) 14:00</b>
      const dongCode = "${code}";
      const rawDailyItems = ${JSON.stringify(forecastDays)};
    `);
  };

  const value = await core.collectWeatherNuriShortTerm12({ now, fetchImpl: get() });
  assert.equal(value.sources.provider, 'weather.go.kr');
  assert.equal(value.regions.length, 13);
  assert.equal(new Set(calls).size, 13);
  const jigok = value.regions.find(row => row.id === 'jigok');
  assert.equal(jigok.windowStart, '2026-12-02T15:00:00+09:00');
  assert.deepEqual(jigok.hours.slice(0, 7).map(row => row.source), [...Array(6).fill('초단기예보'), '단기예보']);
  assert.equal(jigok.hours[0].release, '2026-12-02T14:00:00+09:00');
  assert.equal(jigok.hours[0].humidity, 55);
  assert.equal(jigok.hours[0].windDir, '북동');
  const midnight = jigok.hours.find(row => row.hourKst === 0);
  assert.equal(midnight.time, '2026-12-03T00:00:00+09:00');
  assert.equal(midnight.amount, '1mm 미만');
  assert.equal(jigok.hours.at(-1).time, '2026-12-03T23:00:00+09:00');
  const fallback = core.alignShortTermSnapshotToNow(value, now);
  assert.equal(fallback.sources.status, 'stale-preserved');
  assert.equal(fallback.sources.servedFromLastGood, true);
  assert.equal(await core.collectWeatherNuriShortTerm12({ now, fetchImpl: get(true) }), null);

  const shiftedDays = [{ ...days[0], items: items.slice(1) }, days[1]];
  const shifted = await core.collectWeatherNuriShortTerm12({
    now: Date.parse('2026-12-02T14:35:00+09:00'),
    fetchImpl: get(false, shiftedDays)
  });
  const shiftedJigok = shifted.regions.find(row => row.id === 'jigok');
  assert.equal(shiftedJigok.windowStart, '2026-12-02T16:00:00+09:00');
  assert.deepEqual(shiftedJigok.hours.slice(0, 6).map(row => row.source), [...Array(5).fill('초단기예보'), '단기예보']);
});
