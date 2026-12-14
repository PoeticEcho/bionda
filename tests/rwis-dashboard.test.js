const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function createMemStorage() {
  const map = new Map();
  return {
    get length() { return map.size; },
    key(i) { return [...map.keys()][i] ?? null; },
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(String(k), String(v)); },
    removeItem(k) { map.delete(k); }
  };
}

function parseRings(d) {
  return String(d || '').split('M').slice(1).map(part => {
    const nums = part.match(/-?\d+(?:\.\d+)?/g) || [];
    const pts = [];
    for (let i = 0; i + 1 < nums.length; i += 2) pts.push([Number(nums[i]), Number(nums[i + 1])]);
    return pts;
  }).filter(r => r.length >= 3);
}

function pointInPoly(px, py, rings) {
  return rings.some(ring => {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if (((yi > py) !== (yj > py)) && (px < (xj - xi) * (py - yi) / ((yj - yi) || 1e-9) + xi)) {
        inside = !inside;
      }
    }
    return inside;
  });
}

test('net-health: 10분 이상 API 연속 실패 또는 실시간 데이터 미갱신 시 통합인증·인터넷 확인 팝업을 띄우고, 복구 시 즉시 해제한다', async () => {
  const {
    recordApiFailure,
    recordApiSuccess,
    evaluateAuthAlert,
    snoozeNetHealthAlert,
    readNetHealthState
  } = await import('../public/net-health.js');

  const storage = createMemStorage();
  const t0 = Date.parse('2026-11-25T04:05:00+09:00');

  // 04:05 첫 실패 (0분 경과) -> 아직 미표출
  let st = recordApiFailure('rwis', 'Failed to fetch', t0, storage);
  assert.equal(evaluateAuthAlert(st, t0).shouldAlert, false);

  // 04:10 (5분 경과) -> 아직 10분 미만
  st = recordApiFailure('rwis', 'Failed to fetch', t0 + 5 * 60000, storage);
  assert.equal(evaluateAuthAlert(st, t0 + 9 * 60000).shouldAlert, false);

  // 04:15 (10분 경과, 연속 3회 실패) -> 통합인증·인터넷 접속 확인 팝업 발동!
  st = recordApiFailure('rwis', 'HTTP 502', t0 + 10 * 60000, storage);
  const v10 = evaluateAuthAlert(st, t0 + 10 * 60000);
  assert.equal(v10.shouldAlert, true);
  assert.equal(v10.reason, 'api-failure');
  assert.equal(v10.elapsedMinutes, 10);

  // 10분 스누즈 -> 5분 뒤에는 숨김, 10분 뒤에는 재표출
  snoozeNetHealthAlert(t0 + 10 * 60000, 10 * 60000, storage);
  st = readNetHealthState(storage);
  assert.equal(evaluateAuthAlert(st, t0 + 15 * 60000).shouldAlert, false);
  assert.equal(evaluateAuthAlert(st, t0 + 20 * 60000).shouldAlert, true);

  // 25분 절전 공백 후 재실행 -> 과거 실패 기록으로 오알람 방지
  assert.equal(evaluateAuthAlert(st, t0 + 36 * 60000).shouldAlert, false);

  // 정상 수신 복구 시 즉시 초기화 및 알림 해제
  st = recordApiSuccess('rwis', t0 + 12 * 60000, storage);
  assert.equal(st.consecutiveFailures, 0);
  assert.equal(st.firstFailedAtMs, null);
  assert.equal(evaluateAuthAlert(st, t0 + 12 * 60000).shouldAlert, false);

  // 실시간 데이터 미갱신(10분 경과) 감지: 최초 90초 로딩 유예 중에는 숨김, 유예 이후 10분 경과 시 data-stale 팝업!
  const staleCheckBoot = evaluateAuthAlert(st, t0 + 23 * 60000, { sessionStartMs: t0 + 22.5 * 60000 });
  assert.equal(staleCheckBoot.shouldAlert, false);
  const staleCheckLive = evaluateAuthAlert(st, t0 + 23 * 60000, { sessionStartMs: t0 + 12 * 60000 });
  assert.equal(staleCheckLive.shouldAlert, true);
  assert.equal(staleCheckLive.reason, 'data-stale');
  assert.equal(staleCheckLive.elapsedMinutes, 11);
});

test('rwis-data: 4개 광역 지명(전북·경남·경북·대구)과 5개 핵심 시·군 지명(함양군·거창군·합천군·고령군·달성군)이 실제 통계청 경계 폴리곤 내부에 정확히 위치한다', async () => {
  const {
    RWIS_ROUTE_GEO,
    PROVINCE_LABELS_FIXED,
    COUNTY_LABELS
  } = await import('../public/rwis-data.js');

  const provMap = new Map((RWIS_ROUTE_GEO.provinces || []).map(p => [p.name, parseRings(p.d)]));
  const countyMap = new Map((RWIS_ROUTE_GEO.counties || []).map(c => [c.name, parseRings(c.d)]));

  const provFull = {
    전북: '전라북도',
    경남: '경상남도',
    경북: '경상북도',
    대구: '대구광역시'
  };
  for (const [shortName, fullName] of Object.entries(provFull)) {
    const pos = PROVINCE_LABELS_FIXED[shortName];
    assert.ok(pos, `${shortName} 좌표가 정의되어야 함`);
    const rings = provMap.get(fullName);
    assert.ok(rings && rings.length > 0, `${fullName} 폴리곤이 존재해야 함`);
    assert.equal(
      pointInPoly(pos.x, pos.y, rings),
      true,
      `${shortName} (${pos.x}, ${pos.y})는 실제 ${fullName} 경계 폴리곤 내부에 있어야 함`
    );
  }

  const expectedCounties = ['함양군', '거창군', '합천군', '고령군', '달성군'];
  assert.deepEqual(COUNTY_LABELS.map(c => c.name), expectedCounties);
  for (const c of COUNTY_LABELS) {
    const rings = countyMap.get(c.name);
    assert.ok(rings && rings.length > 0, `${c.name} 폴리곤이 존재해야 함`);
    assert.equal(
      pointInPoly(c.x, c.y, rings),
      true,
      `${c.name} (${c.x}, ${c.y})는 실제 ${c.name} 경계 폴리곤 내부에 있어야 함`
    );
  }
});

test('rwis-data: 기존 기상청 도로기상관측·012도로위험·13개소 단기예보를 8개 RWIS 구간에 통합 매핑하고 폴백을 지원한다', async () => {
  const { enrichZonesWithBionda, SHORT13_ROUTE_ORDER } = await import('../public/rwis-data.js');

  const roadStations = [
    { stnId: '14102', name: '지리산휴(도)', milepostKm: 75.4, roadTemp: -3.0, temp: -2.0, surfaceState: '습윤' },
    { stnId: '14206', name: '함양(도)', milepostKm: 95.0, roadTemp: 3.1, temp: 4.0, surfaceCode: 1, surfaceState: '건조' },
    { stnId: '14409', name: '죽산천교(도)', milepostKm: 102.9, roadTemp: -0.4, temp: 0.8, surfaceCode: 2, surfaceState: '습윤' },
    { stnId: '14410', name: '논공교(도)', milepostKm: 171.3, roadTemp: 1.5, temp: 2.2, surfaceCode: 2, surfaceState: '습윤' }
  ];
  const roadRisk = {
    ok: true,
    stationRisks: {
      '14409': { iceLevel: 3, fogLevel: 1 },
      '14410': { iceLevel: 2, fogLevel: 0 }
    }
  };
  const shortTerm13 = {
    ok: true,
    regions: SHORT13_ROUTE_ORDER.map((id, idx) => ({
      id,
      name: id === 'sudong' ? '수동면' : id === 'okpo' ? '옥포읍' : `읍면${idx}`,
      group: '관내',
      hours: [
        { hourKst: 12, temp: id === 'sudong' ? -1 : 3, wet: id === 'sudong', type: id === 'sudong' ? '눈' : '없음', chance: id === 'sudong' ? 80 : 10 },
        { hourKst: 13, temp: id === 'okpo' ? 0 : 4, wet: false, type: '없음', chance: 10 }
      ]
    }))
  };

  // RWIS 원본 구간이 비어 있어도 기존 012 roadRisk로 8개 구간 위험등급 폴백 구성 확인
  const res = enrichZonesWithBionda({ rwisZones: [], roadStations, roadRisk, shortTerm13 });
  assert.equal(res.zones.length, 8);
  assert.equal(res.coldestRoadStation.stnId, '14409');
  assert.equal(res.coldestRoadStation.roadTemp, -0.4);
  const missingLocalTr1 = [{ stnId: 14206, roadTemp: null, temp: -4 }, roadStations[0]];
  assert.equal(enrichZonesWithBionda({ roadStations: missingLocalTr1 }).coldestRoadStation, null);

  const z170 = res.zones.find(z => z.suffix === '170');
  assert.equal(z170.fsm.max, 3);
  assert.equal(z170.roadObs.minRoadTemp, -0.4);
  assert.equal(z170.roadObs.surfaceState, '습윤');
  assert.equal(z170.shortForecast.hasOverlap, true);

  assert.equal(res.short13Summary.total, 13);
  assert.equal(res.short13Summary.wetCount, 1);
  // P0-2 통일: 엄격 영하(< 0°C)는 sudong(-1°C) 1곳, okpo(0°C)는 firstZeroOrBelow 결빙경계로 구분
  assert.equal(res.short13Summary.freezeCount, 1);
  assert.equal(res.short13Summary.overlapCount, 1);
  const okpo = res.short13List.find(r => r.id === 'okpo');
  assert.equal(okpo.firstFreeze, null);
  assert.equal(okpo.firstZeroOrBelow?.temp, 0);
});

test('3개 메인 대시보드(index·hourly·rwis)가 공통 3탭 네비게이션과 엄격 CSP(인라인 script 없음)를 준수한다', () => {
  const pubDir = path.join(__dirname, '..', 'public');
  for (const fname of ['index.html', 'hourly.html', 'rwis.html']) {
    const html = fs.readFileSync(path.join(pubDir, fname), 'utf8');
    assert.ok(html.includes('href="./index.html"'), `${fname}에 도로기상 상황판 탭이 있어야 함`);
    assert.ok(html.includes('href="./hourly.html"'), `${fname}에 1시간 단기예보 탭이 있어야 함`);
    assert.ok(html.includes('href="./rwis.html"'), `${fname}에 도로살얼음상황판 탭이 있어야 함`);
    // script-src 'self' 준수: 인라인 실행 <script> 태그가 없어야 함
    const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
    assert.equal(inlineScripts.length, 0, `${fname}에 인라인 <script>가 없어야 함`);
  }
  const rwisHtml = fs.readFileSync(path.join(pubDir, 'rwis.html'), 'utf8');
  assert.ok(rwisHtml.includes('data-side-tab="short6" role="tab" aria-selected="true"'), 'rwis.html 우측 기본 탭은 6H 단기예보여야 함');
  assert.ok(rwisHtml.includes('data-side-tab="telemetry"'), '도로관측 탭이 존재해야 함');
  assert.ok(rwisHtml.includes('data-side-tab="cctv"'), '지점·CCTV 탭이 존재해야 함');
  assert.ok(rwisHtml.includes('id="bulletinCards"'), '특이사항 속보 영역이 존재해야 함');
  assert.ok(rwisHtml.includes('id="short6Matrix"'), '6H 13개소 단기예보 표가 존재해야 함');
  assert.ok(rwisHtml.includes('id="rwisReloadBtn"') && rwisHtml.includes('stamp-refresh-ico'), '실시간 상태 배지에 ↻ 새로고침 버튼이 통합되어야 함');
  assert.ok(rwisHtml.includes('id="rwisBurnInBtn"'), '잔상방지 토글 버튼이 존재해야 함');

  // P2 검증: 3개 대시보드 모두 상단 통합 [● 실시간 ↻] 배지 + 다크 상황실 기본 + 관할 이정 롤오버 title 포함
  const indexHtml = fs.readFileSync(path.join(pubDir, 'index.html'), 'utf8');
  const hourlyHtml = fs.readFileSync(path.join(pubDir, 'hourly.html'), 'utf8');
  assert.ok(indexHtml.includes('id="reloadAll"') && indexHtml.includes('hdr-stamp-pill'), 'index.html 상단에 통합 실시간 새로고침 배지가 있어야 함');
  assert.ok(hourlyHtml.includes('id="reloadHourlyBtn"') && hourlyHtml.includes('hdr-stamp-pill'), 'hourly.html 상단에 통합 실시간 새로고침 배지가 있어야 함');
  assert.ok(indexHtml.includes('<body class="dark-mode">') && hourlyHtml.includes('class="hourly-page dark-mode"'), 'index/hourly 기본 다크 상황실 테마가 일치해야 함');
  assert.ok(indexHtml.includes('title="고령지사 관할 95~176k'), 'index.html에 관할 이정 롤오버 툴팁이 있어야 함');
  assert.ok(rwisHtml.includes('title="고령지사 관할 95~176k'), 'rwis.html에 관할 이정 롤오버 툴팁이 있어야 함');
});

