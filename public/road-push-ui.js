import { RWIS_SECTIONS } from './rwis-scope.js';

const roadPushCredential = 'bionda:push:installation:v1';
const roadPushStatus = 'bionda:push:active:v1';
const button = document.getElementById('roadPushSettings');
const sectionName = new Map(RWIS_SECTIONS.map(section => [section.suffix, section.name]));
const pushClock = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
const labels = ['안전', '관심', '주의', '위험'];
const credential = () => localStorage.getItem(roadPushCredential);
const scriptUrl = new URL('./road-push-sw.js', import.meta.url);
const appScope = new URL('./', import.meta.url);
const iOS = /iPad|iPhone|iPod/i.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const iosTab = iOS && !navigator.standalone && !matchMedia('(display-mode: standalone)').matches;
let config = null;
let prefs = null;
let verified = false;
let busy = false;
let localSubscription = null;

function browserSupportsPush() {
  return !iosTab && isSecureContext && 'serviceWorker' in navigator &&
    'PushManager' in window && 'Notification' in window;
}

function tokenPreferences() {
  try { return JSON.parse(localStorage.getItem(roadPushStatus)); } catch { return null; }
}

export function webPushCoversIce(level, zoneIds = []) {
  const active = tokenPreferences();
  return Boolean(active?.enabled && globalThis.Notification?.permission === 'granted' &&
    (!active.endsAt || active.endsAt > Date.now()) && active.verifiedUntil > Date.now() &&
    active.levels.includes(level) && zoneIds.some(id => active.scopes.includes(id)));
}

async function api(path, method = 'GET', data, token = credential()) {
  const headers = new Headers();
  if (token) headers.set('Authorization', 'Bearer ' + token);
  if (data) headers.set('Content-Type', 'application/json');
  const response = await fetch(new URL('api/push/' + path, appScope), {
    method, headers, cache: 'no-store', credentials: 'same-origin',
    signal: AbortSignal.timeout(10000), body: data ? JSON.stringify(data) : undefined
  });
  const payload = await response.json();
  if (!response.ok || !payload.ok) throw new Error(payload.code || 'CONNECTION_ERROR');
  return payload;
}

const dialog = document.createElement('dialog');
dialog.className = 'road-push-dialog';
dialog.setAttribute('aria-labelledby', 'roadPushTitle');
dialog.innerHTML = `
 <header><h2 id="roadPushTitle">비온다 위험 알림</h2><form method="dialog"><button class="hdr-btn" aria-label="위험 알림 설정 닫기">닫기</button></form></header>
 <p id="pushConnection" role="status"></p>
 <form id="roadPushForm">
   <fieldset><legend>고령지사 · 광주대구선 감시 구간</legend><p>각 구간의 양방향 최고 등급을 감시합니다.</p><div id="roadPushScopes" class="push-scope-grid"></div></fieldset>
   <fieldset><legend>받을 알림</legend>
    <label><input type="checkbox" name="level" value="3" checked> 위험(3)</label>
    <label><input type="checkbox" name="level" value="2" checked> 주의(2)</label>
    <label id="roadPushRecovery" hidden><input type="checkbox" name="recovery"> 주의·위험 해제</label>
   </fieldset>
   <label class="push-hours">감시 시간 <select name="duration"><option value="8">8시간</option><option value="24">24시간</option><option value="72">72시간</option><option value="continuous">계속</option></select></label>
   <p id="pushExpiry"></p>
   <div class="push-actions">
    <button class="hdr-btn hdr-btn-accent" id="roadPushSave" type="submit">알림 켜기</button>
    <button class="hdr-btn" id="roadPushStop" type="button">일시 중지</button>
    <button class="hdr-btn" id="roadPushTest" type="button">시험 알림 보내기</button>
    <button class="hdr-btn" id="roadPushDelete" type="button">이 기기 구독 삭제</button>
   </div>
 </form>
 <p id="pushResult" role="status"></p>
 <p id="pushCurrent"></p>
 <details><summary>이 기기 알림 이력</summary><ol id="pushHistory"></ol></details>
 <a href="./rwis.html">현재 위험 상황 보기</a>
 <p class="push-privacy">이 기기의 알림 주소와 키, 구간·단계·감시시간을 저장합니다. 시험·전송 이력은 30일간 표시되며 이 기기 구독 삭제로 지울 수 있습니다. 푸시 서비스가 접수한 알림은 중지 이후에도 기기에 표시될 수 있습니다.</p>`;
