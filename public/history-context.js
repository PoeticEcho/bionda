import { apiUrl } from './config.js';
import { RWIS_SECTIONS } from './rwis-scope.js';
import { buildCompactBulletin, LEVEL_NAME, selectFsmDisplay } from './rwis-data.js';
import { warningHealthText } from './official-warning-notices.js';
import { forecastEdition, readForecasts, rememberForecast } from './forecast-journal.js';

const sections = new Map(RWIS_SECTIONS.map(z => [z.suffix, z.name]));
export const contextHeader = ['행구분', '구분시점', '기준시각(KST)', '기록·조회시각(KST)', '구간·지역', '방향코드',
  '이전단계', '변경·현재단계', '내용', '단기발표(KST)', '초단기발표(KST)', '10분예보발표(KST)', '대상시각별 강수형태(PTY)·출처'];

function kst(value) {
  const t = typeof value === 'number' ? value : Date.parse(value || '');
  return Number.isFinite(t) ? new Date(t + 9 * 3600000).toISOString().slice(0, 19).replace('T',' ') : '';
}

export function forecastRows(edition, label) {
  if (!edition) return [];
  const { regions, quality, vsrt } = edition.data;
  return regions.map(r => ['6시간 예보', label, '', kst(edition.at), r.name, '', '', '',
    [quality, r.hours.length + '/6시각'].filter(Boolean).join(' · '), kst(r.short), kst(r.ultra), kst(vsrt),
    r.hours.map(([time, type, pty, source]) =>
      `${kst(time).slice(0, 16)} ${type || '미확인'}(${pty ?? '미상'}) ${source || ''}`).join(' | ')]);
}

async function historyRows(get, source, type, from, to) {
  const title = source === 'fsm' ? '살얼음 변동' : '특보 수신 이력';
  const rows = [];
  let after = 0;
  try {
    for (let page = 0; page < 20; page++) {
      const params = new URLSearchParams({ source, type, from, to, after, limit: 100 });
      const result = await get('/api/alert-collection/history?' + params);
      for (const item of result.items) {
        const { previous, value } = item.data;
        const base = [title, '조회기간', kst(item.slot), kst(item.recorded_at)];
        if (source === 'fsm') {
          const kind = item.kind === 'historical_transition' ? item.data.transition : item.kind;
          if (!['escalated', 'reduced'].includes(kind)) continue;
          rows.push([...base, sections.get(value.zone) || value.zone, value.direction,
            LEVEL_NAME[previous?.level], LEVEL_NAME[value.level],
            (kind === 'escalated' ? '격상' : '하향') + (item.kind === 'historical_transition' ? ' (사후 복원)' : '')]);
        } else {
          rows.push([...base, '', '', '', '', item.kind === 'gap_recovered' ? '복구' :
            '수신 누락 ' + [kst(item.data.startSlot), kst(item.data.endSlot)].filter(Boolean).join(' ~ ')]);
        }
      }
      if (!result.hasMore) return rows.length ? rows : [[title, '조회기간', '', '', '', '', '', '', '반환된 변동 기록 없음']];
      if (!(result.cursor > after)) break;
      after = result.cursor;
    }
  } catch { /* Keep any pages already obtained. */ }
  return [...rows, [title, '조회기간', '', '', '', '', '', '', '조회 불완전 · 미확인']];
}

