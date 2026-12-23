import * as forecastFreshnessModule from './forecast-freshness.js';
import { renderOfficialWarningNotices, warningHealthText } from './official-warning-notices.js';
import { apiUrl, getApiBase, sanitizeApiBase, setApiBase } from './config.js';
import { CORRIDOR_MAP_STATIONS, SHORT13_MAP_LOCATIONS } from './rwis-data.js';
import { separateWarningProbe, summarizeAlertCollector, summarizeRwisHealth, summarizeRoadObservations } from './rwis-scope.js?v=coverage93';
import { mountIceAlertModal } from './ice-alert-modal.js';
import { SHORT13_ROUTE_ORDER, freshAwsObservation } from './forecast-observations.js';

const { getForecastFreshness } = forecastFreshnessModule.default || globalThis.biondaForecastFreshness;
export function parseDiagTimeMs(raw) {
  if (!raw) return NaN;
  const s = String(raw).trim();
  if (/^\d{12}$/.test(s)) {
    return Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:00+09:00`);
  }
  return Date.parse(s);
}

export function fmtTime(raw) {
  if (!raw) return '—';
  const s = String(raw).trim();
  if (/^\d{12}$/.test(s)) {
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(8, 10)}:${s.slice(10, 12)} KST`;
  }
  if (s.includes('+09:00')) {
    return s.slice(0, 16).replace('T', ' ') + ' KST';
  }
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) return s;
  const k = new Date(ms + 9 * 3600000);
  const p = n => String(n).padStart(2, '0');
  return `${k.getUTCFullYear()}-${p(k.getUTCMonth() + 1)}-${p(k.getUTCDate())} ${p(k.getUTCHours())}:${p(k.getUTCMinutes())} KST`;
}

function ageMinFrom(raw, nowMs = Date.now()) {
  const ms = parseDiagTimeMs(raw);
  return Number.isFinite(ms) ? Math.max(0, Math.round((nowMs - ms) / 60000)) : null;
}

export const evaluateRoadObsHealth = summarizeRoadObservations;

export function evaluateRoadRiskHealth(rr, nowMs = Date.now()) {
  if (!rr?.ok) {
    return { status: 'critical', error: rr?.error || '012선 위험정보 미수신' };
  }
  const br = rr.branchSummary || {};
  const frgTm = rr.sources?.frgTmKst || rr.tmKst || null;
  const fogTm = rr.sources?.fogTmKst || null;
  const frgMs = parseDiagTimeMs(frgTm);
  const fogMs = parseDiagTimeMs(fogTm);
  const fogLagMinutes = (Number.isFinite(frgMs) && Number.isFinite(fogMs)) ? Math.round((frgMs - fogMs) / 60000) : 0;
  const ageMinutes = ageMinFrom(frgTm, nowMs);
  const sumCnt = Array.isArray(br.iceCounts) ? br.iceCounts.reduce((a, b) => a + b, 0) : 0;
  const invariantOk = br.total1km === (sumCnt + (br.missingIceCount || 0));
  const stale = Boolean(rr.stale);
  const status = (stale || !invariantOk || (ageMinutes !== null && ageMinutes > 20)) ? 'degraded' : 'healthy';
  return {
    status,
    frgTmKst: frgTm,
    fogTmKst: fogTm,
    fogLagMinutes,
    ageMinutes,
    branchRange: br.rangeLabel || '함양IC(95.0k)~옥포JC(176.0k)',
    branchMaxFog: br.maxFog ?? null,
    approachFogLevel: rr.approachFogLevel ?? null,
    branchMaxIce: br.maxIce,
    branchIceLabel: br.iceLabel,
    total1km: br.total1km ?? 0,
    missingIceCount: br.missingIceCount ?? 0,
    invariantOk,
    stale
  };
}

export function evaluateRwisHealth(raw, nowMs = Date.now()) {
  return summarizeRwisHealth(raw, nowMs);
}

export function evaluateShort13Health(s12, nowMs = Date.now()) {
  if (!s12?.ok || !Array.isArray(s12?.regions)) {
    return { status: 'critical', error: s12?.error || '15개소 단기예보 미수신' };
  }
  const completeRegions = s12.regions.filter(r => Array.isArray(r.hours) && r.hours.length > 0).length;
  const mixedGeneration = Boolean(s12.sources?.mixedGeneration);
  const isFallback = Boolean(s12.sources?.isFallback);
  const freshness = getForecastFreshness(s12, nowMs);
  const status = freshness.status === 'fresh' && !freshness.servedFromLastGood ? 'healthy' : 'degraded';
  return {
    status,
    provider: s12.sources?.provider || null,
    shortBase: s12.sources?.shortBase || null,
    ultraBase: s12.sources?.ultraBase || null,
    vsrt10mBase: s12.sources?.vsrt10mBase || null,
    shortAgeMinutes: ageMinFrom(s12.sources?.shortBase, nowMs),
    ultraAgeMinutes: ageMinFrom(s12.sources?.vsrt10mBase || s12.sources?.ultraBase, nowMs),
    completeRegions,
    expectedRegions: 15,
    mixedGeneration,
    isFallback,
    freshness,
    snapshotId: s12.snapshotId || s12.sources?.snapshotId || null
  };
}

