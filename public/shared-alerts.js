import { apiUrl } from './config.js';
import { branchAlertItems, LEVEL_NAME, RWIS_MASTER, WATCH_WARNING_REGIONS } from './rwis-data.js';

const minute = 60000;
const clock = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
const dateClock = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});
const zoneNames = new Map(RWIS_MASTER.zones.map(zone => [zone.suffix, zone.name]));

export function sharedIceAlertItems(zones, report, delayed = false) {
  return branchAlertItems(zones).map(item => {
    const zone = report.zones[item.id.split(':')[1]];
    if (zone?.referenceOnly && !delayed && !zone.held) {
      return { ...item, iceLevel: null, referenceLevel: zone.level };
    }
    if (!zone || delayed || zone.held || (zone.level >= 2 ? !zone.notifiable && !zone.recoveryBaseline : zone.complete === false)) {
      return { ...item, iceLevel: null, heldLevel: zone?.level >= 2 ? zone.level : null };
    }
    return {
      ...item,
      referenceTime: Number.isFinite(zone.slot) ? new Date(zone.slot).toISOString() : '',
      escalatedAt: Number.isFinite(zone.since) ? new Date(zone.since).toISOString() : '',
      recoveryBaseline: zone.recoveryBaseline === true,
      episodeId: zone.episodeId,
      eventId: zone.eventId,
      episodeFromLevel: zone.fromLevel
    };
  });
}

export function sharedWarnings(report, delayed = false) {
  const stale = delayed || report.sources.warnings.stale;
  return {
    ok: true,
    stale,
    warningsConfirmed: !stale && Boolean(report.sources.warnings.lastReceivedAt),
    items: Object.fromEntries(WATCH_WARNING_REGIONS.map(({ id, name }) => [
      id, { name, warnings: report.warnings.filter(warning => warning.region === name) }
    ]))
  };
}

function appendLine(list, text) {
  const li = document.createElement('li');
  li.textContent = text;
  list.append(li);
}

export function sharedAlertTimes(report, delayed, { showWarningTime = true, showWarningDelay = true } = {}) {
  if (!report) return [];
  const { warnings, fsm, frg, vir } = report.sources;
  const entries = [
    ...(showWarningTime ? [['특보', warnings, warnings.lastReceivedAt, showWarningDelay]] : []),
    ['살얼음', fsm, fsm.lastReceivedSlot],
    ...(vir ? [['가시거리', vir, vir.lastReceivedSlot]] : []),
    ['012 분석', frg, frg.lastReceivedSlot]
  ];
  return entries.map(([name, source, stamp, showDelay = true]) => {
    const time = Number.isFinite(stamp) ? clock.format(stamp) : '—';
    const qualifier = !showDelay ? '' : delayed || source.stale ? ' 지연' : source.status === 'partial' ? ' 일부 결측' : '';
    return `${name} ${time}${qualifier}`;
  });
}

export function renderSharedAlerts(target, report, delayed, { showWarningTime = true } = {}) {
  if (!target) return;
  target.hidden = !report;
  if (!report) return;
  const status = target.querySelector('[data-alert-status]');
  const currentList = target.querySelector('[data-alert-current]');
  const endedList = target.querySelector('[data-alert-ended]');
  const { warnings, fsm, frg, vir } = report.sources;
  status.textContent = sharedAlertTimes(report, delayed, { showWarningTime }).join(' · ');

  currentList.replaceChildren();
  for (const warning of report.warnings) {
    const state = warning.isFutureEffective ? '발효 예정' : '발효 중';
    const held = delayed || warnings.stale || warning.missingSince ? ' · 직전 확인' : '';
    appendLine(currentList, `${warning.regKo} ${warning.title} · ${state}${held}`);
  }
  for (const [zone, ice] of Object.entries(report.zones)) {
    if (ice.level >= 2) appendLine(currentList,
      `${zoneNames.get(zone)} ${LEVEL_NAME[ice.level]} · ${ice.source === 'FRG' ? '자체예측 참고' : ice.source}${ice.held || delayed ? ' · 직전 확인' : ''}`);
  }
  for (const [zone, visibility] of Object.entries(report.visibilityZones || {})) {
    if (visibility.level >= 2) appendLine(currentList,
      `${zoneNames.get(zone)} 가시거리 ${LEVEL_NAME[visibility.level]} · RWIS VIR${visibility.held || delayed ? ' · 직전 확인' : ''}`);
  }
  const activeCount = currentList.children.length;
  if (!activeCount) {
    appendLine(currentList, delayed || warnings.stale || fsm.stale || frg.stale || vir?.stale
      ? '발효 상태 확인 지연' : '마지막 확인 기준 발효 경보 없음');
  }

  endedList.replaceChildren();
  for (const record of report.ended) {
    const prev = record.data.previous;
    if (!prev) continue;
    const time = dateClock.format(record.recorded_at);
    if (record.source === 'warnings') {
      appendLine(endedList, `${time} · ${prev.regKo} ${prev.title} 목록에서 사라짐 확인`);
    } else {
      const direction = prev.direction === 'E' ? ' 대구방향' : prev.direction === 'S' ? ' 광주방향' : '';
      appendLine(endedList, `${time} · ${zoneNames.get(prev.zone)}${direction} ${LEVEL_NAME[prev.level]} 종료 확인 · ${record.source.toUpperCase()}`);
    }
  }
  target.querySelector('.shared-alert-history-label').textContent = `경보 ${activeCount}건 · 종료 ${endedList.children.length}건`;
  if (!endedList.children.length) appendLine(endedList, '최근 24시간에 확인된 종료 이력 없음');
}

