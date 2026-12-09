import { apiUrl } from './config.js';
import { isReplacedWarningNotice, isWarningNoticeClear, warningNoticeTimeLabel, warningNoticeTitle } from './rwis-scope.js?v=warning-clear';

export { warningNoticeTitle };

const MINUTE = 60000;
const CURSOR_KEY = 'weather-watch:official-warning-notice-cursor:v1';
const kstNoticeTime = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

export function warningHealthSummary(health, unavailable = false) {
  const stamp = Number.isFinite(health?.lastCompleteAt)
    ? new Date(health.lastCompleteAt + 9 * 60 * MINUTE).toISOString() : '';
  const delayed = unavailable || health?.delayed === true;
  return {
    delayed,
    status: delayed ? '특보 수신 지연' : health ? '특보' : '특보 수신 확인 중',
    last: stamp ? `마지막 정상 수신 ${stamp.slice(5, 10)} ${stamp.slice(11, 16)}` : '마지막 정상 수신 —',
    gaps: Number.isInteger(health?.unresolved) ? `최근 24시간 미복구 ${health.unresolved}회` : ''
  };
}

export function warningHealthText(health, unavailable = false) {
  const { status, last, gaps } = warningHealthSummary(health, unavailable);
  return [status, last, gaps].filter(Boolean).join(' · ');
}

export function renderOfficialWarningNotices(container, report) {
  const rows = report.events;
  const list = container.querySelector('ul');
  const lastStamp = Number.isFinite(report.lastReceivedAt) ? ` · 수신 ${kstNoticeTime.format(report.lastReceivedAt)}` : '';
  const status = report.status === 'complete' ? ` · ${rows.length}건` : ' · 수신 지연';
  container.querySelector('summary').textContent = `기상청 특보 통보 이력${status}`;
  container.querySelector('p').textContent = `대설·호우·태풍 · 최근 24시간${lastStamp}`;
  list.replaceChildren(...rows.map(event => {
    const li = document.createElement('li');
    li.textContent = `${event.region} ${warningNoticeTitle(event)} · 발표 ${kstNoticeTime.format(event.announcedAt)} · ${warningNoticeTimeLabel(event)} ${kstNoticeTime.format(event.effectiveAt)}`;
    return li;
  }));
}

function deviceWarningEnabled(deviceAlerts) {
  if (globalThis.Notification?.permission !== 'granted') return false;
  if (typeof deviceAlerts === 'function') {
    if (!deviceAlerts()) return false;
  } else {
    const settings = JSON.parse(localStorage.getItem('weather-watch:settings:v2') || '{}');
    if (!deviceAlerts || settings?.desktopNotify === false) return false;
  }
  const push = JSON.parse(localStorage.getItem('bionda:push:active:v1') || '{}');
  const now = Date.now();
  return !(push?.enabled && push.categories?.includes('warning') && push.verifiedUntil > now &&
    (!push.endsAt || push.endsAt > now));
}

async function showDeviceWarning(notices, deviceAlerts) {
  const latest = notices[0];
  const now = Date.now();
  const titles = notices.map(event => warningNoticeTitle(event, now));
  const single = notices.length === 1;
  const groupTitle = titles.every(title => title === titles[0]) ? titles[0]
    : isWarningNoticeClear(latest) ? '기상특보 해제·취소' : '기상특보 발효·변경';
  const icon = isWarningNoticeClear(latest) ? '✅' : !notices.every(event => event.kind === latest.kind) ? '📢'
    : ({ 대설: '🌨️', 호우: '🌧️', 태풍: '🌀' }[latest.kind] || '📢');
  const title = icon + ' ' + (single ? `${latest.region} ${titles[0]}` : `${groupTitle} · ${notices.length}건`);
  const time = event => kstNoticeTime.format(Number.isFinite(event.effectiveAt) ? event.effectiveAt : event.announcedAt);
  const body = single
    ? `⏰ 기상청 특보 · ${warningNoticeTimeLabel(latest)} ${time(latest)} KST`
    : notices.map((event, index) => `📍 ${event.region} ${titles[index]} · ${time(event)} KST`).join('\n');
  const path = './diagnostics.html#officialWarningNotices';
  const options = { body,
    icon: './apple-touch-icon.png', tag: 'bionda-warning-' + String(latest.key || latest.id).replaceAll('|', '-'),
    timestamp: latest.announcedAt, data: { path } };
  try {
    if (!deviceWarningEnabled(deviceAlerts)) return;
    const worker = navigator.serviceWorker;
    if (worker) {
      const registration = await worker.register(new URL('./road-push-sw.js', import.meta.url));
      const active = registration.active ? registration : await worker.ready;
      if (deviceWarningEnabled(deviceAlerts)) await active.showNotification(title, options);
      return;
    }
  } catch { /* Fall back to the page notification API on supported browsers. */ }
  try {
    if (!deviceWarningEnabled(deviceAlerts)) return;
    const notification = new Notification(title, options);
    notification.onclick = () => { location.href = path; };
  } catch { /* In-page alerts remain available when the device declines a notification. */ }
}

