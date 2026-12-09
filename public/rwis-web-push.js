import {
  adoptWebPushAlertSettings, browserAlertPermission, clearRwisAlertSettings, finishBackgroundSetup, defaultAlertScope, readRwisAlertSettings,
} from './rwis-browser-alerts.js';

const credentialKey = 'bionda:push:installation:v1';
const statusKey = 'bionda:push:active:v1';
const workerUrl = new URL('./road-push-sw.js', import.meta.url);
const appScope = new URL('./', import.meta.url);
const credential = () => localStorage.getItem(credentialKey);
const changed = 'bionda:rwis-background-changed';
const iosTab = (/iPad|iPhone|iPod/i.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) &&
  !navigator.standalone && !matchMedia('(display-mode: standalone)').matches;
const supported = () => !iosTab && isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window;
let config;
let remote;
let subscription;
let verified = false;
let refreshing;
let lastError;

async function api(path, method = 'GET', data, token = credential()) {
  const headers = new Headers();
  if (token) headers.set('Authorization', 'Bearer ' + token);
  if (data) headers.set('Content-Type', 'application/json');
  const response = await fetch(new URL('api/push/' + path, appScope), {
    method, headers, cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(10000),
    body: data ? JSON.stringify(data) : undefined,
  });
  const payload = await response.json();
  if (!response.ok || !payload.ok) throw new Error(payload.code || 'CONNECTION_ERROR');
  return payload;
}

async function browserSubscription() {
  if (!supported()) return null;
  const registration = await navigator.serviceWorker.getRegistration(appScope.href);
  const worker = registration?.active || registration?.waiting || registration?.installing;
  return worker?.scriptURL === workerUrl.href ? registration.pushManager.getSubscription() : null;
}

async function endpointProof(endpoint) {
  const bytes = new TextEncoder().encode(new URL(endpoint).href);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

function matchesSettings(saved) {
  return saved.scopeId === defaultAlertScope.id && saved.enabled && saved.categories.length > 0 &&
    remote?.categories?.length === saved.categories.length &&
    saved.categories.every(category => remote.categories.includes(category)) && remote.duration === saved.duration;
}

export function roadWebPushStatus() {
  const saved = readRwisAlertSettings();
  const active = Boolean(config?.available && verified && browserAlertPermission() === 'granted' &&
    remote?.enabled && (!remote.endsAt || remote.endsAt > Date.now()) && matchesSettings(saved));
  let description = '백그라운드 연결 확인 중';
  if (lastError) description = '백그라운드에 변경을 적용하지 못했습니다. 설정을 다시 저장해 주세요.';
  else if (saved.scopeId !== defaultAlertScope.id) description = '백그라운드 웹푸시는 현재 고령지사를 지원합니다.';
  else if (iosTab) description = 'iPhone·iPad 백그라운드 알림은 홈 화면에 추가한 앱에서 지원됩니다.';
  else if (!supported()) description = '이 브라우저에서 백그라운드 웹푸시를 사용할 수 없습니다.';
  else if (config?.available === false) description = '운영 서버의 백그라운드 웹푸시가 꺼져 있습니다.';
  else if (active) description = '화면을 닫아도 알림을 받습니다.';
  else if (!saved.enabled) description = '백그라운드 알림 꺼짐';
  else if (remote?.expired) description = '백그라운드 수신 시간이 종료됐습니다.';
  else if (config?.available) description = '백그라운드 웹푸시 연결 대기';
  return { active, description, failed: Boolean(lastError),
    canConfigure: Boolean(supported() && config?.available && saved.scopeId === defaultAlertScope.id),
    stored: Boolean(remote?.stored || credential() || subscription), endsAt: active ? remote.endsAt : null };
}

function publish() {
  try {
    if (roadWebPushStatus().active) {
      localStorage.setItem(statusKey, JSON.stringify({
        enabled: true, categories: remote.categories, levels: remote.levels, scopes: remote.scopes,
        endsAt: remote.endsAt, verifiedUntil: Date.now() + 75000,
      }));
    } else localStorage.removeItem(statusKey);
  } finally {
    window.dispatchEvent(new Event(changed));
  }
}

export function watchRoadWebPush(update) {
  window.addEventListener(changed, update);
  window.addEventListener('storage', event => {
    if (event.key === credentialKey) void refreshRoadWebPush();
  });
}

export function refreshRoadWebPush() {
  refreshing ??= (async () => {
    try {
      config = await api('config', 'GET', null, null);
      subscription = await browserSubscription();
      remote = credential() ? (await api('preferences')).preferences : null;
      verified = Boolean(
        subscription && remote?.endpointProof === await endpointProof(subscription.endpoint) &&
        browserAlertPermission() === 'granted'
      );
      adoptWebPushAlertSettings(remote ? { ...remote, enabled: remote.enabled && verified } : null);
    } catch (error) {
      if (error.message === 'INSTALLATION_REQUIRED') {
        localStorage.removeItem(credentialKey);
        remote = null;
      } else config = null;
      verified = false;
    } finally {
      refreshing = null;
      publish();
    }
  })();
  return refreshing;
}

async function readyPushWorker() {
  const existing = await navigator.serviceWorker.getRegistration(appScope.href);
  const worker = existing?.active || existing?.waiting || existing?.installing;
  if (worker && worker.scriptURL !== workerUrl.href) throw new Error('EXISTING_WORKER');
  await navigator.serviceWorker.register(workerUrl.href, { scope: appScope.href, updateViaCache: 'none' });
  let deadline;
  try {
    return await Promise.race([navigator.serviceWorker.ready,
      new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('WORKER_TIMEOUT')), 10000); })]);
  } finally { clearTimeout(deadline); }
}

