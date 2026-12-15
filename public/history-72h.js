import { contextHeader, loadHistoryContext } from './history-context.js';
import { apiUrl } from './config.js';

export const BRANCH_STN_ORDER = ['14206', '14409', '14207', '14208', '14209', '14103', '14410'];
export const ALL11_STN_ORDER = ['14205', '14407', '14102', '14408', ...BRANCH_STN_ORDER];
const SPRAY_STORAGE_KEY = 'weather-watch:history72h-sprays:v1';

const esc = s => String(s ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));

function toKstInputValue(ms = Date.now()) {
  const k = new Date(ms + 9 * 3600000);
  const p = n => String(n).padStart(2, '0');
  return `${k.getUTCFullYear()}-${p(k.getUTCMonth() + 1)}-${p(k.getUTCDate())}T${p(k.getUTCHours())}:${p(k.getUTCMinutes())}`;
}

export function parseKstInputToMs(val) {
  const s = String(val || '').trim();
  if (!s) return NaN;
  if (s.includes('+09:00') || s.endsWith('Z')) return Date.parse(s);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) return Date.parse(`${s}:00+09:00`);
  return Date.parse(s);
}

export function fmtKstShort(isoOrMs) {
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms)) return String(isoOrMs || '—');
  const k = new Date(ms + 9 * 3600000);
  const p = n => String(n).padStart(2, '0');
  return `${k.getUTCFullYear()}-${p(k.getUTCMonth() + 1)}-${p(k.getUTCDate())} ${p(k.getUTCHours())}:${p(k.getUTCMinutes())}`;
}

// Two waves of three with an 8 s deadline, then one slower wave for gaps.
const HISTORY_BATCH_SIZE = 6;
const stationOrder = scope => scope === 'all11' ? ALL11_STN_ORDER : BRANCH_STN_ORDER;
const hasTemperature = (station, index) => Number.isFinite(station?.tr?.[index]) || Number.isFinite(station?.ta?.[index]);

export function buildHistoryTimeline(endMs, hours, stepMin, nowMs = Date.now()) {
  const stepMs = stepMin * 60000;
  const end = Math.floor(Math.min(endMs, nowMs - 2 * 60000) / stepMs) * stepMs;
  const count = Math.floor(hours * 60 / stepMin) + 1;
  return Array.from({ length: count }, (_, i) => end - (count - 1 - i) * stepMs);
}

export function historyCoverage(merged, scope) {
  const ids = stationOrder(scope);
  const missing = [];
  let partial = 0;
  for (let i = 0; i < merged.times.length; i++) {
    const count = ids.filter(id => hasTemperature(merged.stations[id], i)).length;
    if (!count) missing.push(Date.parse(merged.times[i]));
    else if (ids.some(id => !Number.isFinite(merged.stations[id]?.tr[i]))) partial++;
  }
  return { expected: merged.times.length, received: merged.times.length - missing.length, missing, partial };
}

export async function loadHistoryTimeline(timeline, stepMin, scope, onProgress = () => {}, fetchImpl = fetch) {
  const chunks = [];
  let stopReason = '';
  let consecutiveFailures = 0;
  async function load(slots, size, retry) {
    for (let i = 0; i < slots.length; i += size) {
      const batch = slots.slice(i, i + size);
      onProgress(i, slots.length, retry);
      const params = new URLSearchParams({ line: '14', stepMin, slots: batch.join(',') });
      if (retry) params.set('force', '1');
      try {
        const res = await fetchImpl(apiUrl('/api/road-obs-history?' + params), { signal: AbortSignal.timeout(21000) });
        if (res.status === 429 || res.status === 503) {
          stopReason = res.status === 429 ? '요청 한도 도달' : '조회 서비스 일시 중단';
          return false;
        }
        if (res.ok) {
          const data = await res.json();
          if (data?.throttled) stopReason = '기상청 요청 한도 도달';
          if (data?.ok && data.expectedSlotCount === batch.length && Array.isArray(data.times)) {
            chunks.push(data);
            if (stopReason) return false;
            if (data.timedOutSlots?.length !== batch.length) {
              consecutiveFailures = 0;
              continue;
            }
          }
        }
      } catch { /* Preserve previous batches during network failures. */ }
      if (stopReason || ++consecutiveFailures >= 3) {
        stopReason ||= '연속 응답 지연으로 조회 중단';
        return false;
      }
    }
    return true;
  }

  let proceed = await load(timeline, HISTORY_BATCH_SIZE, false);
  let merged = mergeHistoryChunks(chunks, { timeline, stepMin });
  for (const size of [3, 1]) {
    const { missing, received } = historyCoverage(merged, scope);
    if (!proceed || !missing.length) break;
    // Bound the last pass and avoid a storm of single requests during an outage.
    if (size === 1 && (!received || missing.length > HISTORY_BATCH_SIZE)) break;
    proceed = await load(missing, size, true);
    merged = mergeHistoryChunks(chunks, { timeline, stepMin });
  }
  if (stopReason) merged.stopReason = stopReason;
  return merged;
}