export function evaluateAwsHealth(payload, nowMs = Date.now()) {
  if (!payload?.ok || payload.kind !== 'aws-observations' || !Array.isArray(payload.regions)) {
    return { status: 'degraded', error: payload?.error || 'AWS 관측 미수신' };
  }
  const expected = new Set(SHORT13_ROUTE_ORDER);
  const observations = new Map();
  for (const row of payload.regions) {
    if (expected.has(row?.id) && freshAwsObservation(row, nowMs)) observations.set(row.id, row);
  }
  const temperatures = [...observations.values()].filter(row => Number.isFinite(row.obsTemp));
  const missingRegions = SHORT13_MAP_LOCATIONS.filter(({ id }) => !Number.isFinite(observations.get(id)?.obsTemp)).map(({ name }) => name);
  const preserved = new Set(payload.preservedRegionIds || []);
  const preservedRegions = SHORT13_MAP_LOCATIONS.filter(({ id }) => preserved.has(id) && observations.has(id)).map(({ name }) => name);
  const latest = temperatures.reduce((max, row) => !max || Date.parse(row.obsTimeKst) > Date.parse(max)
    ? row.obsTimeKst : max, null);
  const hamyang = observations.get('hamyang')?.obsTemp;
  return {
    status: temperatures.length === expected.size && !payload.servedFromLastGood && !payload.emergencyRead && !preservedRegions.length ? 'healthy' : 'degraded',
    ...(payload.source && { source: payload.source }),
    ...(missingRegions.length && { missingRegions }),
    ...(preservedRegions.length && { preservedRegions }),
    received: temperatures.length,
    expected: expected.size,
    latest,
    exampleTemp: Number.isFinite(hamyang) ? `${hamyang.toFixed(1)}°C` : null,
    error: payload.sourceError?.error || (temperatures.length === 0 ? '최신 기온 관측 없음' : null),
    cached: Boolean(payload.servedFromLastGood)
  };
}

function backendConfiguration(healthPayload) {
  return healthPayload ? {
    forecastConfigured: Boolean(healthPayload?.forecastConfigured),
    roadConfigured: Boolean(healthPayload?.roadConfigured),
    radarConfigured: Boolean(healthPayload?.radarConfigured),
    cctvConfigured: Boolean(healthPayload?.cctvConfigured)
  } : null;
}

export function evaluateWarningsHealth(healthPayload, wrnPayload) {
  const runtime = backendConfiguration(healthPayload);
  if (!wrnPayload?.ok) {
    return {
      status: 'degraded',
      confirmed: false,
      error: wrnPayload?.error || '특보 조회 지연',
      runtime
    };
  }
  const stale = Boolean(wrnPayload.stale || wrnPayload.warningsConfirmed === false);
  const count = typeof wrnPayload.totalNational === 'number'
    ? wrnPayload.totalNational
    : (Array.isArray(wrnPayload.warnings) ? wrnPayload.warnings.length : 0);
  return {
    status: stale ? 'degraded' : 'healthy',
    confirmed: !stale,
    nationalActiveCount: count,
    fromCollector: Boolean(wrnPayload.fromCollector),
    checkedAt: wrnPayload.updatedAt ?? null,
    stale,
    runtime
  };
}

async function fetchJsonDiag(url, { timeoutMs = 16000, retries = 1, force = false } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        cache: force ? 'no-store' : 'default',
        signal: ctrl.signal
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.error || data?.message || `HTTP ${res.status}`);
      }
      return data;
    } catch (e) {
      const isAbort = e?.name === 'AbortError' || String(e?.message || '').toLowerCase().includes('timed out') || String(e?.message || '').toLowerCase().includes('aborted');
      lastErr = isAbort
        ? new Error(`응답 시간 초과 (${Math.round(timeoutMs / 1000)}초)`)
        : e;
      if (attempt < retries) {
        await new Promise(r => setTimeout(r, 450));
      }
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr || new Error('네트워크 요청 실패');
}

