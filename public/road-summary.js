import { LEVEL_NAME } from './rwis-data.js';
import { mapSummaryGroups } from './rwis-display.js?v=compact4';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));

// A missing direction or a held zero cannot confirm a safe road.
export function bothDirectionLevel(bucket, delayed) {
  if (!bucket || bucket.missing || bucket.rawMax == null) return null;
  if (bucket.rawMax === 0 && (bucket.rawE == null || bucket.rawS == null || bucket.complete === false || delayed)) return null;
  return bucket.rawMax;
}

export function summaryRows(allRuns, entries, delayed) {
  const { warnings, roads } = mapSummaryGroups(allRuns, delayed ? [] : entries);
  const risks = roads.filter(g => g.level !== 0);
  const groups = warnings.length ? warnings : (risks.length ? risks : roads);
  return { warnings, groups };
}

// A dismissal is local to this page and this situation, not an alert acknowledgement.
let lastSummaryKey;
export function mountRoadSummary() {
  const summary = $('rwisCompactSummary');
  const bar = summary.parentElement;
  summary.addEventListener('click', () => $('rwisSummaryDetails').showModal());
  bar.querySelector('.road-summary-close').addEventListener('click', () => {
    bar.hidden = true;
  });
}

export function renderRoadSummary({ metric = 'fsm', dirLabel = '양방향 최고등급', allRuns, entries, delayed, checking }) {
  const { warnings, groups } = summaryRows(allRuns, entries, delayed);
  const metricName = metric === 'vir' ? '가시거리' : '도로살얼음';
  const heading = metricName + (allRuns.some(r => r.level >= 2) ? ' 위험구간' : ' 구간 현황');
  const summary = $('rwisCompactSummary');
  const icon = metric === 'vir' ? '👁️' : '❄️';
  const lines = groups.slice(0, 2).map(({ level, label, icon: symbol, names }, i) => {
    const title = !i && !warnings.length ? `<strong>${icon} ${heading}</strong>` : '';
    const badge = label ? `${symbol} ${esc(label)}` : LEVEL_NAME[level] || '미확인';
    const more = i === 1 && groups.length > 2 ? `<small>+${groups.length - 2}</small>` : '';
    return `<span class="summary-line">${title}<b class="grade-${level}">${badge}</b><span>${esc(names.join(', '))}</span>${more}</span>`;
  });
  // Exclude polling times. Include reissued warnings and new road hazards behind warnings.
  const issues = warnings.length ? entries.filter(e => !e.pending && !e.held)
    .map(e => [e.region.name, e.title, e.tmFc]) : [];
  const hazards = warnings.length ? allRuns.filter(run => run.level >= 2) : [];
  const key = JSON.stringify([metric, dirLabel, groups, issues, hazards]);
  if (key !== lastSummaryKey) {
    summary.parentElement.hidden = !groups.length;
    lastSummaryKey = key;
  }
  const content = lines.join('');
  if (summary.innerHTML !== content) summary.innerHTML = content;
  summary.setAttribute('aria-label', groups.map(g =>
    (g.label || LEVEL_NAME[g.level] || '미확인') + ' ' + g.names.join(', ')).join(' · ') + ' · 특보와 구간 전체 보기');
  const warningLines = entries.map(e => (delayed || e.held ? '직전 · ' : '') + e.line);
  if (delayed) warningLines.unshift(checking ? '특보 확인 중' : '특보 확인 지연');
  $('rwisSummaryWarnings').innerHTML = (warningLines.length ? warningLines : ['관할 발효 특보 없음'])
    .map(line => `<li>${esc(line)}</li>`).join('');
  $('rwisSummaryDirection').textContent = `${metricName} · ${dirLabel}`;
  $('rwisSummaryRoads').innerHTML = allRuns.map(({ start, end, level, held, fallback }) =>
    `<li>${LEVEL_NAME[level] || '미확인'} · ${esc(start)}↔${esc(end)}${held ? ' (직전)' : fallback ? ' (참고)' : ''}</li>`).join('');
  return warnings;
}
