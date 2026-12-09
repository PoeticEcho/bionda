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
    scopeId: 'goryeong', scopeName: '고령지사', enabled: false, categories: ['ice', 'warning'], duration: null, configured: false,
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

test('시험 알림은 관할 위험 구간과 한국 기준시각을 표시하고 실제 알림 이력을 쓰지 않는다', async t => {
  const { deliverRwisTestAlert, defaultAlertScope } = await import('../public/rwis-browser-alerts.js');
  const tmKst = '2026-12-09T18:15:00+09:00';
  t.mock.method(Date, 'now', () => Date.parse(tmKst));
  const notifications = [];
  const settings = { enabled: true, scopeId: 'goryeong', categories: ['ice', 'warning'] };
  const registration = { active: true, showNotification: (title, options) => notifications.push({ title, ...options }) };
  for (const [key, value] of Object.entries({
    window: { Notification: {} }, Notification: { permission: 'granted' },
    navigator: { serviceWorker: { register: async () => registration } },
    localStorage: { getItem: key => key === 'bionda.rwis.alert-settings' ? JSON.stringify(settings) : null },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
  const road = '광주대구선';
  const network = { goryeong: { sections: [['0120CZ200', road, '해인사IC-고령IC', [
    ['link', 0, [[[35, 128], [35, 128.03]]]],
  ]]] } };
  const observations = async () => [{
    road, id: 1, lat: 35, lon: 128.01, observedAt: tmKst, roadTemp: -2.9, airTemp: -1.7,
  }];
  for (const levels of [{ link: 3 }, { link: 0 }, {}]) {
    await deliverRwisTestAlert(defaultAlertScope, network, { ok: true, tmKst, levels }, observations);
  }
  assert.equal(notifications[0].title, '🔔 [시험] 고령지사 현재 살얼음 위험 · 1구간');
  assert.equal(notifications[0].body, [
    '🛣️ 광주대구선 해인사IC–고령IC', '🌡️ 관측 최저 노면 −2.9°C · 기온 −1.7°C',
    '⏰ 18:15 기준 상황입니다. 알림을 누르면 해당 구간을 엽니다.',
  ].join('\n'));
  assert.equal(notifications[0].data.path, './rwis-map#goryeong/0120CZ200');
  assert.match(notifications[1].body, /관할 1구간 모두 확인 · 살얼음 주의·위험 없음/);
  assert.match(notifications[2].body, /확인할 수 없습니다/);
  assert.equal(notifications[2].data.path, './rwis-map#goryeong');
});

test('설치 앱 최초 안내는 한 번만 표시하고 기기 권한은 사용자 요청 시에만 묻는다', async t => {
  const { offerInstalledAlertSetup } = await import('../public/notification-permission-ui.js');
  const { requestRwisAlertPermission } = await import('../public/rwis-browser-alerts.js');
  const storage = new Map();
  let installed = false;
  let prompts = 0;
  let introductions = 0;
  const notification = { permission: 'default', requestPermission: async () => { prompts++; return 'default'; } };
  for (const [key, value] of Object.entries({
    window: { isSecureContext: true, Notification: notification }, Notification: notification,
    navigator: { serviceWorker: {} }, matchMedia: () => ({ matches: installed }),
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value) },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => original ? Object.defineProperty(globalThis, key, original) : delete globalThis[key]);
  }
  const launch = () => offerInstalledAlertSetup(() => introductions++);
  launch();
  assert.equal(introductions, 0);
  installed = true;
  launch();
  launch();
  assert.equal(introductions, 1);
  assert.equal(prompts, 0);
  assert.equal(await requestRwisAlertPermission(), 'default');
  notification.permission = 'denied';
  assert.equal(await requestRwisAlertPermission(), 'denied');
  assert.equal(prompts, 1);
  storage.clear();
  storage.set('bionda.rwis.alert-settings', JSON.stringify({ enabled: false, scopeId: 'goryeong' }));
  launch();
  assert.equal(introductions, 1);
});

test('시험 버튼은 최근 60초 안의 세 번째 입력부터 추가 전송 대신 권한을 안내한다', async t => {
  const { bindTestHint } = await import('../public/notification-permission-ui.js');
  const button = new EventTarget();
  const hint = { hidden: true };
  let sends = 0;
  let now = 10;
  t.mock.method(Date, 'now', () => now);
  bindTestHint(button, hint);
  button.addEventListener('click', () => sends++);
  for (const at of [10, 30010, 59999]) {
    now = at;
    button.dispatchEvent(new Event('click'));
  }
  assert.equal(sends, 2);
  assert.match(hint.textContent, /사이트 차단.*알림 설정/);
  now = 120000;
  button.dispatchEvent(new Event('click'));
  assert.equal(sends, 3);
  assert.equal(hint.hidden, true);
});
