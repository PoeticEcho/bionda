export const RWIS_SECTIONS = [
  {"suffix": "160", "startKm": 95.0, "endKm": 97.3, "name": "함양IC–함양JC", "nearIds": [], "nearNames": []},
  {"suffix": "170", "startKm": 97.3, "endKm": 121.1, "name": "함양JC–거창IC", "nearIds": [], "nearNames": []},
  {"suffix": "180", "startKm": 121.1, "endKm": 131.1, "name": "거창IC–가조IC", "nearIds": [], "nearNames": []},
  {"suffix": "190", "startKm": 131.1, "endKm": 146.4, "name": "가조IC–해인사IC", "nearIds": [], "nearNames": []},
  {"suffix": "200", "startKm": 146.4, "endKm": 152.9, "name": "해인사IC–고령IC", "nearIds": [], "nearNames": []},
  {"suffix": "210", "startKm": 152.9, "endKm": 165.52, "name": "고령IC–동고령IC", "nearIds": [], "nearNames": []},
  {"suffix": "220", "startKm": 165.52, "endKm": 166.99, "name": "동고령IC–고령JC", "nearIds": ["p50", "p51", "p52"], "nearNames": ["기산2교", "기족교", "고령분기점_광주대구"]},
  {"suffix": "230", "startKm": 166.99, "endKm": 176.0, "name": "고령JC–옥포JC", "nearIds": [], "nearNames": []}
];

// 8개 RWIS 구간 ↔ 기존 기상청 도로기상관측소(/api/road-obs, /api/road-risk) & 15개 단기예보(/api/short-term-12) 연계 매핑
// - stnIds: 구간 내부 실설치 관측소 (012 도로위험 FRG 폴백 및 격상 알림 스코프 엄격 유지)
// - nearStnIds: 내부 관측소가 없는 구간(180·200·220)의 최단거리 인접 관측소 참고 시계열(노면·기온·스파크라인 표시 전용, 경보 격상 미사용)
export const ZONE_INTEGRATION_MAP = {
  '160': { county: '함양군', stnIds: ['14206'], nearStnIds: [], regionIds: ['hamyang', 'jigok'] },
  '170': { county: '함양·거창군', stnIds: ['14409', '14207'], nearStnIds: [], regionIds: ['sudong', 'namsang', 'geochang'] },
  '180': { county: '거창군', stnIds: [], nearStnIds: ['14208', '14207'], regionIds: ['geochang', 'namha', 'gajo'] },
  '190': { county: '거창·합천군', stnIds: ['14208'], nearStnIds: [], regionIds: ['gajo', 'gaya', 'yaro'] },
  '200': { county: '합천·고령군', stnIds: [], nearStnIds: ['14209', '14208'], regionIds: ['yaro', 'ssangnim'] },
  '210': { county: '고령군', stnIds: ['14209'], nearStnIds: [], regionIds: ['daegaya', 'gaejin', 'seongsan'] },
  '220': { county: '고령군', stnIds: [], nearStnIds: ['14103', '14209'], regionIds: ['seongsan'] },
  '230': { county: '달성군', stnIds: ['14103', '14410'], nearStnIds: [], regionIds: ['nongong', 'okpo'] }
};

// KMA wrn_reg.php 기준 고령지사 관할 5개 특보구역 (일반 시·군이 아닌 세부 특보구역 코드 정밀 매칭)
export const WATCH_WARNING_REGIONS = [
  { id: 'hamyang', name: '함양중부', countyName: '함양군', shortName: '함양중부', zoneSuffix: '160', regId: 'L1083210', parentRegId: 'L1083200', lat: 35.566, lon: 127.774 },
  { id: 'geochang', name: '거창군남부', countyName: '거창군', shortName: '거창군남부', zoneSuffix: '170', regId: 'L1083320', parentRegId: 'L1083300', lat: 35.644, lon: 127.910 },
  { id: 'hapcheon', name: '합천군서북부', countyName: '합천군', shortName: '합천군서북부', zoneSuffix: '190', regId: 'L1083410', parentRegId: 'L1083400', lat: 35.706, lon: 128.168 },
  { id: 'goryeong', name: '고령군', countyName: '고령군', shortName: '고령군', zoneSuffix: '210', regId: 'L1070800', parentRegId: 'L1070800', lat: 35.728, lon: 128.263 },
  { id: 'dalseong', name: '달성군남부', countyName: '달성군', shortName: '달성군남부', zoneSuffix: '230', regId: 'L1140220', parentRegId: 'L1140200', lat: 35.697, lon: 128.447 }
];