test('tv-guard: 1px 부드러운 픽셀이동 궤도(어지러움 방지), ON/OFF 저장, 평시 92%/경보 시 100% 휘도 복귀를 검증한다', async () => {
  const {
    PIXEL_ORBIT_STEPS,
    CALM_BRIGHTNESS,
    getOrbitOffset,
    computeTargetBrightness,
    readTvGuardEnabled,
    writeTvGuardEnabled
  } = await import('../public/tv-guard.js');

  assert.ok(PIXEL_ORBIT_STEPS.length >= 30);
  // 모든 스텝이 ±4px 이내이고, 인접 스텝(마지막→첫 스텝 포함) 이동 거리가 정확히 1px (어지러움 방지)
  for (let i = 0; i < PIXEL_ORBIT_STEPS.length; i++) {
    const a = getOrbitOffset(i);
    const b = getOrbitOffset((i + 1) % PIXEL_ORBIT_STEPS.length);
    assert.ok(Math.abs(a.dx) <= 4 && Math.abs(a.dy) <= 4, `step ${i} out of ±4px bounds`);
    const manhattan = Math.abs(a.dx - b.dx) + Math.abs(a.dy - b.dy);
    assert.equal(manhattan, 1, `step ${i}->${i + 1} must shift by exactly 1px (got ${manhattan}px)`);
  }

  // 기본 ON 및 localStorage ON/OFF 영속성
  const mem = new Map();
  const storage = { getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)) };
  assert.equal(readTvGuardEnabled(storage), true);
  writeTvGuardEnabled(false, storage);
  assert.equal(readTvGuardEnabled(storage), false);
  writeTvGuardEnabled(true, storage);
  assert.equal(readTvGuardEnabled(storage), true);

  // 평시 92%, 경보 시 즉시 100%, OFF 시 100%, 모바일 시 100%
  assert.equal(computeTargetBrightness({ enabled: true, isAlert: false, isDesktop: true }), CALM_BRIGHTNESS);
  assert.equal(computeTargetBrightness({ enabled: true, isAlert: true, isDesktop: true }), 1);
  assert.equal(computeTargetBrightness({ enabled: false, isAlert: false, isDesktop: true }), 1);
  assert.equal(computeTargetBrightness({ enabled: true, isAlert: false, isDesktop: false }), 1);
});

test('특이사항 속보: 5개 지역 특보 묶음 규칙(1개=1장, 2개=각각 2장, 3개+=1장 묶음) 및 6시간 특보 해제 감지를 검증한다', async () => {
  const {
    WATCH_WARNING_REGIONS,
    updateWarningHistory,
    buildSpecialBulletinCards
  } = await import('../public/rwis-data.js');

  assert.equal(WATCH_WARNING_REGIONS.length, 5);
  const nowMs = Date.UTC(2026, 10, 25, 3, 0, 0); // 2026-11-25 12:00 KST
  const makeWarnPayload = (regionNames, title = '대설주의보', level = '주의보', tmFc = '202611251030') => {
    const items = {};
    for (const r of WATCH_WARNING_REGIONS) {
      items[`${r.lat.toFixed(3)},${r.lon.toFixed(3)}`] = {
        name: r.name,
        warnings: regionNames.includes(r.name)
          ? [{ title, kind: title.replace(level, ''), level, tmFc, tmEf: '202611251100', announcedText: '11-25 10:30', effectiveText: '11-25 11:00' }]
          : []
      };
    }
    return { ok: true, warningsConfirmed: true, items };
  };

  // 1) 5개 특보구역 중 1개 구역만 특보 → 1장 단독 카드
  const c1 = buildSpecialBulletinCards({ warningsPayload: makeWarnPayload(['함양중부']), nowMs });
  assert.equal(c1.length, 1);
  assert.equal(c1[0].badge, '6h 특보 발표');
  assert.ok(c1[0].title.includes('함양중부'));

  // 2) 5개 특보구역 중 2개 구역 특보 → 각각 1장씩 총 2장 카드
  const c2 = buildSpecialBulletinCards({ warningsPayload: makeWarnPayload(['함양중부', '거창군남부']), nowMs });
  assert.equal(c2.length, 2);
  assert.ok(c2[0].title.includes('함양중부'));
  assert.ok(c2[1].title.includes('거창군남부'));

  // 3) 5개 특보구역 중 3개 구역 특보 → 1장의 묶음 카드
  const c3 = buildSpecialBulletinCards({ warningsPayload: makeWarnPayload(['함양중부', '거창군남부', '합천군서북부']), nowMs });
  assert.equal(c3.length, 1);
  assert.equal(c3[0].count, 3);
  assert.ok(c3[0].title.includes('3개 지역'));
  assert.ok(c3[0].detail.includes('함양중부·거창군남부·합천군서북부'));

  // 4) 5개 전 특보구역 특보 → 전 구간 5개 지역 1장 묶음 카드
  const c5 = buildSpecialBulletinCards({
    warningsPayload: makeWarnPayload(['함양중부', '거창군남부', '합천군서북부', '고령군', '달성군남부']),
    nowMs
  });
  assert.equal(c5.length, 1);
  assert.ok(c5[0].title.includes('전 구간 5개 지역'));

  // 5) 특보 해제 감지: 2개 구역 발효 → 해제 시 각각 2장 해제 카드, 6시간 초과 시 자동 만료
  let hist = updateWarningHistory(null, makeWarnPayload(['함양중부', '거창군남부']), nowMs);
  hist = updateWarningHistory(hist, makeWarnPayload([]), nowMs + 30 * 60 * 1000);
  const lifted2 = buildSpecialBulletinCards({
    warningsPayload: makeWarnPayload([]),
    warningHistory: hist,
    nowMs: nowMs + 60 * 60 * 1000
  });
  assert.equal(lifted2.length, 2);
  assert.equal(lifted2[0].category, 'warning-lifted');
  assert.equal(lifted2[0].badge, '6h 특보 해제');

  const expired = buildSpecialBulletinCards({
    warningsPayload: makeWarnPayload([]),
    warningHistory: hist,
    nowMs: nowMs + 7 * 3600 * 1000
  });
  assert.equal(expired.length, 0);
});

test('특이사항 속보: 6시간 이내 영하/강수/겹침 및 24시간 이내 야간 영하 예고를 유형별로 묶어 표출한다', async () => {
  const { SHORT13_ROUTE_ORDER, buildSpecialBulletinCards, alignShortTerm6hMatrix } = await import('../public/rwis-data.js');

  const makeHours = (temps, wetIdxs = []) => temps.map((t, i) => ({
    time: `2026-11-25T${String((12 + i) % 24).padStart(2, '0')}:00:00+09:00`,
    hourKst: (12 + i) % 24,
    isTomorrow: (12 + i) >= 24,
    temp: t,
    pop: wetIdxs.includes(i) ? 80 : 10,
    wet: wetIdxs.includes(i),
    rainMm: wetIdxs.includes(i) ? 2.5 : 0,
    snowCm: 0,
    pty: wetIdxs.includes(i) ? '1' : '0',
    sky: wetIdxs.includes(i) ? '4' : '1',
    isNight: ((12 + i) % 24) >= 18 || ((12 + i) % 24) < 6
  }));

  // 시나리오 A: 6시간 내에는 맑고 영상, 10시간 뒤(22시) 영하 진입 → 24h 이내 영하 예고 카드 1장
  const nightFreezePayload = {
    ok: true,
    regions: SHORT13_ROUTE_ORDER.map((id, i) => ({
      id,
      name: `지역${i + 1}`,
      county: '함양군',
      admin: '경남',
      color: '#38bdf8',
      windowStart: '2026-11-25T12:00:00+09:00',
      hours: makeHours(i < 4 ? [8, 8, 7, 6, 5, 4, 3, 2, 1, 0, -1, -2] : [8, 8, 7, 6, 5, 4, 3, 2, 2, 1, 1, 1])
    }))
  };
  const mat = alignShortTerm6hMatrix(nightFreezePayload);
  assert.equal(mat.headerHours.length, 6);
  assert.equal(mat.rows.length, 13);

  const cardsNight = buildSpecialBulletinCards({ shortTerm13: nightFreezePayload });
  assert.equal(cardsNight.length, 1);
  assert.equal(cardsNight[0].category, 'freeze-24h');
  assert.equal(cardsNight[0].count, 4);

  // 시나리오 B: 6시간 이내 강수 + 영하 동시 겹침 → 6h 결빙 겹침 + 6h 강수 + 6h 영하 카드
  const urgentPayload = {
    ok: true,
    regions: SHORT13_ROUTE_ORDER.map((id, i) => ({
      id,
      name: `지역${i + 1}`,
      county: '거창군',
      admin: '경남',
      color: '#f59e0b',
      windowStart: '2026-11-25T12:00:00+09:00',
      hours: makeHours(i < 2 ? [2, 1, -1, -2, -2, -1] : [3, 3, 2, 2, 2, 2], i < 2 ? [2, 3] : [])
    }))
  };
  const cardsUrgent = buildSpecialBulletinCards({ shortTerm13: urgentPayload });
  assert.ok(cardsUrgent.some(c => c.category === 'overlap-6h' && c.tone === 'crit'));
  assert.ok(cardsUrgent.some(c => c.category === 'wet-6h'));
  assert.ok(cardsUrgent.some(c => c.category === 'freeze-6h'));
});

test('P1 실측 예비살포 속보 카드 및 #38dbf8 안전 색상 통일을 검증한다', async () => {
  const { evaluateMeasuredPresaltAlerts, buildSpecialBulletinCards } = await import('../public/rwis-data.js');
  const { classifySeverityTier } = await import('../public/ice.js');

  // 1) 평온 건조 상태에서는 예비살포 카드 미발생
  const dryRes = evaluateMeasuredPresaltAlerts({
    roadStations: [
      { stnId: '14206', name: '함양(도)', roadTemp: 11.2, temp: 7.0, surfaceCode: 1, surfaceState: '건조' },
      { stnId: '14407', name: '번암교(도)', roadTemp: 8.0, temp: 5.5, surfaceCode: 1, surfaceState: '건조' }
    ]
  });
  assert.equal(dryRes.corridorHits.length, 0);
  assert.equal(dryRes.westLeadHits.length, 0);

  // 2) 관할(95~176k) 죽산천교 + 서쪽 선행(50~86k) 번암교 실측 예비살포 조건 도달 시 각각 최우선 속보 카드 생성
  const cards = buildSpecialBulletinCards({
    roadStations: [
      { stnId: '14409', name: '죽산천교(도)', roadTemp: 1.4, temp: 3.2, surfaceCode: 2, surfaceState: '습윤' },
      { stnId: '14407', name: '번암교(도)', roadTemp: 0.9, temp: 2.8, surfaceCode: 2, surfaceState: '습윤' }
    ]
  });
  const corCard = cards.find(c => c.category === 'measured-presalt');
  const westCard = cards.find(c => c.category === 'measured-presalt-west');
  assert.ok(corCard, '관할 구간 실측 예비살포 카드가 생성되어야 함');
  assert.ok(corCard.title.includes('죽산천교'));
  assert.ok(westCard, '서쪽 선행구간(50~86k) 예비살포 카드가 생성되어야 함');
  assert.ok(westCard.detail.includes('번암교'));

  // 3) 안전/평온 색상 #38dbf8 통일 검증
  const calmTier = classifySeverityTier({});
  assert.equal(calmTier.pinColor, '#38dbf8');
  const rwisJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'rwis.js'), 'utf8');
  assert.ok(rwisJs.includes("['#38dbf8'"), 'rwis.js LEVEL_COLORS[0]이 #38dbf8이어야 함');
  const stylesCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'styles.css'), 'utf8');
  assert.ok(stylesCss.includes('.dot-calm { background: #38dbf8; }'), 'styles.css .dot-calm이 #38dbf8이어야 함');
});

test('P2 hourly formatMdHm은 epoch ms 숫자와 ISO 문자열 모두 KST MM-DD HH:MM으로 정확히 포맷한다', async () => {
  const { formatMdHm } = await import('../public/hourly.js');
  // 2026-11-25 17:33 KST === 2026-11-25T08:33:00Z
  const ms = Date.parse('2026-11-25T08:33:00Z');
  assert.equal(formatMdHm(ms), '11-25 17:33');
  assert.equal(formatMdHm(String(ms)), '11-25 17:33');
  assert.equal(formatMdHm('2026-11-25T17:33:00+09:00'), '11-25 17:33');
  assert.equal(formatMdHm('2026-11-25T08:33:00Z'), '11-25 17:33');
});