const find = id => dialog.querySelector('#' + id);
const form = find('roadPushForm');
for (const section of RWIS_SECTIONS) {
  const label = document.createElement('label');
  const input = Object.assign(document.createElement('input'), {
    type: 'checkbox', name: 'scope', value: section.suffix, checked: true
  });
  label.append(input, ' ' + section.name);
  find('roadPushScopes').append(label);
}

function paint() {
  const supported = browserSupportsPush();
  const active = supported && config?.available && prefs?.enabled && verified &&
    (!prefs.endsAt || prefs.endsAt > Date.now());
  if (button) button.textContent = '위험 알림 ' + (active ? 'ON' : (!config || (prefs?.enabled && !verified)) ? '연결 확인' : 'OFF');
  if (button) button.classList.toggle('is-active', Boolean(active));
  let status = '알림을 켜면 이 기기에서 서버 구독을 확인합니다.';
  if (iosTab) status = 'iPhone·iPad는 Safari 공유 메뉴에서 홈 화면에 추가한 뒤, 설치된 비온다에서 알림을 켜세요.';
  else if (!supported) status = '이 브라우저에서는 Web Push를 사용할 수 없습니다.';
  else if (Notification.permission === 'denied') status = '알림이 차단되어 있습니다. 브라우저 또는 기기의 사이트 알림 설정을 확인하세요.';
  else if (!config) status = '서버 연결을 확인할 수 없습니다. 다시 열어 확인하세요.';
  else if (!config.available) status = '현재 이 사이트에서 Web Push 수신을 시작할 수 없습니다.';
  else if (prefs?.expired || (prefs?.endsAt && prefs.endsAt <= Date.now())) status = '감시가 종료되었습니다. 시작하려면 다시 저장하세요.';
  else if (prefs?.enabled) status = verified ? '권한 허용 · 서버 구독 확인 · 감시 중' : '이 기기의 구독을 확인할 수 없습니다. 다시 저장하세요.';
  else if (prefs?.stored) status = '감시 중지 · 이 기기 구독 저장됨';
  find('pushConnection').textContent = status;
  find('roadPushRecovery').hidden = !config?.recovery;
  for (const field of form.querySelectorAll('fieldset, select')) field.disabled = busy;
  find('roadPushSave').disabled = busy || !supported || !config?.available || Notification.permission === 'denied';
  find('roadPushSave').textContent = active ? '감시 설정 저장' : '알림 켜기';
  find('roadPushStop').disabled = busy || !prefs?.stored;
  find('roadPushDelete').disabled = busy || (!prefs && !localSubscription);
  find('roadPushTest').disabled = busy || !active;
  const remaining = active && prefs.endsAt ? Math.ceil((prefs.endsAt - Date.now()) / 60000) : 0;
  find('pushExpiry').textContent = active ? (prefs.endsAt
    ? `감시 종료 ${pushClock.format(prefs.endsAt)} KST · ${Math.floor(remaining / 60)}시간 ${remaining % 60}분 남음` : '계속 감시 중') : '';
  if (active) localStorage.setItem(roadPushStatus, JSON.stringify({ enabled: true, levels: prefs.levels,
    scopes: prefs.scopes, endsAt: prefs.endsAt, verifiedUntil: Date.now() + 75000 }));
  else if (!busy) localStorage.removeItem(roadPushStatus);
}

function fillForm() {
  if (!prefs) return;
  for (const entry of form.querySelectorAll('[name="scope"]')) entry.checked = prefs.scopes.includes(entry.value);
  for (const entry of form.querySelectorAll('[name="level"]')) entry.checked = prefs.levels.includes(Number(entry.value));
  form.elements.recovery.checked = prefs.recovery;
  form.elements.duration.value = prefs.duration === null ? 'continuous' : String(prefs.duration);
}

async function readSubscription() {
  if (!browserSupportsPush()) return null;
  const registration = await navigator.serviceWorker.getRegistration(appScope.href);
  return registration?.pushManager.getSubscription() || null;
}