if (typeof document !== 'undefined') {
  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
  const modal = mountIceAlertModal();
  const history = $('officialWarningNotices');
  const backendForm = $('backendConnectionForm');
  const backendInput = $('apiBaseInput');
  const backendStatus = $('backendConnectionStatus');
  const syncBackendForm = () => {
    if (backendInput) backendInput.value = getApiBase();
    if ($('diagJsonLink')) $('diagJsonLink').href = apiUrl('/api/data-health');
  };
  const openLinkedDetails = () => {
    if (location.hash === '#backendConnection' && backendForm) $('backendConnection').open = true;
    if (location.hash === '#officialWarningNotices' && history) history.open = true;
  };
  syncBackendForm();
  openLinkedDetails();
  window.addEventListener('hashchange', openLinkedDetails);


  // A cached pre-card document can load this module during a Pages rollout.
  if (!$('awsStatus')) {
    $('diagCardsGrid').insertAdjacentHTML('beforebegin', `
      <article class="ops-card" id="aws" aria-labelledby="awsTitle">
        <div class="ops-card-head">
          <h2 id="awsTitle">🌡️ AWS 현재 기온 (1분 실측)</h2><span id="awsStatus"></span>
        </div>
        <div id="awsDetails" class="ops-kv-list"></div>
      </article>
    `);
  }

  function pillHtml(status) {
    const label = status === 'healthy'
      ? '정상'
      : status === 'checking'
        ? '점검 중…'
        : status === 'degraded'
          ? '지연·보완'
          : '확인 필요';
    return `<span class="ops-pill st-${esc(status || 'degraded')}">${label}</span>`;
  }

  function kvRow(k, v) {
    return `<div class="ops-kv"><span>${esc(k)}</span><b>${esc(v ?? '—')}</b></div>`;
  }

  function renderCards(state) {
    const ro = state.roadObs || { status: 'checking' };
    const rr = state.roadRisk012 || { status: 'checking' };
    const rw = state.rwis || { status: 'checking' };
    const s13 = state.shortTerm13 || { status: 'checking' };
    const wrn = state.warnings || { status: 'checking' };
    const aws = state.aws || { status: 'checking' };
    const metricStatus = metric => {
      if (!metric) return '—';
      const status = { current: '정상', fallback: '직전 회차', unavailable: '미수신', degraded: '지연·결측' };
      return `${status[metric.status]} · ${metric.zoneCount}/${rw.expectedZoneCount}존${metric.error ? ' · ' + metric.error : ''}`;
    };
    const fogGrade = level => ['안전 (0)', '관심 (1)', '주의 (2)', '위험 (3)'][level] ?? '미확인';
    const duration = seconds => seconds == null || seconds < 0 ? '—' : `${Math.floor(seconds / 60)}분 ${seconds % 60}초`;
    const cards = [
      `
        <article class="ops-card">
          <div class="ops-card-head"><h2>🛣️ 도로기상관측 (1분 실측)</h2>${pillHtml(ro.status)}</div>
          <div class="ops-kv-list">
            ${kvRow('최신 관할 회차', ro.status === 'checking' ? '조회 중…' : ro.latestBranchStationsActive == null ? (ro.error || '수신 미확인') : `${fmtTime(ro.missingBatchTm || ro.tm1)} · ${ro.latestBranchStationsActive}/${ro.branchStationsExpected}개소`)}
            ${kvRow('제공 관측', ro.expired ? '직전 자료 만료 · 사용 불가' : ro.branchStationsActive != null ? `${ro.remainingSeconds != null ? '직전 ' : ''}${fmtTime(ro.tm1)} · ${ro.branchStationsActive}/${ro.branchStationsExpected}개소` : '—')}
            ${kvRow('점검 시 자료 경과', duration(ro.ageSeconds))}
            ${ro.remainingSeconds != null ? kvRow('직전 자료 사용 가능 시간', ro.expired ? '만료' : duration(ro.remainingSeconds) + ' 남음') : ''}
            ${kvRow('14번 노선 전체 수신', ro.totalStations != null ? `${ro.totalStations}개소` : '—')}
            ${ro.missingRoadStationIds?.length ? kvRow('노면온도 결측', CORRIDOR_MAP_STATIONS.filter(s => ro.missingRoadStationIds.includes(s.stnId)).map(s => s.shortName).join(' · ')) : ''}
            ${ro.reasonCodes?.includes('KMA_14208_MISSING') ? kvRow('거창휴게소 14208', '기상청 관측값 결측 · 대체 없음') : ''}
            ${kvRow('자료 시각', ro.status === 'checking' ? '—' : ro.expired ? '최신 관측 대기' : ro.missingBatchTm ? '최신 0/7 · 직전 관측 표시' : ro.servedFromLastGood || ro.stale ? '직전 정상본 유지 중' : ro.error || ro.delayed ? '수신 지연' : '최신 회차 수신')}
          </div>
        </article>
      `,
      `
        <article class="ops-card">
          <div class="ops-card-head"><h2>❄️ 012선 도로살얼음 (5분 ZIP)</h2>${pillHtml(rr.status)}</div>
          <div class="ops-kv-list">
            ${kvRow('관할 범위', rr.branchRange || '함양IC(95.0k)~옥포JC(176.0k)')}
            ${kvRow('살얼음(FRG) 기준시각', rr.status === 'checking' ? '조회 중…' : fmtTime(rr.frgTmKst))}
            ${kvRow('안개(FOG) 기준시각', fmtTime(rr.fogTmKst))}
            ${kvRow('관할 살얼음 최고등급', rr.branchIceLabel != null ? `${rr.branchIceLabel} (${rr.branchMaxIce ?? '결측'})` : (rr.error || '—'))}
            ${kvRow('관할 안개 최고등급', fogGrade(rr.branchMaxFog))}
            ${kvRow('관할 외 안개 선행감시', fogGrade(rr.approachFogLevel))}
            ${kvRow('결측 분리 / 불변식', rr.invariantOk != null ? `결측 ${rr.missingIceCount}건 · ${rr.invariantOk ? '✓ 불변식 일치' : '✗ 불일치'}` : '—')}
          </div>
        </article>
      `,
      `
        <article class="ops-card">
          <div class="ops-card-head"><h2>🗺️ 기상청 RWIS (FR · VR)</h2>${pillHtml(rw.status)}</div>
          <div class="ops-kv-list">
            ${kvRow('살얼음(FR) 기준시각', rw.status === 'checking' ? '조회 중…' : fmtTime(rw.frTm))}
            ${kvRow('가시거리(VR) 기준시각', fmtTime(rw.vrTm))}
            ${kvRow('FR 대비 VR 시차', rw.vrLagMinutes != null ? `${rw.vrLagMinutes}분` : '—')}
            ${kvRow('살얼음(FR) 수신', metricStatus(rw.fr))}
            ${kvRow('가시거리(VR) 수신', rw.vr ? metricStatus(rw.vr) : (rw.error || '—'))}
          </div>
        </article>
      `,
      `
        <article class="ops-card">
          <div class="ops-card-head"><h2>🕒 15개소 단기·초단기예보</h2>${pillHtml(s13.status)}</div>
          <div class="ops-kv-list">
            ${s13.provider ? kvRow('예보 출처', s13.provider === 'weather.go.kr' ? '기상청 날씨누리' : '기상청 API 보완') : ''}
            ${kvRow('단기예보 발표 (shortBase)', s13.status === 'checking' ? '조회 중…' : fmtTime(s13.shortBase))}
            ${kvRow('초단기 발표 (ultraBase)', fmtTime(s13.ultraBase))}
            ${s13.vsrt10mBase ? kvRow('10분 초단기 (vsrt10m)', fmtTime(s13.vsrt10mBase)) : ''}
            ${kvRow('수신 완비 지역', s13.completeRegions != null ? `${s13.completeRegions} / ${s13.expectedRegions}곳` : (s13.error || '—'))}
            ${s13.freshness?.stale ? kvRow('발표 정합', `이전 발표 · 기대 단기 ${fmtTime(s13.freshness.products.short.expected)}`) : ''}
            ${s13.freshness?.servedFromLastGood ? kvRow('자료 제공', s13.freshness.status === 'fresh'
              ? '현재 발표 회차 · 저장본 제공' : '직전 정상본 제공') : ''}
            ${kvRow('세대 무결성', s13.status === 'checking' ? '—' : (s13.error ? s13.error : s13.mixedGeneration ? '⚠ 세대 혼재 감지' : (s13.isFallback ? '직전 검증회차 보존' : s13.freshness?.stale ? '이전 발표' : '✓ 단일 최신 세대')))}
            ${kvRow('정적 백업', state.staticForecast?.base ? fmtTime(state.staticForecast.base) + ' · ' + state.staticForecast.label : state.staticForecast?.label || '확인 중')}
            ${kvRow('배치 스냅샷 ID', s13.snapshotId || '—')}
          </div>
        </article>
      `,
      `
        <article class="ops-card">
          <div class="ops-card-head"><h2>🚨 기상특보 · 백엔드 설정</h2>${pillHtml(wrn.status)}</div>
          <div class="ops-kv-list">
            ${kvRow('특보 개별 조회', wrn.status === 'checking' ? '조회 중…' : (wrn.collectorVerified ? '개별 조회 지연 · 예약 수집 최신본 사용' : wrn.confirmed ? '✓ 최신 조회 성공' : (wrn.error || '직전 자료 · 최신 확인 지연')))}
            ${kvRow('개별 조회 기준', wrn.checkedAt ? fmtTime(wrn.checkedAt) : '—')}
            ${kvRow('전국 발효 특보 행수', wrn.nationalActiveCount != null ? `${wrn.nationalActiveCount}건` : '—')}
            ${kvRow('예보/도로/CCTV 키 구성', state.runtime ? `${state.runtime.forecastConfigured ? '예보✓' : '예보✗'} · ${state.runtime.roadConfigured ? '도로✓' : '도로✗'} · ${state.runtime.cctvConfigured ? 'CCTV✓' : 'CCTV✗'}` : '—')}
          </div>
        </article>
      `
    ];
    $('awsStatus').innerHTML = pillHtml(aws.status);
    $('awsDetails').innerHTML = [
      kvRow('관측 수신', aws.received != null ? `${aws.received} / ${aws.expected}곳` : '—'),
      kvRow('최신 관측시각', aws.status === 'checking' ? '조회 중…' : fmtTime(aws.latest)),
      kvRow('함양읍 현재 기온', aws.exampleTemp),
      aws.missingRegions ? kvRow('최신 기온 미수신', aws.missingRegions.join(', ')) : '',
      aws.source ? kvRow('관측 출처', aws.source === 'weather.go.kr' ? '기상청 날씨누리' : '기상청 API허브') : '',
      kvRow('수신 상태', aws.cached ? `직전 관측 사용 · ${aws.error || '원천 지연'}` : (aws.error || (aws.status === 'healthy' ? '조회 정상' : aws.preservedRegions?.length ? '일부 지역 직전 관측' : aws.received > 0 ? '일부 지역 미수신' : '—'))),
      ...(aws.preservedRegions?.length ? [kvRow('직전 관측 지역', aws.preservedRegions.join('·'))] : [])
    ].join('');
    $('diagCardsGrid').innerHTML = cards.join('');
  }

  let activeRunGen = 0;

  async function runDiagnostics(force = false) {
    const gen = ++activeRunGen;
    const btn = $('btnDiagRefresh');
    const forceBtn = $('btnDiagForce');
    btn.disabled = true;
    forceBtn.disabled = true;

    const state = {
      runtime: null,
      roadObs: { status: 'checking' },
      roadRisk012: { status: 'checking' },
      rwis: { status: 'checking' },
      shortTerm13: { status: 'checking' },
      staticForecast: { status: 'checking' },
      warnings: { status: 'checking' },
      aws: { status: 'checking' }
    };

    const total = Object.keys(state).length; // 서버 연결은 특보 조회와 별개로 진행
    const banner = $('diagOverallBanner');
    banner.className = 'ops-banner';
    $('diagOverallText').textContent = force
      ? `⚡ 캐시를 우회하여 ${total}개 파이프라인을 개별 병렬 점검하는 중… (0/${total})`
      : `파이프라인별 건전성을 실시간 병렬 점검하는 중… (0/${total})`;
    $('diagCheckedAt').textContent = `점검 시작: ${fmtTime(new Date().toISOString())}`;
    renderCards(state);
    if (backendStatus) backendStatus.textContent = '서버 연결 확인 중…';

    let doneCount = 0;
    const stepDone = () => {
      if (gen !== activeRunGen) return;
      doneCount++;
      if (doneCount < total) {
        $('diagOverallText').textContent = force
          ? `⚡ 원천 강제 점검 진행 중… (${doneCount}/${total} 완료)`
          : `파이프라인 건전성 점검 진행 중… (${doneCount}/${total} 완료)`;
      }
      renderCards(state);
    };

    const addLine = (target, text) => {
      const item = document.createElement('li');
      item.textContent = text;
      target.append(item);
    };
    const alertStatus = $('diagAlertStatus');
    const alertSources = $('diagAlertSources');
    const alertGaps = $('diagAlertGaps');
    alertStatus.textContent = '확인 중';
    alertSources.replaceChildren();
    alertGaps.replaceChildren();
    let collectorHealth = 'degraded';
    let collectorReport;
    let warningBacklog = 0;
    const alertTask = async () => {
      try {
        const data = await fetchJsonDiag(apiUrl('/api/alert-collection'), { timeoutMs: 5000, retries: 0 });
        if (gen !== activeRunGen) return;
        const stamp = ms => Number.isFinite(ms) ? fmtTime(new Date(ms).toISOString()) : '—';
        const schedulerAge = Number.isFinite(data.scheduler) ? Date.now() - data.scheduler : Infinity;
        alertStatus.textContent = schedulerAge > 180000 ? '예약 실행 확인 지연' : '예약 실행 중';
        const collector = summarizeAlertCollector(data);
        collectorReport = collector;
        collectorHealth = collector.status;
        warningBacklog = collector.warningBacklogOnly ? collector.warningHealth.unresolved : 0;
        addLine(alertSources, warningHealthText(data.warningHealth));
        if (warningBacklog) alertStatus.textContent += ' · 과거 특보 회차 복구 중';
        if (collectorHealth !== 'healthy') alertStatus.textContent += ' · ' + collector.impact;
        const age = collector.warningAgeMs;
        addLine(alertSources, `특보 최종 정상 확인 후 ${age == null ? '경과시간 미확인' : Math.floor(age / 60000) + '분'} · ${collector.impact}`);
        const notices = collector.warningNotices;
        const noticeStatus = notices?.status === 'complete' && Date.now() - notices.lastReceivedAt <= 180000 ? '정상' : '수신 지연';
        addLine(alertSources, `특보 통보 이력 ${noticeStatus} · 마지막 정상 수신 ${stamp(notices?.lastReceivedAt)}${notices?.error ? ' · ' + notices.error : ''}`);
        addLine(alertSources, `마지막 예약 실행 ${stamp(data.scheduler)}`);
        const names = { warnings: '특보', fsm: '살얼음 FSM', vir: '가시거리 VIR', frg: '012 FRG' };
        for (const [source, head] of Object.entries(data.sources)) {
          addLine(alertSources, `${names[source]} · 기대 ${stamp(head.expectedSlot)} · 수신 ${stamp(head.lastReceivedSlot)} · 마지막 완전 수신 ${stamp(head.lastCompleteAt)} · 연속 실패 ${head.consecutiveFailures || 0}회`);
        }
        for (const entry of data.recentGaps || []) {
          addLine(alertGaps, `${names[entry.source]} ${stamp(entry.slot)} · ${entry.kind === 'gap_recovered' ? '누락 회차 복구' : '수집 공백'}`);
        }
      } catch {
        if (gen === activeRunGen) {
          collectorHealth = 'critical';
          alertStatus.textContent = '상시 수집·알림 확인 불가 · 기상청 특보 직접 확인';
        }
      }
    };

    const forceQs = force ? '&force=1' : '';
    const tasks = [
      alertTask(),
      ...(history ? [
        fetchJsonDiag(apiUrl('/api/alert-collection/warning-notices'), { timeoutMs: 5000, retries: 0 })
          .then(value => {
            if (gen !== activeRunGen) return;
            if (value?.ok !== true || !Array.isArray(value.events)) throw new Error('특보 통보 이력 미수신');
            renderOfficialWarningNotices(history, value);
          })
          .catch(() => {
            if (gen === activeRunGen) history.querySelector('summary').textContent = '기상청 특보 통보 이력 · 수신 지연';
          })
      ] : []),
      // 1) 도로기상관측 (1분)
      fetchJsonDiag(apiUrl(`/api/road-obs?line=14${forceQs}`), { timeoutMs: 16000, retries: 1, force })
        .then(v => { state.roadObs = evaluateRoadObsHealth(v, Date.now()); })
        .catch(e => { state.roadObs = { status: 'critical', error: e?.message || '도로관측 지연' }; })
        .finally(stepDone),

      // 2) 012선 도로살얼음 위험정보 (5분 ZIP)
      fetchJsonDiag(apiUrl(`/api/road-risk?roadNum=012${forceQs}`), { timeoutMs: 18000, retries: 1, force })
        .then(v => { state.roadRisk012 = evaluateRoadRiskHealth(v, Date.now()); })
        .catch(e => { state.roadRisk012 = { status: 'critical', error: e?.message || '012선 위험정보 지연' }; })
        .finally(stepDone),

      // 3) 기상청 RWIS (FR/VR) — rwis.html과 동일한 경량 Edge 캐시 경로 공유
      fetchJsonDiag(apiUrl(`/api/rwis/api/rwis${force ? '?refresh=1' : ''}`), { timeoutMs: 18000, retries: 1, force })
        .then(v => { state.rwis = evaluateRwisHealth(v, Date.now()); })
        .catch(e => { state.rwis = { status: 'degraded', error: e?.message || 'RWIS 조회 지연' }; })
        .finally(stepDone),

      fetchJsonDiag(apiUrl('/api/short-term-12.json'), { timeoutMs: 8000, retries: 0, force: false })
        .then(v => {
          const base = Date.parse(v?.sources?.shortBase);
          const expected = Date.parse(getForecastFreshness(v).products.short.expected);
          const invalid = !Number.isFinite(base) || base > Date.now();
          const late = expected - base >= 6 * 3600000;
          state.staticForecast = {
            status: invalid || late ? 'degraded' : 'healthy', base: v?.sources?.shortBase,
            label: invalid ? '발표시각 미확인' : late ? '⚠ 두 회차 이상 지연' : base < expected ? '직전 회차' : '정상'
          };
        })
        .catch(() => { state.staticForecast = { status: 'degraded', label: '수신 지연' }; })
        .finally(stepDone),

      // 4) 15개소 단기·초단기예보 — 전용 요청으로 분리해 단일 Worker 소켓 경합 원천 차단
      fetchJsonDiag(
        apiUrl(`/api/short-term-12?roster=15${force ? '&force=1&refreshUltra=1' : ''}`),
        { timeoutMs: 34000, retries: 1, force }
      )
        .then(v => { state.shortTerm13 = evaluateShort13Health(v, Date.now()); })
        .catch(e => { state.shortTerm13 = { status: 'critical', error: e?.message || '15개소 예보 조회 지연' }; })
        .finally(stepDone),

      // 5) 기상특보 + 백엔드 환경설정
      fetchJsonDiag(apiUrl('/api/health'), { timeoutMs: 10000, retries: 1, force: true })
        .catch(() => null)
        .then(health => {
          if (gen !== activeRunGen) return;
          state.runtime = backendConfiguration(health);
          if (backendStatus) {
            const base = getApiBase() || '동일 서버 /api';
            backendStatus.textContent = health?.status === 'ok'
              ? `서버 연결 확인 · ${base}` : `서버 연결 확인 실패 · ${base}`;
          }
        })
        .finally(stepDone),

      fetchJsonDiag(apiUrl(`/api/warnings${force ? '?force=1' : ''}`), { timeoutMs: 16000, retries: 1, force })
        .then(value => { state.warnings = evaluateWarningsHealth(null, value); })
        .catch(error => { state.warnings = evaluateWarningsHealth(null, { error: error.message }); })
        .finally(stepDone),

      fetchJsonDiag(apiUrl(`/api/short-term-12?view=aws${forceQs}`), { timeoutMs: 15000, retries: 0, force })
        .then(v => { state.aws = evaluateAwsHealth(v); })
        .catch(e => { state.aws = evaluateAwsHealth({ error: e?.message }); })
        .finally(stepDone)
    ];

    try {
      await Promise.allSettled(tasks);
      if (gen !== activeRunGen) return;

      state.warnings = separateWarningProbe(state.warnings, collectorReport);
      const cardStatuses = Object.entries(state).filter(([key]) => !['runtime', 'staticForecast'].includes(key)).map(([, pipeline]) => pipeline.status);
      const coreStatuses = [...cardStatuses, collectorHealth];
      const overallStatus = coreStatuses.includes('critical')
        ? 'critical'
        : coreStatuses.includes('degraded')
          ? 'degraded'
          : 'healthy';

      banner.className = `ops-banner is-${overallStatus}`;
      $('diagOverallText').textContent = warningBacklog && cardStatuses.every(status => status === 'healthy')
        ? `⚠️ 현재 수신 정상 · 특보 최근 24시간 미복구 ${warningBacklog}회`
        : collectorHealth === 'healthy' && state.warnings.status === 'degraded'
          && Object.entries(state).every(([k, v]) => ['warnings', 'staticForecast', 'runtime'].includes(k) || v.status === 'healthy')
          ? '⚠️ 예약 수집 정상 · 특보 개별 조회 지연'
        : overallStatus === 'healthy' && state.warnings.collectorVerified
          ? '예약 수집 정상 · 특보 개별 조회 지연으로 예약 수집 최신본 사용'
        : overallStatus === 'healthy'
          ? '✅ 현재 실시간 자료 수신 정상'
          : overallStatus === 'degraded'
            ? '⚠️ 일부 파이프라인 지연 또는 직전 회차 보완 동작 중 — 아래 상세 카드를 확인하세요'
            : '🚨 일부 핵심 파이프라인 응답 지연 — 아래 확인 필요 카드의 상세 사유를 확인하세요';
      if (state.staticForecast.status !== 'healthy') $('diagOverallText').textContent += ' · 정적 백업 ' + state.staticForecast.label;
      $('diagCheckedAt').textContent = `점검 완료: ${fmtTime(new Date().toISOString())}`;
      renderCards(state);
    } finally {
      if (gen === activeRunGen) {
        btn.disabled = false;
        forceBtn.disabled = false;
      }
    }
  }

  const changeBackend = value => {
    setApiBase(value);
    syncBackendForm();
    runDiagnostics(false);
  };
  backendForm?.addEventListener('submit', event => {
    event.preventDefault();
    const address = backendInput.value.trim();
    if (address && !sanitizeApiBase(address)) {
      backendStatus.textContent = 'HTTPS 주소 또는 localhost를 입력하세요.';
      return;
    }
    changeBackend(address);
  });
  $('resetApiBaseBtn')?.addEventListener('click', () => changeBackend(''));

  $('btnDiagRefresh')?.addEventListener('click', () => runDiagnostics(false));
  $('btnDiagForce')?.addEventListener('click', () => runDiagnostics(true));

  $('btnTestCautionModal')?.addEventListener('click', () => {
    const nowMs = Date.now();
    const nowRef = fmtTime(new Date(nowMs).toISOString()).replace(' KST', '');
    const prevRef = fmtTime(new Date(nowMs - 15 * 60000).toISOString()).replace(' KST', '');
    const nowHm = nowRef.slice(-5);
    const prevHm = prevRef.slice(-5);
    const sampleActive = [
      {
        id: 'test:160',
        sortOrder: 0,
        label: '함양IC ↔ 함양JC',
        kmLabel: '95.0~97.3k',
        fromLevel: 0,
        toLevel: 2,
        toLabel: '주의',
        escalatedAt: nowRef,
        escalatedHm: nowHm,
        isNewlyTriggered: true,
        stationName: '함양',
        airTemp: 1.8,
        roadTemp: 1.4,
        surfaceState: '습윤',
        shortNote: '저온 구간(대기≤4°·노면≤2°) · 예비살포 검토',
        isColdCondition: true
      },
      {
        id: 'test:180',
        sortOrder: 2,
        label: '거창IC ↔ 가조IC',
        kmLabel: '121.1~131.1k',
        fromLevel: 0,
        toLevel: 2,
        toLabel: '주의',
        escalatedAt: nowRef,
        escalatedHm: nowHm,
        isNewlyTriggered: true,
        stationName: '남상졸음',
        airTemp: 2.1,
        roadTemp: 1.9,
        surfaceState: '습윤',
        shortNote: '저온 구간(대기≤4°·노면≤2°) · 예비살포 검토',
        isColdCondition: true
      },
      {
        id: 'test:190',
        sortOrder: 3,
        label: '가조IC ↔ 해인사IC',
        kmLabel: '131.1~146.4k',
        fromLevel: 0,
        toLevel: 2,
        toLabel: '주의',
        escalatedAt: nowRef,
        escalatedHm: nowHm,
        isNewlyTriggered: true,
        stationName: '거창휴',
        airTemp: 5.4,
        roadTemp: 4.8,
        surfaceState: '건조',
        shortNote: '영상 구간(대기>4°·노면>2°) · 습윤 오탐 확인',
        isColdCondition: false
      },
      {
        id: 'test:200',
        sortOrder: 4,
        label: '해인사IC ↔ 고령IC',
        kmLabel: '146.4~152.9k',
        fromLevel: 0,
        toLevel: 2,
        toLabel: '주의',
        escalatedAt: prevRef,
        escalatedHm: prevHm,
        isNewlyTriggered: false,
        stationName: '양전교',
        airTemp: 1.6,
        roadTemp: 1.1,
        surfaceState: '습윤',
        shortNote: '저온 구간(대기≤4°·노면≤2°) · 예비살포 검토',
        isColdCondition: true
      }
    ];
    modal.showPreview({
      popupLevel: 2,
      refTimeText: nowRef,
      headline: '도로살얼음 위험정보 주의 격상 알림',
      directive: '온도, 노면상태 확인 후 예비살포',
      subDirective: '[사전 점검 시뮬레이션] 고정식 기상정보(대기온도, 노면온도, 노면상태) 확인 후 예비살포 실시',
      triggeredItems: sampleActive.filter(x => x.isNewlyTriggered),
      activeItems: sampleActive,
      corridorOverview: [
        { id: 'test:160', label: '함양IC↔함양JC', level: 2, levelName: '주의', escalatedHm: nowHm, isNew: true },
        { id: 'test:170', label: '함양JC↔거창IC', level: 0, levelName: '안전', escalatedHm: '', isNew: false },
        { id: 'test:180', label: '거창IC↔가조IC', level: 2, levelName: '주의', escalatedHm: nowHm, isNew: true },
        { id: 'test:190', label: '가조IC↔해인사IC', level: 2, levelName: '주의', escalatedHm: nowHm, isNew: true },
        { id: 'test:200', label: '해인사IC↔고령IC', level: 2, levelName: '주의', escalatedHm: prevHm, isNew: false },
        { id: 'test:210', label: '고령IC↔동고령IC', level: 1, levelName: '관심', escalatedHm: '', isNew: false },
        { id: 'test:220', label: '동고령IC↔고령JC', level: 0, levelName: '안전', escalatedHm: '', isNew: false },
        { id: 'test:230', label: '고령JC↔옥포JC', level: 0, levelName: '안전', escalatedHm: '', isNew: false }
      ]
    });
  });

  $('btnTestDangerModal')?.addEventListener('click', () => {
    const nowMs = Date.now();
    const nowRef = fmtTime(new Date(nowMs).toISOString()).replace(' KST', '');
    const prevRef = fmtTime(new Date(nowMs - 10 * 60000).toISOString()).replace(' KST', '');
    const nowHm = nowRef.slice(-5);
    const prevHm = prevRef.slice(-5);
    const sampleDanger = [
      {
        id: 'test:200',
        sortOrder: 4,
        label: '해인사IC ↔ 고령IC',
        kmLabel: '146.4~152.9k',
        fromLevel: 2,
        toLevel: 3,
        toLabel: '위험',
        escalatedAt: nowRef,
        escalatedHm: nowHm,
        isNewlyTriggered: true,
        stationName: '양전교',
        airTemp: -0.6,
        roadTemp: -1.1,
        surfaceState: '결빙',
        isColdCondition: true
      },
      {
        id: 'test:210',
        sortOrder: 5,
        label: '고령IC ↔ 동고령IC',
        kmLabel: '152.9~165.5k',
        fromLevel: 2,
        toLevel: 3,
        toLabel: '위험',
        escalatedAt: nowRef,
        escalatedHm: nowHm,
        isNewlyTriggered: true,
        stationName: '양전교',
        airTemp: -0.6,
        roadTemp: -0.9,
        surfaceState: '습윤',
        isColdCondition: true
      },
      {
        id: 'test:160',
        sortOrder: 0,
        label: '함양IC ↔ 함양JC',
        kmLabel: '95.0~97.3k',
        fromLevel: 0,
        toLevel: 2,
        toLabel: '주의',
        escalatedAt: prevRef,
        escalatedHm: prevHm,
        isNewlyTriggered: false,
        stationName: '함양',
        airTemp: 0.9,
        roadTemp: 0.4,
        surfaceState: '습윤',
        shortNote: '저온 구간(대기≤4°·노면≤2°) · 예비살포 검토',
        isColdCondition: true
      },
      {
        id: 'test:170',
        sortOrder: 1,
        label: '함양JC ↔ 거창IC',
        kmLabel: '97.3~121.1k',
        fromLevel: 1,
        toLevel: 2,
        toLabel: '주의',
        escalatedAt: prevRef,
        escalatedHm: prevHm,
        isNewlyTriggered: false,
        stationName: '죽산천교',
        airTemp: null,
        roadTemp: 0.2,
        surfaceState: '습윤',
        shortNote: '저온 구간(대기≤4°·노면≤2°) · 예비살포 검토',
        isColdCondition: true
      }
    ];
    modal.showPreview({
      popupLevel: 3,
      refTimeText: nowRef,
      headline: '도로살얼음 위험정보 위험 격상 알림',
      directive: '예비살포 실시',
      subDirective: '[사전 점검 시뮬레이션] 선(先)예비살포, 후(後)상황판단회의 (제설작업 지속 여부 판단)',
      triggeredItems: sampleDanger.filter(x => x.isNewlyTriggered),
      activeItems: sampleDanger,
      corridorOverview: [
        { id: 'test:160', label: '함양IC↔함양JC', level: 2, levelName: '주의', escalatedHm: prevHm, isNew: false },
        { id: 'test:170', label: '함양JC↔거창IC', level: 2, levelName: '주의', escalatedHm: prevHm, isNew: false },
        { id: 'test:180', label: '거창IC↔가조IC', level: 1, levelName: '관심', escalatedHm: '', isNew: false },
        { id: 'test:190', label: '가조IC↔해인사IC', level: 1, levelName: '관심', escalatedHm: '', isNew: false },
        { id: 'test:200', label: '해인사IC↔고령IC', level: 3, levelName: '위험', escalatedHm: nowHm, isNew: true },
        { id: 'test:210', label: '고령IC↔동고령IC', level: 3, levelName: '위험', escalatedHm: nowHm, isNew: true },
        { id: 'test:220', label: '동고령IC↔고령JC', level: 0, levelName: '안전', escalatedHm: '', isNew: false },
        { id: 'test:230', label: '고령JC↔옥포JC', level: 0, levelName: '안전', escalatedHm: '', isNew: false }
      ]
    });
  });

  $('btnTestWarningNoticeModal')?.addEventListener('click', () => {
    const nowMs = Date.now();
    modal.showWarningNotices([
      {
        key: `diag-warn-1-${nowMs}`,
        regionCode: 'L1083210',
        region: '함양중부',
        kind: '대설',
        level: '경보',
        action: '대치',
        previousLevel: '주의보',
        announcedAt: nowMs,
        effectiveAt: nowMs + 10 * 60000
      },
      {
        key: `diag-warn-2-${nowMs}`,
        regionCode: 'L1070800',
        region: '고령군',
        kind: '대설',
        level: '주의보',
        action: '발표',
        announcedAt: nowMs,
        effectiveAt: nowMs + 10 * 60000
      },
      {
        key: `diag-warn-3-${nowMs}`,
        regionCode: 'L1140220',
        region: '달성군남부',
        kind: '호우',
        level: '주의보',
        action: '해제',
        announcedAt: nowMs,
        effectiveAt: nowMs
      }
    ], { skipAckFilter: true });
  });

  runDiagnostics(false);
}
