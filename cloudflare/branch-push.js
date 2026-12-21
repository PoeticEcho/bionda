import { ZONE_INTEGRATION_MAP } from '../public/rwis-scope.js';
import { PUSH_SECTIONS, roadPushObservation } from './road-push-policy.js';

const branchClock = time => new Date(time + 9 * 3600000).toISOString().slice(11, 16);
const branchGrade = ['안전', '관심', '주의', '위험'];
const branchCategories = { ice: '도로살얼음', warning: '기상특보', briefing: '매일 18시 브리핑' };

export function branchSnapshot(zones, now, sections = [...PUSH_SECTIONS.keys()]) {
  const rows = [];
  const missing = [];
  for (const section of sections) {
    const zone = zones[section];
    const obs = roadPushObservation(zone, section, now);
    if (!obs?.complete || obs.expiresAt <= now) missing.push({ section, last: zone?.slot ?? null });
    if (obs && obs.expiresAt > now) rows.push(obs);
  }
  const peak = Math.max(0, ...rows.map(row => row.level));
  const risk = rows.filter(row => row.level === peak && peak >= 2);
  const relevant = risk.length ? risk : rows;
  return { rows, missing, peak, risk, total: sections.length, slot: relevant.length ? Math.max(...relevant.map(row => row.slot)) : null };
}

export function branchTransition(previous, snapshot) {
  const grades = { ...previous?.grades };
  for (const row of snapshot.rows) {
    const old = grades[row.section];
    if (old && (row.slot < old.slot || (row.slot === old.slot && row.level !== old.level))) continue;
    if (row.complete || row.level >= (old?.level ?? 0)) grades[row.section] = { slot: row.slot, level: row.level };
  }
  const highest = Math.max(0, ...Object.values(grades).map(row => row.level));
  const peak = highest >= 2 ? Math.max(previous?.peak ?? 0, highest) : highest;
  const raised = snapshot.peak >= 2 && snapshot.peak === peak && peak > (previous?.peak ?? 0)
    && snapshot.rows.some(row => row.level === peak && !row.recoveryBaseline);
  return { grades, peak, raised };
}

export function branchStationIds(snapshot) {
  const ids = new Set();
  for (const { section } of snapshot.risk.length ? snapshot.risk : snapshot.rows) {
    const { stnIds, nearStnIds } = ZONE_INTEGRATION_MAP[section];
    for (const id of stnIds.length ? stnIds : nearStnIds) ids.add(id);
  }
  return ids;
}

function branchWeather(snapshot, context, now) {
  const ids = branchStationIds(snapshot);
  const rows = (context.stations || []).filter(row => {
    const age = now - Date.parse(row.time);
    return ids.has(String(row.stnId)) && age >= 0 && age <= 10 * 60000;
  });
  const min = key => {
    const values = rows.map(row => row[key]).filter(Number.isFinite);
    return values.length ? Math.min(...values).toFixed(1).replace('-', '−') + '°C' : '미수신';
  };
  const age = now - Date.parse(context.precipitation?.time);
  const precip = age >= 0 && age <= 90 * 60000 ? context.precipitation.description : '';
  return { temperatures: '🌡️ 관측 최저 노면 ' + min('roadTemp') + ' · 기온 ' + min('temp'),
    precipitation: precip ? ' (' + precip + ')' : '',
    time: rows.length ? branchClock(Math.max(...rows.map(row => Date.parse(row.time)))) : '미수신' };
}

function branchWarning(context) {
  if (!Array.isArray(context.warnings)) return '';
  const rank = { 경보: 3, 주의보: 2, 예비특보: 1 };
  const items = context.warnings.filter(w => !w.missingSince && (!w.isFutureEffective || w.level === '예비특보'))
    .sort((a, b) => rank[b.level] - rank[a.level] || a.priorityScore - b.priorityScore);
  const top = items[0];
  if (!top) return '';
  const regions = [...new Set(items.filter(w => w.kind === top.kind && w.level === top.level).map(w => w.region))];
  const icon = { 호우: '🌧️', 대설: '🌨️' }[top.kind] || '⚠️';
  return icon + ' ' + top.title + (top.level === '예비특보' ? ' 발표' : ' 발효 중') + ' · ' + regions.join(' · ');
}

