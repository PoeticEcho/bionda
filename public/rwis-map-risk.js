export const riskNames = ['정상', '관심', '주의', '위험'];
export const riskColors = ['#16171a', '#f4c434', '#ff8000', '#f52646'];
export const unknownRiskColor = '#555960';
const maximumAge = 45 * 60000;

export function freshRisk(snapshot, now = Date.now()) {
  const stamp = Date.parse(snapshot?.tmKst);
  return snapshot?.ok === true && snapshot.levels && typeof snapshot.levels === 'object' &&
    Number.isFinite(stamp) && stamp <= now && now - stamp <= maximumAge;
}

export function acceptRiskSnapshot(next, previous, now = Date.now()) {
  return freshRisk(next, now) && !Array.isArray(next.levels) &&
    Object.values(next.levels).some(level => Number.isInteger(level) && level >= 0 && level <= 3) &&
    (!previous || Date.parse(next.tmKst) >= Date.parse(previous.tmKst));
}

// Only retry a cold start. A rate limit, explicit refusal or an existing
// map uses the normal refresh cycle, never a forced upstream refresh.
export async function loadNationwideRisk(previous, force, onRetry) {
  const attempts = previous || force ? 1 : 2;
  for (let i = 0; i < attempts; i++) {
    try {
      const response = await fetch('./api/rwis/nationwide', {
        cache: i ? 'no-store' : force ? 'no-cache' : 'default',
        signal: AbortSignal.timeout(i ? 10000 : 16000)
      });
      if (response.ok) {
        const next = await response.json();
        if (acceptRiskSnapshot(next, previous)) return next;
      } else if (![502, 503, 504].includes(response.status) || response.headers.has('Retry-After')) {
        return null;
      }
    } catch { /* transient network failure or truncated JSON */ }
    if (i + 1 < attempts) {
      onRetry?.();
      await new Promise(resolve => setTimeout(resolve, 1200));
    }
  }
  return null;
}

export function readSections(network, branchIds, levels) {
  const sections = [];
  for (const branchId of branchIds) {
    for (const [id, road, name, links] of network[branchId]?.sections || []) {
      const paths = [[], [], [], [], []];
      let grade = null;
      let complete = true;
      for (const [link, , lines] of links) {
        const level = levels?.[link];
        const valid = Number.isInteger(level) && level >= 0 && level <= 3;
        if (valid) grade = Math.max(grade ?? 0, level);
        else if (link) complete = false;
        for (const line of lines) paths[valid ? level : 4].push(line);
      }
      sections.push({ branchId, id, road, name, grade, complete, paths });
    }
  }
  return sections;
}

export function riskChanges(previous, observed) {
  const previousGrades = previous?.grades || {};
  const grades = {};
  let current = 0;
  for (const section of observed) {
    const held = previousGrades[section.id] ?? 0;
    if (section.grade !== null) current = Math.max(current, section.grade);
    if (section.grade === null) {
      if (held >= 2) grades[section.id] = held;
    } else {
      grades[section.id] = section.complete ? section.grade : Math.max(held, section.grade);
    }
  }
  const previousPeak = previous?.peak ?? Math.max(previous?.level ?? 0, ...Object.values(previousGrades));
  const active = Object.values(grades).some(grade => grade >= 2);
  // A branch stays in its episode until every previously active segment has a confirmed lower grade.
  const peak = active ? Math.max(previousPeak, current) : 0;
  const alert = current >= 2 && (previousPeak < 2 || (current === 3 && previousPeak < 3)) ? current : null;
  return { grades, peak, alert };
}