function createCollectorNotice(notice) {
  const pinAfter = 20 * minute;
  let previousState;
  let hideTimer, pinTimer;
  return (report, delayed) => {
    if (!notice) return;
    const warnings = report?.sources.warnings;
    const outage = delayed && (report?.schedulerOverdue && report.scheduler
      ? '경보 수집 3분 초과 지연 · 기상청 특보 직접 확인'
      : '경보 수집 확인 불가 · 기상청 특보 직접 확인');
    // Cursor changes and late backfills do not restart the same reception gap.
    const completed = warnings?.lastCompleteAt ?? warnings?.lastReceivedAt;
    const state = outage || (warnings?.stale ? (completed ?? 'unknown') : 'healthy');
    if (state === previousState) return;
    previousState = state;
    clearTimeout(hideTimer);
    clearTimeout(pinTimer);
    const label = notice.querySelector('span');
    notice.hidden = !outage && !warnings?.stale;
    if (outage || notice.hidden) {
      label.textContent = outage || '';
      return;
    }
    const pin = () => {
      label.textContent = '기상특보 20분 이상 수신 지연 · 기상청 특보 직접 확인';
      notice.hidden = false;
    };
    const age = Number.isFinite(completed) && completed > 0 ? Math.max(0, Date.now() - completed) : 0;
    if (age >= pinAfter) return pin();
    label.textContent = '기상특보 수신 지연 · 기상청 특보 직접 확인';
    notice.hidden = false;
    const remaining = pinAfter - age;
    if (remaining > 10_000) hideTimer = setTimeout(() => { notice.hidden = true; }, 10_000);
    pinTimer = setTimeout(pin, remaining);
  };
}

export function startSharedAlertFeed(onChange) {
  let report = null;
  let mode = 'checking';
  let delayed = false;
  let running = false;
  let timer;
  let lastCursor = -1;
  const updateNotice = createCollectorNotice(document.getElementById('collectorNotice'));
  const publish = () => {
    updateNotice(report, delayed);
    onChange({ report, mode, delayed });
  };
  const refresh = async () => {
    if (document.hidden || running) return;
    running = true;
    clearTimeout(timer);
    try {
      const headers = report ? { 'If-None-Match': `"${report.version}"` } : {};
      const response = await fetch(apiUrl('/api/alert-collection/dashboard'), {
        headers,
        cache: 'no-store',
        signal: AbortSignal.timeout(5000)
      });
      if (response.status === 204) {
        const changed = mode !== 'legacy' || delayed;
        mode = 'legacy';
        report = null;
        delayed = false;
        lastCursor = -1;
        if (changed) publish();
      } else if (response.status === 304 && report) {
        if (delayed !== Boolean(report.schedulerOverdue)) {
          delayed = Boolean(report.schedulerOverdue);
          publish();
        }
      } else {
        if (!response.ok) throw new Error('shared alerts unavailable');
        const next = await response.json();
        if (!(next.ok && next.sources?.warnings && next.sources.fsm && next.sources.frg && next.zones
          && Array.isArray(next.warnings) && Array.isArray(next.ended) && /^[a-f0-9]{64}$/.test(next.version)
          && Number.isSafeInteger(next.cursor) && next.cursor >= lastCursor)) throw new Error('invalid alert snapshot');
        lastCursor = next.cursor;
        mode = 'shared';
        delayed = Boolean(next.schedulerOverdue);
        report = next;
        publish();
      }
    } catch {
      if (report) {
        if (!delayed) {
          delayed = true;
          publish();
        }
      } else if (mode !== 'legacy' || !delayed) {
        mode = 'legacy';
        delayed = true;
        publish();
      }
    } finally {
      running = false;
      timer = setTimeout(refresh, mode === 'legacy' ? minute : report?.sources.warnings.stale || delayed ? 30000 : minute);
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh();
  });
  refresh();
}