async function proof(endpoint) {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(new URL(endpoint).href))),
    byte => byte.toString(16).padStart(2, '0')).join('');
}

async function refresh({ fill = false } = {}) {
  try {
    config = await api('config', 'GET', null, null);
    localSubscription = await readSubscription();
    if (credential()) {
      const data = await api('preferences');
      prefs = data.preferences;
      verified = Boolean(localSubscription && prefs.endpointProof === await proof(localSubscription.endpoint) &&
        Notification.permission === 'granted');
      if (prefs.enabled && browserSupportsPush() && (!localSubscription || Notification.permission !== 'granted')) {
        await api('subscription', 'DELETE');
        prefs = (await api('preferences')).preferences;
      }
      if (fill) fillForm();
      find('pushCurrent').textContent = data.current?.length ? '현재 위험 상황 · ' + data.current.map(item =>
        `${sectionName.get(item.section)} ${labels[item.level]}(${item.level})${item.held ? ' · 직전 확인' : ''}`).join(' / ') : '';
    } else {
      prefs = null;
      verified = false;
      find('pushCurrent').textContent = '';
    }
  } catch (error) {
    if (error.message === 'INSTALLATION_REQUIRED') {
      localStorage.removeItem(roadPushCredential);
      prefs = null;
    } else config = null;
    verified = false;
  }
  paint();
}

const pushMessages = {
  RATE_LIMITED: '요청이 잦습니다. 시험 알림은 1분에 한 번 보낼 수 있습니다.',
  PUSH_UNAVAILABLE: '푸시 서버에 연결할 수 없습니다. 잠시 뒤 다시 시도하세요.',
  SETTINGS_CHANGED: '다른 탭에서 설정이 변경되었습니다. 패널을 다시 열어 확인하세요.',
  SUBSCRIPTION_ALREADY_REGISTERED: '이 브라우저의 푸시 주소가 다른 설치 정보에 연결되어 있습니다. 이 기기 구독 삭제 후 다시 켜세요.',
  SUBSCRIPTION_INACTIVE: '활성 구독을 확인할 수 없습니다. 설정을 다시 저장하세요.',
  INVALID_SUBSCRIPTION: '이 브라우저의 푸시 서비스가 지원 대상인지 확인하세요.',
  EXISTING_WORKER: '현재 페이지의 서비스 워커와 함께 설치할 수 없습니다.'
};

async function action(operation) {
  if (busy) return;
  busy = true;
  find('pushResult').textContent = '서버 처리 중…';
  paint();
  try {
    find('pushResult').textContent = await operation();
  } catch (error) {
    find('pushResult').textContent = pushMessages[error.message] || '요청을 완료하지 못했습니다. 연결 상태를 확인하고 다시 시도하세요.';
  } finally {
    await refresh();
    busy = false;
    paint();
  }
}

async function readyPushWorker() {
  const existing = await navigator.serviceWorker.getRegistration(appScope.href);
  const registered = existing?.active || existing?.waiting || existing?.installing;
  if (registered && registered.scriptURL !== scriptUrl.href) throw new Error('EXISTING_WORKER');
  await navigator.serviceWorker.register(scriptUrl.href, { scope: appScope.href, updateViaCache: 'none' });
  let deadline;
  try {
    return await Promise.race([navigator.serviceWorker.ready,
      new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('WORKER_TIMEOUT')), 10000); })]);
  } finally { clearTimeout(deadline); }
}

async function pausePush() {
  await api('subscription', 'DELETE');
  localStorage.removeItem(roadPushStatus);
  return '서버 감시를 중지했습니다.';
}