export function mergeRiskLocations(sections) {
  const groups = new Map();
  for (const section of sections) {
    const key = section.grade + '/' + section.road;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(section);
  }
  const ranges = [];
  for (const group of groups.values()) {
    const degree = new Map();
    const links = group.map(section => section.name.split('-').map(name => name.trim()));
    for (const ends of links) {
      if (ends.length !== 2) continue;
      for (const end of ends) degree.set(end, (degree.get(end) || 0) + 1);
    }
    const remaining = new Set(links.keys());
    for (const index of remaining) {
      remaining.delete(index);
      const [first, last] = links[index];
      let from = first;
      let to = last;
      const sectionIds = [group[index].id];
      if (links[index].length === 2) {
        for (const side of ['from', 'to']) {
          let end = side === 'from' ? from : to;
          while (degree.get(end) === 2) {
            const next = [...remaining].find(candidate => links[candidate].length === 2 && links[candidate].includes(end));
            if (next === undefined) break;
            const other = links[next].find(name => name !== end);
            if (!other || other === (side === 'from' ? to : from)) break;
            remaining.delete(next);
            sectionIds.push(group[next].id);
            end = other;
          }
          if (side === 'from') from = end;
          else to = end;
        }
      }
      const { road, name } = group[index];
      ranges.push({ label: road + ' ' + (last ? from + '↔' + to : name), count: sectionIds.length, sectionIds });
    }
  }
  return ranges;
}

const stationRoadAliases = {
  무안광주선: '무안광주대구선', 광주대구선: '무안광주대구선',
  서해안선: '서해안', 중부내륙선: '중부내륙',
  통영대전선: '통영대전중부선', 중부선: '통영대전중부선',
  당진영덕선: '서산영덕선', '새만금포항선(완주장수)': '새만금포항선',
};

function stationRoad(name) {
  const normalized = String(name || '').replace(/[\s-]/g, '');
  return stationRoadAliases[normalized] || normalized;
}

function nearPath(station, path) {
  const limitKm = 0.75;
  const lonScale = 111.2 * Math.cos(station.lat * Math.PI / 180);
  for (let i = 1; i < path.length; i++) {
    const [aLat, aLon] = path[i - 1];
    const [bLat, bLon] = path[i];
    if (station.lat < Math.min(aLat, bLat) - 0.007 || station.lat > Math.max(aLat, bLat) + 0.007 ||
        station.lon < Math.min(aLon, bLon) - 0.009 || station.lon > Math.max(aLon, bLon) + 0.009) continue;
    const y = (aLat - station.lat) * 111.2;
    const x = (aLon - station.lon) * lonScale;
    const dy = (bLat - aLat) * 111.2;
    const dx = (bLon - aLon) * lonScale;
    const fraction = dx || dy ? Math.max(0, Math.min(1, -(x * dx + y * dy) / (dx * dx + dy * dy))) : 0;
    if ((x + fraction * dx) ** 2 + (y + fraction * dy) ** 2 <= limitKm ** 2) return true;
  }
  return false;
}

export function scopedObservations(stations, sections, now = Date.now()) {
  const pathsByRoad = new Map();
  for (const section of sections || []) {
    const road = stationRoad(section.road);
    if (!pathsByRoad.has(road)) pathsByRoad.set(road, []);
    pathsByRoad.get(road).push(...section.paths.flat());
  }
  return (stations || []).filter(station => {
    const age = now - Date.parse(station.observedAt);
    if (!(age >= 0 && age <= 10 * 60000)) return false;
    if (!sections) return true;
    return pathsByRoad.get(stationRoad(station.road))?.some(path => nearPath(station, path));
  });
}

export function temperatureSummary(sections, stations, now = Date.now()) {
  const matched = new Set();
  let roadMin = Infinity;
  let airMin = Infinity;
  for (const station of scopedObservations(stations, sections, now)) {
    if (Number.isFinite(station.roadTemp)) roadMin = Math.min(roadMin, station.roadTemp);
    if (Number.isFinite(station.airTemp)) airMin = Math.min(airMin, station.airTemp);
    if (Number.isFinite(station.roadTemp) || Number.isFinite(station.airTemp)) matched.add(station.id);
  }
  return { count: matched.size, roadMin: Number.isFinite(roadMin) ? roadMin : null, airMin: Number.isFinite(airMin) ? airMin : null };
}


export function strongestWarning(warnings) {
  const levels = { 경보: 3, 주의보: 2, 예비특보: 1 };
  const eligible = (warnings || []).filter(warning => levels[warning.level] &&
    (warning.level === '예비특보' || warning.isFutureEffective === false));
  eligible.sort((a, b) => levels[b.level] - levels[a.level] || (a.priorityScore ?? 99) - (b.priorityScore ?? 99));
  const first = eligible[0];
  if (!first) return null;
  const names = [...new Set(eligible.filter(warning => warning.title === first.title)
    .map(warning => warning.regKo).filter(Boolean))];
  return { warning: first, names };
}