test('P2.5 6h 실측 + 2h 예측 스파크라인 엔진(슬롯 조립·열관성 예측·인라인 SVG)을 검증한다', async () => {
  const core = await import('../lib/bionda-core.js');
  const { buildZoneTempTrendSeries, renderMicroSparklineSvg, enrichZonesWithBionda } = await import('../public/rwis-data.js');

  // 1) KST 30분 슬롯 생성 및 경량 JSON 조립 검증
  const nowMs = Date.parse('2026-11-25T17:45:00+09:00');
  const slots = core.buildRoadTrendSlots(nowMs, { hours: 6, stepMin: 30 });
  assert.ok(slots.length >= 12 && slots.length <= 13, `6h 30분 슬롯 수는 12~13개여야 함 (got ${slots.length})`);
  assert.equal(slots[slots.length - 1].isLatest, true);
  assert.equal(slots[0].immutable, true);

  const slotResults = slots.map((slot, idx) => ({
    slot,
    stations: [
      { stnId: '14409', name: '죽산천교(도)', milepostKm: 102.9, roadTemp: Number((7.5 - idx * 0.5).toFixed(1)), temp: Number((5.5 - idx * 0.4).toFixed(1)) },
      { stnId: '14206', name: '함양(도)', milepostKm: 95.0, roadTemp: idx === 3 ? null : 10.2, temp: 7.1 }
    ]
  }));
  const payload = core.assembleRoadTrendPayload({ line: '14', hours: 6, stepMin: 30, slotResults, nowMs });
  assert.equal(payload.ok, true);
  assert.equal(payload.times.length, slots.length);
  assert.equal(payload.stations['14409'].tr.length, slots.length);
  assert.equal(payload.stations['14206'].tr[3], null, '결측 센서는 0이 아닌 null로 보존되어야 함');

  // 2) 구간 170(죽산천교) 하강 추세 + 단기예보 강하 ΔTA 결합 → +2h 0°C 진입 감지
  const enriched = enrichZonesWithBionda({
    roadStations: [
      { stnId: '14409', name: '죽산천교(도)', milepostKm: 102.9, roadTemp: 1.5, temp: 0.7, surfaceCode: 1, surfaceState: '건조' }
    ]
  });
  const z170 = enriched.zones.find(z => z.suffix === '170');
  assert.equal(z170.roadObs.stationId, '14409');

  const shortTerm13 = {
    ok: true,
    regions: [
      {
        id: 'sudong',
        hours: [
          { time: '2026-11-25T17:00:00+09:00', temp: 1 },
          { time: '2026-11-25T18:00:00+09:00', temp: 0 },
          { time: '2026-11-25T19:00:00+09:00', temp: -1 }
        ]
      }
    ]
  };
  const series = buildZoneTempTrendSeries({ zone: z170, roadTrend: payload, shortTerm13, nowMs });
  assert.equal(series.tr.curVal, 1.5, '실황 표시 노면온도와 스파크라인 현재점이 일치해야 함');
  assert.ok(series.tr.delta6h < -5, '6시간 누적 하강폭이 반영되어야 함');
  assert.ok(series.tr.pred2h < series.tr.curVal, '하강 추세+기온 강하 시 +2h 노면 예측이 하락해야 함');
  assert.ok(series.tr.pred2h <= 0.2, `+2h 노면온도가 0°C 부근까지 하강해야 함 (got ${series.tr.pred2h})`);
  assert.equal(series.ta.pred2h, -1.3, '기온 +2h는 실측(0.7) + 예보 ΔTA(-2) = -1.3°C');
  assert.equal(series.ta.crossesZeroSoon, true);

  // 3) 인라인 SVG 스파크라인 렌더링 검증 (실선·점선·현재점·0° 기준선·위험색 에스컬레이션)
  const svgRoad = renderMicroSparklineSvg(series.tr, { kind: 'road', uid: 'z170-tr' });
  assert.ok(svgRoad.includes('sp-obs'), '6h 실측 실선 포함');
  assert.ok(svgRoad.includes('sp-pred'), '+2h 점선 예측 포함');
  assert.ok(svgRoad.includes('sp-now'), '현재 시점 앵커 점 포함');
  assert.ok(svgRoad.includes('0°'), '결빙 근접 시 0° 기준선 표시');
  assert.ok(svgRoad.includes('#fb7185'), '+2h 0.5°C 이하 진입 시 위험 로즈 색상 적용');

  // 4) 데이터 미수신 시에도 카드 높이가 흔들리지 않는 빈 플레이스홀더 SVG 반환
  const emptySvg = renderMicroSparklineSvg({ obs: [], pred: [] }, { kind: 'road', uid: 'empty' });
  assert.ok(emptySvg.includes('is-empty') && emptySvg.includes('viewBox="0 0 122 28"'));

  // 5) 교량 결빙관측소(14409 죽산천교)에 기온(TA)이 전부 null이어도 같은 구간의 남상졸음(14207) 기온 6h 시계열로 자동 보완
  const bridgeTrend = {
    ok: true,
    hours: 6,
    times: payload.times,
    stations: {
      '14409': { name: '죽산천교(도)', km: 102.9, tr: payload.stations['14409'].tr, ta: payload.times.map(() => null) },
      '14207': { name: '남상졸음(도)', km: 115.3, tr: payload.stations['14409'].tr, ta: payload.times.map((_, i) => Number((6.0 - i * 0.25).toFixed(1))) }
    }
  };
  const bridgeZone = enrichZonesWithBionda({ roadStations: [
    { stnId: '14409', name: '죽산천교(도)', stationType: '목표(결빙)', roadTemp: 1.5, temp: null }
  ] }).zones.find(z => z.suffix === '170');
  const bridgeSeries = buildZoneTempTrendSeries({ zone: bridgeZone, roadTrend: bridgeTrend, shortTerm13, nowMs });
  assert.equal(bridgeSeries.ta.curVal, null, '과거 기온을 현재로 쓰지 않아야 함');
  assert.equal(bridgeSeries.stationName, '죽산천교(도)');
  assert.equal(bridgeSeries.airStationName, '남상졸음(도)');
  assert.ok(bridgeSeries.ta.obs.length >= 10, '교량 TA 결측 시 동일 구간 기온 관측소 6h 추세로 자동 보완되어야 함');

  // 6) 일출/주간 상승 반전 검증: 과거 2h 노면이 하강했더라도 다음 2h 기온이 상승(+0.5, +1.5°C)하면 +2h 예측이 상승 기울기로 전환
  const sunriseShort13 = {
    ok: true,
    regions: [
      {
        id: 'sudong',
        hours: [
          { time: '2026-11-25T17:00:00+09:00', temp: 1 },
          { time: '2026-11-25T18:00:00+09:00', temp: 2 },
          { time: '2026-11-25T19:00:00+09:00', temp: 3 }
        ]
      }
    ]
  };
  const sunriseSeries = buildZoneTempTrendSeries({ zone: z170, roadTrend: payload, shortTerm13: sunriseShort13, nowMs });
  assert.ok(sunriseSeries.ta.pred2h > sunriseSeries.ta.curVal, '다음 2h 기온 상승 시 기온 예측은 상승 기울기여야 함');
  assert.ok(sunriseSeries.tr.pred2h > sunriseSeries.tr.curVal, '일출 상승 반전 시 노면 예측도 상승 기울기로 전환되어야 함');
});

test('P3 모듈 분리(snow-directive·minimap), 1시간 단기예보 24h 기본, 라이트모드 선명도를 검증한다', async () => {
  const { createSnowDirectiveStore, formatKstClock, parseKstHhmmToMs, getActionSignature } = await import('../public/snow-directive.js');
  const { resolveStationKm } = await import('../public/minimap.js');

  // 1) snow-directive.js 독립 동작 검증 (살포시각·특보해제·ACK 시그니처)
  const mem = new Map();
  const mockStorage = {
    getItem: k => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v))
  };
  const store = createSnowDirectiveStore({ storage: mockStorage });
  const place = { name: '거창군남부', lat: 35.644, lon: 127.910 };
  const nowMs = Date.parse('2026-11-25T08:00:00+09:00');
  assert.equal(formatKstClock(nowMs), '08:00');
  const parsedYesterday = parseKstHhmmToMs('23:30', nowMs);
  assert.ok(parsedYesterday < nowMs && (nowMs - parsedYesterday) === 8.5 * 3600000, '자정 이전 입력 시각은 전일로 해석');

  store.setSpreadTime(place, 'presalt', nowMs - 3600000);
  assert.equal(store.getSpreadEntry(place, 'presalt', nowMs)?.atMs, nowMs - 3600000);
  store.clearSpreadTime(place, 'presalt');
  assert.equal(store.getSpreadEntry(place, 'presalt', nowMs), null);

  store.syncSnowWarningHistory(place, { raw: [{ title: '대설주의보', kind: '대설' }] }, nowMs - 1800000);
  store.syncSnowWarningHistory(place, { raw: [] }, nowMs);
  assert.equal(store.getSnowWarningClearedState(place, { raw: [] }, nowMs + 60000).recentlyCleared, true);

  const cards = [{ stageId: 'presalt', state: 'watch', pcChip: '예비살포 2h전' }];
  assert.equal(getActionSignature(cards), 'presalt:watch:예비살포 2h전');
  store.acknowledgeActionCards(place, cards);
  assert.equal(store.getUnackedActionCards(place, { w: { ice: { decisionCards: cards } } }, nowMs).length, 0);
  const escalated = [{ stageId: 'presalt', state: 'urgent', pcChip: '예비살포 즉시' }];
  assert.equal(store.getUnackedActionCards(place, { w: { ice: { decisionCards: escalated } } }, nowMs).length, 1, '위험 격상 시 확인 숨김이 자동 해제되어야 함');

  // 2) minimap.js 이정 해석 검증
  assert.equal(resolveStationKm({ name: '죽산천교(도)' }), 102.9);
  assert.equal(resolveStationKm({ name: '커스텀', milepostKm: 134.1 }), 134.1);

  // 3) 1시간 단기예보 24시간 기본 & 라이트모드 선명도 검증
  const hourlyHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'hourly.html'), 'utf8');
  const hourlyJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'hourly.js'), 'utf8');
  const themeCss = fs.readFileSync(path.join(__dirname, '..', 'public', 'theme.css'), 'utf8');
  assert.ok(hourlyHtml.includes('class="hr-tbtn active" data-range="24"'), 'hourly.html 기본 활성 탭은 24시간이어야 함');
  assert.ok(hourlyJs.includes("range: '24'"), 'hourly.js state.range 기본값은 24여야 함');
  assert.ok(themeCss.includes('--ink: #0b1e21') && themeCss.includes('--muted: #2d494e'), '라이트모드 고대비 글자 토큰이 반영되어야 함');
  const { computeTargetBrightness } = await import('../public/tv-guard.js');
  assert.equal(computeTargetBrightness({ enabled: true, isAlert: false, isDesktop: true, isLightMode: true }), 1, '라이트모드에서는 회색 음영(brightness 0.92)을 씌우지 않아야 함');
  assert.equal(computeTargetBrightness({ enabled: true, isAlert: false, isDesktop: true, isLightMode: false }), 0.92);
});

test('도로살얼음상황판 최종 고도화: 7개 RWIS 콜아웃(습도 조건부 괄호)·구간 기준관측소·13개지역 지도 오버레이 토글을 검증한다', async () => {
  const {
    CORRIDOR_MAP_STATIONS,
    SHORT13_MAP_LOCATIONS,
    SHORT13_ROUTE_ORDER,
    formatStationBasisLabel,
    formatRwisCalloutLines
  } = await import('../public/rwis-data.js');

  // 1) 습도가 있는 일반 관측소: '함양(95k)' / '3.0°' / '노면 5.1° - 건조 (72%)'
  const stnHamyang = CORRIDOR_MAP_STATIONS.find(s => s.stnId === '14206');
  const hamLines = formatRwisCalloutLines(stnHamyang, { temp: 3.0, roadTemp: 5.1, humidity: 71.6, surfaceState: '건조' });
  assert.equal(hamLines.titleLeft, '함양(95k)');
  assert.equal(hamLines.titleRight, '3.0°');
  assert.equal(hamLines.subLine, '노면 5.1° - 건조 (72%)');
  const hamVisibility = formatRwisCalloutLines(stnHamyang, { visibility: 28972, roadTemp: null, temp: null }, 'vir');
  assert.equal(hamVisibility.titleRight, '');
  assert.equal(hamVisibility.subLine, '가시거리 29.0km');
  assert.equal(hamVisibility.isFault, false);
  for (const [visibility, label] of [[29649, '29.6'], [29650, '29.7'], [350, '0.4']]) {
    assert.equal(formatRwisCalloutLines(stnHamyang, { visibility }, 'vir').subLine, `가시거리 ${label}km`);
  }
  const hamMissing = formatRwisCalloutLines(stnHamyang, { visibility: null, roadTemp: 5.1 }, 'vir');
  assert.equal(hamMissing.subLine, '가시거리 결측');
  assert.equal(hamMissing.isFault, true);
  assert.equal(formatRwisCalloutLines(stnHamyang, null, 'vir').subLine, '지점 자료 미수신');

  // 2) 습도가 없는 교량 결빙관측소: 괄호 완전 생략 ('노면 4.3° - 건조')
  const stnJuksan = CORRIDOR_MAP_STATIONS.find(s => s.stnId === '14409');
  const jukLines = formatRwisCalloutLines(stnJuksan, { temp: null, roadTemp: 4.3, humidity: null, surfaceState: '건조' });
  assert.equal(jukLines.titleLeft, '죽산천교(103k)');
  assert.equal(jukLines.titleRight, '');
  assert.equal(jukLines.subLine, '노면 4.3° - 건조');
  assert.ok(!jukLines.subLine.includes('('), '습도 결측 시 괄호가 표시되면 안 됨');
  for (const stationId of ['14409', '14410']) {
    const bridge = CORRIDOR_MAP_STATIONS.find(station => station.stnId === stationId);
    const observation = { temp: null, roadTemp: 4.3, visibility: null };
    assert.equal(formatRwisCalloutLines(bridge, observation).titleRight, '');
    const visibility = formatRwisCalloutLines(bridge, observation, 'vir');
    assert.equal(visibility.subLine, '가시거리 —');
    assert.equal(visibility.isFault, false);
  }

  // 3) 구간 카드 기준 관측소 표기 ('함양(도) 기준' vs '죽산천교 기준')
  assert.equal(formatStationBasisLabel('함양(도)'), '함양(도) 기준');
  assert.equal(formatStationBasisLabel('죽산천교(도)'), '죽산천교 기준');
  assert.equal(formatStationBasisLabel('양전교(도)'), '양전교 기준');

  // 4) 13개 단기예보 지도 위치가 SHORT13_ROUTE_ORDER 13개소와 1:1 일치
  assert.equal(SHORT13_MAP_LOCATIONS.length, 13);
  assert.deepEqual(
    SHORT13_MAP_LOCATIONS.map(x => x.id).sort(),
    [...SHORT13_ROUTE_ORDER].sort()
  );

  // 5) 도구 순서와 세 가지 지도 보기의 초기 상태 검증
  const rwisHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'rwis.html'), 'utf8');
  const idxRoad = rwisHtml.indexOf('id="toggleRoadTempOverlay"');
  const idxS13 = rwisHtml.indexOf('id="toggleShort13Overlay"');
  const mapViews = [...rwisHtml.matchAll(/data-map-mode="(\w+)" aria-pressed="(true|false)"/g)];
  assert.ok(idxRoad > 0 && idxS13 > idxRoad && mapViews[0]?.index > idxS13);
  assert.deepEqual(mapViews.map(([, mode, pressed]) => [mode, pressed]), [
    ['big', 'false'], ['only', 'false'], ['default', 'true']
  ]);

  // 6) RWIS 7개 카드 대각 균형 도킹 배치 (상단좌측 2 · 하단중앙 2 · 상단 1 · 하단우측 2) 검증
  const dockByShort = Object.fromEntries(CORRIDOR_MAP_STATIONS.map(s => [s.shortName, s.dock]));
  assert.equal(dockByShort['함양'].row, 'top');
  assert.equal(dockByShort['죽산천교'].row, 'top');
  assert.ok(dockByShort['함양'].cx < dockByShort['죽산천교'].cx && dockByShort['죽산천교'].cx < 500, '함양·죽산천교는 상단 좌측 나란히 배치되어야 함');
  assert.equal(dockByShort['남상졸음'].row, 'bottom');
  assert.equal(dockByShort['거창휴'].row, 'bottom');
  assert.ok(dockByShort['남상졸음'].cx < dockByShort['거창휴'].cx, '남상졸음·거창휴는 하단 나란히 배치되어야 함');
  assert.equal(dockByShort['양전교'].row, 'top');
  assert.equal(dockByShort['논공휴'].row, 'bottom');
  assert.equal(dockByShort['논공교'].row, 'bottom');
  assert.ok(dockByShort['논공휴'].cx < dockByShort['논공교'].cx && dockByShort['논공휴'].cx > 1050, '논공휴·논공교는 하단 우측 나란히 배치되어야 함');

  // 7) SVG 레이어 Z-순서: 지시선(map-leader-underlay)이 노선·시군·13개지역·IC·RWIS 카드보다 하위 레이어로 먼저 그려지는지 검증
  const rwisJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'rwis.js'), 'utf8');
  const idxUnderlay = rwisJs.indexOf('class="map-leader-underlay"');
  const idxCorridor = rwisJs.indexOf('class="corridor-zones"');
  const idxCounty = rwisJs.indexOf('class="county-labels"');
  const idxS13Pins = rwisJs.indexOf('class="short13-map-pins"');
  const idxNodes = rwisJs.indexOf('class="route-nodes"');
  const idxRwisCards = rwisJs.indexOf('class="road-temp-pins"');
  assert.ok(
    idxUnderlay > 0 &&
    idxUnderlay < idxCorridor &&
    idxCorridor < idxCounty &&
    idxCounty < idxS13Pins &&
    idxS13Pins < idxNodes &&
    idxNodes < idxRwisCards,
    '지시선 레이어는 노선 및 모든 라벨·배지·카드 아래에 위치해야 함'
  );
  assert.ok(rwisJs.includes('renderKmaIconSvg(iconInfo, 26)'), '13개 지역 배지는 TV용 26px 대형 아이콘을 사용해야 함');
});

