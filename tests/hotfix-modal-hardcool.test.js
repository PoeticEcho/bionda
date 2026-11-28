const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const core = require('../lib/bionda-core');

function makeSyntheticShort13Payload(nowMs = Date.now(), { shortBase = '2026-11-28T20:00:00+09:00', ultraBase = '2026-11-28T21:30:00+09:00' } = {}) {
  const startK = core.forecastWindowStart(nowMs);
  const regionResults = core.SHORT_TERM_12_REGIONS.map(r => {
    const hours = [];
    for (let i = 0; i < 24; i++) {
      const d = new Date(startK.getTime() + i * 3600000);
      hours.push({
        offset: i,
        time: core.isoKst(d),
        dateLabel: `${core.pad(d.getUTCMonth() + 1)}-${core.pad(d.getUTCDate())}`,
        dayNum: d.getUTCDate(),
        isTomorrow: d.getUTCDate() !== core.kst(nowMs).getUTCDate(),
        hourKst: d.getUTCHours(),
        isNight: d.getUTCHours() >= 18 || d.getUTCHours() < 6,
        temp: 3,
        humidity: 70,
        pop: 20,
        pty: '0',
        lightning: false,
        sky: '3',
        skyLabel: '구름많음',
        type: '없음',
        wet: false,
        rainMm: 0,
        snowCm: 0,
        amount: '강수없음',
        snow: '적설없음',
        wind: 1.5,
        vec: 270,
        windDir: '서',
        source: i < 6 ? 'ultra' : 'short',
        popSource: 'short'
      });
    }
    return {
      id: r.id,
      windowStart: core.isoKst(startK),
      admin: r.admin,
      county: r.county,
      name: r.name,
      group: r.group,
      color: r.color,
      routeOrder: r.routeOrder,
      lat: r.lat,
      lon: r.lon,
      grid: r.grid,
      sources: { short: shortBase, ultra: ultraBase, shortFallback: false, ultraFallback: false },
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

function createMockEdgeCache() {
  const store = new Map();
  return {
    store,
    async match(req) {
      const key = typeof req === 'string' ? req : req.url;
      const saved = store.get(key);
      if (!saved) return undefined;
      return new Response(saved.body, { status: saved.status, headers: new Headers(saved.headers) });
    },
    async put(req, res) {
      const key = typeof req === 'string' ? req : req.url;
      const body = await res.clone().text();
      store.set(key, { status: res.status, headers: [...res.headers.entries()], body });
    }
  };
}

test('Item 1: 탭/페이지 간 Ack 공유(jumpedUp 포함·stnIds 교차 매칭) 및 1분 자동닫힘(dismissMap)과 사용자 직접 Ack 분리 검증', async () => {
  const {
    ICE_ALERT_ACK_KEY,
    ICE_ALERT_DISMISS_KEY,
    evaluateBranchIceEscalations,
    isItemAcknowledged
  } = await import('../public/ice-alert-modal.js');

  assert.notEqual(ICE_ALERT_ACK_KEY, ICE_ALERT_DISMISS_KEY, '사용자 확인(Ack) 키와 자동 닫힘(Dismiss) 키가 분리되어야 함');

  const nowMs = Date.parse('2026-11-28T09:35:00+09:00');
  const roadStations = [
    { stnId: '14209', name: '양전교(도)', temp: 3.1, roadTemp: 1.4, surfaceState: '습윤' },
    { stnId: '14206', name: '함양(도)', temp: 10.0, roadTemp: 12.0, surfaceState: '건조' }
  ];

  // 1) Tab A(rwis.html)에서 zone:200(양전교)를 이미 직접 확인(Ack)한 상태 → Tab B가 0→2 jumpedUp 감지해도 중복 팝업 차단!
  const tabBAfterTabAAck = evaluateBranchIceEscalations({
    prevLevels: { 'zone:200': 0 },
    ackMap: { 'zone:200': { level: 2, atMs: nowMs - 15000, mode: 'ack' } },
    dismissMap: {},
    stateMap: {},
    initialized: true,
    items: [
      { id: 'zone:200', label: '해인사IC ↔ 고령IC', kmLabel: '146.4~152.9k', inBranch: true, iceLevel: 2, stnIds: ['14209'] }
    ],
    roadStations,
    tmKst: '2026-11-28T09:35:00+09:00',
    nowMs
  });
  assert.equal(tabBAfterTabAAck.shouldPopup, false, '다른 탭에서 이미 Ack된 구간은 jumpedUp이어도 다시 팝업이 뜨면 안 됨');
  assert.deepEqual(tabBAfterTabAAck.activeAlertIds, ['zone:200'], '지도·카드 점멸은 유지되어야 함');

  // 2) Cross-page Ack 공유: 도로기상상황판(index.html, stn:14209)에서 확인하면 도로살얼음상황판(rwis.html, zone:200)에서도 확인 처리!
  const crossPageCheck = evaluateBranchIceEscalations({
    prevLevels: { 'zone:200': 0 },
    ackMap: { 'stn:14209': { level: 2, atMs: nowMs - 10000, mode: 'ack' } },
    dismissMap: {},
    stateMap: {},
    initialized: true,
    items: [
      { id: 'zone:200', label: '해인사IC ↔ 고령IC', kmLabel: '146.4~152.9k', inBranch: true, iceLevel: 2, stnIds: ['14209'] }
    ],
    roadStations,
    tmKst: '2026-11-28T09:35:00+09:00',
    nowMs
  });
  assert.equal(crossPageCheck.shouldPopup, false, 'index(stn:14209)에서 Ack한 경고가 rwis(zone:200)에서 중복 표출되면 안 됨');

  // 3) 자동 닫힘(mode: 'auto-close')은 ackMap에서 Ack로 인정되지 않으며, 별도 dismissMap으로 동일 격상 재오픈만 방지
  assert.equal(
    isItemAcknowledged({ 'zone:160': { level: 2, atMs: nowMs, mode: 'auto-close' } }, 'zone:160', ['14206'], 2),
    false,
    'auto-close 모드는 사용자 직접 Ack로 오인되면 안 됨'
  );

  const afterAutoClosePoll = evaluateBranchIceEscalations({
    prevLevels: { 'zone:160': 2 },
    ackMap: {},
    dismissMap: { 'zone:160': { level: 2, atMs: nowMs + 60000, mode: 'auto-close', escalatedAt: '2026-11-28 09:35' } },
    stateMap: { 'zone:160': { level: 2, fromLevel: 0, escalatedAt: '2026-11-28 09:35', updatedAtMs: nowMs } },
    initialized: true,
    items: [
      { id: 'zone:160', label: '함양IC ↔ 함양JC', kmLabel: '95.0~97.3k', inBranch: true, iceLevel: 2, stnIds: ['14206'] }
    ],
    roadStations,
    tmKst: '2026-11-28T09:40:00+09:00',
    nowMs: nowMs + 5 * 60000
  });
  assert.equal(afterAutoClosePoll.shouldPopup, false, '자동 닫힘된 동일 격상 상태는 다음 5분 폴링에서 재오픈되면 안 됨');
  assert.equal(afterAutoClosePoll.nextAckMap['zone:160'], undefined, '자동 닫힘이 Ack 맵을 오염시키면 안 됨');

  // 4) 자동 닫힘 후 2→3단계 위험 격상 시 즉시 재알림, 0단계 해제 시 dismissMap 초기화
  const escalatedToDanger = evaluateBranchIceEscalations({
    prevLevels: afterAutoClosePoll.nextLevels,
    ackMap: afterAutoClosePoll.nextAckMap,
    dismissMap: afterAutoClosePoll.nextDismissMap,
    stateMap: afterAutoClosePoll.nextStateMap,
    initialized: true,
    items: [
      { id: 'zone:160', label: '함양IC ↔ 함양JC', kmLabel: '95.0~97.3k', inBranch: true, iceLevel: 3, stnIds: ['14206'] }
    ],
    roadStations,
    tmKst: '2026-11-28T09:45:00+09:00',
    nowMs: nowMs + 10 * 60000
  });
  assert.equal(escalatedToDanger.shouldPopup, true, '자동 닫힘 후 2→3단계 추가 격상 시 즉시 알림이 떠야 함');
  assert.equal(escalatedToDanger.popupLevel, 3);

  const cleared = evaluateBranchIceEscalations({
    prevLevels: afterAutoClosePoll.nextLevels,
    ackMap: {},
    dismissMap: afterAutoClosePoll.nextDismissMap,
    stateMap: afterAutoClosePoll.nextStateMap,
    initialized: true,
    items: [
      { id: 'zone:160', label: '함양IC ↔ 함양JC', kmLabel: '95.0~97.3k', inBranch: true, iceLevel: 0, stnIds: ['14206'] }
    ],
    roadStations,
    tmKst: '2026-11-28T09:50:00+09:00',
    nowMs: nowMs + 15 * 60000
  });
  assert.equal(cleared.nextDismissMap['zone:160'], undefined, '0단계 해제 시 dismissMap 기록이 초기화되어야 함');

  // 5) visibilitychange & storage 이벤트 연동 코드 검증
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'ice-alert-modal.js'), 'utf8');
  assert.ok(src.includes("addEventListener('visibilitychange'"), 'visibilitychange 이벤트로 타 탭 Ack 재확인이 연결되어야 함');
  assert.ok(src.includes("addEventListener('storage'"), 'storage 이벤트로 타 탭 Ack 동시 닫기가 연결되어야 함');
});

test('Items 2·3·4·5: 모바일 2x4 컴팩트 바, dvh/safe-area 3단 Flex, 배너·카드 압축, 클릭 포커스 및 5분 최대 유예 타이머 검증', async () => {
  const {
    POPUP_AUTO_CLOSE_SEC,
    POPUP_MAX_EXTEND_SEC,
    mobileCorridorLabel,
    formatConfirmCountdownText,
    computeModalCountdownState
  } = await import('../public/ice-alert-modal.js');

  assert.equal(POPUP_AUTO_CLOSE_SEC, 60);
  assert.equal(POPUP_MAX_EXTEND_SEC, 300);

  // Item 2: 모바일 축약 구간명 검증 (8개 전 구간)
  const expectedMobileLabels = [
    ['함양IC ↔ 함양JC', '함양IC↔JC'],
    ['함양JC ↔ 거창IC', '함양JC↔거창'],
    ['거창IC ↔ 가조IC', '거창↔가조'],
    ['가조IC ↔ 해인사IC', '가조↔해인사'],
    ['해인사IC ↔ 고령IC', '해인사↔고령'],
    ['고령IC ↔ 동고령IC', '고령↔동고령'],
    ['동고령IC ↔ 고령JC', '동고령↔JC'],
    ['고령JC ↔ 옥포JC', '고령JC↔옥포']
  ];
  for (const [full, short] of expectedMobileLabels) {
    assert.equal(mobileCorridorLabel(full), short);
  }

  // Items 2·3·4: 인라인 gridTemplateColumns 덮어쓰기 제거 및 모바일 CSS 구조 검증
  const modalSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'ice-alert-modal.js'), 'utf8');
  assert.equal(modalSrc.includes('stripCells.style.gridTemplateColumns ='), false, '인라인 gridTemplateColumns 덮어쓰기가 제거되어야 함');
  assert.ok(modalSrc.includes('max-height: min(90dvh, calc(100dvh - 24px))'), 'dvh 기반 뷰포트 높이 제한이 적용되어야 함');
  assert.ok(modalSrc.includes('max-height: 90vh;'), '90vh 폴백이 함께 존재해야 함');
  assert.ok(modalSrc.includes('env(safe-area-inset-bottom'), 'safe-area-inset-bottom 하단 여백이 적용되어야 함');
  assert.ok(modalSrc.includes('flex: 1 1 auto;') && modalSrc.includes('min-height: 0;'), '3단 Flex 스크롤 본문 규칙이 적용되어야 함');
  assert.ok(modalSrc.includes('grid-template-columns: repeat(2, minmax(0, 1fr));'), '모바일 680px 이하 2열x4행 그리드가 적용되어야 함');

  // Item 5: 스크롤/터치 없을 때 60초 자동닫힘 vs 조작 시 읽기 보호 연장 + 최초 노출 기준 5분(300초) 절대 상한
  const t0 = 1_795_870_000_000;
  const untouchedAt59 = computeModalCountdownState({ openedAtMs: t0, nowMs: t0 + 59000 });
  assert.equal(untouchedAt59.expired, false);
  assert.equal(untouchedAt59.remainSec, 1);
  assert.equal(formatConfirmCountdownText(untouchedAt59.remainSec, { paused: untouchedAt59.paused }), '확인 (1초)');

  const untouchedAt60 = computeModalCountdownState({ openedAtMs: t0, nowMs: t0 + 60000 });
  assert.equal(untouchedAt60.expired, true);
  assert.equal(untouchedAt60.reason, 'auto-close');

  // 45초에 사용자가 본문을 스크롤하면 읽는 중(paused=true) 표시 + 60초 시점에도 닫히지 않고 연장됨
  const readingAt47 = computeModalCountdownState({ openedAtMs: t0, lastInteractionMs: t0 + 45000, nowMs: t0 + 47000 });
  assert.equal(readingAt47.expired, false);
  assert.equal(readingAt47.paused, true);
  assert.equal(readingAt47.extended, true);
  assert.ok(formatConfirmCountdownText(readingAt47.remainSec, { paused: readingAt47.paused }).includes('읽는 중'));

  const stillOpenAt65 = computeModalCountdownState({ openedAtMs: t0, lastInteractionMs: t0 + 45000, nowMs: t0 + 65000 });
  assert.equal(stillOpenAt65.expired, false, '스크롤로 연장된 모달은 65초에 갑자기 닫히면 안 됨');

  // 계속 스크롤해도 최초 노출 시점 기준 5분(300초) 도달 시 반드시 만료
  const cappedAt295 = computeModalCountdownState({ openedAtMs: t0, lastInteractionMs: t0 + 290000, nowMs: t0 + 295000 });
  assert.equal(cappedAt295.expired, false);
  assert.equal(cappedAt295.remainSec, 5, '최대 5분 상한 잔여 5초로 클램프되어야 함');

  const cappedAt300 = computeModalCountdownState({ openedAtMs: t0, lastInteractionMs: t0 + 295000, nowMs: t0 + 300000 });
  assert.equal(cappedAt300.expired, true, '최초 노출 기준 5분 도달 시 자동 종료되어야 함');
  assert.equal(cappedAt300.reason, 'max-extend-cap');

  // 호출부(app.js, rwis.js) 클릭 시 미니맵/구간 포커싱 연동 확인
  const appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  const rwisSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'rwis.js'), 'utf8');
  assert.ok(appSrc.includes('onSelectItem: focusMinimapFromIceAlert'), 'app.js에서 미니맵 포커스 콜백이 연결되어야 함');
  assert.ok(rwisSrc.includes('onSelectItem: focusZoneFromIceAlert'), 'rwis.js에서 RWIS 구간 포커스 콜백이 연결되어야 함');
});

