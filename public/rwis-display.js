// Presentation only. These temperatures never feed the alert or risk calculations.
const HOUR = 3600000;
const RELEASE_DELAY = 25 * 60000; // same publication cutoff as baseObservation()
export const GAYA_GRIDS = [
  { name: '가야1터널', grid: '80,87', lat: 35.708827, lon: 128.095382 },
  { name: '가야3터널', grid: '81,87', lat: 35.70028, lon: 128.13881 }
];

function expectedTime(now) {
  return Math.floor((now - RELEASE_DELAY) / HOUR) * HOUR;
}

export function gayaMinimum(readings, now) {
  if (readings?.length !== GAYA_GRIDS.length) return null;
  const time = expectedTime(now);
  if (!readings.every((row, i) => row?.source === '기상청 초단기실황' &&
      row.name === `기상청 격자(${GAYA_GRIDS[i].grid})` && Date.parse(row.time) === time &&
      Number.isFinite(row.temp) && row.temp >= -60 && row.temp <= 60)) return null;
  const selected = readings[0].temp <= readings[1].temp ? 0 : 1;
  const details = readings.map((r, i) =>
    `${GAYA_GRIDS[i].name} (${GAYA_GRIDS[i].grid}) ${r.temp.toFixed(1)}℃`).join(' · ');
  return { temp: readings[selected].temp, time, label: GAYA_GRIDS[selected].name.replace('터널', ''),
    title: `기상청 초단기실황 ${readings[0].time.slice(11, 16)} KST · ${details} · 두 격자 중 최저 기온` };
}

export function watchGayaGrids(apiUrl, update) {
  let timer, pending = false, last = null;
  async function refresh() {
    if (pending || document.hidden) return;
    clearTimeout(timer);
    const now = Date.now();
    if (!gayaMinimum(last, now)) {
      if (last) update(null);
      last = null;
      pending = true;
      try {
        const rows = await Promise.all(GAYA_GRIDS.map(async ({ lat, lon }) => {
          const res = await fetch(apiUrl(`/api/observation?view=precipitation&lat=${lat}&lon=${lon}`),
            { signal: AbortSignal.timeout(12000) });
          return res.ok ? res.json() : null;
        }));
        if (gayaMinimum(rows, Date.now())) last = rows;
      } catch { /* Keep the independently refreshed AWS observation. */ }
      finally { pending = false; }
      update(last);
    }
    const next = expectedTime(Date.now()) + HOUR + RELEASE_DELAY;
    timer = setTimeout(refresh, Math.max(1000, Math.min(next - Date.now(), last ? HOUR : 300000)));
  }
  document.addEventListener('visibilitychange', refresh);
  refresh();
}

// Merge in road order before ordering by severity. A gap or held reading breaks a run.
export function sectionRuns(entries) {
  const runs = [];
  for (const { name, level, held, fallback } of entries) {
    const [start, end] = name.split('–');
    const previous = runs.at(-1);
    if (previous && previous.end === start && previous.level === level &&
        previous.held === held && previous.fallback === fallback) {
      previous.end = end;
    } else runs.push({ start, end, level, held, fallback });
  }
  return runs.sort((a, b) => (b.level ?? -1) - (a.level ?? -1));
}

// Summarize in route order. Do not collapse across a safe, pending or missing span.
export function iceSummaryLines(items, activeItems) {
  const levels = new Map(activeItems.map(item => [item.id, item.toLevel]));
  const entries = items.map(item => ({
    name: (item.label || item.id).replace(/\s*↔\s*/, '–'),
    level: item.referenceLevel ?? item.heldLevel ?? levels.get(item.id) ?? (item.iceLevel == null ? null : 0),
    held: Boolean(item.heldLevel),
    fallback: item.alertSource === 'FRG' || item.referenceLevel != null
  }));
  return sectionRuns(entries).filter(r => r.level >= 2 || r.level == null).map(r => {
    const grade = r.level == null ? '판정불가' : r.level === 3 ? '위험' : '주의';
    return `${r.end ? r.start + '↔' + r.end : r.start} ${grade}${r.held ? ' (직전 확인)' : r.fallback && r.level != null ? ' (자체예측 참고)' : ''}`;
  });
}

export function hudWindow(now) {
  const phase = now % 1800000;
  return { visible: phase < 60000, delay: phase < 60000 ? 60000 - phase : 1800000 - phase };
}

export function mountIceHud(element) {
  let timer;
  function sync() {
    clearTimeout(timer);
    const { visible, delay } = hudWindow(Date.now());
    element.classList.toggle('is-visible', visible && !document.hidden);
    timer = setTimeout(sync, delay);
  }
  document.addEventListener('visibilitychange', sync);
  window.addEventListener('pageshow', sync);
  sync();
}

// Group only after sectionRuns has separated disjoint, held and reference spans.
export function mapSummaryGroups(runs, entries) {
  const weather = new Map();
  for (const { level, title, region, pending, held } of entries) {
    if (pending || held || !['경보', '주의보'].includes(level)) continue;
    const label = title.replace(/\s+/g, '');
    if (!weather.has(label)) {
      const severe = level === '경보';
      weather.set(label, { label, level: severe ? 3 : 2, names: [],
        icon: label.includes('대설') ? (severe ? '❄️' : '🌨️') : '⚠️' });
    }
    const names = weather.get(label).names;
    if (!names.includes(region.name)) names.push(region.name);
  }
  const roads = new Map();
  for (const { start, end, level, held, fallback } of runs) {
    if (!roads.has(level)) roads.set(level, { level, names: [] });
    const note = held ? '직전 ' : fallback ? '참고 ' : '';
    roads.get(level).names.push(`${note}${start}↔${end}`);
  }
  return {
    warnings: [...weather.values()].sort((a, b) => b.level - a.level),
    roads: [...roads.values()]
  };
}