test('한국도로공사 도로살얼음 위험정보 대응방법 변경알림(주의·위험 격상 팝업 문구·점멸·고정식 기상정보·중복알림 방지) 및 결측/안전 분리를 검증한다', async () => {
  const {
    evaluateBranchIceEscalations,
    normalizeIceGrade
  } = await import('../public/ice-alert-modal.js');
  const {
    indexStationRisks,
    enrichZonesWithBionda,
    buildSpecialBulletinCards
  } = await import('../public/rwis-data.js');

  assert.equal(normalizeIceGrade(0), 0);
  assert.equal(normalizeIceGrade('2'), 2);
  assert.equal(normalizeIceGrade(null), null);
  assert.equal(normalizeIceGrade(-999), null);

  // 1) stationRisks 배열(실서버 응답 형태) 정규화 및 결측 시 '정보 없음'(No False Safety) 검증
  const emptyEnriched = enrichZonesWithBionda({ rwisZones: [], roadStations: [], roadRisk: null });
  assert.equal(emptyEnriched.zones[0].fsm.missing, true);
  assert.equal(emptyEnriched.zones[0].fsm.rawMax, null);
  assert.equal(emptyEnriched.zones[0].fsm.statusLabel, '정보 없음');

  const arrayRoadRisk = {
    ok: true,
    tmKst: '2026-11-26T00:05:00+09:00',
    stationRisks: [
      { stnId: '14209', name: '양전교(도)', iceLevel: 2, fogLevel: 0 },
      { stnId: '14407', name: '번암교(도)', iceLevel: 3, fogLevel: 0 } // 서쪽 관할외(72.9k)
    ]
  };
  const idxMap = indexStationRisks(arrayRoadRisk);
  assert.equal(idxMap.get('14209')?.iceLevel, 2);

  const enrichedFromArray = enrichZonesWithBionda({
    rwisZones: [],
    roadStations: [{ stnId: '14209', name: '양전교(도)', roadTemp: 1.3, temp: 2.8, surfaceCode: 2, surfaceState: '습윤' }],
    roadRisk: arrayRoadRisk
  });
  const z210 = enrichedFromArray.zones.find(z => z.suffix === '210'); // 고령IC-동고령IC (양전교)
  const z160 = enrichedFromArray.zones.find(z => z.suffix === '160'); // 함양IC-함양JC (미수신)
  assert.equal(z210.fsm.rawMax, 2);
  assert.equal(z210.fsm.missing, false);
  assert.equal(z210.fsm.statusLabel, '주의');
  assert.equal(z160.fsm.missing, true);
  assert.equal(z160.fsm.statusLabel, '정보 없음');

  // 2) 특이사항 속보 최우선(priority 1~2) KEC 격상 카드 생성 검증
  const bCards = buildSpecialBulletinCards({
    roadStations: [{ stnId: '14209', name: '양전교(도)', roadTemp: 1.3, temp: 2.8, surfaceCode: 2, surfaceState: '습윤' }],
    roadRisk: arrayRoadRisk,
    enrichedZones: enrichedFromArray.zones
  });
  assert.equal(bCards[0].category, 'kec-ice-escalation');
  assert.ok(bCards[0].title.includes('도로살얼음 위험정보 주의 격상'));

  // 3) KEC 공식 팝업 판정 순수 함수: 평시(0단계) -> 주의(2단계) 격상 -> 확인(Ack) -> 위험(3단계) 재격상 -> 해제(0단계) -> 재격상
  const roadStations = [
    { stnId: '14209', name: '양전교(도)', roadTemp: 1.2, temp: 2.6, surfaceCode: 2, surfaceState: '습윤' },
    { stnId: '14103', name: '논공휴(도)', roadTemp: 6.5, temp: 5.8, surfaceCode: 2, surfaceState: '습윤' } // 영상(>4°C, >2°C) 습윤 오탐 점검 케이스
  ];
  const nowMs = Date.parse('2026-11-26T00:05:00+09:00');

  // Step A: 초기 전 구간 안전(0단계) + 관할외(inBranch:false) 위험(3단계) -> 팝업 미발생!
  const step0 = evaluateBranchIceEscalations({
    prevLevels: {},
    ackMap: {},
    initialized: false,
    items: [
      { id: 'zone:210', label: '고령IC ↔ 동고령IC', kmLabel: '152.9~165.5k', inBranch: true, iceLevel: 0, stnIds: ['14209'] },
      { id: 'zone:230', label: '고령JC ↔ 옥포JC', kmLabel: '167.0~176.0k', inBranch: true, iceLevel: 0, stnIds: ['14103'] },
      { id: 'stn:14407', label: '번암교', kmLabel: '72.9k', inBranch: false, iceLevel: 3, stnIds: ['14407'] }
    ],
    roadStations,
    tmKst: '2026-11-26T00:00:00+09:00',
    nowMs
  });
  assert.equal(step0.shouldPopup, false);
  assert.equal(step0.activeAlertIds.length, 0);

  // Step B: 5분 뒤 고령IC↔동고령IC(저온 습윤) + 고령JC↔옥포JC(영상 습윤) 주의(2단계) 격상!
  const stepCaution = evaluateBranchIceEscalations({
    prevLevels: step0.nextLevels,
    ackMap: step0.nextAckMap,
    initialized: step0.initialized,
    items: [
      { id: 'zone:210', label: '고령IC ↔ 동고령IC', kmLabel: '152.9~165.5k', inBranch: true, iceLevel: 2, stnIds: ['14209'] },
      { id: 'zone:230', label: '고령JC ↔ 옥포JC', kmLabel: '167.0~176.0k', inBranch: true, iceLevel: 2, stnIds: ['14103'] }
    ],
    roadStations,
    tmKst: '2026-11-26T00:05:00+09:00',
    nowMs
  });
  assert.equal(stepCaution.shouldPopup, true);
  assert.equal(stepCaution.popupLevel, 2);
  assert.equal(stepCaution.refTimeText, '2026-11-26 00:05');
  assert.equal(stepCaution.headline, '도로살얼음 위험정보 주의 격상 알림');
  assert.equal(stepCaution.directive, '온도, 노면상태 확인 후 예비살포');
  assert.deepEqual(stepCaution.activeAlertIds, ['zone:210', 'zone:230']);
  // 저온 구간(양전교 1.2°C) vs 영상 습윤 구간(논공휴 6.5°C) 안내 문구 구분 확인
  const hitCold = stepCaution.triggeredItems.find(x => x.id === 'zone:210');
  const hitWarm = stepCaution.triggeredItems.find(x => x.id === 'zone:230');
  assert.equal(hitCold.isColdCondition, true);
  assert.ok(hitWarm.tempCheckNote.includes('습윤 오탐'));

  // Step C: 사용자가 [확인] 클릭 후 다음 5분 주기에 동일 주의(2단계) 유지 -> 팝업 재표출 안 함, 점멸(activeAlertIds)은 유지!
  const acked = {
    'zone:210': { level: 2, atMs: nowMs },
    'zone:230': { level: 2, atMs: nowMs }
  };
  const stepSteady = evaluateBranchIceEscalations({
    prevLevels: stepCaution.nextLevels,
    ackMap: acked,
    initialized: true,
    items: [
      { id: 'zone:210', label: '고령IC ↔ 동고령IC', kmLabel: '152.9~165.5k', inBranch: true, iceLevel: 2, stnIds: ['14209'] },
      { id: 'zone:230', label: '고령JC ↔ 옥포JC', kmLabel: '167.0~176.0k', inBranch: true, iceLevel: 2, stnIds: ['14103'] }
    ],
    roadStations,
    tmKst: '2026-11-26T00:10:00+09:00',
    nowMs: nowMs + 5 * 60000
  });
  assert.equal(stepSteady.shouldPopup, false);
  assert.deepEqual(stepSteady.activeAlertIds, ['zone:210', 'zone:230']);

  // Step D: 주의(2단계) -> 위험(3단계) 추가 격상 시 즉시 위험 팝업 재발동!
  const stepDanger = evaluateBranchIceEscalations({
    prevLevels: stepSteady.nextLevels,
    ackMap: stepSteady.nextAckMap,
    initialized: true,
    items: [
      { id: 'zone:210', label: '고령IC ↔ 동고령IC', kmLabel: '152.9~165.5k', inBranch: true, iceLevel: 3, stnIds: ['14209'] },
      { id: 'zone:230', label: '고령JC ↔ 옥포JC', kmLabel: '167.0~176.0k', inBranch: true, iceLevel: 2, stnIds: ['14103'] }
    ],
    roadStations,
    tmKst: '2026-11-26T00:15:00+09:00',
    nowMs: nowMs + 10 * 60000
  });
  assert.equal(stepDanger.shouldPopup, true);
  assert.equal(stepDanger.popupLevel, 3);
  assert.equal(stepDanger.headline, '도로살얼음 위험정보 위험 격상 알림');
  assert.equal(stepDanger.directive, '예비살포 실시');
  assert.ok(stepDanger.subDirective.includes('선(先)예비살포, 후(後)상황판단회의'));

  // Step E: 안전(0단계) 해제 시 Ack 기록 자동 초기화 -> 이후 다시 주의(2단계) 발생 시 정상 재알림!
  const stepClear = evaluateBranchIceEscalations({
    prevLevels: stepDanger.nextLevels,
    ackMap: { 'zone:210': { level: 3, atMs: nowMs + 10 * 60000 } },
    initialized: true,
    items: [
      { id: 'zone:210', label: '고령IC ↔ 동고령IC', kmLabel: '152.9~165.5k', inBranch: true, iceLevel: 0, stnIds: ['14209'] }
    ],
    roadStations,
    tmKst: '2026-11-26T00:20:00+09:00',
    nowMs: nowMs + 15 * 60000
  });
  assert.equal(stepClear.shouldPopup, false);
  assert.equal(stepClear.nextAckMap['zone:210'], undefined);
});