test('Item 6: 정적 스냅샷 빌더(?roster=13 정합성·시크릿 차단) 및 3시간 주기 워크플로(월 500회 한도 내) 검증', () => {
  const { SHORT_TERM_ENDPOINT_PATH, parseCliArgs, sanitizeShortTermSnapshot } = require('../scripts/build-static-snapshot');

  assert.ok(SHORT_TERM_ENDPOINT_PATH.includes('roster=13'), '스냅샷 빌더가 hourly.js와 동일하게 ?roster=13을 사용해야 함');
  assert.deepEqual(
    parseCliArgs(['--short-term-only', '--origin=https://bionda.pages.dev/']),
    { shortTermOnly: true, origin: 'https://bionda.pages.dev' }
  );

  const synthetic = makeSyntheticShort13Payload(Date.parse('2026-11-28T20:20:00+09:00'));
  synthetic.hardCooldown = { active: true, cooldownRemainingSec: 400 };
  const { clean, jsonStr, completeRegions } = sanitizeShortTermSnapshot(synthetic, ['SUPER_SECRET_KEY']);
  assert.equal(completeRegions, 13);
  assert.equal(clean.hardCooldown, undefined, '정적 스냅샷에는 일시적 쿨타임 메타가 제거되어야 함');
  assert.ok(jsonStr.includes('"gaya"'));

  // API 키 유출 차단 검증
  const leaked = { ...synthetic, debug: 'leak SUPER_SECRET_KEY' };
  assert.throws(() => sanitizeShortTermSnapshot(leaked, ['SUPER_SECRET_KEY']), /보안 오류/);

  // 현재 생성된 public/api/short-term-12.json이 13개소 완전 데이터인지 검증
  const diskSnap = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'api', 'short-term-12.json'), 'utf8'));
  assert.equal(diskSnap.ok, true);
  assert.equal(diskSnap.regions.length, 13);
  assert.ok(diskSnap.regions.some(r => r.id === 'gaya'));

  // GitHub Actions 3시간 주기 워크플로 검증
  const wfPath = path.join(__dirname, '..', '.github', 'workflows', 'refresh-short-term-snapshot.yml');
  assert.ok(fs.existsSync(wfPath), 'refresh-short-term-snapshot.yml 워크플로가 존재해야 함');
  const wfText = fs.readFileSync(wfPath, 'utf8');
  assert.ok(wfText.includes("cron: '20 2,5,8,11,14,17,20,23 * * *'"), 'KMA 8회 발표 직후(+20분) cron 스케줄이 설정되어야 함');
  assert.ok(wfText.includes('--short-term-only'), '경량 스냅샷 갱신 옵션을 사용해야 함');
});