export function matchWatchedWarningZone(warning) {
  if (!warning) return null;
  const regId = String(warning.regId || warning.regionCode || '').trim();
  const regKo = String(warning.regKo || warning.region || '').replace(/\s+/g, '');
  return WATCH_WARNING_REGIONS.find(zone =>
    (regId && regId === zone.regId) || (regKo && regKo === zone.name)
  ) || WATCH_WARNING_REGIONS.find(zone =>
    (regKo && regKo === zone.countyName) || (!regKo && regId && regId === zone.parentRegId)
  ) || null;
}

// Keep actual station timestamps, including tm=0 (sensor unavailable).
export function mergeRoadReadings(previous, next, now = Date.now()) {
  if (!next?.stations) return next;
  const at = (row, batch) => String(row.tm ?? row.tm1 ?? batch.tm1 ?? '');
  const before = new Map((previous?.stations || []).map(row => [String(row.stnId), row]));
  const fresh = stamp => {
    if (!/^\d{12}$/.test(stamp)) return false;
    const age = now - Date.parse(`${stamp.slice(0,4)}-${stamp.slice(4,6)}-${stamp.slice(6,8)}T${stamp.slice(8,10)}:${stamp.slice(10)}:00+09:00`);
    return age >= -60000 && age <= 900000;
  };
  const stations = next.stations.map(row => {
    const old = before.get(String(row.stnId));
    if (!old || row.stnId == null || !fresh(at(old, previous))) return row;
    const stamp = at(row, next);
    if (stamp === '0') return row;
    if (at(old, previous) > stamp) return { ...old, tm: at(old, previous), held: true };
    if (stamp !== at(old, previous)) return row;
    const merged = { ...row };
    for (const key of ['roadTemp', 'temp', 'humidity', 'visibility', 'surfaceCode', 'surfaceState']) {
      if (merged[key] == null && old[key] != null) merged[key] = old[key];
    }
    return merged;
  });
  if (previous?.tm1 > next.tm1 && fresh(previous.tm1)) return { ...previous, stale: true };
  return { ...next, stations };
}

// Station coverage is independent of the age of the route feed. A bridge
// without TA still counts when TR1 is valid, but TA alone cannot replace TR1.
export function summarizeRoadObservations(ro, nowMs = Date.now()) {
  const list = Array.isArray(ro) ? ro : ro?.stations;
  if (!Array.isArray(list) || !list.length) {
    return { status: 'critical', error: ro?.error || '도로관측 미수신' };
  }
  const ids = [...new Set(Object.values(ZONE_INTEGRATION_MAP).flatMap(zone => zone.stnIds))];
  const stamp = row => row?.tm ?? row?.tm1;
  const tm1 = ro.tm1 || list.map(stamp).filter(t => /^\d{12}$/.test(t)).sort().at(-1) || null;
  const time = String(tm1);
  const ms = /^\d{12}$/.test(time)
    ? Date.parse(`${time.slice(0,4)}-${time.slice(4,6)}-${time.slice(6,8)}T${time.slice(8,10)}:${time.slice(10,12)}:00+09:00`)
    : NaN;
  const ageMinutes = Number.isFinite(ms) ? Math.round((nowMs - ms) / 60000) : null;
  const current = list.filter(s => stamp(s) == null || String(stamp(s)) === time);
  const missing = ids.filter(id => !current.some(s => String(s?.stnId) === id && Number.isFinite(s.roadTemp) && s.roadTemp > -80));
  const stale = Boolean(ro.stale);
  const unavailable = Boolean(ro.missingBatchTm);
  const held = stale || unavailable || Boolean(ro.servedFromLastGood);
  const ageMs = nowMs - ms;
  const lifetimeMs = 15 * 60000;
  const expired = held && !(ageMs >= 0 && ageMs <= lifetimeMs);
  const delayed = held || ageMinutes === null || ageMinutes < -1 || ageMinutes > 12;
  return {
    status: expired || missing.length === ids.length ? 'critical' : delayed || missing.length ? 'degraded' : 'healthy',
    tm1, ageMinutes, stale, totalStations: list.length,
    ageSeconds: Number.isFinite(ageMs) ? Math.floor(ageMs / 1000) : null,
    latestBranchStationsActive: unavailable ? 0 : held ? null : ids.length - missing.length,
    ...(held ? { expired, remainingSeconds: expired ? 0 : Math.floor((lifetimeMs - ageMs) / 1000) } : {}),
    ...(ro.servedFromLastGood ? { servedFromLastGood: !expired } : {}),
    ...(unavailable ? { missingBatchTm: ro.missingBatchTm } : {}),
    branchStationsExpected: ids.length, branchStationsActive: ids.length - missing.length,
    missingRoadStationIds: missing, delayed,
    reasonCodes: [
      ...(expired ? ['ROAD_BACKUP_EXPIRED'] : []),
      ...(unavailable ? ['ROAD_BATCH_MISSING'] : []),
      ...(delayed ? ['ROAD_OBS_DELAYED'] : []),
      ...(missing.includes('14208') ? ['KMA_14208_MISSING'] : []),
      ...(missing.some(id => id !== '14208') ? ['ROAD_STATION_MISSING'] : [])
    ]
  };
}