test('STEP 4·5 운영도구(diagnostics.html · history-72h.html) 엄격 CSP 준수 및 72시간 청크 병합 · 예비/본살포 전후 매칭 · UTF-8 BOM CSV 추출을 검증한다', async () => {
  const pubDir = path.join(__dirname, '..', 'public');
  for (const fname of ['diagnostics.html', 'history-72h.html']) {
    const html = fs.readFileSync(path.join(pubDir, fname), 'utf8');
    const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
    assert.equal(inlineScripts.length, 0, `${fname}에 인라인 <script>가 없어야 함`);
  }
  assert.ok(fs.existsSync(path.join(__dirname, '..', 'docs', 'MAINTENANCE_HISTORY.md')), '유지보수 이력 문서가 보관되어야 함');

  const {
    mergeHistoryChunks,
    analyzeSprayEventWindow,
    buildHistoryCsvContent
  } = await import('../public/history-72h.js');

  const chunkA = {
    ok: true,
    times: ['2026-11-26T00:00:00+09:00', '2026-11-26T01:00:00+09:00', '2026-11-26T02:00:00+09:00'],
    tm1s: ['202611260000', '202611260100', '202611260200'],
    stations: {
      '14209': {
        name: '양전교(도)', km: 158.2, stationType: '기본', elevation: 120,
        ta: [3.8, 2.5, 1.2],
        tr: [3.4, 2.1, 0.8],
        rh: [72, 79, 86],
        sc: [1, 2, 2],
        ss: ['건조', '습윤', '습윤'],
        rn: [0, 0.2, 0.5],
        sd: [0, 0, 0],
        ws: [1.2, 1.5, 1.8],
        vis: [20000, 15000, 12000],
        presalt: ['정상', '정상', '예비살포조건(저온습윤)']
      }
    }
  };
  const chunkB = {
    ok: true,
    times: ['2026-11-26T02:00:00+09:00', '2026-11-26T03:00:00+09:00', '2026-11-26T04:00:00+09:00'],
    tm1s: ['202611260200', '202611260300', '202611260400'],
    stations: {
      '14209': {
        name: '양전교(도)', km: 158.2, stationType: '기본', elevation: 120,
        ta: [1.2, 0.4, -0.2],
        tr: [0.8, 0.3, 0.1],
        rh: [86, 88, 85],
        sc: [2, 2, 1],
        ss: ['습윤', '습윤', '건조'],
        rn: [0.5, 0.6, 0.6],
        sd: [0, 0, 0],
        ws: [1.8, 2.0, 1.6],
        vis: [12000, 11000, 18000],
        presalt: ['예비살포조건(저온습윤)', '예비살포조건(저온습윤)', '노면저온(≤2℃)']
      }
    }
  };

  // 1) 중복 시각(02:00) 제거 및 5개 연속 시간 슬롯 병합 검증
  const merged = mergeHistoryChunks([chunkB, chunkA]);
  assert.equal(merged.slotCount, 5);
  assert.deepEqual(merged.stations['14209'].tr, [3.4, 2.1, 0.8, 0.3, 0.1]);

  // 2) 예비살포(02:00) 전 2h(00:00: 3.4°C) -> 살포 시점(02:00: 0.8°C) -> 후 2h(04:00: 0.1°C) 자동 매칭 검증
  const sprayEvent = {
    id: 'sp-1',
    kind: '예비살포',
    timeIso: '2026-11-26T02:05',
    stnId: 'all',
    memo: '1조 양전교~고령IC 수용액 살포'
  };
  const analysis = analyzeSprayEventWindow({ merged, event: sprayEvent });
  assert.equal(analysis.matched, true);
  assert.equal(analysis.stationName, '양전교');
  assert.equal(analysis.before2h.tr, 3.4);
  assert.equal(analysis.atSpray.tr, 0.8);
  assert.equal(analysis.after2h.tr, 0.1);
  assert.equal(analysis.coolingDelta2h, -2.6);
  assert.ok(analysis.rationaleSummary.includes('예비살포조건(저온습윤)'));

  // 3) 엑셀 호환 UTF-8 BOM(\uFEFF) 및 근무메모 포함 CSV 생성 검증
  const csv = buildHistoryCsvContent({ merged, scope: 'branch', sprayEvents: [sprayEvent] });
  assert.equal(csv.charCodeAt(0), 0xFEFF, '엑셀 한글 호환을 위한 UTF-8 BOM이 선두에 포함되어야 함');
  assert.ok(csv.includes('관측일시(KST),KMA시각코드,이정(km),관측소ID'));
  assert.ok(csv.includes('예비살포,1조 양전교~고령IC 수용액 살포'));
});

test('모바일 버그 수정 검증: diagnostics.js 개별 파이프라인 진단 격리 및 rwis-data.js 모바일 [지도 크게] 확대·90도 가로회전 레이아웃을 검증한다', async () => {
  const {
    evaluateRoadObsHealth,
    evaluateRoadRiskHealth,
    evaluateRwisHealth,
    evaluateShort13Health,
    evaluateWarningsHealth
  } = await import('../public/diagnostics.js');
  const { computeMobileBigMapLayout } = await import('../public/rwis-data.js');

  const nowMs = Date.parse('2026-11-26T22:25:00+09:00');

  // 1) 독립 진단 페이지: 개별 엔드포인트 평가 (일부 파이프라인 실패 시에도 타 카드가 정상 산출되어야 함)
  const roOk = evaluateRoadObsHealth({
    tm1: '202611262223',
    stations: [
      { stnId: '14206', roadTemp: 6.7, temp: 6.3 },
      { stnId: '14409', roadTemp: 6.5, temp: 6.1 }
    ]
  }, nowMs);
  assert.equal(roOk.status, 'degraded');
  assert.equal(roOk.missingRoadStationIds.length, 5);
  assert.equal(roOk.ageMinutes, 2);
  assert.equal(roOk.branchStationsActive, 2);

  const rrOk = evaluateRoadRiskHealth({
    ok: true,
    sources: { frgTmKst: '2026-11-26T22:20:00+09:00', fogTmKst: '2026-11-26T22:05:00+09:00' },
    branchSummary: {
      rangeLabel: '함양IC(95.0k)~옥포JC(176.0k)',
      maxIce: 2,
      iceLabel: '주의',
      total1km: 162,
      iceCounts: [120, 22, 20, 0],
      missingIceCount: 0
    }
  }, nowMs);
  assert.equal(rrOk.status, 'healthy');
  assert.equal(rrOk.invariantOk, true);
  assert.equal(rrOk.fogLagMinutes, 15);

  const rwOk = evaluateRwisHealth({
    ok: true,
    rwis: {
      tm: { FR: '202611262215', VR: '202611262200' },
      zones: new Array(16).fill({ fsm: { level: 2 }, vir: { level: 0 } })
    }
  }, nowMs);
  assert.equal(rwOk.status, 'healthy');
  assert.equal(rwOk.vrLagMinutes, 15);
  const fr = { level: 2 };
  const fallback = evaluateRwisHealth({ ok: true, tm: { FR: '202611262215', VR: '202611262200' },
    tmFallback: { FR: false, VR: true }, zones: new Array(16).fill({ fsm: fr, vir: { level: 0 } }) }, nowMs);
  assert.equal(fallback.status, 'degraded');
  assert.equal(fallback.fr.status, 'current');
  assert.equal(fallback.vr.status, 'fallback');

  const s13Timeout = evaluateShort13Health({ ok: false, error: '응답 시간 초과 (34초)' }, nowMs);
  assert.equal(s13Timeout.status, 'critical');
  assert.ok(s13Timeout.error.includes('34초'));

  const wrnOk = evaluateWarningsHealth(
    { forecastConfigured: true, roadConfigured: true, cctvConfigured: true },
    { ok: true, stale: false, totalNational: 3 }
  );
  assert.equal(wrnOk.status, 'healthy');
  assert.equal(wrnOk.nationalActiveCount, 3);

  // 2) 모바일 세로(390x640) [지도 크게]: 기존 390px 고정 축소 대신 높이 채움 확대(>= 1100px 폭) 적용 검증
  const portraitPan = computeMobileBigMapLayout({ stageW: 390, stageH: 640, zoom: null, rotated: false });
  assert.equal(portraitPan.rotated, false);
  assert.ok(portraitPan.renderW >= 1100, `모바일 크게 보기 폭은 1100px 이상으로 확대되어야 함 (got ${portraitPan.renderW})`);
  assert.ok(portraitPan.renderH <= 640, `상·하단 RWIS 콜아웃 카드가 잘리지 않도록 높이는 스테이지 이하여야 함 (got ${portraitPan.renderH})`);
  assert.ok(portraitPan.scalePct >= 280);

  // 3) 모바일 세로(390x640) [↻ 가로한눈에] 90° 회전 모드: 전구간이 회전 박스에 무손실 수용되는지 검증
  const portraitRot = computeMobileBigMapLayout({ stageW: 390, stageH: 640, rotZoom: 1.0, rotated: true });
  assert.equal(portraitRot.rotated, true);
  assert.ok(portraitRot.renderW >= 600, `90도 회전 시 가로 길이가 스테이지 세로(640)를 활용해 600px 이상이어야 함 (got ${portraitRot.renderW})`);
  assert.equal(portraitRot.sizerW, portraitRot.renderH);
  assert.equal(portraitRot.sizerH, portraitRot.renderW);
  assert.ok(portraitRot.sizerW <= 390 && portraitRot.sizerH <= 640, '1배 맞춤 회전 시 세로 화면 안에 전구간이 한눈에 들어와야 함');
});

test('도로살얼음 격상 팝업 TV 고도화: 1분(60초) 카운트다운, 8개 전구간 현황바, 4칸 그리드 및 동일 격상 시각 묶음 표시를 검증한다', async () => {
  const {
    POPUP_AUTO_CLOSE_SEC,
    formatConfirmCountdownText,
    evaluateBranchIceEscalations
  } = await import('../public/ice-alert-modal.js');

  // 1) 1분(60초) 팝업 기준 및 확인 버튼 카운트다운 문자열 검증
  assert.equal(POPUP_AUTO_CLOSE_SEC, 60);
  assert.equal(formatConfirmCountdownText(60), '확인 (60초)');
  assert.equal(formatConfirmCountdownText(59), '확인 (59초)');
  assert.equal(formatConfirmCountdownText(0), '확인 (0초)');

  const roadStations = [
    { stnId: '14206', name: '함양(도)', temp: 12.9, roadTemp: 14.0, surfaceState: '건조' },
    { stnId: '14409', name: '죽산천교(도)', temp: null, roadTemp: 13.5, surfaceState: '건조' },
    { stnId: '14207', name: '남상졸음(도)', temp: 13.1, roadTemp: 14.8, surfaceState: '건조' },
    { stnId: '14208', name: '거창휴(도)', temp: 14.7, roadTemp: 17.2, surfaceState: '건조' },
    { stnId: '14209', name: '양전교(도)', temp: 14.7, roadTemp: 11.5, surfaceState: '건조' },
    { stnId: '14103', name: '논공휴(도)', temp: 13.8, roadTemp: 14.2, surfaceState: '건조' }
  ];

  const makeZones = lvMap => [
    { id: 'zone:160', sortOrder: 0, label: '함양IC ↔ 함양JC', kmLabel: '95.0~97.3k', inBranch: true, iceLevel: lvMap['160'] ?? 0, stnIds: ['14206'] },
    { id: 'zone:170', sortOrder: 1, label: '함양JC ↔ 거창IC', kmLabel: '97.3~121.1k', inBranch: true, iceLevel: lvMap['170'] ?? 0, stnIds: ['14409'] },
    { id: 'zone:180', sortOrder: 2, label: '거창IC ↔ 가조IC', kmLabel: '121.1~131.1k', inBranch: true, iceLevel: lvMap['180'] ?? 0, stnIds: ['14207'] },
    { id: 'zone:190', sortOrder: 3, label: '가조IC ↔ 해인사IC', kmLabel: '131.1~146.4k', inBranch: true, iceLevel: lvMap['190'] ?? 0, stnIds: ['14208'] },
    { id: 'zone:200', sortOrder: 4, label: '해인사IC ↔ 고령IC', kmLabel: '146.4~152.9k', inBranch: true, iceLevel: lvMap['200'] ?? 0, stnIds: ['14209'] },
    { id: 'zone:210', sortOrder: 5, label: '고령IC ↔ 동고령IC', kmLabel: '152.9~165.5k', inBranch: true, iceLevel: lvMap['210'] ?? 0, stnIds: ['14209'] },
    { id: 'zone:220', sortOrder: 6, label: '동고령IC ↔ 고령JC', kmLabel: '165.5~167.0k', inBranch: true, iceLevel: lvMap['220'] ?? 0, stnIds: ['14209'] },
    { id: 'zone:230', sortOrder: 7, label: '고령JC ↔ 옥포JC', kmLabel: '167.0~176.0k', inBranch: true, iceLevel: lvMap['230'] ?? 0, stnIds: ['14103'] }
  ];

  const t0 = Date.parse('2026-11-27T10:20:00+09:00');
  const boot = evaluateBranchIceEscalations({
    prevLevels: {}, ackMap: {}, stateMap: {}, initialized: false,
    items: makeZones({}), roadStations, tmKst: '2026-11-27T10:15:00+09:00', nowMs: t0 - 5 * 60000
  });
  assert.equal(boot.shouldPopup, false);
  assert.equal(boot.corridorOverview.length, 8);
  const atFirstVisit = evaluateBranchIceEscalations({
    items: makeZones({ '160': 2, '170': 2, '180': 2, '190': 2, '200': 2 }),
    tmKst: '2026-11-27T10:20:00+09:00', nowMs: t0
  });
  assert.equal(atFirstVisit.activeItems.length, 5);
  assert.equal(atFirstVisit.shouldPopup, false);
  assert.deepEqual(atFirstVisit.triggeredItems, []);
  assert.equal(atFirstVisit.activeItems.every(item => !item.isNewlyTriggered), true);

  // 2) 10:20에 2개 구간(160, 180) 동시 격상 -> 1개 그룹(10:20, 4칸 그리드)
  const wave1 = evaluateBranchIceEscalations({
    prevLevels: boot.nextLevels,
    ackMap: boot.nextAckMap,
    stateMap: boot.nextStateMap,
    initialized: true,
    items: makeZones({ '160': 2, '180': 2 }),
    roadStations,
    tmKst: '2026-11-27T10:20:00+09:00',
    nowMs: t0
  });
  assert.equal(wave1.shouldPopup, true);
  assert.equal(wave1.escalationGroups.length, 1);
  assert.equal(wave1.escalationGroups[0].escalatedAt, '2026-11-27 10:20');
  assert.equal(wave1.escalationGroups[0].spanCols, 4);
  assert.equal(wave1.escalationGroups[0].innerCols, 4);
  assert.equal(wave1.escalationGroups[0].newCount, 2);

  // 1분 자동 닫힘(Ack 기록) 시뮬레이션
  const ackAfterWave1 = {
    'zone:160': { level: 2, atMs: t0 + 60000 },
    'zone:180': { level: 2, atMs: t0 + 60000 }
  };

  // 3) 10:35에 나머지 2개 구간(190, 200) 추가 격상 -> 10:35 신규 그룹(2칸) + 10:20 기존 유지 그룹(2칸) = 1줄 4칸 동시 표출!
  const wave2 = evaluateBranchIceEscalations({
    prevLevels: wave1.nextLevels,
    ackMap: ackAfterWave1,
    stateMap: wave1.nextStateMap,
    initialized: true,
    items: makeZones({ '160': 2, '180': 2, '190': 2, '200': 2 }),
    roadStations,
    tmKst: '2026-11-27T10:35:00+09:00',
    nowMs: t0 + 15 * 60000
  });
  assert.equal(wave2.shouldPopup, true);
  assert.equal(wave2.corridorOverview.length, 8);
  assert.equal(wave2.activeItems.length, 4);
  assert.equal(wave2.triggeredItems.length, 2);
  assert.equal(wave2.escalationGroups.length, 2);

  // 첫 번째 그룹: 10:35 신규 동시 격상 2구간 (span 2)
  assert.equal(wave2.escalationGroups[0].escalatedAt, '2026-11-27 10:35');
  assert.equal(wave2.escalationGroups[0].hasNew, true);
  assert.equal(wave2.escalationGroups[0].spanCols, 2);
  assert.deepEqual(wave2.escalationGroups[0].items.map(x => x.id), ['zone:190', 'zone:200']);

  // 두 번째 그룹: 10:20 기존 발효 유지 2구간 (span 2) — 기존 격상 시각이 보존됨!
  assert.equal(wave2.escalationGroups[1].escalatedAt, '2026-11-27 10:20');
  assert.equal(wave2.escalationGroups[1].hasNew, false);
  assert.equal(wave2.escalationGroups[1].spanCols, 2);
  assert.deepEqual(wave2.escalationGroups[1].items.map(x => x.id), ['zone:160', 'zone:180']);
});