export async function loadHistoryContext(from, to, fetchImpl = fetch, now = Date.now) {
  const signal = AbortSignal.timeout(15000);
  const get = async path => {
    const response = await fetchImpl(apiUrl(path), { signal, cache: 'no-store' });
    if (!response.ok) throw new Error('조회 실패');
    const value = await response.json();
    if (!value?.ok) throw new Error('자료 미수신');
    return value;
  };
  const [ice, gaps, health, dashboard, forecast, past] = await Promise.all([
    historyRows(get, 'fsm', 'event', from, to),
    historyRows(get, 'warnings', 'gap', from, to),
    get('/api/alert-collection').catch(() => null),
    get('/api/alert-collection/dashboard').catch(() => null),
    get('/api/short-term-12?roster=13').then(payload => ({ payload, at: now() })).catch(() => null),
    readForecasts(from, to).catch(() => null)
  ]);
  const rows = [...ice, ...gaps];
  if (past?.length) {
    for (const edition of past) rows.push(...forecastRows(edition, '이 기기 수신본'));
  } else {
    rows.push(['6시간 예보', '이 기기 수신본', '', '', '', '', '', '', past ? '저장된 회차 없음' : '저장소 조회 불가']);
  }

  // Current data is explicitly separate, even for exports ending days ago.
  const at = now();
  const current = (kind, message, target = '', reference = null) =>
    [kind, '다운로드 시점', kst(reference), kst(at), target, '', '', '', message];
  const warning = health?.warningHealth;
  const delayed = !warning || warning.delayed || dashboard?.sources?.warnings?.stale;
  const confirmed = dashboard?.sources?.warnings?.lastReceivedAt && Array.isArray(dashboard?.warnings);
  const status = delayed ? '관할 특보 확인 지연' : !confirmed ? '관할 특보 미확인'
    : dashboard.warnings.length ? '관할 특보 목록 수신' : '관할 5개 지역 발효 특보 없음';
  rows.push(current('특보 수신 상태', warningHealthText(warning, !warning) + ' · ' + status, '', warning?.lastCompleteAt));
  // Match the dashboard's complete FSM snapshot before considering FRG fallbacks.
  const display = selectFsmDisplay(null, dashboard?.fsmDisplay, at);
  const shown = display?.zones ?? dashboard?.zones;
  const zones = Object.entries(shown || {}).filter(([, z]) => z.level >= 2);
  const incomplete = !display && RWIS_SECTIONS.some(s => !shown?.[s.suffix]?.complete);
  rows.push(current('도로살얼음', !shown ? '구간 자료 미수신' :
    (incomplete ? '일부 미확인 · ' : '') + '주의 이상 표시 ' + zones.length + '구간', '', display?.slot));
  for (const [suffix, visible] of zones) {
    const collected = dashboard.zones?.[suffix];
    const zone = collected?.level === visible.level && collected.slot === visible.slot ? collected : visible;
    const raised = Number.isFinite(zone.fromLevel) && zone.fromLevel < zone.level && Number.isFinite(zone.since);
    const row = current('도로살얼음', [zone.source, raised ? '격상' : '기준', zone.held ? '직전 자료' : '']
      .filter(Boolean).join(' · '), sections.get(suffix) || suffix, raised ? zone.since : zone.slot);
    if (raised) row[6] = LEVEL_NAME[zone.fromLevel];
    row[7] = LEVEL_NAME[zone.level];
    rows.push(row);
  }
  const edition = Array.isArray(forecast?.payload?.regions) && forecastEdition(forecast.payload, forecast.at);
  if (edition) {
    void rememberForecast(forecast.payload, forecast.at);
    const wet = buildCompactBulletin({ warnings: [], iceZones: [], shortTerm13: forecast.payload,
      nowMs: forecast.at }).find(c => c.id === 'wet' && c.title.startsWith('6시간'));
    const partial = edition.data.regions.length < 13 || edition.data.regions.some(r => r.hours.length < 6);
    rows.push(current('강수 전망', [edition.data.quality, partial && '일부 시각·지역 미수신',
      wet?.title || '수신분 중 6시간 내 강수 표시 없음',
      wet?.lines[1], '자료 ' + edition.data.regions.length + '/13개소'].filter(Boolean).join(' · '),
      wet?.details[0], forecast.payload.updatedAt));
    rows.push(...forecastRows(edition, '다운로드 시점'));
  } else rows.push(current('강수 전망', '6시간 예보 미수신'));
  return rows;
}