test('Item 7: hard=1 10분 쿨타임(caches.default 메타 키·Isolate 재시작 내성), nph-dfs_vsrt_grd 10분 격자 파서, hourly.js 프런트 쿨타임 검증', async () => {
  // 1) nph-dfs_vsrt_grd 149x253 격자 단일 패스 추출 및 오버레이 검증
  const targetPts = [
    { nx: 83, ny: 86 },
    { nx: 74, ny: 82 }
  ];
  const maxIdx = Math.max(...targetPts.map(p => (p.ny - 1) * 149 + (p.nx - 1)));
  const cells = new Array(maxIdx + 20).fill(-999);
  cells[(86 - 1) * 149 + (83 - 1)] = 1.8;
  cells[(82 - 1) * 149 + (74 - 1)] = -0.4;
  const gridCsv = '# KMA VSRT 10m GRID\n' + cells.join(',');

  const parsedMap = core.parseVsrtGridValuesAtPoints(gridCsv, targetPts);
  assert.ok(parsedMap instanceof Map);
  assert.equal(parsedMap.get('83,86'), 1.8);
  assert.equal(parsedMap.get('74,82'), -0.4);
  assert.equal(core.parseVsrtGridValuesAtPoints('<html>NO DATA</html>', targetPts), null);

  const baseNow = Date.parse('2026-11-28T20:35:00+09:00');
  const basePayload = makeSyntheticShort13Payload(baseNow);
  const { tmfcIso, targetHours } = core.computeLatestVsrt10MinTmfc(baseNow);
  assert.equal(tmfcIso, '2026-11-28T20:20:00+09:00');
  assert.equal(targetHours[0], '2026112821');
  const overlaid = core.applyVsrt10MinOverlay(
    basePayload,
    new Map([[targetHours[0], { T1H: parsedMap, RN1: new Map([['74,82', 1.2]]), PTY: new Map([['74,82', 3]]) }]]),
    { tmfcIso, nowMs: baseNow }
  );
  assert.ok(overlaid);
  const hamyang = overlaid.regions.find(r => r.id === 'hamyang');
  const h21 = hamyang.hours.find(h => h.time.startsWith('2026-11-28T21:00'));
  assert.equal(h21.temp, -0.4);
  assert.equal(h21.rainMm, 1.2);
  assert.equal(h21.wet, true);
  assert.equal(h21.source, 'vsrt-10m');
  assert.equal(overlaid.sources.vsrt10mBase, '2026-11-28T20:20:00+09:00');

  // 2) Pages servePagesShortTerm12: caches.default 전용 메타 키 기반 10분 쿨타임 + Isolate 재시작 내성 검증
  const { servePagesShortTerm12, __resetPagesHourlyState } = await import('../lib/hourly-roster.mjs');
  const mockCache = createMockEdgeCache();
  const prevCachesDesc = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { configurable: true, writable: true, value: { default: mockCache } });
  const realNow = Date.now;
  let fakeNow = Date.parse('2026-11-28T20:25:00+09:00');
  Date.now = () => fakeNow;

  try {
    __resetPagesHourlyState();
    let upstreamCalls = 0;
    const loadFresh = async () => {
      upstreamCalls++;
      return new Response(JSON.stringify(makeSyntheticShort13Payload(fakeNow)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    };
    const makeCtx = () => ({
      request: new Request('https://bionda.pages.dev/api/short-term-12?roster=13&force=1&hard=1'),
      waitUntil: p => p
    });

    // 1회차 hard=1: 원천 갱신 수행 & caches.default 메타 저장
    const r1 = await servePagesShortTerm12(makeCtx(), loadFresh);
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get('X-Bionda-Cache'), 'HARD-REFRESHED');
    assert.equal(upstreamCalls, 1);
    const j1 = await r1.json();
    assert.equal(j1.hardCooldown.active, false);
    assert.equal(j1.hardCooldown.cooldownRemainingSec, 600);
    assert.ok(j1.hardCooldown.lastHardSuccessAt);
    assert.ok(mockCache.store.has(core.SHORT_TERM_HARD_META_URL), 'caches.default 전용 메타 키에 저장되어야 함');

    // Isolate 재시작 시뮬레이션 후 3분 뒤 2회차 hard=1 -> KMA 재호출 0회 + HARD-COOLDOWN 즉시 반환!
    __resetPagesHourlyState();
    fakeNow += 3 * 60000;
    const r2 = await servePagesShortTerm12(makeCtx(), loadFresh);
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get('X-Bionda-Cache'), 'HARD-COOLDOWN');
    assert.equal(upstreamCalls, 1, '10분 쿨타임 내 연타 시 상류 KMA를 재호출하면 안 됨');
    const j2 = await r2.json();
    assert.equal(j2.hardCooldown.active, true);
    assert.equal(j2.hardCooldown.lastHardSuccessAt, j1.hardCooldown.lastHardSuccessAt);
    assert.equal(j2.hardCooldown.cooldownRemainingSec, 420);

    // 10분 5초 경과 후 3회차 hard=1 -> 쿨타임 만료되어 다시 원천 갱신 실행!
    fakeNow += 7 * 60000 + 5000;
    const r3 = await servePagesShortTerm12(makeCtx(), loadFresh);
    assert.equal(r3.status, 200);
    assert.equal(r3.headers.get('X-Bionda-Cache'), 'HARD-REFRESHED');
    assert.equal(upstreamCalls, 2);

    // 10분 5초 더 경과 후 상류 KMA가 데드라인을 초과해도 타임아웃 502 대신 직전 정상본으로 즉시 보호 응답 + 백그라운드 완료!
    fakeNow += 10 * 60000 + 5000;
    let bgTask = null;
    const slowRes = await servePagesShortTerm12(
      {
        request: new Request('https://bionda.pages.dev/api/short-term-12?roster=13&force=1&hard=1'),
        hardUpstreamDeadlineMs: 60,
        waitUntil: p => { bgTask = p; }
      },
      () => new Promise(resolve => setTimeout(() => resolve(loadFresh()), 120))
    );
    assert.equal(slowRes.status, 200);
    assert.equal(slowRes.headers.get('X-Bionda-Cache'), 'HARD-FALLBACK-LAST-GOOD');
    const slowJson = await slowRes.json();
    assert.equal(slowJson.hardCooldown.failedFallback, true);
    assert.equal(slowJson.regions.length, 13);
    if (bgTask) await bgTask;
  } finally {
    Date.now = realNow;
    if (prevCachesDesc) Object.defineProperty(globalThis, 'caches', prevCachesDesc);
    else delete globalThis.caches;
  }

  // 3) Cloudflare Worker 직접 호출 시 caches.default 메타 키 10분 쿨타임 검증
  const workerMod = await import('../cloudflare/worker.js');
  const workerCache = createMockEdgeCache();
  Object.defineProperty(globalThis, 'caches', { configurable: true, writable: true, value: { default: workerCache } });
  const origFetch = globalThis.fetch;
  let workerFetchCalls = 0;
  let workerNow = Date.parse('2026-11-28T20:25:00+09:00');
  Date.now = () => workerNow;

  try {
    workerMod.__resetWorkerCaches();
    // caches.default에 2분 전 성공한 hard 메타를 미리 적재해 Isolate 콜드스타트 직후에도 쿨타임 유지 확인
    const seedPayload = makeSyntheticShort13Payload(workerNow - 2 * 60000);
    await workerCache.put(
      new Request(core.SHORT_TERM_HARD_META_URL),
      new Response(JSON.stringify({
        lastHardSuccessAt: new Date(workerNow - 2 * 60000).toISOString(),
        source: 'typ01-vsrt-10m+typ02',
        payload: seedPayload
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    );

    globalThis.fetch = async () => {
      workerFetchCalls++;
      throw new Error('쿨타임 내에는 외부 fetch가 호출되면 안 됨');
    };

    const wRes = await workerMod.default.fetch(
      new Request('https://bionda.example.workers.dev/api/short-term-12?roster=13&hard=1'),
      { KMA_SERVICE_KEY: 'test-apihub-key' },
      { waitUntil: () => {} }
    );
    assert.equal(wRes.status, 200);
    assert.equal(wRes.headers.get('X-Bionda-Cache'), 'HARD-COOLDOWN');
    assert.equal(workerFetchCalls, 0, 'Worker Isolate 콜드스타트 후에도 Edge 메타 키로 10분 쿨타임이 유지되어야 함');
    const wJson = await wRes.json();
    assert.equal(wJson.hardCooldown.active, true);
    assert.equal(wJson.hardCooldown.cooldownRemainingSec, 480);
  } finally {
    globalThis.fetch = origFetch;
    Date.now = realNow;
    if (prevCachesDesc) Object.defineProperty(globalThis, 'caches', prevCachesDesc);
    else delete globalThis.caches;
  }

  // 4) public/hourly.js 프런트 쿨타임 헬퍼 및 선삭제(clearPageCache) 제거 검증
  const {
    computeLocalHardCooldown,
    formatHardCooldownBannerText,
    formatHardCooldownPillText
  } = await import('../public/hourly.js');

  const tNow = Date.parse('2026-11-28T20:28:00+09:00');
  const cd = computeLocalHardCooldown({
    lastHardSuccessAt: '2026-11-28T20:25:00+09:00',
    cooldownUntilMs: tNow + 420 * 1000
  }, tNow);
  assert.equal(cd.active, true);
  assert.equal(cd.cooldownRemainingSec, 420);
  assert.ok(formatHardCooldownBannerText(cd).includes('7:00'));
  assert.ok(formatHardCooldownBannerText(cd).includes('20:25'));
  assert.ok(formatHardCooldownPillText(cd).includes('7분 0초'));

  const hourlySrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'hourly.js'), 'utf8');
  const triggerMatch = hourlySrc.match(/function triggerSmartManualRefresh\(\)[\s\S]*?\n\}/);
  assert.ok(triggerMatch, 'triggerSmartManualRefresh 함수가 존재해야 함');
  assert.equal(triggerMatch[0].includes('clearPageCache(HOURLY_CACHE_KEY)'), false, '수동 새로고침 시 요청 성공 전 로컬 캐시를 먼저 삭제하면 안 됨');
});