test('RWIS 미수신·빈칸 핫픽스: 무관측소 구간(180·200·220) 인접 참고 연결, 실제 센서 결측(-999) 경고 표시, 기상청 RWIS 지연 배지를 검증한다', async () => {
  const {
    CORRIDOR_MAP_STATIONS,
    enrichZonesWithBionda,
    branchAlertItems,
    buildZoneTempTrendSeries,
    renderMicroSparklineSvg,
    formatStationBasisLabel,
    formatRwisCalloutLines,
    formatRwisSourceStampBits
  } = await import('../public/rwis-data.js');

  const nowMs = Date.parse('2026-12-01T15:08:00+09:00');
  const fullCorridorStations = [
    { stnId: '14206', name: '함양(도)', milepostKm: 95.0, roadTemp: 21.3, temp: 20.1, humidity: 22, surfaceCode: 1, surfaceState: '건조' },
    { stnId: '14409', name: '죽산천교(도)', milepostKm: 102.9, roadTemp: 20.9, temp: null, humidity: null, surfaceCode: 1, surfaceState: '건조' },
    { stnId: '14207', name: '남상졸음(도)', milepostKm: 115.3, roadTemp: 21.4, temp: 20.3, humidity: 16, surfaceCode: 1, surfaceState: '건조' },
    { stnId: '14208', name: '거창휴(도)', milepostKm: 134.1, roadTemp: 22.5, temp: 19.3, humidity: 21, surfaceCode: 1, surfaceState: '건조' },
    { stnId: '14209', name: '양전교(도)', milepostKm: 158.2, roadTemp: 21.2, temp: 20.9, humidity: 30, surfaceCode: 1, surfaceState: '건조' },
    { stnId: '14103', name: '논공휴(도)', milepostKm: 169.2, roadTemp: 25.2, temp: 21.3, humidity: 31, surfaceCode: 1, surfaceState: '건조' },
    { stnId: '14410', name: '논공교(도)', milepostKm: 171.3, roadTemp: 20.5, temp: null, humidity: null, surfaceCode: 1, surfaceState: '건조' }
  ];

  // 1) 내부 설치 RWIS가 없는 180(거창↔가조)·200(해인사↔고령)·220(동고령↔고령JC)이 빈칸(—) 대신 최단거리 인접 RWIS 참고값을 표출하고, 경보 스코프는 오염시키지 않는다
  const roadRisk = { stationRisks: [{ stnId: '14208', iceLevel: 3 }] };
  const enriched = enrichZonesWithBionda({ rwisZones: [], roadStations: fullCorridorStations, roadRisk });
  const z180 = enriched.zones.find(z => z.suffix === '180');
  const z200 = enriched.zones.find(z => z.suffix === '200');
  const z220 = enriched.zones.find(z => z.suffix === '220');
  assert.equal(z180.roadObs.obsStatus, 'nearby-ref');
  assert.equal(z180.roadObs.isNearbyRef, true);
  assert.equal(z180.roadObs.minRoadTemp, 22.5);
  assert.equal(z180.roadObs.minAirTemp, 19.3);
  assert.equal(formatStationBasisLabel(z180.roadObs.stationName, { isNearbyRef: true }), '인접 거창휴 참고');
  assert.equal(formatStationBasisLabel(z200.roadObs.stationName, { isNearbyRef: true }), '인접 양전교 참고');
  assert.equal(formatStationBasisLabel(z220.roadObs.stationName, { isNearbyRef: true }), '인접 논공휴 참고');

  // 경보 스코프 격리: 14208의 012 분석(3단계)은 오직 190에만 반영되고 180·200으로 번지지 않음
  const alerts = branchAlertItems(enriched.zones, { fsmTime: '202612011430', frgTime: '202612011505' });
  assert.deepEqual(alerts.filter(a => a.iceLevel !== null).map(a => a.id), ['frg-zone:190']);

  // 180 구간의 6h+2h 스파크라인도 인접 관측소 시계열로 정상 렌더링 (빈 점선 is-empty 아님)
  const trendTimes = [
    '2026-12-01T13:00:00+09:00',
    '2026-12-01T14:00:00+09:00',
    '2026-12-01T15:00:00+09:00'
  ];
  const roadTrend = {
    ok: true,
    hours: 6,
    times: trendTimes,
    stations: {
      '14208': { name: '거창휴(도)', km: 134.1, tr: [19.8, 21.4, 22.3], ta: [17.5, 18.6, 19.2] }
    }
  };
  const s180 = buildZoneTempTrendSeries({ zone: z180, roadTrend, nowMs });
  assert.equal(s180.tr.curVal, 22.5);
  assert.ok(!renderMicroSparklineSvg(s180.tr, { kind: 'road', uid: 'z180' }).includes('is-empty'));

  // 2) 최단거리 인접 관측소(14208 거창휴)가 고장(-999)이면 차순위 인접 관측소(14207 남상졸음)로 자동 폴백한다
  const geochangFaultList = fullCorridorStations.map(s => (
    s.stnId === '14208' ? { ...s, roadTemp: null, temp: null, humidity: null, surfaceCode: null, surfaceState: '관측중' } : s
  ));
  const faultEnriched = enrichZonesWithBionda({ rwisZones: [], roadStations: geochangFaultList });
  const z190Fault = faultEnriched.zones.find(z => z.suffix === '190'); // 190은 내부 관측소(14208) 단독 고장 -> sensor-fault!
  const z180Fallback = faultEnriched.zones.find(z => z.suffix === '180'); // 180은 14207 남상졸음 참고로 폴백!
  assert.equal(z190Fault.roadObs.obsStatus, 'sensor-fault');
  assert.equal(z190Fault.roadObs.isSensorFault, true);
  assert.equal(z190Fault.roadObs.minRoadTemp, null);
  assert.equal(formatStationBasisLabel(z190Fault.roadObs.stationName, { isFault: true }), '거창휴 결측');
  assert.equal(z180Fallback.roadObs.obsStatus, 'nearby-ref');
  assert.equal(z180Fallback.roadObs.stationId, '14207');
  assert.equal(formatStationBasisLabel(z180Fallback.roadObs.stationName, { isNearbyRef: true }), '인접 남상졸음 참고');

  // 센서 결측 구간은 과거 이력이 남아 있어도 허위 현재값/+2h 예측을 생성하지 않음
  const faultSeries = buildZoneTempTrendSeries({ zone: z190Fault, roadTrend, nowMs });
  assert.equal(faultSeries.tr.curVal, null);
  assert.equal(faultSeries.tr.pred2h, null);

  // 3) 노선도 콜아웃: 관측소 전체 결측(-999) 시 지도에서 사라지지 않고 '미수신 / 센서 결측 · 점검중' 반환 + 노면만 결측 시 허위 '건조' 금지
  const stnGeochang = CORRIDOR_MAP_STATIONS.find(s => s.stnId === '14208');
  const fullFaultLines = formatRwisCalloutLines(stnGeochang, { roadTemp: null, temp: null, surfaceState: '관측중' });
  assert.equal(fullFaultLines.isFault, true);
  assert.equal(fullFaultLines.titleLeft, '거창휴(134k)');
  assert.equal(fullFaultLines.titleRight, '결측');
  assert.equal(fullFaultLines.subLine, '관측값 결측');
  assert.equal(formatRwisCalloutLines(stnGeochang, null).subLine, '지점 자료 미수신');

  const roadOnlyFaultLines = formatRwisCalloutLines(stnGeochang, { roadTemp: null, temp: 4.1, humidity: 68, surfaceState: '관측중' });
  assert.equal(roadOnlyFaultLines.isFault, false);
  assert.equal(roadOnlyFaultLines.titleRight, '4.1°');
  assert.equal(roadOnlyFaultLines.subLine, '노면 결측 - 미수신 (68%)');
  assert.ok(!roadOnlyFaultLines.subLine.includes('건조'), '노면온도·상태 결측 시 허위 건조 표출 금지');

  // 4) 기상청 RWIS 상류 시각 지연(25분 이상, 예: 15:08 기준 RWIS 14:30 = 38분 지연) 시 지연 배지 노출
  const delayedBits = formatRwisSourceStampBits({
    roadHm: '15:06', roadAgeMin: 2,
    frHm: '14:30', frAgeMin: 38,
    vrHm: '14:40', vrAgeMin: 28,
    metric: 'fsm'
  });
  assert.deepEqual(delayedBits, ['노면실측 15:06', 'RWIS 14:30 ⚠지연(38분)', '안개 14:40']);

  const normalBits = formatRwisSourceStampBits({
    roadHm: '15:06', roadAgeMin: 2,
    frHm: '15:00', frAgeMin: 8,
    vrHm: '15:00', vrAgeMin: 8,
    metric: 'fsm'
  });
  assert.deepEqual(normalBits, ['노면실측 15:06', 'RWIS 15:00']);
});

