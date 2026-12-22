const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate } = require('node:timers/promises');

test('특보 수신 지연은 한 번에 10초만 안내하고 수집기 장애는 계속 표시한다', async t => {
  const { startSharedAlertFeed } = await import('../public/shared-alerts.js');
  const span = { textContent: '' };
  const notice = { hidden: true, querySelector: () => span };
  const doc = new EventTarget();
  doc.getElementById = id => id === 'collectorNotice' ? notice : null;
  global.document = doc;
  t.after(() => { delete global.document; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let stale = true, schedulerOverdue = false, cursor = 0, latest;
  t.mock.method(global, 'fetch', async () => Response.json({
    ok: true, version: 'a'.repeat(64), cursor: ++cursor, scheduler: 1, schedulerOverdue,
    sources: { warnings: { stale }, fsm: {}, frg: {} }, zones: {}, warnings: [], ended: []
  }));
  async function refresh() {
    doc.dispatchEvent(new Event('visibilitychange'));
    await setImmediate();
  }
  startSharedAlertFeed(value => { latest = value; });
  await setImmediate();
  assert.match(span.textContent, /기상특보 수신 지연/);
  t.mock.timers.tick(5000);
  await refresh();
  t.mock.timers.tick(4999);
  assert.equal(notice.hidden, false);
  t.mock.timers.tick(1);
  assert.equal(notice.hidden, true);
  await refresh();
  assert.equal(notice.hidden, true);
  assert.equal(latest.report.sources.warnings.stale, true);

  stale = false;
  await refresh();
  assert.equal(notice.hidden, true);
  stale = true;
  await refresh();
  assert.equal(notice.hidden, false);
  schedulerOverdue = true;
  await refresh();
  t.mock.timers.tick(15000);
  assert.match(span.textContent, /경보 수집 3분 초과/);
  assert.equal(notice.hidden, false);
  schedulerOverdue = stale = false;
  await refresh();
  assert.equal(notice.hidden, true);
});