form.addEventListener('submit', event => {
  event.preventDefault();
  if (!browserSupportsPush() || !config?.available || busy) return;
  const input = new FormData(form);
  const levels = input.getAll('level').map(Number);
  const scopes = input.getAll('scope');
  if (!levels.length) {
    if (input.has('recovery')) {
      find('pushResult').textContent = '해제 알림을 받으려면 주의 또는 위험도 선택하세요.';
    } else if (prefs?.stored) {
      action(pausePush);
    } else {
      find('pushResult').textContent = '감시를 시작하려면 주의 또는 위험을 선택하세요.';
    }
    return;
  }
  if (!scopes.length) {
    find('pushResult').textContent = '감시 구간을 한 곳 이상 선택하세요.';
    return;
  }
  const permission = Notification.permission === 'default' ? Notification.requestPermission() : Promise.resolve(Notification.permission);
  action(async () => {
    if (await permission !== 'granted') return '기기 알림 권한을 확인하세요.';
    const registration = await readyPushWorker();
    let token = credential();
    if (!token) {
      token = (await api('installations', 'POST', null, null)).token;
      localStorage.setItem(roadPushCredential, token);
    }
    const existing = await registration.pushManager.getSubscription();
    const key = Uint8Array.from(atob(config.vapidPublicKey.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
    const previousKey = existing?.options?.applicationServerKey && new Uint8Array(existing.options.applicationServerKey);
    const matches = !previousKey || (previousKey.length === key.length && key.every((byte, i) => byte === previousKey[i]));
    if (!matches) await existing.unsubscribe();
    const subscription = (matches && existing) || await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    const current = (await api('preferences')).preferences;
    const duration = input.get('duration');
    await api('preferences', 'PUT', { levels, scopes, duration: duration === 'continuous' ? null : Number(duration),
      recovery: input.has('recovery'), revision: prefs?.revision ?? current.revision, subscription: subscription.toJSON() });
    return '감시 설정을 서버에 저장했습니다.';
  });
});

find('roadPushStop').addEventListener('click', () => action(pausePush));
find('roadPushDelete').addEventListener('click', () => action(async () => {
  if (credential()) await api('subscription?remove=1', 'DELETE');
  const subscription = await readSubscription();
  if (subscription) await subscription.unsubscribe();
  localStorage.removeItem(roadPushCredential);
  localStorage.removeItem(roadPushStatus);
  for (const input of form.querySelectorAll('input[type="checkbox"]')) input.checked = input.name !== 'recovery';
  form.elements.duration.value = '8';
  return '이 기기 구독을 삭제했습니다.';
}));
find('roadPushTest').addEventListener('click', () => action(async () => {
  const result = await api('test', 'POST');
  if (result.state === 'accepted') return '푸시 서비스에 시험 알림이 접수됐습니다. 이 기기에서 실제 표시 여부를 확인하세요.';
  if (result.state === 'result_unknown' || ['sending', 'pending'].includes(result.state)) {
    return '푸시 서비스 접수 여부를 확인하지 못했습니다. 이 기기 알림 이력에서 다시 확인하세요.';
  }
  if (result.code === 'endpoint_gone') return '이 기기의 구독이 만료됐습니다. 삭제 후 다시 켜세요.';
  return '시험 알림을 접수하지 못했습니다. 구독 상태를 확인하세요.';
}));

dialog.querySelector('details').addEventListener('toggle', async event => {
  if (!event.currentTarget.open) return;
  try {
    const { events } = await api('history');
    const summary = { accepted: '푸시 서비스 접수', sending: '전송 중', pending: '전송 대기',
      retry_wait: '재시도 대기', cancelled: '취소', expired: '만료', result_unknown: '접수 확인 불가', permanent_failure: '전송 실패' };
    find('pushHistory').replaceChildren(...events.map(item => Object.assign(document.createElement('li'), {
      textContent: `${pushClock.format(item.detectedAt)} KST · ${item.kind === 'test' ? '시험' :
        `${sectionName.get(item.section)} ${item.kind === 'cleared' ? '해제' : labels[item.level]}`} · ${summary[item.state] || item.state}`
    })));
    if (!events.length) find('pushHistory').textContent = '전송 이력 없음';
  } catch {
    find('pushHistory').textContent = '전송 이력을 확인할 수 없습니다.';
  }
});

if (button) {
  document.body.append(dialog);
  button.addEventListener('click', () => {
    if (!dialog.open) dialog.showModal();
    refresh({ fill: true });
  });
  window.addEventListener('storage', event => {
    if (event.key === roadPushCredential) refresh();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && !busy && (credential() || dialog.open)) refresh();
  });
  setInterval(() => {
    if (!document.hidden && !busy && (credential() || dialog.open)) refresh();
  }, 60000);
  refresh();
}