function withPushLock(operation) {
  return navigator.locks ? navigator.locks.request(credentialKey, operation) : operation();
}

export function syncRoadWebPush() {
  return withPushLock(async () => {
    lastError = null;
    await refreshRoadWebPush();
    const saved = readRwisAlertSettings();
    try {
      if (!saved.enabled || saved.scopeId !== defaultAlertScope.id || browserAlertPermission() !== 'granted') {
        if (credential()) await api('subscription', 'DELETE');
        return;
      }
      if (!supported() || config?.available === false || roadWebPushStatus().active) return;
      if (!config?.available) throw new Error('PUSH_UNAVAILABLE');

      const registration = await readyPushWorker();
      let token = credential();
      if (!token) {
        token = (await api('installations', 'POST', null, null)).token;
        localStorage.setItem(credentialKey, token);
      }
      const existing = await registration.pushManager.getSubscription();
      const key = Uint8Array.from(atob(config.vapidPublicKey.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
      const existingKey = existing?.options?.applicationServerKey && new Uint8Array(existing.options.applicationServerKey);
      const sameKey = !existingKey || (existingKey.length === key.length && key.every((byte, i) => byte === existingKey[i]));
      if (!sameKey) await existing.unsubscribe();
      const recipient = (sameKey && existing) ||
        await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
      const preferences = (await api('preferences')).preferences;
      const current = readRwisAlertSettings();
      if (!current.enabled || current.scopeId !== defaultAlertScope.id || browserAlertPermission() !== 'granted') return;
      await api('preferences', 'PUT', {
        categories: current.categories, duration: current.duration, revision: preferences.revision, subscription: recipient.toJSON(),
      });
    } catch (error) {
      lastError = error;
      if (remote?.enabled && !matchesSettings(readRwisAlertSettings())) {
        try { await api('subscription', 'DELETE'); } catch {}
      }
    } finally {
      await refreshRoadWebPush();
    }
  }).finally(finishBackgroundSetup);
}

export async function removeRoadWebPush() {
  return withPushLock(async () => {
    if (credential()) {
      try { await api('subscription?remove=1', 'DELETE'); }
      catch (error) { if (error.message !== 'INSTALLATION_REQUIRED') throw error; }
    }
    clearRwisAlertSettings();
    localStorage.removeItem(credentialKey);
    localStorage.removeItem(statusKey);
    lastError = null;
    try {
      const current = await browserSubscription();
      await current?.unsubscribe();
    } finally {
      await refreshRoadWebPush();
    }
  });
}

export async function testRoadWebPush() {
  const result = await api('test', 'POST');
  if (result.state === 'accepted') return '푸시 서비스에 시험 알림이 접수됐습니다. 이 기기의 알림을 확인해 주세요.';
  if (['sending', 'pending', 'result_unknown'].includes(result.state)) return '시험 전송 상태를 알림 이력에서 확인해 주세요.';
  throw new Error(result.code || 'TEST_FAILED');
}

export async function readRoadWebPushHistory() {
  return credential() ? (await api('history')).events : [];
}
