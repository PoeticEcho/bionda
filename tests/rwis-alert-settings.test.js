const { test } = require('node:test');
const assert = require('node:assert/strict');

test('RWIS alerts default to Goryeong without opting in and preserve the previous map subscription', async t => {
  const { adoptWebPushAlertSettings, canReceiveRwisAlert, clearRwisAlertSettings,
    readRwisAlertSettings, saveRwisAlertSettings, watchRwisAlertSettings } =
    await import('../public/rwis-browser-alerts.js');
  const storage = new Map();
  const browser = Object.assign(new EventTarget(), { Notification: {} });
  const notification = { permission: 'granted' };
  for (const [name, value] of Object.entries({
    window: browser,
    Notification: notification,
    navigator: { serviceWorker: {} },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else delete globalThis[name];
    });
  }
  assert.deepEqual(readRwisAlertSettings(), {
    scopeId: 'goryeong', scopeName: '고령지사', enabled: false, categories: ['ice', 'warning'], duration: 8, configured: false,
  });
  assert.equal(canReceiveRwisAlert('goryeong'), false);

  storage.set('bionda.rwis-map.watch', JSON.stringify('jinju'));
  storage.set('bionda.rwis-map.alert-enabled', 'true');
  assert.equal(canReceiveRwisAlert('jinju'), true);
  assert.equal(canReceiveRwisAlert('goryeong'), false);
  adoptWebPushAlertSettings({ stored: true, enabled: true, categories: ['ice'], duration: 24 });
  assert.equal(readRwisAlertSettings().scopeId, 'jinju');
  assert.deepEqual(readRwisAlertSettings().categories, ['ice']);
  assert.equal(readRwisAlertSettings().duration, 24);

  let updates = 0;
  watchRwisAlertSettings(() => updates++);
  const headquarters = { id: 'hq-daegugyeongbuk', name: '대구경북본부' };
  browser.confirm = message => {
    assert.match(message, /진주지사[\s\S]*대구경북본부/);
    return false;
  };
  assert.equal(saveRwisAlertSettings(headquarters, true, '진주지사'), false);
  assert.equal(readRwisAlertSettings().scopeId, 'jinju');
  assert.equal(updates, 0);

  browser.confirm = () => true;
  assert.equal(saveRwisAlertSettings(headquarters, true, '진주지사'), true);
  assert.deepEqual(readRwisAlertSettings(), {
    scopeId: headquarters.id, scopeName: headquarters.name, enabled: true, categories: ['ice'], duration: 24, configured: true,
  });
  assert.equal(canReceiveRwisAlert('jinju'), false);
  assert.equal(canReceiveRwisAlert(headquarters.id), true);
  assert.equal(updates, 1);

  notification.permission = 'denied';
  assert.equal(canReceiveRwisAlert(headquarters.id), false);
  assert.equal(saveRwisAlertSettings(headquarters, false), true);
  notification.permission = 'granted';
  assert.equal(canReceiveRwisAlert(headquarters.id), false);
  assert.equal(updates, 2);

  const goryeong = { id: 'goryeong', name: '고령지사' };
  assert.equal(saveRwisAlertSettings(goryeong, true, headquarters.name, { categories: ['warning'] }), true);
  assert.equal(canReceiveRwisAlert('goryeong', 'ice'), false);
  assert.equal(canReceiveRwisAlert('goryeong', 'warning'), true);
  adoptWebPushAlertSettings({ stored: true, enabled: true, categories: ['ice'] });
  assert.deepEqual(readRwisAlertSettings().categories, ['warning']);

  clearRwisAlertSettings();
  adoptWebPushAlertSettings({ stored: true, enabled: true, categories: ['warning'] });
  assert.equal(readRwisAlertSettings().configured, false);
  assert.equal(canReceiveRwisAlert('goryeong'), false);
});