export function startOfficialWarningNotices(container, {
  cursorKey = CURSOR_KEY, deviceAlerts = false, onNotice = () => {}, onStatus = () => {}, onHealth = () => {}
} = {}) {
  const watchingSince = Date.now();
  let busy = false;
  let delayedAtStartup = false;
  let cursor = null;
  let lastHealth = null;
  const publishHealth = (unavailable = false) => {
    onHealth(lastHealth, unavailable);
  };
  const refresh = async () => {
    if (document.hidden || busy) return;
    busy = true;
    try {
      const response = await fetch(apiUrl('/api/alert-collection/warning-notices'), { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error('특보 통보 이력 응답 오류');
      const report = await response.json();
      if (!report?.ok || !Array.isArray(report.events) || !Number.isSafeInteger(report.cursor)) throw new Error('특보 통보 이력 형식 오류');
      if (container) renderOfficialWarningNotices(container, report);
      if (report.warningHealth) lastHealth = report.warningHealth;
      publishHealth(!report.warningHealth);
      const ready = report.status === 'complete' && Number.isFinite(report.lastReceivedAt)
        && Date.now() - report.lastReceivedAt < 3 * MINUTE;
      onStatus(ready);
      if (!ready) {
        if (cursor === null) delayedAtStartup = true;
        if (container) container.querySelector('summary').textContent = '기상청 특보 통보 이력 · 수신 지연';
        return;
      }
      const notify = () => {
        try {
          for (const key of [cursorKey, 'weather-watch:official-warning-notice-cursor:rwis:v1']) {
            const stored = localStorage.getItem(key);
            if (stored !== null) cursor = Math.max(cursor ?? 0, Number(stored) || 0);
          }
        } catch {}
        const fresh = cursor === null
          ? (delayedAtStartup ? report.events.filter(event => event.announcedAt >= watchingSince) : [])
          : report.events.filter(event => event.id > cursor);
        cursor = Math.max(cursor ?? 0, report.cursor);
        try { localStorage.setItem(cursorKey, String(cursor)); } catch {}
        const now = Date.now();
        const notices = fresh.filter(event => Number.isFinite(event.announcedAt) && event.announcedAt <= now &&
          now - event.announcedAt < 30 * MINUTE && !isReplacedWarningNotice(event, fresh));
        if (notices.length) {
          if (deviceAlerts) {
            const releases = notices.filter(isWarningNoticeClear);
            const updates = notices.filter(event => !isWarningNoticeClear(event));
            if (updates.length) void showDeviceWarning(updates, deviceAlerts);
            if (releases.length) void showDeviceWarning(releases, deviceAlerts);
          }
          onNotice(notices);
        }
      };
      if (navigator.locks) await navigator.locks.request(cursorKey, notify);
      else notify();
    } catch {
      if (cursor === null) delayedAtStartup = true;
      publishHealth(true);
      onStatus(false);
      if (container) container.querySelector('summary').textContent = '기상청 특보 통보 이력 · 수신 지연';
    } finally {
      busy = false;
    }
  };
  document.addEventListener('visibilitychange', refresh);
  setInterval(refresh, MINUTE);
  refresh();
}