/** Merge the responses on the requested time grid so gaps remain visible. */
export function mergeHistoryChunks(chunks = [], { timeline, stepMin } = {}) {
  const timeIndexMap = new Map();
  const stnMetaMap = new Map();
  for (const ms of timeline ?? []) {
    const kst = fmtKstShort(ms);
    timeIndexMap.set(ms, { iso: kst.replace(' ', 'T') + ':00+09:00', ms,
      tm1: kst.replace(/[- :]/g, ''), byStn: new Map() });
  }

  for (const ch of chunks || []) {
    if (!ch?.ok || !Array.isArray(ch.times)) continue;
    for (let i = 0; i < ch.times.length; i++) {
      const iso = ch.times[i];
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms) || (timeline && !timeIndexMap.has(ms))) continue;
      if (!timeIndexMap.has(ms)) timeIndexMap.set(ms, { iso, ms, tm1: ch.tm1s?.[i] || '', byStn: new Map() });
      const slotRec = timeIndexMap.get(ms);
      for (const [stnId, stnObj] of Object.entries(ch.stations || {})) {
        if (!stnMetaMap.has(stnId)) {
          stnMetaMap.set(stnId, {
            stnId,
            name: stnObj.name || stnId,
            km: stnObj.km ?? null,
            stationType: stnObj.stationType || '',
            elevation: stnObj.elevation ?? null
          });
        }
        if (slotRec.byStn.has(stnId) && !hasTemperature(stnObj, i)) continue;
        slotRec.byStn.set(stnId, {
          tr: stnObj.tr?.[i] ?? null,
          ta: stnObj.ta?.[i] ?? null,
          rh: stnObj.rh?.[i] ?? null,
          sc: stnObj.sc?.[i] ?? null,
          ss: stnObj.ss?.[i] ?? null,
          rn: stnObj.rn?.[i] ?? null,
          sd: stnObj.sd?.[i] ?? null,
          ws: stnObj.ws?.[i] ?? null,
          vis: stnObj.vis?.[i] ?? null,
          presalt: stnObj.presalt?.[i] ?? null
        });
      }
    }
  }

  const sortedSlots = [...timeIndexMap.values()].sort((a, b) => a.ms - b.ms);
  const times = sortedSlots.map(s => s.iso);
  const tm1s = sortedSlots.map(s => s.tm1);
  const stations = {};

  for (const [stnId, meta] of stnMetaMap.entries()) {
    const series = { ...meta, tr: [], ta: [], rh: [], sc: [], ss: [], rn: [], sd: [], ws: [], vis: [], presalt: [] };
    for (const sl of sortedSlots) {
      const v = sl.byStn.get(stnId);
      series.tr.push(v?.tr ?? null);
      series.ta.push(v?.ta ?? null);
      series.rh.push(v?.rh ?? null);
      series.sc.push(v?.sc ?? null);
      series.ss.push(v?.ss ?? null);
      series.rn.push(v?.rn ?? null);
      series.sd.push(v?.sd ?? null);
      series.ws.push(v?.ws ?? null);
      series.vis.push(v?.vis ?? null);
      series.presalt.push(v?.presalt ?? null);
    }
    stations[stnId] = series;
  }

  return { ok: true, times, tm1s, stations, slotCount: times.length, stepMin };
}