test('살얼음상황판 야간(기본)·주간 모드 전 탭 연동 및 API 호출 최적화(1~4순위: 정각·발표시각 분리, AWS Edge 캐시)를 검증한다', async t => {
  const pubDir = path.join(__dirname, '..', 'public');
  const rwisHtml = fs.readFileSync(path.join(pubDir, 'rwis.html'), 'utf8');
  const rwisCss = fs.readFileSync(path.join(pubDir, 'rwis.css'), 'utf8');
  const rwisJs = fs.readFileSync(path.join(pubDir, 'rwis.js'), 'utf8');
  const tvGuardJs = fs.readFileSync(path.join(pubDir, 'tv-guard.js'), 'utf8');

  // 1) rwis.html 기본 야간모드(dark-mode) + 주간모드 토글 버튼 + SETTINGS_KEY 동기화 + 주간모드 CSS 검증
  assert.ok(rwisHtml.includes('<body class="rwis-page dark-mode">'), 'rwis.html 기본 테마는 야간모드(dark-mode)여야 함');
  assert.ok(rwisHtml.includes('id="rwisThemeBtn"') && rwisHtml.includes('id="rwisThemeLabel"'), '주간/야간 전환 버튼이 존재해야 함');
  assert.ok(rwisJs.includes("const SETTINGS_KEY = 'weather-watch:settings:v2';"), '전 상황판 공통 테마 설정 키와 동기화되어야 함');
  assert.ok(rwisCss.includes('body.rwis-page:not(.dark-mode)'), '주간모드 전용 라이트 테마 스타일이 정의되어야 함');
  assert.ok(!tvGuardJs.includes("classList.contains('rwis-page')"), 'tv-guard가 rwis 주간모드에서도 밝기 감쇠 없이 정상 동작해야 함');

  const { renderMicroSparklineSvg } = await import('../public/rwis-data.js');
  const sampleSeries = {
    obs: [{ ratio: 0, v: 12.0 }, { ratio: 1, v: 14.0 }],
    pred: [{ h: 1, v: 13.5 }, { h: 2, v: 13.0 }],
    minFuture: 13.0
  };
  const lightSpark = renderMicroSparklineSvg(sampleSeries, { kind: 'road', uid: 'lt', lightMode: true });
  const darkSpark = renderMicroSparklineSvg(sampleSeries, { kind: 'road', uid: 'dk', lightMode: false });
  assert.ok(lightSpark.includes('#0284c7') && lightSpark.includes('fill="#ffffff"'), '주간모드 스파크라인은 고대비 청색과 흰색 링을 사용해야 함');
  assert.ok(darkSpark.includes('#38dbf8') && darkSpark.includes('fill="#07111e"'), '야간모드 스파크라인은 시안색과 다크 링을 유지해야 함');

  // 2) 우선순위 2: 정각(17:00:02)에는 아직 17:00 단기예보 미발표이므로 isShortUpdateDue === false, 발표 직후(17:11:20)에만 true 전환 검증
  const {
    expectedLatestShortBaseMs,
    isShortUpdateDue,
    msUntilNextShortRelease
  } = await import('../public/hourly.js');

  const sources14 = { shortBase: '2026-12-01T14:00:00+09:00', ultraBase: '2026-12-01T16:30:00+09:00' };
  const at1700 = Date.parse('2026-12-01T17:00:02+09:00');
  const at1711 = Date.parse('2026-12-01T17:11:20+09:00');
  const at0130 = Date.parse('2026-12-02T01:30:00+09:00');

  assert.equal(isShortUpdateDue(sources14, at1700), false, '17:00 정각에는 아직 14:00 발표분이 최신이므로 원천 강제 조회 불필요');
  assert.equal(isShortUpdateDue(sources14, at1711), true, '17:11:20 이후에는 17:00 신규 발표분 조회 대상이어야 함');
  assert.equal(expectedLatestShortBaseMs(at0130), Date.parse('2026-12-01T23:00:00+09:00'), '자정~02:11 사이에는 전일 23:00 회차를 기대해야 함');
  assert.equal(msUntilNextShortRelease(at1700, 11, 20), (11 * 60 + 18) * 1000, '17:00:02에서 다음 단기 픽업(17:11:20)까지 남은 시간 계산');

  // 3) 우선순위 3: Worker /api/short-term-12?view=aws 공유 Edge 캐시 적중 및 빈/오류 응답 미캐시 검증
  const workerMod = await import('../cloudflare/worker.js');
  const worker = workerMod.default;
  const edgeStore = new Map();
  const prevCaches = globalThis.caches;
  const prevFetch = globalThis.fetch;
  let upstreamAwsCalls = 0;
  let returnEmpty = false;
  let returnUnavailable = false;
  let awsNow = Date.parse('2026-12-01T17:11:20+09:00');
  t.mock.method(Date, 'now', () => awsNow);

  globalThis.caches = {
    default: {
      async match(req) {
        const hit = edgeStore.get(req.url || String(req));
        return hit ? hit.clone() : null;
      },
      async put(req, res) {
        edgeStore.set(req.url || String(req), res.clone());
      }
    }
  };
  globalThis.fetch = async (url) => {
    const s = String(url);
    if (s.includes('nph-aws2_min')) {
      upstreamAwsCalls++;
      if (returnEmpty) {
        return new Response('# empty\n', { status: 200 });
      }
      if (returnUnavailable) return new Response(null, { status: 503 });
      const k = new Date(Date.now() + 9 * 3600000 - 60000);
      const p2 = n => String(n).padStart(2, '0');
      const stamp = `${k.getUTCFullYear()}${p2(k.getUTCMonth() + 1)}${p2(k.getUTCDate())}${p2(k.getUTCHours())}${p2(k.getUTCMinutes())}`;
      return new Response([
        '# YYMMDDHHMI STN WD1 WS1 WDS WSS WD10 WS10 TA RE RN-15m RN-60m RN-12H RN-DAY HM PA PS TD',
        `${stamp},264,0,0,0,0,0,0,12.4,0,0.0,0.0,0.0,0.0,55,1000,1000,3,=`
      ].join('\n'), { status: 200 });
    }
    throw new Error('unexpected fetch: ' + s);
  };

  try {
    const env = { KMA_SERVICE_KEY: 'test-aws-edge-key-' + Date.now() };
    // 빈 응답은 Edge 캐시에 저장되면 안 됨
    returnEmpty = true;
    const emptyRes = await worker.fetch(new Request('https://example.com/api/short-term-12?view=aws&force=1'), env, {});
    assert.equal(emptyRes.headers.get('Cache-Control'), 'no-store');
    assert.equal(edgeStore.size, 0, '유효 관측시각이 없는 빈 응답은 Edge 캐시에 저장 금지');

    // 정상 응답은 Edge 캐시에 s-maxage=90으로 저장되고, 다른 키(다른 인스턴스 시뮬레이션)로 조회해도 Edge 캐시가 즉시 응답해야 함
    returnEmpty = false;
    const okRes1 = await worker.fetch(new Request('https://example.com/api/short-term-12?view=aws&force=1'), env, {});
    assert.equal(okRes1.status, 200);
    assert.ok((okRes1.headers.get('Cache-Control') || '').includes('s-maxage=90'));
    assert.equal(edgeStore.size, 2, '일반 조회 캐시와 장애 복구용 직전 관측을 저장');

    const callsBeforeHit = upstreamAwsCalls;
    const envOtherIsolate = { KMA_SERVICE_KEY: 'other-isolate-key-' + Date.now() };
    const okRes2 = await worker.fetch(new Request('https://example.com/api/short-term-12?view=aws'), envOtherIsolate, {});
    assert.equal(okRes2.status, 200);
    assert.equal(upstreamAwsCalls, callsBeforeHit, 'Edge 캐시 적중 시 다른 인스턴스에서도 원천 AWS 재호출이 발생하지 않아야 함');

    returnUnavailable = true;
    edgeStore.delete('https://bionda-edge-cache.internal/api/short-term-12?view=aws');
    workerMod.__resetWorkerCaches();
    const request = (force = '') => new Request(`https://example.com/api/short-term-12?view=aws${force}`);
    const fallback = await worker.fetch(request(), env, {});
    const saved = await fallback.json();
    assert.equal(fallback.headers.get('Cache-Control'), 'no-store');
    assert.equal(saved.servedFromLastGood, true);
    assert.equal(saved.sourceError.upstreamStatus, 503);
    assert.equal(saved.regions.find(row => row.id === 'hamyang').obsTemp, 12.4);
    assert.equal(edgeStore.size, 1, '장애 응답은 정상 캐시를 갱신하지 않음');
    const forced = await worker.fetch(request('&force=1'), env, {});
    assert.equal(forced.status, 502, '원천 점검은 직전 관측으로 대체하지 않음');
    assert.equal((await forced.json()).code, 'UPSTREAM_HTTP_ERROR');

    awsNow += 15 * 60000;
    const expired = await worker.fetch(request(), env, {});
    assert.equal(expired.status, 502, '15분 이상 지난 관측은 현재값으로 반환하지 않음');
  } finally {
    globalThis.caches = prevCaches;
    globalThis.fetch = prevFetch;
  }
});

test('구간 카드의 지정 관측소는 경보 스코프와 분리하고 항목별 이력과 결측을 일치시킨다', async () => {
  const { branchAlertItems, buildZoneTempTrendSeries, enrichZonesWithBionda, renderMicroSparklineSvg } =
    await import('../public/rwis-data.js');
  const stations = [
    { stnId: '14207', roadTemp: 3, temp: 4 },
    { stnId: '14208', roadTemp: 13, temp: 14 },
    { stnId: '14209', roadTemp: 15, temp: 16 },
    { stnId: '14103', roadTemp: 1, temp: 5, surfaceState: '결빙', surfaceCode: 4 },
    { stnId: '14410', roadTemp: 6, temp: null, surfaceState: '건조', surfaceCode: 1 }
  ];
  const roadRisk = { stationRisks: stations.map(({ stnId }) => ({ stnId, iceLevel: 2 })) };
  const zones = enrichZonesWithBionda({ roadStations: stations, roadRisk }).zones;
  const west = zones.find(zone => zone.suffix === '180');
  const middle = zones.find(zone => zone.suffix === '220');
  const east = zones.find(zone => zone.suffix === '230');
  assert.deepEqual([west.cardRoadObs.minRoadTemp, west.cardRoadObs.minAirTemp], [3, 4]);
  assert.deepEqual([middle.cardRoadObs.minRoadTemp, middle.cardRoadObs.minAirTemp], [1, 5]);
  assert.deepEqual([east.cardRoadObs.minRoadTemp, east.cardRoadObs.minAirTemp], [6, 5]);
  assert.equal(east.cardRoadObs.surfaceState, '건조');
  assert.equal(east.roadObs.minRoadTemp, 1);
  assert.equal(east.roadObs.surfaceState, '결빙');
  assert.equal(west.fsm.rawMax, null);
  assert.equal(middle.fsm.rawMax, null);
  assert.equal(east.fsm.rawMax, 2);
  assert.deepEqual(branchAlertItems(zones), branchAlertItems(zones.map(({ cardRoadObs, ...zone }) => zone)));

  const roadTrend = {
    hours: 6, times: ['2026-12-02T11:00:00+09:00', '2026-12-02T12:00:00+09:00'],
    stations: { '14103': { tr: [2, 1], ta: [7, 5] }, '14410': { tr: [8, 6], ta: [90, 91] } }
  };
  const nowMs = Date.parse('2026-12-02T12:05:00+09:00');
  for (const [id, field, missingKind, otherKind] of [
    ['14410', 'roadTemp', 'tr', 'ta'], ['14103', 'temp', 'ta', 'tr']
  ]) {
    const roadStations = stations.map(row => row.stnId === id ? { ...row, [field]: null } : row);
    const zone = enrichZonesWithBionda({ roadStations }).zones.find(row => row.suffix === '230');
    const trend = buildZoneTempTrendSeries({ zone, roadObs: zone.cardRoadObs, roadTrend, nowMs });
    assert.equal(trend.tr.obs[0].v, 8);
    assert.equal(trend.ta.obs[0].v, 7);
    assert.equal(trend[missingKind].curVal, null);
    assert.equal(trend[missingKind].pred2h, null);
    assert.doesNotMatch(renderMicroSparklineSvg(trend[missingKind]), /sp-now|sp-pred/);
    assert.ok(Number.isFinite(trend[otherKind].curVal));
  }
});

test('가로 스크롤 틀고정: 도로살얼음 6H 표와 1시간 단기예보 표 모두 동네 이름 열만 좌측 고정하고 우측 AWS 강수량 예약 영역은 스크롤된다', async () => {
  const { renderForecastAwsRain, renderForecastObservation } = await import('../public/forecast-observations.js');
  const region = { id: 'daegaya', county: '고령군', name: '대가야읍', group: '고령' };
  const obs = {
    id: 'daegaya',
    obsStnName: '고령',
    obsTimeKst: '2026-12-02T12:55:00+09:00',
    obsTemp: 9.2,
    obsDayRainMm: 12.4
  };

  // 상세 모달 기본 호출은 기온·강수량을 모두 포함
  const fullHtml = renderForecastObservation(region, obs);
  assert.ok(fullHtml.includes('현재 9.2°') && fullHtml.includes('💧12.4mm'));

  // 표의 고정 동네 이름 셀은 기온만 남기고, 강수량 배지는 우측 스크롤 슬롯으로 분리
  const stickySubHtml = renderForecastObservation(region, obs, { includeRain: false });
  const scrollRainHtml = renderForecastAwsRain(obs, { rainClass: 's6-current-rain' });
  assert.ok(stickySubHtml.includes('고령') && stickySubHtml.includes('현재 9.2°'));
  assert.ok(!stickySubHtml.includes('💧12.4mm'), '고정 동네 이름 셀에는 우측 강수량 배지가 남지 않아야 함');
  assert.ok(scrollRainHtml.includes('💧12.4mm') && scrollRainHtml.includes('s6-current-rain'));
  assert.equal(renderForecastAwsRain({ ...obs, obsDayRainMm: 0 }), '');

  const pubDir = path.join(__dirname, '..', 'public');
  const rwisCss = fs.readFileSync(path.join(pubDir, 'rwis.css'), 'utf8');
  const hourlyCss = fs.readFileSync(path.join(pubDir, 'hourly.css'), 'utf8');
  const rwisJs = fs.readFileSync(path.join(pubDir, 'rwis.js'), 'utf8');
  const hourlyJs = fs.readFileSync(path.join(pubDir, 'hourly.js'), 'utf8');

  assert.ok(/\.s6-name\s*\{[^}]*position:\s*sticky;[^}]*left:\s*0;/s.test(rwisCss), 'rwis 6H 표의 동네 이름 열(.s6-name)이 sticky left:0 이어야 함');
  assert.ok(!/\.s6-aws\s*\{[^}]*position:\s*sticky/s.test(rwisCss), 'rwis AWS 강수량 슬롯(.s6-aws)은 고정되지 않고 가로 스크롤되어야 함');
  assert.ok(/\.hr-namecol\s*\{[^}]*position:\s*sticky;[^}]*left:\s*0;/s.test(hourlyCss), 'hourly 표의 동네 이름 열(.hr-namecol)이 sticky left:0 이어야 함');
  assert.ok(!/\.hr-awscol\s*\{[^}]*position:\s*sticky/s.test(hourlyCss), 'hourly AWS 강수량 슬롯(.hr-awscol)은 고정되지 않고 가로 스크롤되어야 함');
  assert.ok(!/\.hr-sumcol\s*\{[^}]*position:\s*sticky/s.test(hourlyCss), 'hourly 시작·요약 열(.hr-sumcol)도 가로 스크롤 시 접혀 공간 효율을 높여야 함');
  assert.ok(rwisJs.includes('class="s6-aws"') && hourlyJs.includes('class="hr-awscol"'));
});

test('구간별 노면·기온은 선택한 지점과 실측시각을 각각 보존한다', async () => {
  const { buildZoneTempTrendSeries, enrichZonesWithBionda } = await import('../public/rwis-data.js');
  const nowMs = Date.parse('2026-12-01T15:08:00+09:00');
  const stations = [
    { stnId: '14208', name: '거창휴(도)', tm: '202612011503', roadTemp: -1, temp: null },
    { stnId: '14207', name: '남상졸음(도)', tm: '202612011504', roadTemp: 2, temp: 6 }
  ];
  const { zones } = enrichZonesWithBionda({ roadStations: stations });
  const adjacent = zones.find(z => z.suffix === '180');
  assert.deepEqual(adjacent.roadObs.roadTemperature, {
    value: -1, stationId: '14208', stationName: '거창휴(도)', observedAt: '202612011503', status: 'observed'
  });
  assert.deepEqual(adjacent.roadObs.airTemperature, {
    value: 6, stationId: '14207', stationName: '남상졸음(도)', observedAt: '202612011504', status: 'observed'
  });
  assert.equal(zones.find(z => z.suffix === '160').roadObs.obsStatus, 'unreceived');
  assert.equal(zones.find(z => z.suffix === '190').roadObs.airTemperature.status, 'missing');
  assert.equal(zones.find(z => z.suffix === '190').roadObs.roadTemperature.value, -1);

  // 기온 이력에 거창휴 자료만 있어도 남상졸음의 현재값과 연결하지 않는다.
  const roadTrend = {
    times: ['2026-12-01T15:00:00+09:00'],
    stations: { '14208': { name: '거창휴(도)', tr: [-0.5], ta: [8] } }
  };
  const trend = buildZoneTempTrendSeries({ zone: adjacent, roadTrend, nowMs });
  assert.deepEqual(trend.tr.obs.map(row => row.v), [-0.5, -1]);
  assert.deepEqual(trend.ta.obs.map(row => row.v), [6]);
  assert.equal(trend.ta.obs[0].ms, Date.parse('2026-12-01T15:04:00+09:00'));
  assert.equal(trend.airStationName, '남상졸음(도)');
});