export function summarizeRoadFetchFailure(previous, error, now = Date.now()) {
  const report = summarizeRoadObservations({ ...previous, stale: true, servedFromLastGood: true }, now);
  const usable = Boolean(report.branchStationsActive && !report.expired);
  return {
    ...(usable ? report : { status: 'critical' }), servedFromLastGood: usable, error,
    reasonCodes: ['ROAD_OBS_FETCH_FAILED', ...(usable ? report.reasonCodes : [])]
  };
}

export function summarizeRwisHealth(raw, nowMs = Date.now()) {
  const rwis = raw?.rwis || raw;
  if (!raw?.ok || !Array.isArray(rwis?.zones)) {
    return { status: 'degraded', error: raw?.message || raw?.error || 'RWIS 지연' };
  }
  const timestamp = value => {
    if (typeof value === 'number') return value;
    if (!/^\d{12}$/.test(String(value))) return Date.parse(value);
    return Date.parse(`${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(8, 10)}:${value.slice(10, 12)}:00+09:00`);
  };
  const frTm = rwis.tm?.FR || (typeof rwis.tm === 'string' ? rwis.tm : null);
  const vrTm = rwis.tm?.VR || null;
  const frMs = timestamp(frTm);
  const vrMs = timestamp(vrTm);
  const expectedZoneCount = Object.keys(ZONE_INTEGRATION_MAP).length * 2;
  const evaluate = (code, field, ms, ageLimit) => {
    const ageMinutes = Number.isFinite(ms) ? Math.round((nowMs - ms) / 60000) : null;
    const zoneCount = rwis.zones.filter(zone => {
      const value = zone[field];
      return Number.isInteger(value?.level) && value.level >= 0 && value.level <= 3 &&
        (value.totalLinks == null || (value.totalLinks > 0 && value.knownLinks === value.totalLinks));
    }).length;
    const details = rwis.sources?.[code];
    const unavailable = ageMinutes === null || zoneCount === 0 || details?.status === 'unavailable';
    const fallback = rwis.tmFallback?.[code] === true || ['fallback', 'held'].includes(details?.status) || rwis.stale === true;
    const status = unavailable ? 'unavailable' : fallback ? 'fallback' :
      (ageMinutes < -1 || ageMinutes > ageLimit || zoneCount < expectedZoneCount) ? 'degraded' : 'current';
    return { status, ageMinutes, zoneCount, error: details?.error || null };
  };
  const fr = evaluate('FR', 'fsm', frMs, 25);
  const vr = evaluate('VR', 'vir', vrMs, 35);
  return {
    status: fr.status === 'current' && vr.status === 'current' ? 'healthy' : 'degraded',
    frTm, vrTm, fr, vr, ageMinutes: fr.ageMinutes, expectedZoneCount, zoneCount: rwis.zones.length,
    vrLagMinutes: Number.isFinite(frMs) && Number.isFinite(vrMs) ? Math.round((frMs - vrMs) / 60000) : null
  };
}