function findNearestSlotIdx(times = [], targetMs, maxTolMs = 45 * 60000) {
  let bestIdx = -1;
  let bestDiff = Infinity;
  for (let i = 0; i < times.length; i++) {
    const diff = Math.abs(Date.parse(times[i]) - targetMs);
    if (diff < bestDiff && diff <= maxTolMs) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/**
 * 제설 투입(예비살포·본살포) 전 2시간(T-2h) -> 살포 시점(T=0) -> 후 2시간(T+2h) 기상·노면 상태 자동 매칭 분석
 */
export function analyzeSprayEventWindow({ merged, event } = {}) {
  const sprayMs = parseKstInputToMs(event?.timeIso);
  if (!merged?.times?.length || !Number.isFinite(sprayMs)) {
    return { matched: false, event };
  }

  const tolerance = merged.stepMin ? merged.stepMin * 30000 : 65 * 60000;
  const idx0 = findNearestSlotIdx(merged.times, sprayMs, tolerance);
  if (idx0 < 0) return { matched: false, event };

  const idxBefore = findNearestSlotIdx(merged.times, sprayMs - 2 * 3600000, merged.stepMin ? tolerance : 75 * 60000);
  const idxAfter = findNearestSlotIdx(merged.times, sprayMs + 2 * 3600000, merged.stepMin ? tolerance : 75 * 60000);

  // 기준 관측소 결정 ('all'이면 T=0 시점 고령지사 7개소 중 최저 노면온도 관측소 선택)
  let targetStnId = event.stnId && event.stnId !== 'all' ? String(event.stnId) : '';
  if (!targetStnId) {
    let minTr = Infinity;
    for (const id of BRANCH_STN_ORDER) {
      const s = merged.stations[id];
      const v = s?.tr?.[idx0];
      if (Number.isFinite(v) && v < minTr) {
        minTr = v;
        targetStnId = id;
      }
    }
    if (!targetStnId) targetStnId = BRANCH_STN_ORDER.find(id => hasTemperature(merged.stations[id], idx0)) || '';
  }

  const stn = merged.stations[targetStnId];
  if (!hasTemperature(stn, idx0)) return { matched: false, event };

  const readAt = idx => (idx >= 0 && hasTemperature(stn, idx) ? {
    time: merged.times[idx],
    ta: stn.ta[idx],
    tr: stn.tr[idx],
    rh: stn.rh[idx],
    ss: stn.ss[idx] || '노면상태 미수신',
    presalt: stn.presalt[idx] || '판정 불가'
  } : null);

  const before2h = readAt(idxBefore);
  const atSpray = readAt(idx0);
  const after2h = readAt(idxAfter);

  let minTrAfter2h = atSpray?.tr ?? null;
  for (let i = idx0; i < merged.times.length; i++) {
    const tMs = Date.parse(merged.times[i]);
    if (tMs - sprayMs > 2.5 * 3600000) break;
    const v = stn.tr[i];
    if (Number.isFinite(v) && (minTrAfter2h === null || v < minTrAfter2h)) minTrAfter2h = v;
  }

  const coolingDelta2h = (before2h?.tr != null && atSpray?.tr != null)
    ? Number((atSpray.tr - before2h.tr).toFixed(1))
    : null;

  const cleanStn = String(stn.name || targetStnId).replace(/\(도\)$/, '');
  const coolingTxt = coolingDelta2h !== null
    ? `2시간 전 대비 노면 ${coolingDelta2h > 0 ? '+' : ''}${coolingDelta2h.toFixed(1)}°C 변화`
    : '사전 추이 확인';
  const rationaleSummary =
    `[${event.kind} · ${fmtKstShort(sprayMs)} · ${cleanStn} 기준] ` +
    `투입 시점 대기 ${atSpray.ta ?? '—'}°C / 노면 ${atSpray.tr ?? '—'}°C (${atSpray.ss}, ${atSpray.presalt}) · ` +
    `${coolingTxt} → 투입 후 2h 최저 노면 ${minTrAfter2h ?? '—'}°C (${after2h?.ss || '확인중'})`;

  return {
    matched: true,
    event,
    stationId: targetStnId,
    stationName: cleanStn,
    before2h,
    atSpray,
    after2h,
    minTrAfter2h,
    coolingDelta2h,
    rationaleSummary
  };
}

/**
 * 엑셀/한셀에서 한글 깨짐 없이 바로 열리는 UTF-8 BOM CSV 문자열 생성 순수 함수
 */
export function buildHistoryCsvContent({ merged, scope = 'branch', sprayEvents = [], context = null } = {}) {
  const targetIds = stationOrder(scope);

  // 각 살포 이벤트를 가장 가까운 슬롯 인덱스에 매핑
  const sprayBySlot = new Map();
  for (const ev of sprayEvents || []) {
    const ms = parseKstInputToMs(ev.timeIso);
    if (!Number.isFinite(ms) || !merged?.times?.length) continue;
    const idx = findNearestSlotIdx(merged.times, ms, 35 * 60000);
    if (idx >= 0) {
      if (!sprayBySlot.has(idx)) sprayBySlot.set(idx, []);
      sprayBySlot.get(idx).push(ev);
    }
  }

  const csvCell = v => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };

  const header = [
    '관측일시(KST)',
    'KMA시각코드',
    '이정(km)',
    '관측소ID',
    '관측소명',
    '구분',
    '고도(m)',
    '대기온도(℃)',
    '노면온도_TR1(℃)',
    '상대습도(%)',
    '노면상태',
    '일강수량(mm)',
    '적설(cm)',
    '풍속(m/s)',
    '가시거리(m)',
    '예비살포조건판정',
    '근무매칭(예비/본살포)',
    '근무메모',
    '관측자료상태'
  ];
  const lines = [[...header, ...(context ? contextHeader : [])].join(',')];

  const slotLen = merged?.times?.length || 0;
  for (let i = 0; i < slotLen; i++) {
    const kstStr = fmtKstShort(merged.times[i]);
    const tm1 = merged.tm1s?.[i] || '';
    const slotSprays = sprayBySlot.get(i) || [];

    for (const stnId of targetIds) {
      const s = merged.stations[stnId];
      if (!s) continue;
      const matchedEvs = slotSprays.filter(ev => !ev.stnId || ev.stnId === 'all' || String(ev.stnId) === stnId);
      const sprayLabel = matchedEvs.map(e => e.kind).join(' / ');
      const sprayMemo = matchedEvs.map(e => e.memo).filter(Boolean).join(' | ');

      lines.push([
        kstStr,
        tm1,
        s.km ?? '',
        stnId,
        s.name || stnId,
        s.stationType || '',
        s.elevation ?? '',
        s.ta[i] ?? '',
        s.tr[i] ?? '',
        s.rh[i] ?? '',
        s.ss[i] ?? '',
        s.rn[i] ?? '',
        s.sd[i] ?? '',
        s.ws[i] ?? '',
        s.vis[i] ?? '',
        s.presalt[i] ?? '',
        sprayLabel,
        sprayMemo,
        Number.isFinite(s.tr[i]) ? '수신' : hasTemperature(s, i) ? '노면 결측' : '미수신',
        ...(context ? ['관측', ...Array(contextHeader.length - 1).fill('')] : [])
      ].map(csvCell).join(','));
    }
  }

  for (const row of context || []) {
    const cells = contextHeader.map((_, i) => {
      const value = String(row[i] ?? '');
      return csvCell(/^\s*[=+@-]/.test(value) ? "'" + value : value);
    });
    lines.push([...Array(header.length).fill(''), ...cells].join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}

/* ───────────────────── 브라우저 UI 바인딩 (수동 작동 전용) ───────────────────── */
if (typeof document !== 'undefined') {
  const $ = id => document.getElementById(id);

  const state = {
    merged: null,
    selectedStnId: 'coldest',
    sprays: loadSprays()
  };

  function loadSprays() {
    try {
      const parsed = JSON.parse(localStorage.getItem(SPRAY_STORAGE_KEY) || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveSprays() {
    try {
      localStorage.setItem(SPRAY_STORAGE_KEY, JSON.stringify(state.sprays));
    } catch {}
  }

  function resetTimeInputsToNow() {
    const rounded = Math.floor((Date.now() - 3 * 60000) / (30 * 60000)) * (30 * 60000);
    if ($('histEndInput')) $('histEndInput').value = toKstInputValue(rounded);
    if ($('sprayTimeInput') && !$('sprayTimeInput').value) {
      $('sprayTimeInput').value = toKstInputValue(rounded - 2 * 3600000);
    }
  }

  async function fetchManualHistory() {
    const endMs = parseKstInputToMs($('histEndInput').value) || Date.now();
    const totalHours = Number($('histHoursSelect').value) || 72;
    const stepMin = Number($('histStepSelect').value) || 30;
    const timeline = buildHistoryTimeline(endMs, totalHours, stepMin);
    const scope = $('histScopeSelect');

    $('contextStatus').textContent = '';
    const btn = $('btnFetch72h');
    const csvBtn = $('btnDownloadCsv');
    const progBox = $('histProgressBox');
    const progLbl = $('histProgressLabel');
    const progPct = $('histProgressPct');
    const progFill = $('histProgressFill');

    btn.disabled = true;
    csvBtn.disabled = true;
    scope.disabled = true;
    progBox.hidden = false;

    try {
      state.merged = await loadHistoryTimeline(timeline, stepMin, scope.value, (done, count, retry) => {
        const pct = retry ? 100 : Math.round(done / count * 100);
        progLbl.textContent = retry ? `누락된 ${count}개 시각 다시 조회 중…` : `기상청 도로기상관측 수신 중… (${done}/${count}개 시각 요청)`;
        progPct.textContent = pct + '%';
        progFill.style.width = pct + '%';
      });
      progPct.textContent = '100%';
      progFill.style.width = '100%';
      renderAll();
    } finally {
      btn.disabled = false;
      scope.disabled = false;
    }
  }

  function renderStationTabs() {
    const box = $('histStnTabs');
    if (!box || !state.merged?.slotCount) {
      if (box) box.innerHTML = '';
      return;
    }
    const scope = $('histScopeSelect').value;
    const ids = (scope === 'all11' ? ALL11_STN_ORDER : BRANCH_STN_ORDER).filter(id => state.merged.stations[id]);
    const items = [
      { id: 'coldest', label: scope === 'all11' ? '❄ 전체 최저 노면온도' : '❄ 관할 최저 노면온도' },
      ...ids.map(id => {
        const s = state.merged.stations[id];
        return { id, label: `${String(s.name).replace(/\(도\)$/, '')} (${s.km ?? ''}k)${s.tr.some(Number.isFinite) ? '' : ' · 노면 결측'}` };
      })
    ];
    box.innerHTML = items.map(it =>
      `<button type="button" class="ops-stn-tab" data-stn="${esc(it.id)}" aria-pressed="${state.selectedStnId === it.id}">${esc(it.label)}</button>`
    ).join('');
    box.querySelectorAll('.ops-stn-tab').forEach(b => {
      b.addEventListener('click', () => {
        state.selectedStnId = b.dataset.stn;
        renderStationTabs();
        renderChart();
      });
    });
  }

  function renderChart() {
    const stage = $('histChartStage');
    const badge = $('histSummaryBadge');
    const m = state.merged;
    if (!m?.slotCount) return;

    const times = m.times;
    const trSeries = [];
    const taSeries = [];
    const wetFlags = [];
    const isMoistSfs = sc => [2, 3, 4, 5, 6, 7, 11, 12, 13, 14, 15].includes(Number(sc));

    for (let i = 0; i < times.length; i++) {
      if (state.selectedStnId === 'coldest') {
        let minTr = null;
        let pairTa = null;
        let anyWet = false;
        for (const id of stationOrder($('histScopeSelect').value)) {
          const s = m.stations[id];
          if (!s) continue;
          if (isMoistSfs(s.sc[i])) anyWet = true;
          if (Number.isFinite(s.tr[i]) && (minTr === null || s.tr[i] < minTr)) {
            minTr = s.tr[i];
            pairTa = s.ta[i];
          }
        }
        trSeries.push(minTr);
        taSeries.push(pairTa);
        wetFlags.push(anyWet);
      } else {
        const s = m.stations[state.selectedStnId];
        trSeries.push(s?.tr?.[i] ?? null);
        taSeries.push(s?.ta?.[i] ?? null);
        wetFlags.push(isMoistSfs(s?.sc?.[i]));
      }
    }

    const allVals = [...trSeries, ...taSeries, 0, 2].filter(v => Number.isFinite(v));
    const minV = Math.floor(Math.min(...allVals) - 2);
    const maxV = Math.ceil(Math.max(...allVals) + 2);
    const W = 1280, H = 310, padL = 52, padR = 24, padT = 26, padB = 42;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const xOf = idx => padL + (times.length <= 1 ? plotW / 2 : (idx / (times.length - 1)) * plotW);
    const yOf = val => padT + ((maxV - val) / Math.max(1, maxV - minV)) * plotH;

    const buildPath = arr => {
      const segs = [];
      let open = false;
      for (let i = 0; i < arr.length; i++) {
        if (!Number.isFinite(arr[i])) { open = false; continue; }
        segs.push(`${open ? 'L' : 'M'}${xOf(i).toFixed(1)} ${yOf(arr[i]).toFixed(1)}`);
        open = true;
      }
      return segs.join('');
    };

    const validTr = trSeries.filter(v => Number.isFinite(v));
    const lowestTr = validTr.length ? Math.min(...validTr).toFixed(1) + '°C' : '자료 없음';
    const missing = times.filter((_, i) => !Number.isFinite(trSeries[i])).map(t => Date.parse(t));
    const received = validTr.length, expected = times.length;
    badge.textContent = `${received}/${expected}개 시각 · 최저 노면 ${lowestTr}`;

    const out = [];
    out.push(`<svg viewBox="0 0 ${W} ${H}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="72시간 노면온도 및 대기온도 시계열 차트">`);
    out.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="#071322"/>`);

    // Highlight absent samples on the same grid as the observed temperatures.
    const bw = plotW / Math.max(1, times.length - 1);
    const missingTimes = new Set(missing);
    for (let i = 0; i < times.length; i++) {
      const absent = missingTimes.has(Date.parse(times[i]));
      if (!wetFlags[i] && !absent) continue;
      const left = Math.max(padL, xOf(i) - bw / 2);
      const right = Math.min(W - padR, xOf(i) + bw / 2);
      const fill = absent ? '#fbbf24' : '#38bdf8';
      out.push(`<rect x="${left.toFixed(1)}" y="${padT}" width="${(right - left).toFixed(1)}" height="${plotH}" fill="${fill}" fill-opacity="0.11"/>`);
    }

    // Y축 눈금 + 2°C 예비살포선 + 0°C 결빙선
    const stepY = (maxV - minV) > 22 ? 5 : 2;
    for (let v = Math.ceil(minV / stepY) * stepY; v <= maxV; v += stepY) {
      const y = yOf(v).toFixed(1);
      out.push(`<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#17304d" stroke-width="1"/>`);
      out.push(`<text x="${padL - 8}" y="${(Number(y) + 4).toFixed(1)}" text-anchor="end" fill="#7da0c4" font-size="11.5" font-weight="700">${v}°</text>`);
    }
    if (minV <= 2 && maxV >= 2) {
      const y2 = yOf(2).toFixed(1);
      out.push(`<line x1="${padL}" y1="${y2}" x2="${W - padR}" y2="${y2}" stroke="#fb923c" stroke-width="1.2" stroke-dasharray="5 4"/>`);
      out.push(`<text x="${W - padR - 4}" y="${(Number(y2) - 4).toFixed(1)}" text-anchor="end" fill="#fdba74" font-size="11" font-weight="800">예비살포 기준 2°C</text>`);
    }
    if (minV <= 0 && maxV >= 0) {
      const y0 = yOf(0).toFixed(1);
      out.push(`<line x1="${padL}" y1="${y0}" x2="${W - padR}" y2="${y0}" stroke="#f43f5e" stroke-width="1.5" stroke-dasharray="4 3"/>`);
      out.push(`<text x="${W - padR - 4}" y="${(Number(y0) - 4).toFixed(1)}" text-anchor="end" fill="#fda4af" font-size="11" font-weight="800">결빙선 0°C</text>`);
    }

    // X축 시간 라벨
    const labelEvery = Math.max(1, Math.floor(times.length / 8));
    for (let i = 0; i < times.length; i += labelEvery) {
      const x = xOf(i).toFixed(1);
      const lbl = fmtKstShort(times[i]).slice(5);
      out.push(`<line x1="${x}" y1="${padT}" x2="${x}" y2="${padT + plotH}" stroke="#12263e" stroke-width="1"/>`);
      out.push(`<text x="${x}" y="${H - 14}" text-anchor="middle" fill="#8fb2d4" font-size="11.5" font-weight="700">${esc(lbl)}</text>`);
    }

    // 대기온도(점선) & 노면온도(실선)
    out.push(`<path d="${buildPath(taSeries)}" fill="none" stroke="#94a3b8" stroke-width="1.8" stroke-dasharray="4 3"/>`);
    out.push(`<path d="${buildPath(trSeries)}" fill="none" stroke="#38dbf8" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>`);

    // 등록된 예비살포·본살포 수직 마커 표시
    const startMs = Date.parse(times[0]);
    const endMs = Date.parse(times[times.length - 1]);
    for (const ev of state.sprays) {
      const ms = parseKstInputToMs(ev.timeIso);
      if (!Number.isFinite(ms) || ms < startMs - 1800000 || ms > endMs + 1800000) continue;
      const ratio = Math.max(0, Math.min(1, (ms - startMs) / Math.max(1, endMs - startMs)));
      const sx = (padL + ratio * plotW).toFixed(1);
      const col = ev.kind === '본살포' ? '#f43f5e' : ev.kind === '예비살포' ? '#fb923c' : '#34d399';
      out.push(`<line x1="${sx}" y1="${padT}" x2="${sx}" y2="${padT + plotH}" stroke="${col}" stroke-width="2"/>`);
      out.push(`<rect x="${(Number(sx) - 52).toFixed(1)}" y="${padT + 2}" width="104" height="20" rx="5" fill="${col}"/>`);
      out.push(`<text x="${sx}" y="${padT + 16}" text-anchor="middle" fill="#ffffff" font-size="11" font-weight="850">${esc(ev.kind)} ${esc(fmtKstShort(ms).slice(11))}</text>`);
    }

    // 범례
    out.push(`<text x="${padL}" y="16" fill="#38dbf8" font-size="12" font-weight="800">━ 노면온도(TR1)</text>`);
    out.push(`<text x="${padL + 125}" y="16" fill="#cbd5e1" font-size="12" font-weight="750">┄ 대기온도(TA)</text>`);
    out.push(`<text x="${padL + 245}" y="16" fill="#7dd3fc" font-size="12" font-weight="750">▮ 하늘색 배경: 노면 습윤·젖음 구간</text>`);

    if (missing.length) out.push(`<text x="${padL + 500}" y="16" fill="#fbbf24" font-size="12" font-weight="750">▮ 노란색 배경: 자료 미수신</text>`);
    out.push('</svg>');
    stage.innerHTML = out.join('');
  }

  function renderSprayAnalysis() {
    const grid = $('sprayAnalysisGrid');
    const copyBtn = $('btnCopyReport');
    if (!grid) return;
    if (!state.sprays.length) {
      grid.innerHTML = '<div style="color:#7da0c4;font-size:13px;">등록된 예비살포·본살포 시각이 없습니다. 근무표의 출동·살포 시각을 추가하면 살포 전 2h → 살포 시점 → 살포 후 2h 기상 변화가 자동 매칭됩니다.</div>';
      if (copyBtn) copyBtn.disabled = true;
      return;
    }

    const analyses = state.sprays.map(ev => analyzeSprayEventWindow({ merged: state.merged, event: ev }));
    if (copyBtn) copyBtn.disabled = !analyses.some(a => a.matched);

    grid.innerHTML = analyses.map(a => {
      const ev = a.event;
      const cls = ev.kind === '본살포' ? 'is-main' : ev.kind === '예비살포' ? 'is-pre' : 'is-patrol';
      if (!a.matched) {
        return `
          <div class="ops-spray-card ${cls}">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <strong>${esc(ev.kind)} · ${esc(fmtKstShort(parseKstInputToMs(ev.timeIso)))}</strong>
              <button type="button" class="ops-btn" data-del-spray="${esc(ev.id)}" style="padding:3px 8px;font-size:11.5px;">삭제</button>
            </div>
            <small style="color:#94a3b8;">${state.merged ? '해당 시각의 기준 관측소 자료가 없습니다. 관측 이력과 조회 범위를 확인해 주세요.' : '상단 [기상정보 수동 조회하기]를 실행하면 전·후 기상 상황이 자동 분석됩니다.'}</small>
          </div>
        `;
      }
      const b = a.before2h;
      const c = a.atSpray;
      const af = a.after2h;
      return `
        <div class="ops-spray-card ${cls}">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
            <strong>${esc(ev.kind)} · ${esc(fmtKstShort(c.time))} (${esc(a.stationName)} 기준)</strong>
            <button type="button" class="ops-btn" data-del-spray="${esc(ev.id)}" style="padding:3px 8px;font-size:11.5px;">삭제</button>
          </div>
          <div class="ops-kv-list" style="font-size:12.5px;">
            <div class="ops-kv"><span>투입 2h 전</span><b>${b ? `대기 ${b.ta ?? '—'}°C · 노면 ${b.tr ?? '—'}°C (${b.ss})` : '자료 없음'}</b></div>
            <div class="ops-kv"><span>투입 시점 (T=0)</span><b style="color:#fde047;">대기 ${c.ta ?? '—'}°C · 노면 ${c.tr ?? '—'}°C · ${esc(c.ss)} (${esc(c.presalt)})</b></div>
            <div class="ops-kv"><span>투입 2h 후 / 최저</span><b>${af ? `대기 ${af.ta ?? '—'}°C · 노면 ${af.tr ?? '—'}°C (${af.ss})` : '확인중'} · 최저 ${a.minTrAfter2h ?? '—'}°C</b></div>
            ${ev.memo ? `<div class="ops-kv"><span>근무 메모</span><b>${esc(ev.memo)}</b></div>` : ''}
          </div>
        </div>
      `;
    }).join('');

    grid.querySelectorAll('[data-del-spray]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.sprays = state.sprays.filter(s => s.id !== btn.dataset.delSpray);
        saveSprays();
        renderAll();
      });
    });
  }

  function renderTable() {
    const wrap = $('histTableWrap');
    const m = state.merged;
    if (!wrap || !m?.slotCount) return;

    const scope = $('histScopeSelect').value;
    const onlyPresalt = Boolean($('chkOnlyPresalt')?.checked);
    const order = (scope === 'all11' ? ALL11_STN_ORDER : BRANCH_STN_ORDER).filter(id => m.stations[id]);

    const sprayBySlot = new Map();
    for (const ev of state.sprays) {
      const idx = findNearestSlotIdx(m.times, parseKstInputToMs(ev.timeIso), 35 * 60000);
      if (idx >= 0) {
        if (!sprayBySlot.has(idx)) sprayBySlot.set(idx, []);
        sprayBySlot.get(idx).push(ev);
      }
    }

    const rows = [];
    for (let i = m.times.length - 1; i >= 0; i--) {
      const tTxt = fmtKstShort(m.times[i]);
      const slotSprays = sprayBySlot.get(i) || [];
      for (const stnId of order) {
        const s = m.stations[stnId];
        const matchedEvs = slotSprays.filter(ev => !ev.stnId || ev.stnId === 'all' || String(ev.stnId) === stnId);
        const available = hasTemperature(s, i);
        const presaltLbl = !available ? '자료 미수신' : !Number.isFinite(s.tr[i]) ? '노면 결측' : s.presalt[i] || '판정 불가';
        const isPresalt = available && Boolean(s.presalt[i] && s.presalt[i] !== '정상');
        const isMatched = matchedEvs.length > 0;
        if (onlyPresalt && !isPresalt && !isMatched && !(Number.isFinite(s.tr[i]) && s.tr[i] <= 0)) continue;

        const rowCls = isMatched ? 'is-spray-matched' : isPresalt ? 'is-presalt-row' : '';
        const sprayTxt = matchedEvs.map(e => `${e.kind}${e.memo ? `(${e.memo})` : ''}`).join(', ');
        rows.push(`
          <tr class="${rowCls}">
            <td>${esc(tTxt)}</td>
            <td>${esc(String(s.name).replace(/\(도\)$/, ''))} <small style="color:#7da0c4;">${s.km ?? ''}k</small></td>
            <td>${s.ta[i] != null ? `${s.ta[i].toFixed(1)}°C` : '—'}</td>
            <td><b>${s.tr[i] != null ? `${s.tr[i].toFixed(1)}°C` : '—'}</b></td>
            <td>${s.rh[i] != null ? `${s.rh[i]}%` : '—'}</td>
            <td>${esc(s.ss[i] || '—')}</td>
            <td>${s.rn[i] != null ? `${s.rn[i]}mm` : '—'}</td>
            <td>${esc(presaltLbl)}</td>
            <td>${esc(sprayTxt || '—')}</td>
          </tr>
        `);
      }
    }

    if (!rows.length) {
      wrap.innerHTML = '<div class="ops-empty">조건에 해당하는 행이 없습니다.</div>';
      return;
    }

    wrap.innerHTML = `
      <table class="ops-table">
        <thead>
          <tr>
            <th>관측일시(KST)</th>
            <th>관측소(이정)</th>
            <th>대기온도</th>
            <th>노면온도(TR1)</th>
            <th>습도</th>
            <th>노면상태</th>
            <th>일강수</th>
            <th>판정</th>
            <th>근무표 매칭</th>
          </tr>
        </thead>
        <tbody>${rows.join('')}</tbody>
      </table>
    `;
  }

  function renderAll() {
    renderSprayAnalysis();
    if (!state.merged) return;
    const scope = $('histScopeSelect').value;
    const { received, expected, missing, partial } = historyCoverage(state.merged, scope);
    const summary = !received ? '수신된 관측자료 없음' : missing.length || partial ? '부분 수신' : '수신 완료';
    const absent = stationOrder(scope).filter(id => !state.merged.stations[id]?.tr.some(Number.isFinite))
      .map(id => (state.merged.stations[id]?.name || id).replace(/\(도\)$/, ''));
    const counts = [state.merged.stopReason, received && absent.length ? '노면온도 전 기간 결측 · ' + absent.join(', ') : '', missing.length ? '시각 누락 ' + missing.length + '개' : '',
      partial ? '일부 관측소 미수신 ' + partial + '개 시각' : ''].filter(Boolean);
    $('histProgressLabel').textContent = summary + ' · ' + received + '/' + expected + '개 시각' +
      (counts.length ? ' · ' + counts.join(' · ') : '');
    $('btnDownloadCsv').disabled = !received;
    if (!stationOrder(scope).includes(state.selectedStnId) || !state.merged.stations[state.selectedStnId]) {
      state.selectedStnId = 'coldest';
    }
    renderStationTabs();
    if (!received) {
      $('histSummaryBadge').textContent = '관측자료 없음';
      $('histChartStage').textContent = '조회 범위에서 수신된 관측자료가 없습니다.';
      $('histTableWrap').textContent = '조회 범위에서 수신된 관측자료가 없습니다.';
      return;
    }
    renderChart();
    renderTable();
  }

  resetTimeInputsToNow();
  renderSprayAnalysis();

  $('btnSetNow')?.addEventListener('click', resetTimeInputsToNow);
  $('btnFetch72h')?.addEventListener('click', fetchManualHistory);
  $('histScopeSelect')?.addEventListener('change', () => {
    if (state.merged?.slotCount) renderAll();
  });
  $('chkOnlyPresalt')?.addEventListener('change', () => {
    if (state.merged?.slotCount) renderTable();
  });

  $('btnAddSpray')?.addEventListener('click', () => {
    const timeVal = $('sprayTimeInput').value;
    if (!timeVal) return;
    state.sprays.push({
      id: `sp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      kind: $('sprayKindSelect').value,
      timeIso: timeVal,
      stnId: $('sprayStnSelect').value,
      memo: $('sprayMemoInput').value.trim()
    });
    state.sprays.sort((a, b) => parseKstInputToMs(a.timeIso) - parseKstInputToMs(b.timeIso));
    $('sprayMemoInput').value = '';
    saveSprays();
    renderAll();
  });

  $('btnCopyReport')?.addEventListener('click', async () => {
    const lines = state.sprays
      .map(ev => analyzeSprayEventWindow({ merged: state.merged, event: ev }))
      .filter(a => a.matched)
      .map(a => a.rationaleSummary);
    if (!lines.length) return;
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
      $('btnCopyReport').textContent = '✅ 복사 완료!';
      setTimeout(() => { $('btnCopyReport').textContent = '📋 전·후 분석 요약 복사'; }, 2000);
    } catch {}
  });

  $('btnDownloadCsv')?.addEventListener('click', async () => {
    if (!state.merged?.slotCount) return;
    const options = { merged: state.merged, scope: $('histScopeSelect').value, sprayEvents: [...state.sprays] };
    const status = $('contextStatus');
    status.textContent = '';
    if ($('includeContext').checked) {
      const { times } = options.merged;
      $('btnDownloadCsv').disabled = true;
      $('btnFetch72h').disabled = true;
      status.textContent = '특보·살얼음·예보 이력 조회 중…';
      try {
        options.context = await loadHistoryContext(Date.parse(times[0]), Date.parse(times.at(-1)));
        status.textContent = '추가 기록 ' + options.context.length + '행 · 미수신과 조회 불완전 표기를 확인하세요.';
      } catch {
        status.textContent = '부가 자료 조회 실패 · 관측 CSV만 다운로드합니다.';
      } finally {
        $('btnDownloadCsv').disabled = false;
        $('btnFetch72h').disabled = false;
      }
    }
    const csv = buildHistoryCsvContent(options);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const stamp = fmtKstShort(Date.now()).replace(/[: ]/g, '-');
    a.href = url;
    a.download = `bionda-road-weather-history-${stamp}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  });
}
