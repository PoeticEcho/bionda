const riskRoute = '광주대구선';
export const riskNames = ['안전', '관심', '주의', '위험'];
const maximumOffset = 0.16; // km from the EX-map centreline
const maximumAge = 20 * 60000;

export function supportsZip(data) {
  return data?.spans.some(span => span.route === riskRoute && span.line?.length > 1);
}

export function freshZip(data, now = Date.now()) {
  const time = Date.parse(data?.tmKst);
  return Number.isFinite(time) && time <= now && now - time <= maximumAge && Array.isArray(data?.links);
}

function project(lat, lon, segments) {
  let best = null;
  for (const { span, start, end, length, offset, total, index } of segments) {
    if (lat < Math.min(start[0], end[0]) - 0.002 || lat > Math.max(start[0], end[0]) + 0.002 ||
        lon < Math.min(start[1], end[1]) - 0.002 || lon > Math.max(start[1], end[1]) + 0.002) continue;
    const scale = 111.2 * Math.cos(lat * Math.PI / 180);
    const dy = (end[0] - start[0]) * 111.2;
    const dx = (end[1] - start[1]) * scale;
    const py = (lat - start[0]) * 111.2;
    const px = (lon - start[1]) * scale;
    const fraction = (px * dx + py * dy) / (dx * dx + dy * dy);
    if ((index === 0 && fraction < 0) || (index === span.line.length - 2 && fraction > 1)) continue;
    const t = Math.max(0, Math.min(1, fraction));
    const distance = Math.hypot(px - t * dx, py - t * dy);
    if (distance > maximumOffset || (best && distance >= best.distance)) continue;
    const low = Math.min(span.fromKm, span.toKm);
    const high = Math.max(span.fromKm, span.toKm);
    best = { distance, km: low + (offset + length * t) / total * (high - low), span };
  }
  return best;
}

export function matchZip(branch, links) {
  const segments = [];
  for (const span of branch.spans.filter(item => item.route === riskRoute && item.line?.length > 1)) {
    const legs = [];
    let total = 0;
    for (let index = 0; index < span.line.length - 1; index++) {
      const start = span.line[index];
      const end = span.line[index + 1];
      const length = Math.hypot(end[0] - start[0], (end[1] - start[1]) * Math.cos(start[0] * Math.PI / 180));
      if (length > 0) legs.push({ span, start, end, length, offset: total, index });
      total += length;
    }
    for (const leg of legs) segments.push({ ...leg, total });
  }

  let max = null;
  let valid = 0;
  const warnings = new Map();
  for (const [lat, lon, level] of links) {
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isInteger(level) || level < 0 || level > 3) continue;
    const match = project(lat, lon, segments);
    if (!match) continue;
    valid++;
    max = Math.max(max ?? 0, level);
    if (level < 2) continue;
    const distance = Math.round(match.km * 10) / 10;
    const existing = warnings.get(distance);
    if (!existing || level > existing.level) warnings.set(distance, { lat, lon, level, km: distance, span: match.span });
  }
  return { max, valid, warnings: [...warnings.values()].sort((a, b) => a.km - b.km) };
}