export function branchPayload(event, snapshot, categories, context, now) {
  const { peak, risk, missing } = snapshot;
  const total = snapshot.total;
  const coverage = missing.length ? '관할 ' + total + '구간 중 ' + (total - missing.length) + '구간 확인'
    : '관할 ' + total + '구간 모두 확인';
  const selected = Object.keys(branchCategories).filter(id => categories.includes(id)).map(id => branchCategories[id]);
  const isTest = event.kind === 'test';
  const welcome = event.kind === 'welcome';
  const daily = event.kind === 'briefing';
  const active = risk.length > 0 && (categories.includes('ice') || daily);
  const desc = '살얼음 ' + branchGrade[peak];
  const icon = peak === 3 ? '🚨' : '⚠️';
  const weather = branchWeather(snapshot, context, now);
  const warning = categories.includes('warning') || daily ? branchWarning(context) : '';
  const lines = [];
  let title;
  if (active) {
    if (isTest) title = '🔔 [시험] 고령지사 현재 ' + desc + ' · ' + risk.length + '구간';
    else if (welcome) title = icon + ' 고령지사 알림 시작 · 현재 ' + desc + ' ' + risk.length + '구간';
    else if (daily) title = '🌙 고령지사 18시 브리핑 · ' + desc + ' ' + risk.length + '구간' + (event.ongoing ? ' 지속' : '');
    else title = icon + ' 고령지사 도로' + desc + (peak === 3 && event.from === 2 ? ' 격상' : '') + ' · ' + risk.length + '구간';
    lines.push('🛣️ 광주대구선 ' + PUSH_SECTIONS.get(risk[0].section).name + (risk.length > 1 ? ' 외 ' + (risk.length - 1) + '구간' : ''));
    lines.push((!isTest && warning) || weather.temperatures + (isTest ? '' : weather.precipitation));
    if (missing.length) lines.push(coverage + ' · ' + missing.length + '구간 확인 지연');
    lines.push(isTest ? '⏰ ' + branchClock(snapshot.slot) + ' 기준 상황입니다. 알림을 누르면 해당 구간을 엽니다.'
      : daily ? '✔️ 야간 근무 전 ' + branchGrade[peak] + ' 구간의 노면 상태를 확인하세요.'
      : welcome && peak === 3 ? '✔️ 위험 구간의 위치·온도·노면 상태를 확인하세요.'
      : peak === 3 ? '❗ 위험 구간에 즉시 살포작업을 수행하세요.' : '✔️ 주의 구간의 위치·온도·노면 상태를 확인하세요.');
  } else {
    title = isTest ? '🔔 [시험] 고령지사 알림이 도착했습니다' : welcome ? '🔔 고령지사 알림이 켜졌습니다'
      : '🌙 고령지사 18시 브리핑 · ' + (missing.length ? missing.length + '구간 확인 지연' : '주의·위험 없음');
    if (welcome) lines.push('받을 알림 · ' + selected.join(', '));
    if (categories.includes('ice') || daily) {
      if (missing.length) {
        lines.push(coverage + (snapshot.rows.length ? ' · 확인된 구간에는 주의·위험 없음' : ' · 위험 여부 확인 대기'));
        const latest = Math.max(...missing.map(row => row.last ?? -Infinity));
        lines.push(missing.length + '구간 확인 지연' + (Number.isFinite(latest) ? ' · 마지막 자료 ' + branchClock(latest) : ''));
        if (daily) lines.push('🗺️ 지도를 열어 해당 구간과 마지막 관측 시각을 확인하세요.');
      } else if (daily) {
        lines.push(coverage + ' · ' + (warning || (context.warnings && !context.warnings.some(n => n.missingSince) ? '발효 중인 기상특보 없음' : '기상특보 확인 지연')), weather.temperatures);
        const source = [...new Set(snapshot.rows.map(row => row.source))].join('/');
        lines.push('살얼음 ' + branchClock(snapshot.slot) + ' 기준 (' + source + ') · 도로관측 ' + weather.time);
      } else lines.push('현재 ' + coverage + ' · 살얼음 주의·위험 없음');
    }
    if (isTest) lines.push('수신 설정 · 도로살얼음 ' + (categories.includes('ice') ? '켜짐' : '꺼짐') + ' · 기상특보 ' + (categories.includes('warning') ? '켜짐' : '꺼짐'));
  }
  // Keep v1 kinds readable by service workers already installed on closed devices.
  return { v: 1, id: event.id, kind: event.kind === 'branch' ? 'raised' : 'test', branch: true,
    section: active ? risk[0].section : null, level: peak, from: event.from ?? 0,
    at: event.slot ?? now, expiresAt: event.expiresAt, title, body: lines.join('\n') };
}
