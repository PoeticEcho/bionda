import { RWIS_SECTIONS, warningNoticeTimeLabel, warningNoticeTitle } from '../public/rwis-scope.js';

export const ROAD_PUSH_POLICY = '012-ice-both-v1';
export const PUSH_SECTIONS = new Map(RWIS_SECTIONS.map(section => [section.suffix, section]));
const pushMinute = 60000;

// Match the shared dashboard's published-slot windows, including FSM's normal +9 min publication wait.
const sourceWindow = { FSM: 14 * pushMinute, FRG: 12 * pushMinute };
export const PUSH_FAILURE_GAP = 15 * pushMinute;

export function roadPushObservation(zone, section, now) {
  if (!Number.isInteger(zone?.level) || zone.level < 0 || zone.level > 3 ||
      !Object.hasOwn(sourceWindow, zone.source) || !Number.isFinite(zone.slot) ||
      !Number.isFinite(zone.receivedAt) || zone.slot > now || zone.receivedAt > now ||
      zone.held || now - zone.slot >= sourceWindow[zone.source] ||
      (zone.level < 2 && !zone.complete)) return null;
  return {
    section, level: zone.level, slot: zone.slot, source: zone.source, receivedAt: zone.receivedAt,
    expiresAt: Math.min(zone.slot + sourceWindow[zone.source], zone.receivedAt + 10 * pushMinute),
    snapshotId: zone.snapshotId, complete: zone.complete, routeId: zone.routeId ?? '012', directionScope: 'both',
    sourceRevision: zone.sourceRevision ?? null, quality: zone.quality ?? (zone.complete ? 'complete' : 'partial'),
    reason: zone.reason ?? (zone.source === 'FSM' ? 'fsm_preferred' : 'fsm_both_unavailable')
  };
}

export function roadPushTransition(previous, observation, now) {
  if (!observation || (previous && observation.slot < previous.slot)) return null;
  if (previous && observation.slot === previous.slot) {
    if (previous.uncertain || (previous.source === observation.source && previous.level === observation.level)) return null;
    // No authoritative revision is published for this completed slot.
    return { state: { ...previous, uncertain: true, lastEventId: null }, event: null };
  }
  const trusted = previous && !previous.uncertain && previous.source === observation.source &&
    observation.slot - previous.slot <= PUSH_FAILURE_GAP && now - previous.receivedAt <= PUSH_FAILURE_GAP;
  const from = previous?.level;
  const to = observation.level;
  const raised = to >= 2 && to > from;
  const reduced = from === 3 && to === 2 && observation.complete;
  const cleared = from >= 2 && to < 2 && observation.complete;
  const event = trusted && (raised || reduced || cleared) && observation.expiresAt > now;
  const episodeId = trusted && previous.episodeId && (from >= 2 || to < 2) ? previous.episodeId
    : to >= 2 ? `${ROAD_PUSH_POLICY}-${observation.section}-${observation.slot}` : null;
  const detail = event ? {
    id: `${ROAD_PUSH_POLICY}-${observation.section}-${from}-${to}-${observation.source}-${observation.slot}`,
    ...observation, from, kind: raised ? 'raised' : reduced ? 'reduced' : 'cleared', episodeId, detectedAt: now
  } : null;
  return {
    state: { ...observation, episodeId: to >= 2 ? episodeId : null,
      lastEventId: detail?.id ?? (trusted && from === to ? previous.lastEventId : null) },
    event: detail
  };
}

export function warningPushEvent(notice, receivedAt) {
  const expiresAt = notice.announcedAt + 30 * pushMinute;
  if (expiresAt <= receivedAt) return null;
  return {
    id: 'warning-' + notice.key.replaceAll('|', '-'), kind: 'warning', notice,
    slot: notice.announcedAt, receivedAt, detectedAt: receivedAt, expiresAt
  };
}

export function roadPushPayload(event) {
  if (event.kind === 'test') return {
    v: 1, id: event.id, kind: 'test', title: '[비온다] 시험 알림',
    body: '현재 기기의 Web Push 수신 시험입니다.'
  };
  if (event.kind === 'warning') {
    const { notice } = event;
    const effective = new Date(notice.effectiveAt + 9 * 3600000).toISOString();
    return {
      v: 1, id: event.id, kind: event.kind, at: event.slot, expiresAt: event.expiresAt,
      title: `[비온다] ${warningNoticeTitle(notice, event.detectedAt)}`,
      body: `${notice.region} · ${warningNoticeTimeLabel(notice)} ${effective.slice(5, 10)} ${effective.slice(11, 16)} KST`
    };
  }
  const section = PUSH_SECTIONS.get(event.section);
  const label = ['안전', '관심', '주의', '위험'];
  const localTime = new Date(event.slot + 9 * 3600000).toISOString().slice(11, 16);
  const change = event.kind === 'cleared' ? '해제' : event.kind === 'reduced' ? '주의로 완화' : label[event.level] + ' 격상';
  return {
    v: 1, id: event.id, kind: event.kind, section: event.section, direction: 'both',
    from: event.from, level: event.level, at: event.slot, expiresAt: event.expiresAt,
    title: `[비온다] 도로살얼음 ${change}`,
    body: `${section.name} · 양방향 | ${label[event.from]}(${event.from}) → ${label[event.level]}(${event.level}) | ${localTime} KST`
  };
}
