import { apiUrl } from './config.js';

const MINUTE = 60000;
const CURSOR_KEY = 'weather-watch:official-warning-notice-cursor:v1';
const kstNoticeTime = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

export function warningNoticeTitle(event, now = Date.now()) {
  const isClear = ['해제', '대치해제', '변경해제'].includes(event.action);
  const pending = event.effectiveAt > now ? ' 예정' : '';
  if (event.action === '해제' && event.level === '예비특보') return `${event.kind} 예비특보 취소${pending}`;
  const warning = event.level === '예비특보' ? `${event.kind} 예비특보` : `${event.kind}${event.level}`;
  if (event.previousLevel) {
    const levels = ['예비특보', '주의보', '경보'];
    const action = levels.indexOf(event.level) > levels.indexOf(event.previousLevel) ? '격상' : '하향';
    return `${warning} ${action}${pending}`;
  }
  return `${warning} ${event.action}${isClear ? pending : ''}`;
}

export function warningHealthText(health) {
  if (!health) return '특보 수집 상태 확인 중';
  const last = Number.isFinite(health.lastCompleteAt) ? kstNoticeTime.format(health.lastCompleteAt) : '미수신';
  return `${health.delayed ? '특보 확인 지연' : '특보 확인'} · 마지막 정상 수신 ${last} · 24시간 미복구 ${health.unresolved}회`;
}

function renderNotices(container, report) {
  const rows = report.events;
  const list = container.querySelector('ul');
  const lastStamp = Number.isFinite(report.lastReceivedAt) ? ` · 수신 ${kstNoticeTime.format(report.lastReceivedAt)}` : '';
  const status = report.status === 'complete' ? ` · ${rows.length}건` : ' · 수신 지연';
  container.querySelector('summary').textContent = `기상청 특보 통보 이력${status}`;
  container.querySelector('p').textContent = `대설·호우·태풍 · 최근 24시간${lastStamp}`;
  list.replaceChildren(...rows.map(event => {
    const li = document.createElement('li');
    li.textContent = `${event.region} ${warningNoticeTitle(event)} · 발표 ${kstNoticeTime.format(event.announcedAt)} · 발효 ${kstNoticeTime.format(event.effectiveAt)}`;
    return li;
  }));
}

export function startOfficialWarningNotices(container, { cursorKey = CURSOR_KEY, onNotice = () => {}, onStatus = () => {} } = {}) {
  if (!container) return;
  const healthLine = document.getElementById('warningCollectionHealth');
  let busy = false;
  let cursor = null;
  let noticeTimeout;
  const refresh = async () => {
    if (document.hidden || busy) return;
    busy = true;
    try {
      const response = await fetch(apiUrl('/api/alert-collection/warning-notices'), { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error('특보 통보 이력 응답 오류');
      const report = await response.json();
      if (!report?.ok || !Array.isArray(report.events) || !Number.isSafeInteger(report.cursor)) throw new Error('특보 통보 이력 형식 오류');
      renderNotices(container, report);
      if (healthLine) healthLine.textContent = warningHealthText(report.warningHealth);
      const ready = report.status === 'complete' && Number.isFinite(report.lastReceivedAt)
        && Date.now() - report.lastReceivedAt < 3 * MINUTE;
      onStatus(ready);
      if (!ready) {
        container.querySelector('summary').textContent = '기상청 특보 통보 이력 · 수신 지연';
        return;
      }
      const notify = () => {
        try {
          for (const key of [cursorKey, 'weather-watch:official-warning-notice-cursor:rwis:v1']) {
            const stored = localStorage.getItem(key);
            if (stored !== null) cursor = Math.max(cursor ?? 0, Number(stored) || 0);
          }
        } catch {}
        const fresh = cursor === null ? [] : report.events.filter(event => event.id > cursor);
        cursor = Math.max(cursor ?? 0, report.cursor);
        try { localStorage.setItem(cursorKey, String(cursor)); } catch {}
        const notices = fresh.filter(event => event.action !== '대치해제' || !fresh.some(replacement =>
          replacement.previousLevel === event.level && replacement.regionCode === event.regionCode
          && replacement.kind === event.kind && replacement.announcedAt === event.announcedAt));
        if (notices.length) {
          const banner = document.getElementById('officialWarningNoticeStatus');
          if (banner) {
            banner.textContent = `새 특보 통보 ${notices.length}건 · ${notices[0].region} ${warningNoticeTitle(notices[0])}`;
            clearTimeout(noticeTimeout);
            noticeTimeout = setTimeout(() => { banner.textContent = ''; }, 20000);
          }
          onNotice(notices);
        }
      };
      if (navigator.locks) await navigator.locks.request(cursorKey, notify);
      else notify();
    } catch {
      if (healthLine) healthLine.textContent = '특보 수집 상태 확인 지연';
      onStatus(false);
      container.querySelector('summary').textContent = '기상청 특보 통보 이력 · 수신 지연';
    } finally {
      busy = false;
    }
  };
  document.addEventListener('visibilitychange', refresh);
  setInterval(refresh, MINUTE);
  refresh();
}
