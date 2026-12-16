import { SHORT_TERM_12_REGIONS, analyze, forecastWindowStart, isoKst, kmaToWmoCode } from './bionda-core.js';

// Share one comparison batch across matching KMA grids, including current-format point forecasts.
const gridKey = grid => grid && grid.nx + ',' + grid.ny;
const comparisonGrids = new Set(SHORT_TERM_12_REGIONS.map(r => gridKey(r.grid)));

function alignPoint(point, row, startTime) {
  const start = Date.parse(startTime);
  const hours = [];
  for (const h of row?.hours || point.hours) {
    const offset = 1 + (Date.parse(h.time) - start) / 3600000;
    if (!Number.isInteger(offset) || offset < 1 || offset > 12) continue;
    if (row) {
      const chance = h.pop ?? null;
      hours.push({
        time: h.time, offset, type: h.type, wet: h.wet, pty: h.pty, lightning: h.lightning,
        chance, risk: !h.wet && chance != null && chance >= 50, amount: h.amount,
        rainMm: h.rainMm, snowCm: h.snowCm, temp: h.temp, humidity: h.humidity,
        wind: h.wind, vec: h.vec, windDir: h.windDir, sky: h.sky, skyLabel: h.skyLabel,
        weatherCode: kmaToWmoCode(h.sky, h.pty, h.lightning), snow: h.snow, source: h.source,
      });
    } else {
      hours.push({ ...h, offset });
    }
  }
  return { ...point, windowStart: startTime, hours, sources: { ...point.sources, ...row?.sources },
    analysis: analyze(hours, point.analysis?.now) };
}

export async function alignBoundForecast(response, isBundle, fetchComparison) {
  if (!response.ok) return response;
  const body = await response.clone().json();
  const points = isBundle ? Object.values(body.items || {}).map(item => item.forecast) : [body];
  const candidates = points.filter(p => p?.ok && Array.isArray(p.hours) && (!p.windowStart || comparisonGrids.has(gridKey(p.grid))));
  if (!candidates.length) return response;

  let batch;
  if (candidates.some(p => comparisonGrids.has(gridKey(p.grid)))) {
    try {
      const res = await fetchComparison();
      if (res?.ok) batch = await res.json();
    } catch { /* Keep genuine point forecasts if the comparison service is offline. */ }
  }
  const rows = new Map();
  let firstTime;
  for (const r of batch?.regions || []) {
    if (!r.hours?.length) continue;
    rows.set(gridKey(r.grid), r);
    if (!firstTime || r.hours[0].time < firstTime) firstTime = r.hours[0].time;
  }

  const aligned = new Map();
  for (const p of candidates) {
    // Avoid replacing live data with a batch left over from another forecast window.
    const pointStart = forecastWindowStart(Date.parse(p.updatedAt));
    const batchStart = forecastWindowStart(Date.parse(batch?.updatedAt));
    const candidate = rows.get(gridKey(p.grid));
    const regresses = ['short', 'ultra'].some(key => {
      const before = Date.parse(p.sources?.[key]);
      const next = Date.parse(candidate?.sources?.[key] || batch?.sources?.[key + 'Base']);
      return Number.isFinite(before) && !(next >= before);
    });
    const row = pointStart.getTime() === batchStart.getTime() && !regresses &&
      !batch?.sources?.mixedGeneration && candidate?.hours?.length >= Math.min(p.hours.length, 12) ? candidate : null;
    if (!row && p.windowStart) continue;
    const start = row ? (row.windowStart || firstTime) : isoKst(pointStart);
    const next = alignPoint(p, row, start);
    if (row) {
      if (next.hours.length < Math.min(p.hours.length, 12)) continue;
      next.snapshotId = batch.snapshotId;
      next.sources.servedFromLastGood = Boolean(batch.sources?.servedFromLastGood);
      next.sources.lastGoodAt = batch.updatedAt;
      next.sources.vsrt10mBase = batch.sources?.vsrt10mBase;
    }
    aligned.set(p, next);
  }
  if (!aligned.size) return response;
  if (isBundle) {
    for (const item of Object.values(body.items)) {
      if (aligned.has(item.forecast)) item.forecast = aligned.get(item.forecast);
    }
  }
  const headers = new Headers(response.headers);
  for (const key of ['content-length', 'content-encoding', 'etag']) headers.delete(key);
  headers.set('Cache-Control', 'no-store');
  return Response.json(isBundle ? body : aligned.get(body), { headers });
}