export function summarizeAlertCollector(report, nowMs = Date.now()) {
  if (!report?.ok) return { status: 'critical', currentStatus: 'critical', backlogStatus: 'unknown',
    reasonCodes: ['COLLECTOR_UNAVAILABLE'], error: '예약 수집 상태 확인 불가', impact: '상시 수집·알림 확인 불가' };
  const overdue = reference => !Number.isFinite(reference) || nowMs - reference > 180000;
  const sources = Object.fromEntries(Object.entries(report.sources || {}).map(([name, head]) => [
    name, { status: head.status, stale: Boolean(head.stale), expectedSlot: head.expectedSlot,
      lastCompleteSlot: head.lastCompleteSlot ?? null, lastCompleteAt: head.lastCompleteAt ?? null,
      consecutiveFailures: head.consecutiveFailures || 0 }
  ]));
  const lateSource = Object.values(sources).some(head => head.status === 'failed'
    || (head.stale && (!Number.isFinite(head.lastCompleteSlot) || head.expectedSlot - head.lastCompleteSlot > 5 * 60000)));
  const notices = report.warningNotices;
  const health = report.warningHealth;
  const age = Number.isFinite(health?.lastCompleteAt) ? nowMs - health.lastCompleteAt : null;
  const reasonCodes = [];
  if (overdue(report.scheduler)) reasonCodes.push('SCHEDULER_OVERDUE');
  if (lateSource) reasonCodes.push('SOURCE_DELAYED');
  if (notices?.status !== 'complete' || overdue(notices?.lastReceivedAt)) reasonCodes.push('NOTICE_DELAYED');
  if (age > 600000) reasonCodes.push('WARNING_OVERDUE');
  else if (!health || health.delayed) reasonCodes.push('WARNING_UNCONFIRMED');
  const critical = reasonCodes.includes('WARNING_OVERDUE') || reasonCodes.includes('SCHEDULER_OVERDUE');
  const status = critical ? 'critical' : reasonCodes.length ? 'degraded' : 'healthy';
  const backlogStatus = health?.unresolved > 0 ? 'degraded' : health ? 'healthy' : 'unknown';
  const warningBacklogOnly = status === 'healthy' && backlogStatus === 'degraded';
  return { status, currentStatus: status, backlogStatus, reasonCodes, warningAgeMs: age,
    impact: critical ? '현재 경보 확인 불가' : reasonCodes.length ? '일부 경보 확인 지연' : '현재 수신 영향 없음',
    warningBacklogOnly, scheduler: report.scheduler, warningHealth: health,
    ...(report.warningRecovery ? { warningRecovery: report.warningRecovery } : {}), warningNotices: notices, sources };
}

export function isWarningNoticeClear(event) {
  return ['해제', '대치해제', '변경해제'].includes(event.action);
}

export function warningNoticeTimeLabel(event) {
  if (event.action === '해제' && event.level === '예비특보') return '취소';
  return isWarningNoticeClear(event) ? '해제' : '발효';
}

export function warningNoticeTitle(event, now = Date.now()) {
  const pending = event.effectiveAt > now ? ' 예정' : '';
  if (event.action === '해제' && event.level === '예비특보') return `${event.kind} 예비특보 취소${pending}`;
  const warning = event.level === '예비특보' ? `${event.kind} 예비특보` : `${event.kind}${event.level}`;
  if (event.previousLevel) {
    const levels = ['예비특보', '주의보', '경보'];
    const action = levels.indexOf(event.level) > levels.indexOf(event.previousLevel) ? '격상' : '하향';
    return `${warning} ${action}${pending}`;
  }
  return `${warning} ${event.action}${isWarningNoticeClear(event) ? pending : ''}`;
}

export function isReplacedWarningNotice(event, notices) {
  return event.action === '대치해제' && notices.some(replacement =>
    replacement.previousLevel === event.level && replacement.regionCode === event.regionCode
    && replacement.kind === event.kind && replacement.announcedAt === event.announcedAt);
}

export const WEB_ALERT_CATEGORIES = [
  { id: 'ice', label: '도로살얼음' },
  { id: 'warning', label: '기상특보' },
  { id: 'briefing', label: '18시 브리핑' }
];