test('TV 속보는 관할 특보 시각과 위험·주의 구간을 별도로 표시한다', async () => {
  const { buildCompactBulletin, watchedWarningEntries } = await import('../public/rwis-data.js');
  const { warningHealthSummary } = await import('../public/official-warning-notices.js');
  const nowMs = Date.parse('2026-12-03T10:21:00+09:00');
  const warnings = watchedWarningEntries(new Map([
    ['함양중부', [
      { title: '대설주의보', level: '주의보', tmEf: '202612030940', regId: 'L1083210' },
      { title: '호우경보', level: '경보', tmEf: '202612031300', regId: 'L1083210' }
    ]],
    ['거창군남부', [
      { title: '대설주의보', level: '주의보', tmEf: '202612031015', regId: 'L1083320' },
      { title: '호우경보', level: '경보', tmEf: '202612031000', regId: 'L1083310' }
    ]],
    ['고령군', [{ title: '대설경보', level: '경보', tmEf: '202612031000', regId: 'L1070800' }]]
  ]), nowMs);
  const iceZones = [
    { name: '함양IC–함양JC', level: 3, escalatedAt: nowMs - 6 * 60000 },
    { name: '가조IC–해인사IC', level: 3, escalatedAt: nowMs - 60000 },
    { name: '거창IC–가조IC', level: 2, reference: nowMs - 16 * 60000 },
    { name: '고령JC–옥포JC', level: 2, reference: nowMs - 11 * 60000 }
  ];
  const cardHours = [
    { time: '2026-12-03T09:00:00+09:00', temp: -10, wet: true, pty: '3' },
    { time: '2026-12-03T11:00:00+09:00', temp: 3, wet: true, pty: '2', snowCm: 0.1 },
    { time: '2026-12-04T05:00:00+09:00', temp: -2 }
  ];
  const shortTerm13 = { regions: [{ id: 'hamyang', name: '함양읍', hours: cardHours }] };
  const cards = buildCompactBulletin({ warnings, iceZones, shortTerm13, nowMs });
  assert.deepEqual(cards.map(card => card.id), ['weather-주의보', 'weather-경보', 'ice-3', 'ice-2', 'wet', 'freeze']);
  assert.deepEqual(cards[0].lines, ['함양중부 · 09:40 발효', '거창남부 · 10:15 발효']);
  assert.equal(cards[1].title, '대설경보 · 1개 지역');
  assert.equal(warnings.find(warning => warning.title === '호우경보')?.pending, true);
  assert.equal(cards[2].title, '도로살얼음 위험 격상 · 2구간');
  assert.equal(cards[2].lines[0], '최근 격상 10:20');
  assert.equal(cards[3].title, '도로살얼음 주의 · 2구간');
  assert.equal(cards[3].lines[0], '기준 10:10');
  assert.equal(cards[4].title, '6시간 이내 진눈깨비 예상 · 1개소');
  assert.equal(cards[5].lines[1], '최초 05:00 · 최저 -2°C');

  const health = { lastCompleteAt: nowMs, delayed: false, unresolved: 95 };
  assert.equal(warningHealthSummary(health).delayed, false);
  assert.equal(warningHealthSummary(health, true).last, '마지막 정상 수신 12-03 10:21');
  assert.equal(warningHealthSummary(health, true).gaps, '최근 24시간 미복구 95회');
});
test('VIR 격상은 회차가 전진한 공식 실측에서만 중복 없이 표시한다', async () => {
  const { advanceVisibilityAlerts, enrichZonesWithBionda, mergeRwisMetrics } = await import('../public/rwis-data.js');
  const initial = advanceVisibilityAlerts({}, { 170: { level: 3, slot: 1000 }, 190: { level: 0, slot: 1000 } });
  assert.deepEqual(initial.escalated, []);
  const next = advanceVisibilityAlerts(initial.state, { 170: { level: 0, slot: 900 }, 190: { level: 3, slot: 2000 } });
  assert.equal(next.state[170].level, 3);
  assert.deepEqual(next.escalated, ['190']);
  assert.deepEqual(advanceVisibilityAlerts(next.state, next.state).escalated, []);

  const old = { tm: { FR: '202612031005', VR: '202612031000' }, zones: [
    { suffix: '190', dir: 'E', fsm: { level: 0 }, vir: { level: 3 } }
  ] };
  const incoming = { tm: { FR: '202612031010', VR: null }, sources: { FR: { status: 'current' }, VR: { status: 'unavailable' } },
    zones: [{ suffix: '190', dir: 'E', fsm: { level: 1 }, vir: { level: null } }] };
  const merged = mergeRwisMetrics(old, incoming, Date.parse('2026-12-03T10:20:00+09:00'));
  assert.equal(merged.sources.VR.status, 'held');
  assert.deepEqual(merged.tm, { FR: '202612031010', VR: '202612031000' });
  const zone = enrichZonesWithBionda({
    rwisZones: merged.zones, roadRisk: { stationRisks: [{ stnId: '14208', fogLevel: 1 }] }
  }).zones.find(row => row.suffix === '190');
  assert.equal(zone.vir.rawMax, 3);
  assert.equal(zone.vir.rawS, null, '결측 방향에 012 FOG를 섞지 않음');
  assert.equal(zone.vir.analysisLevel, 1);
  assert.equal(zone.vir.complete, false);
  const safe = { 170: { level: 0, slot: 60000, complete: true } };
  const partialDanger = { 170: { level: 3, slot: 360000, complete: false } };
  const raised = advanceVisibilityAlerts(safe, partialDanger);
  assert.deepEqual(raised.escalated, ['170'], '한 방향에서 확인한 위험으로 격상');
  assert.deepEqual(advanceVisibilityAlerts(raised.state, partialDanger).escalated, []);
  const partialClear = advanceVisibilityAlerts(raised.state, { 170: { level: 0, slot: 660000, complete: false } });
  assert.equal(partialClear.state[170].level, 3, '결측 방향이 있으면 위험 유지');
  const cleared = advanceVisibilityAlerts(partialClear.state, { 170: { level: 0, slot: 660000, complete: true } });
  assert.equal(cleared.state[170].level, 0);
  const afterDay = advanceVisibilityAlerts(safe, { 170: { level: 3, slot: 86460000, complete: true } });
  assert.equal(afterDay.state[170].level, 3);
  assert.deepEqual(afterDay.escalated, [], '하루 전 안전값 이후의 첫 관측은 현재 위험으로 표출');
  const upgradeSameSlot = advanceVisibilityAlerts({ 170: { level: 2, slot: 360000 } }, partialDanger);
  assert.deepEqual(upgradeSameSlot.escalated, ['170'], '같은 회차에 추가 수신한 위험 상승을 반영');

  const prior = { tm: { FR: '202612031005', VR: '202612031000' }, zones: [
    { suffix: '170', dir: 'E', vir: { level: 3 } },
    { suffix: '170', dir: 'S', vir: { level: 0 } }
  ] };
  const partial = { tm: { FR: '202612031010', VR: '202612031005' }, zones: [
    { suffix: '170', dir: 'E', vir: { level: 0 } },
    { suffix: '170', dir: 'S', vir: { level: null } }
  ] };
  const now = Date.parse('2026-12-03T10:25:00+09:00');
  const held = mergeRwisMetrics(prior, partial, now);
  const partialZone = enrichZonesWithBionda({ rwisZones: held.zones }).zones.find(row => row.suffix === '170').vir;
  assert.equal(partialZone.liveLevel, 3);
  assert.equal(partialZone.heldSlot, '202612031000');
  assert.equal(partialZone.rawS, null);
  const complete = { ...partial, zones: [partial.zones[0], { ...partial.zones[1], vir: { level: 0 } }] };
  const final = mergeRwisMetrics(held, complete, now);
  assert.equal(enrichZonesWithBionda({ rwisZones: final.zones }).zones.find(row => row.suffix === '170').vir.liveLevel, 0);
});

test('6시간 표는 자정과 전체 지역의 공백 회차를 보존하고 강수·적설 범위를 그대로 표시한다', async () => {
  const { alignShortTerm6hMatrix, forecastPrecipitationText } = await import('../public/rwis-data.js');
  const lastHour = '2026-12-03T23:00:00+09:00';
  const firstHour = '2026-12-04T00:00:00+09:00';
  const payload = { regions: [{
    id: 'hamyang', windowStart: lastHour, hours: [
      { time: lastHour, hourKst: 23, pop: 0, temp: 2 },
      { time: firstHour, hourKst: 0, pop: 100, temp: -2, snow: '1~3cm', source: '초단기예보' },
      { time: '2026-12-04T02:00:00+09:00', hourKst: 2, pop: null, temp: 0, amount: '1mm 미만', source: '단기예보' }
    ]
  }] };
  const { headerHours, rows } = alignShortTerm6hMatrix(payload, { fillMissingHours: true });
  assert.deepEqual(headerHours.map(hour => hour.hourKst), [23, 0, 1, 2, 3, 4]);
  assert.equal(headerHours[2].isTomorrow, true);
  assert.equal(rows[0].cells6[0].pop, 0);
  assert.equal(rows[0].cells6[2], null);
  assert.equal(rows[0].cells6[3].pop, null);
  assert.equal(forecastPrecipitationText(rows[0].cells6[1]), '1~3cm');
  assert.equal(forecastPrecipitationText(rows[0].cells6[3]), '1mm 미만');
});

test('살얼음 표시 회차는 최신의 완전한 FR을 적용하고 동률이면 수집 자료를 유지한다', async () => {
  const { RWIS_MASTER, selectFsmDisplay } = await import('../public/rwis-data.js');
  const now = Date.parse('2026-12-05T18:20:00+09:00');
  const direct = { tm: { FR: '202612051800' }, zones: RWIS_MASTER.zones.flatMap(({ suffix }) =>
    ['E', 'S'].map(dir => ({ suffix, dir, fsm: { level: suffix === '220' ? 0 : 1, totalLinks: 1, knownLinks: 1 } }))) };
  const collected = { slot: now - 25 * 60000, zones: Object.fromEntries(RWIS_MASTER.zones.map(({ suffix }) =>
    [suffix, { E: 2, S: 2, level: 2 }])) };
  const view = selectFsmDisplay(direct, collected, now);
  assert.equal(view.slot, now - 20 * 60000);
  assert.equal(view.zones['180'].level, 1);
  assert.equal(view.zones['220'].level, 0);
  const same = { ...collected, slot: view.slot };
  assert.equal(selectFsmDisplay(direct, same, now), same);
  assert.equal(selectFsmDisplay({ ...direct, zones: direct.zones.slice(1) }, collected, now), collected);
  assert.equal(selectFsmDisplay({ ...direct, sources: { FR: { status: 'held' } } }, null, now), null);
});

test('72시간 이력에서 빠진 시각만 재요청하고 잔여 공백은 CSV와 살포 분석에 남긴다', async () => {
  const { BRANCH_STN_ORDER, buildHistoryTimeline, loadHistoryTimeline, historyCoverage,
    buildHistoryCsvContent, analyzeSprayEventWindow } = await import('../public/history-72h.js');
  const end = Date.parse('2026-12-10T09:00:00+09:00');
  const timeline = buildHistoryTimeline(end, 72, 30, end + 22 * 60000);
  assert.equal(timeline.length, 145);
  const gaps = new Set(timeline.filter((_, i) => (i % 24 >= 15 && i < 120)));
  assert.equal(gaps.size, 45);
  const stillMissing = [...gaps][0];
  const requests = [];
  const fakeFetch = async path => {
    const params = new URL(path, 'https://local.test').searchParams;
    const batch = params.get('slots').split(',').map(Number);
    assert.equal(params.has('force'), requests.length >= 25);
    assert.ok(batch.length <= (params.has('force') ? 3 : 6));
    requests.push(batch);
    const available = batch.filter(ms => ms !== stillMissing && (params.has('force') || !gaps.has(ms)));
    return Response.json({ ok: true, expectedSlotCount: batch.length,
      times: available.map(ms => new Date(ms).toISOString()),
      stations: Object.fromEntries(BRANCH_STN_ORDER.map(id => [id, {
        name: id, tr: available.map(() => 4.8), ss: available.map(() => '습윤'), presalt: available.map(() => '정상')
      }])) });
  };
  const result = await loadHistoryTimeline(timeline, 30, 'branch', undefined, fakeFetch);
  assert.deepEqual(requests.slice(0, 25).flat(), timeline);
  assert.deepEqual(requests.slice(25, -1).flat(), [...gaps]);
  assert.deepEqual(requests.at(-1), [stillMissing]);
  assert.deepEqual(historyCoverage(result, 'branch'), { expected: 145, received: 144, missing: [stillMissing], partial: 0 });
  assert.equal(result.stations['14206'].tr[timeline.indexOf(stillMissing)], null);
  assert.equal(result.stations['14206'].tr[timeline.indexOf(stillMissing) + 1], 4.8);
  const csv = buildHistoryCsvContent({ merged: result });
  assert.equal(csv.split('\r\n').length, 145 * 7 + 1);
  assert.equal(csv.split('\r\n').filter(row => row.endsWith(',미수신')).length, 7);
  assert.equal(analyzeSprayEventWindow({ merged: result, event: {
    stnId: '14206', kind: '예비살포', timeIso: new Date(stillMissing).toISOString()
  } }).matched, false);
});

test('VIR 동일 단계는 완전한 5분 하향 두 회차 뒤 재알림, 상위 단계는 즉시 표시', async () => {
  const { advanceVisibilityAlerts } = await import('../public/rwis-data.js');
  let state = {};
  const next = (slot, level, complete = true) => {
    const result = advanceVisibilityAlerts(state, { 170: { slot: slot * 300000, level, complete } });
    state = result.state;
    return result.escalated;
  };
  assert.deepEqual(next(0, 0), []);
  assert.deepEqual(next(1, 2), ['170']);
  assert.deepEqual(next(2, 0), []);
  assert.deepEqual(next(2, 0), []);
  assert.deepEqual(next(3, 2), []);
  assert.deepEqual(next(4, 3), ['170']);
  assert.deepEqual(next(5, 0), []);
  assert.equal(state[170].level, 0);
  next(6, 0, false);
  next(7, 0);
  assert.deepEqual(next(8, 3), []);
  next(9, 0);
  next(10, 0);
  assert.deepEqual(next(11, 3), ['170']);
});
