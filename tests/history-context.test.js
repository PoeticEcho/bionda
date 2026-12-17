import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHistoryCsvContent, mergeHistoryChunks } from '../public/history-72h.js';
import { forecastEdition } from '../public/forecast-journal.js';
import { loadHistoryContext, forecastRows, contextHeader } from '../public/history-context.js';

const at = Date.parse('2026-12-16T07:45:00+09:00');
const slot = Date.parse('2026-12-16T00:30:00+09:00');
const forecast = {
  ok: true, sources: { ultraBase: '2026-12-16T07:30:00+09:00' },
  regions: Array.from({length: 13}, (_, i) => ({
    id: String(i), name: i ? '지역' + i : '가조면',
    hours: [{ time: '2026-12-16T09:00:00+09:00', wet: true, pty: '1', type: '비', source: '초단기예보' }]
  }))
};

test('CSV appends separate records without relabeling past observations or breaking the 19-column option', () => {
  const times = [new Date(slot).toISOString()];
  const merged = mergeHistoryChunks([{ ok: true, times, stations: { 14206: { tr: [3], name: '함양' } } }]);
  const plain = buildHistoryCsvContent({merged});
  assert.equal(plain.split('\r\n')[0].split(',').length, 19);
  const csv = buildHistoryCsvContent({ merged, context: [['기록', '조회기간', '', '', '=test']] });
  const lines = csv.split('\r\n');
  assert.equal(lines.length, 3);
  assert.ok(lines.every(l => l.split(',').length === 19 + contextHeader.length));
  assert.equal(lines[1].split(',')[19], '관측');
  assert.ok(lines[2].startsWith(','.repeat(19) + '기록'));
  assert.match(lines[2], /'=test/);
});

test('server pages, recording delays, warning gaps, active sections and rain outlook remain distinct', async () => {
  const mock = async url => {
    const { pathname, searchParams: p } = new URL(url, 'https://example.org');
    const value = { zone: '230', direction: 'S', level: 2 };
    const previous = { level: 0 };
    if (pathname.endsWith('/history')) {
      assert.equal(+p.get('from'), slot);
      assert.equal(+p.get('to'), at);
      const second = p.get('after') === '1';
      const gap = p.get('source') === 'warnings';
      return Response.json({ ok: true, items: [{ slot, recorded_at: slot + 638000,
        kind: gap ? 'gap_recovered' : second ? 'historical_transition' : 'escalated',
        data: second ? { transition: 'reduced', value: {...value, level: 1}, previous: value } : { previous, value }
      }], hasMore: !gap && !second, cursor: 1 });
    }
    if (pathname.endsWith('/dashboard')) return Response.json({ ok: true, zones: {
      230: {level: 2, since: slot, fromLevel: 0, held: true}, 170: {level: 2, slot, fromLevel: null}
    } });
    if (pathname.endsWith('short-term-12')) return Response.json(forecast);
    return Response.json({ok:true, warningHealth:{lastCompleteAt: at - 60000, delayed:true, unresolved:1}});
  };
  const rows = await loadHistoryContext(slot, at, mock, () => at);
  assert.deepEqual(rows[0].slice(2), ['2026-12-16 00:30:00', '2026-12-16 00:40:38','고령JC–옥포JC','S','안전','주의','격상']);
  assert.equal(rows[1][8], '하향 (사후 복원)');
  assert.equal(rows[2][8], '복구');
  assert.match(rows.find(r=>r[0]==='특보 수신 상태')[8], /수신 지연.*07:44.*미복구 1회.*확인 지연/);
  assert.equal(rows.find(r=>r[1]==='다운로드 시점' && r[4]==='함양JC–거창IC')[8], '기준');
  assert.match(rows.find(r=>r[0]==='강수 전망')[8], /6시간 이내 강우 예상 · 13개소/);
  assert.equal(rows.filter(r=>r[0]==='6시간 예보' && r[1]==='다운로드 시점').length,13);
});

test('forecast reception time, base and target remain distinct across rain/sleet revisions', () => {
  const copy = structuredClone(forecast);
  const before = forecastEdition(copy, at);
  Object.assign(copy.regions[0].hours[0], { type:'눈비', pty:'2' });
  const after = forecastEdition(copy, at + 60000);
  assert.match(forecastRows(before)[0][12], /비\(1\)/);
  const row = forecastRows(after)[0];
  assert.match(row[3], /07:46/);
  assert.match(row[10], /07:30/);
  assert.match(row[12], /09:00 눈비\(2\)/);
  assert.equal(forecastEdition(copy, at + 7 * 3600000), null);
});

test('unavailable services never imply normal or dry conditions', async () => {
  const rows = await loadHistoryContext(slot, at, async () => { throw Error('offline'); });
  assert.equal(rows.filter(r=>r[8]?.includes('조회 불완전')).length, 2);
  assert.match(rows.flat().join(' '), /구간 자료 미수신.*예보 미수신/);
  assert.doesNotMatch(rows.flat().join(' '), /발효 특보 없음|강수 표시 없음/);
});

test('a recent complete FSM snapshot takes precedence over a mismatched fallback, as on the dashboard', async () => {
  const { RWIS_SECTIONS } = await import('../public/rwis-scope.js');
  const zones = Object.fromEntries(RWIS_SECTIONS.map((z,i) => {
    const level = i > 0 && i <= 5 ? 2 : 1;
    return [z.suffix,{E:level,S:level,level,slot:at,source:'FSM'}];
  }));
  const dashboard = {ok:true, fsmDisplay:{slot:at,zones}, zones:{
    ...zones,160:{level:2,source:'FRG'},170:{level:2,fromLevel:1,since:slot,slot:at-300000}
  }};
  const rows = await loadHistoryContext(slot, at, async url =>
    url.endsWith('/dashboard') ? Response.json(dashboard) : Response.json({ok:false}), () => at);
  const ice = rows.filter(r=>r[0]==='도로살얼음');
  assert.equal(ice[0][8], '주의 이상 표시 5구간');
  assert.equal(ice.length, 6);
  assert.equal(ice[1][8], 'FSM · 기준');
});