export function groupBranchNotices(notices) {
  const groups = new Map();
  for (const n of notices) {
    const key = [n.announcedAt, n.effectiveAt, n.kind, n.level, n.action, n.previousLevel].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(n);
  }
  return [...groups.values()];
}

export function branchNoticeText(notices, now) {
  const n = notices[0];
  const clear = isWarningNoticeClear(n);
  const regions = [...new Set(notices.map(item => item.region))];
  const time = at => new Date(at + 9 * 3600000).toISOString().slice(11, 16);
  const name = n.kind + (n.level === '예비특보' ? ' ' : '') + n.level;
  const upgrading = n.previousLevel && ['예비특보', '주의보', '경보'].indexOf(n.level) > ['예비특보', '주의보', '경보'].indexOf(n.previousLevel);
  const icon = clear ? '✅' : upgrading ? '🚨' : ({ 호우: '🌧️', 대설: '🌨️', 태풍: '🌀' }[n.kind] || '📢');
  const label = n.action === '발표' && n.level !== '예비특보' ? name + ' 발효' : warningNoticeTitle(n, now).replace(/ 예정$/, '');
  const schedule = n.effectiveAt > now ? ' 예정' : '';
  const change = n.previousLevel ? ' ' + n.kind + n.previousLevel + ' → ' + name : '';
  const clock = clear && n.announcedAt === n.effectiveAt ? '기상청 ' + time(n.effectiveAt) + ' ' + warningNoticeTimeLabel(n)
    : '기상청 ' + time(n.announcedAt) + ' 발표 · ' + time(n.effectiveAt) + ' ' + warningNoticeTimeLabel(n) + schedule;
  return { title: icon + ' 고령지사 ' + label + schedule + ' · ' + (regions.length === 1 ? regions[0] : regions.length + '곳'),
    body: regions.join(' · ') + change + '\n' + clock };
}


// A failed independent probe can use the exact national snapshot just
// verified by the scheduler. Never promote an older or unconfirmed list.
export function separateWarningProbe(probe, collector, now = Date.now()) {
  const head = collector?.sources?.warnings;
  const checked = Date.parse(probe?.checkedAt);
  if (!probe?.stale || !probe.fromCollector || collector?.currentStatus !== 'healthy'
      || collector.backlogStatus !== 'healthy' || head?.status !== 'complete' || head.stale
      || checked !== head.lastCompleteAt || checked > now || now - checked > 180000) return probe;
  return { ...probe, status: 'healthy', probeStatus: 'degraded', collectorVerified: true };
}

export function summarizeServiceHealth(pipelines) {
  const entries = Object.entries(pipelines);
  const currentStatus = ['critical', 'degraded'].find(status => entries.some(([, item]) => item.status === status)) || 'healthy';
  const reasonCodes = entries.flatMap(([name, item]) => item.status === 'healthy' ? []
    : item.reasonCodes?.length ? item.reasonCodes : [name + '_' + item.status]);
  const backlogStatus = pipelines.alertCollector?.backlogStatus || 'unknown';
  const readStatus = Object.fromEntries(['warnings', 'rwis'].map(name =>
    [name, pipelines[name]?.probeStatus || pipelines[name]?.status || 'unknown']));
  const readDelayOnly = pipelines.alertCollector?.currentStatus === 'healthy' && reasonCodes.length > 0 &&
    reasonCodes.every(code => code === 'warnings_degraded' || code === 'rwis_degraded');
  return {
    overallStatus: currentStatus, currentStatus, backlogStatus, reasonCodes, readStatus,
    // A station gap alone says nothing about scheduler or transport health.
    collectionStatus: pipelines.alertCollector?.currentStatus ?? 'unknown',
    roadCoverageStatus: pipelines.roadObs?.status ?? 'unknown',
    impact: currentStatus === 'healthy' && pipelines.warnings?.collectorVerified
      ? '예약 수집 정상 · 특보 개별 조회 지연' : readDelayOnly ? '예약 수집 정상 · 실시간 조회 지연 또는 결측' : currentStatus === 'critical' ? '핵심 자료 확인 필요'
      : currentStatus === 'degraded' ? '일부 자료 지연 또는 결측' : '현재 수신 영향 없음'
  };
}
