// Read-only post-deployment comparison. Pass a cursor captured immediately before the window.
import { pathToFileURL } from 'node:url';

const step = 120000;
export function summarizeWindow(rows, start, end) {
  const slots = new Map();
  let up = 0, down = 0;
  for (const {source, kind, slot, recorded_at, data} of rows) {
    if (slot < start || slot >= end || recorded_at > end) continue;
    if (source !== 'warnings') {
      if (kind === 'escalated') up++;
      if (kind === 'reduced') down++;
      continue;
    }
    if (kind !== 'attempt') continue;
    const before = slots.get(slot);
    const complete = data.status === 'complete';
    slots.set(slot, {
      first: before?.first ?? (complete && !data.backfill),
      complete: Boolean(before?.complete || complete)
    });
  }
  const expected = Math.ceil(end / step) - Math.ceil(start / step);
  const values = [...slots.values()];
  const first = values.filter(s => s.first).length;
  const completed = values.filter(s => s.complete).length;
  const percent = n => expected ? +(100 * n / expected).toFixed(2) : null;
  return { expected, attempted: slots.size, first, firstPercent: percent(first), completed,
    completePercent: percent(completed), unresolved: expected - completed, up, down };
}

async function verify() {
  const [startText, cursorText, duration] = process.argv.slice(2);
  const start = Date.parse(startText);
  const hours = Number(duration);
  const end = start + hours * 3600000;
  let after = Number(cursorText);
  if (!Number.isFinite(start) || !/(Z|[+-]\d\d:\d\d)$/.test(startText) ||
      !Number.isSafeInteger(after) || after < 0 || ![24, 72].includes(hours) || end > Date.now()) {
    throw Error('완료된 구간의 시작시각(시간대 포함), 직전 cursor, 기간(24 또는 72)을 입력하세요.');
  }
  const origin = 'https://bionda.pages.dev';
  const rows = [];
  // Limit the upper cursor once so a moving history cannot lengthen the scan.
  const get = async path => {
    const response = await fetch(origin + path, {signal: AbortSignal.timeout(15000)});
    if (!response.ok) throw Error('HTTP ' + response.status);
    const body = await response.json();
    if (!body.ok || !Number.isSafeInteger(body.cursor)) throw Error('수집기 응답 확인 필요');
    return body;
  };
  const limit = (await get('/api/alert-collection')).cursor;
  if (after >= limit) throw Error('시작 커서 이후 조회 가능한 이력이 없습니다.');
  for (let page = 0; after < limit; page++) {
    if (page >= 300) throw Error('300쪽 초과. 시작 커서와 기간을 확인하세요.');
    const data = await get('/api/alert-collection/history?limit=100&after=' + after);
    if (data.cursor <= after || !data.items.length) throw Error('이력 커서가 전진하지 않습니다.');
    for (const item of data.items) {
      if (item.recorded_at <= end && item.id <= limit) {
        const {source, kind, slot, recorded_at} = item;
        rows.push({source, kind, slot, recorded_at, data: {status: item.data.status, backfill: item.data.backfill}});
      }
    }
    after = data.cursor;
    if (data.items.at(-1).recorded_at > end || !data.hasMore) break;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  const result = summarizeWindow(rows, start, end);
  console.log(JSON.stringify({ start: startText, hours, cursor: Number(cursorText), ...result }, null, 2));
  if (result.completed < result.expected * .98 || result.first < result.expected * .85) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  verify().catch(e => { console.error(e.message); process.exitCode = 1; });
}
