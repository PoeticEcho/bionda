/**
 * 한국도로공사 「기상청 도로살얼음 위험정보 대응방법 변경알림」 ('26.11.21 / 팝업 '26.11.26 반영) 공식 대응 모듈
 * - 감시 대상: 고령지사 관할 구간 (함양IC 95.0k ~ 옥포JC 176.0k · 8개 콘존 / 7개 도로기상관측소)
 * - 50인치 상황실 TV 무조작 환경 최적화:
 *   1) 1분(60초) 팝업 자동 닫힘 + 확인 버튼 실시간 카운트다운 (확인 (60초) → 59초 → ... → 0초 자동 닫힘)
 *   2) 고령지사 8개 전 구간(함양IC~옥포JC) 한눈에 보기 상단 노선 현황 바 (무스크롤)
 *   3) 4칸(4열) 그리드 분할 + 동일 격상 시각(예: 10:35 동시 격상) 자동 그룹 묶음 및 격상 시각 명시
 */

import { WATCH_WARNING_REGIONS, ZONE_INTEGRATION_MAP, matchWatchedWarningZone } from './rwis-scope.js';
import { warningNoticeTitle } from './official-warning-notices.js';

export const ICE_ALERT_ACK_KEY = 'weather-watch:ice-alert-ack:v1';
export const ICE_ALERT_DISMISS_KEY = 'weather-watch:ice-alert-dismiss:v1';
export const ICE_ALERT_STATE_KEY = 'weather-watch:ice-alert-state:v1';
export const WARNING_NOTICE_ACK_KEY = 'weather-watch:official-warning-ack:v1';
export const POPUP_AUTO_CLOSE_SEC = 60;      // 1분(60초) 카운트다운 후 자동 닫힘 (무조작 TV 기준)
export const POPUP_MAX_EXTEND_SEC = 300;     // 스크롤·터치 시 최초 노출 시점 기준 최대 5분(300초)까지 유예
export const POPUP_INTERACTION_GRACE_SEC = 30; // 스크롤·터치 후 읽기 유예 연장 폭(초)
export const POPUP_READING_PAUSE_MS = 5000;  // 스크롤·터치 직후 카운트다운 일시정지 표시 시간(ms)
export const ALERT_CHIME_INTERVAL_MS = 1050;
export const ALERT_CHIME_REPEAT_COUNT = 3;
export function alertChimeRepeatCount(settings) {
  return [1, 3, 10].includes(settings?.soundRepeat) ? settings.soundRepeat : ALERT_CHIME_REPEAT_COUNT;
}

const ACK_TTL_MS = 3 * 3600 * 1000;     // 사용자 직접 확인(Ack) 3시간 유지 (등급 해제 시 즉시 초기화, 2->3 격상 시 즉시 재알림)
const DISMISS_TTL_MS = 3 * 3600 * 1000; // 자동 닫힘(재오픈 방지) 상태 3시간 유지 (등급 해제·재격상 시 즉시 초기화)
const STATE_TTL_MS = 6 * 3600 * 1000;   // 격상 시각 이력 6시간 유지 (등급 해제 시 즉시 초기화)
const GRADE_LABELS = ['안전', '관심', '주의', '위험'];

export function normalizeIceGrade(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 0 && raw <= 3 ? raw : null;
  }
  const s = String(raw).trim();
  return /^[0-3]$/.test(s) ? Number(s) : null;
}

export function formatAlertRefTime(tmInput, nowMs = Date.now()) {
  if (tmInput) {
    const digits = String(tmInput).replace(/\D/g, '');
    if (digits.length >= 12 && String(tmInput).includes('+09:00')) {
      return `${digits.slice(0, 4)}-${digits.slice(4, 6)}-${digits.slice(6, 8)} ${digits.slice(8, 10)}:${digits.slice(10, 12)}`;
    }
    if (/^\d{12}$/.test(String(tmInput).trim())) {
      const d = String(tmInput).trim();
      return `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)} ${d.slice(8, 10)}:${d.slice(10, 12)}`;
    }
    if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}$/.test(String(tmInput).trim())) {
      return String(tmInput).trim();
    }
    const ms = Date.parse(tmInput);
    if (Number.isFinite(ms)) {
      const k = new Date(ms + 9 * 3600000);
      const p = n => String(n).padStart(2, '0');
      return `${k.getUTCFullYear()}-${p(k.getUTCMonth() + 1)}-${p(k.getUTCDate())} ${p(k.getUTCHours())}:${p(k.getUTCMinutes())}`;
    }
  }
  const k = new Date(nowMs + 9 * 3600000);
  const p = n => String(n).padStart(2, '0');
  return `${k.getUTCFullYear()}-${p(k.getUTCMonth() + 1)}-${p(k.getUTCDate())} ${p(k.getUTCHours())}:${p(k.getUTCMinutes())}`;
}

export function extractHmFromRefTime(refTimeText) {
  const s = String(refTimeText || '').trim();
  const m = s.match(/(\d{2}:\d{2})$/);
  return m ? m[1] : s;
}

export function formatConfirmCountdownText(remainSec, { paused = false } = {}) {
  const safe = Math.max(0, Math.ceil(Number(remainSec) || 0));
  if (paused && safe > 0) {
    return `확인 (읽는 중 · ${safe}초)`;
  }
  return `확인 (${safe}초)`;
}

/**
 * 모달 자동 닫힘 타이머 상태 계산 순수 함수
 * - 무조작(TV 환경): 최초 노출 시점 기준 baseAutoCloseSec(60초) 카운트다운 후 자동 닫힘('auto-close')
 * - 본문 스크롤·터치 조작 시: 읽는 동안 타이머 일시정지·연장(graceSec)하되 최초 노출 시점 기준 최대 maxExtendSec(300초=5분) 상한 적용('max-extend-cap')
 */
export function computeModalCountdownState({
  openedAtMs,
  baseAutoCloseSec = POPUP_AUTO_CLOSE_SEC,
  maxExtendSec = POPUP_MAX_EXTEND_SEC,
  graceSec = POPUP_INTERACTION_GRACE_SEC,
  readingPauseMs = POPUP_READING_PAUSE_MS,
  lastInteractionMs = null,
  nowMs = Date.now()
} = {}) {
  const safeOpened = Number.isFinite(openedAtMs) ? openedAtMs : nowMs;
  const baseMs = Math.max(1, Number(baseAutoCloseSec) || POPUP_AUTO_CLOSE_SEC) * 1000;
  const maxMs = Math.max(baseMs, (Number(maxExtendSec) || POPUP_MAX_EXTEND_SEC) * 1000);
  const graceMs = Math.max(5, Number(graceSec) || POPUP_INTERACTION_GRACE_SEC) * 1000;

  const baseDeadlineMs = safeOpened + baseMs;
  const hardMaxDeadlineMs = safeOpened + maxMs;
  const hasInteraction = Number.isFinite(lastInteractionMs) && lastInteractionMs >= safeOpened;
  const effectiveDeadlineMs = hasInteraction
    ? Math.min(hardMaxDeadlineMs, Math.max(baseDeadlineMs, lastInteractionMs + graceMs))
    : baseDeadlineMs;

  const totalSpanMs = Math.max(1, effectiveDeadlineMs - safeOpened);
  const remainMs = Math.max(0, effectiveDeadlineMs - nowMs);
  const maxRemainMs = Math.max(0, hardMaxDeadlineMs - nowMs);
  const expired = nowMs >= effectiveDeadlineMs || nowMs >= hardMaxDeadlineMs;
  const extended = hasInteraction && effectiveDeadlineMs > baseDeadlineMs;
  const paused = !expired && hasInteraction && (nowMs - lastInteractionMs) < readingPauseMs;
  const reason = !expired
    ? null
    : (nowMs >= hardMaxDeadlineMs && hasInteraction ? 'max-extend-cap' : 'auto-close');

  return {
    expired,
    reason,
    paused,
    extended,
    remainMs,
    remainSec: Math.max(0, Math.ceil(remainMs / 1000)),
    maxRemainSec: Math.max(0, Math.ceil(maxRemainMs / 1000)),
    deadlineMs: effectiveDeadlineMs,
    hardMaxDeadlineMs,
    progressPct: Math.max(0, Math.min(100, (remainMs / totalSpanMs) * 100))
  };
}

function compactCorridorLabel(label = '') {
  return String(label || '')
    .replace(/\s*↔\s*/g, '↔')
    .replace(/\s*–\s*/g, '↔')
    .replace(/분기점/g, 'JC')
    .trim();
}

export function mobileCorridorLabel(label = '') {
  const base = compactCorridorLabel(label);
  const parts = base.split('↔');
  if (parts.length !== 2) return base;
  const [a, b] = parts;
  const aBase = a.replace(/(IC|JC)$/, '');
  const bBase = b.replace(/(IC|JC)$/, '');
  if (aBase && aBase === bBase && /JC$/.test(b)) return `${a}↔JC`;
  if (/IC$/.test(a) && /JC$/.test(b) && aBase === '동고령' && bBase === '고령') return '동고령↔고령JC';
  const left = a.replace(/IC$/, '');
  const right = /JC$/.test(b) && bBase === '옥포' ? bBase : b.replace(/IC$/, '');
  return `${left}↔${right}`;
}

function summarizeStationWeather(stnIds = [], roadStations = []) {
  const stnMap = new Map((roadStations || []).map(s => [String(s?.stnId || ''), s]));
  const matched = (stnIds || []).map(id => stnMap.get(String(id))).filter(Boolean);
  if (!matched.length) {
    return {
      stationName: '',
      airTemp: null,
      roadTemp: null,
      surfaceState: '확인 필요',
      tempCheckNote: '고정식 기상관측소 온도·노면상태 확인 요망',
      shortNote: '관측소 온도·노면상태 확인 요망',
      isColdCondition: null
    };
  }
  // 가장 낮은 노면온도 관측소 우선 선택 (보수적 안전 기준)
  const sorted = [...matched].sort((a, b) => (a.roadTemp ?? 99) - (b.roadTemp ?? 99));
  const primary = sorted[0];
  const withAir = matched.find(s => Number.isFinite(s.temp)) || primary;
  const airTemp = Number.isFinite(withAir?.temp) ? withAir.temp : null;
  const roadTemp = Number.isFinite(primary?.roadTemp) ? primary.roadTemp : null;
  const surfaceState = (primary?.surfaceState && primary.surfaceState !== '관측중')
    ? primary.surfaceState
    : '건조';
  const cleanName = String(primary?.name || '').replace(/\(도\)$/, '');

  const isCold = (airTemp !== null && airTemp <= 4.0) || (roadTemp !== null && roadTemp <= 2.0);
  const isWarmAboveThreshold = airTemp !== null && airTemp > 4.0 && roadTemp !== null && roadTemp > 2.0;

  let tempCheckNote = '온도·노면상태 확인 후 예비살포 판단';
  let shortNote = '온도·노면 확인 후 예비살포 판단';
  if (isCold) {
    tempCheckNote = '저온 기준 해당(대기≤4°C 또는 노면≤2°C) · 예비살포 적극 검토';
    shortNote = '저온 구간(대기≤4°·노면≤2°) · 예비살포 검토';
  } else if (isWarmAboveThreshold) {
    tempCheckNote = '대기 4°C·노면 2°C 초과 영상 구간 · 습윤 오탐 여부 현장 확인';
    shortNote = '영상 구간(대기>4°·노면>2°) · 습윤 오탐 확인';
  }

  return {
    stationName: cleanName,
    airTemp,
    roadTemp,
    surfaceState,
    tempCheckNote,
    shortNote,
    isColdCondition: isCold
  };
}

/**
 * 발효 중인 주의·위험 구간들을 격상 시각(escalatedAt) 기준으로 묶고 4칸(4열) TV 그리드 스팬을 산출하는 순수 함수
 */
export function groupEscalatedItemsByTime(items = [], fallbackRefTime = '') {
  const byTime = new Map();
  (items || []).forEach((raw, idx) => {
    const escalatedAt = String(raw.escalatedAt || fallbackRefTime || '').trim() || '시각 확인중';
    if (!byTime.has(escalatedAt)) {
      byTime.set(escalatedAt, []);
    }
    byTime.get(escalatedAt).push({
      ...raw,
      escalatedAt,
      escalatedHm: raw.escalatedHm || extractHmFromRefTime(escalatedAt),
      sortOrder: Number.isFinite(raw.sortOrder) ? raw.sortOrder : idx
    });
  });

  const groups = [];
  for (const [escalatedAt, list] of byTime.entries()) {
    // 같은 격상 시각 그룹 내부는 위험(3단계) 우선 -> 서(함양IC 95k)~동(옥포JC 176k) 노선 순 정렬
    list.sort((a, b) => (b.toLevel - a.toLevel) || (a.sortOrder - b.sortOrder));
    const newCount = list.filter(it => it.isConfirmedEscalation ?? it.isNewlyTriggered !== false).length;
    const hasNew = newCount > 0;
    const maxLevel = list.reduce((m, it) => Math.max(m, it.toLevel || 2), 2);
    groups.push({
      escalatedAt,
      escalatedHm: extractHmFromRefTime(escalatedAt),
      hasNew,
      newCount,
      hasConfirmedTime: list.some(it => it.fromLevel == null ? it.isConfirmedEscalation !== false : it.fromLevel < it.toLevel),
      maxLevel,
      count: list.length,
      items: list,
      spanCols: 4,
      innerCols: 4
    });
  }

  // 신규 격상 그룹 최우선 -> 최신 격상 시각 순 정렬
  groups.sort((a, b) => {
    if (a.hasNew !== b.hasNew) return a.hasNew ? -1 : 1;
    if (b.maxLevel !== a.maxLevel) return b.maxLevel - a.maxLevel;
    return b.escalatedAt.localeCompare(a.escalatedAt);
  });

  // 4칸(4열) 그리드 스팬 배분:
  // - 단일 시간 그룹이면 4칸 전체 폭을 쓰되 내부를 4칸(repeat(4, 1fr))으로 분할 (4개=1줄, 8개=2줄 무스크롤!)
  // - 복수 시간 그룹이면 그룹별 구간 수(1~4칸)만큼 나란히 배치 (예: 10:35 신규 2구간[2칸] + 10:20 유지 2구간[2칸] = 1줄 4칸!)
  if (groups.length === 1) {
    groups[0].spanCols = 4;
    groups[0].innerCols = 4;
  } else {
    for (const g of groups) {
      const cols = Math.min(4, Math.max(1, g.items.length));
      g.spanCols = cols;
      g.innerCols = cols;
    }
  }

  return groups;
}

/**
 * 사용자 직접 확인(Ack) 여부 판정:
 * - 동일 항목 id 또는 연계 관측소(stn:<id>)가 현재 등급 이상으로 사용자 직접 확인되었는지 검사
 * - 자동 닫힘(mode === 'auto-close' | 'max-extend-cap') 기록은 Ack와 혼동하지 않도록 제외
 */
export function isItemAcknowledged(ackMap = {}, id = '', stnIds = [], currLv = 2) {
  const isUserAck = entry => Boolean(
    entry &&
    Number(entry.level || 0) >= currLv &&
    entry.mode !== 'auto-close' &&
    entry.mode !== 'max-extend-cap'
  );
  if (id && isUserAck(ackMap[id])) return true;
  if (Array.isArray(stnIds) && stnIds.length > 0) {
    return stnIds.every(sid => isUserAck(ackMap[`stn:${sid}`]));
  }
  return false;
}

/**
 * 1분 자동 닫힘 / 5분 유예 만료로 이미 닫힌 동일 격상 상태인지 판정 (다음 5분 폴링 재오픈 방지)
 */
export function isItemDismissedSameState(dismissMap = {}, id = '', stnIds = [], currLv = 2, escalatedAt = '') {
  const matches = entry => Boolean(
    entry &&
    Number(entry.level || 0) >= currLv &&
    (!entry.escalatedAt || !escalatedAt || entry.escalatedAt === escalatedAt)
  );
  if (id && matches(dismissMap[id])) return true;
  if (Array.isArray(stnIds) && stnIds.length > 0) {
    return stnIds.every(sid => matches(dismissMap[`stn:${sid}`]));
  }
  return false;
}

// 실측을 이미 확인한 구간에서 같은 등급의 분석만 수신된 경우에도 확인 상태를 공유한다.
function coveredByFsm(source, id, level, ack, dismiss, states) {
  if (source !== 'FRG') return false;
  const fsmId = id.replace(/^frg-zone:/, 'zone:');
  const fsm = states[fsmId];
  if (!fsm || fsm.level < level) return false;
  return isItemAcknowledged(ack, fsmId, [], level)
    || isItemDismissedSameState(dismiss, fsmId, [], level, fsm.escalatedAt);
}

/**
 * 감시 구간(고령지사 95.0~176.0k) 도로살얼음 주의(2)·위험(3) 격상 및 점멸·시간그룹 판정 순수 함수
 */
export function evaluateBranchIceEscalations({
  prevLevels = {},
  prevEscalations = {},
  ackMap = {},
  dismissMap = {},
  stateMap = {},
  initialized = false,
  items = [],
  roadStations = [],
  tmKst = '',
  nowMs = Date.now()
} = {}) {
  const nextLevels = { ...prevLevels };
  const nextEscalations = { ...prevEscalations };
  const nextAckMap = { ...ackMap };
  const nextDismissMap = { ...dismissMap };
  const nextStateMap = { ...stateMap };
  const activeAlertIds = [];
  const escalatedIds = [];
  const triggeredItems = [];
  const activeItems = [];
  const corridorOverview = [];

  const refTimeText = formatAlertRefTime(tmKst, nowMs);

  // 만료된 Ack · 자동 닫힘(재오픈 방지) · 격상 시각 이력 정리
  for (const [k, v] of Object.entries(nextAckMap)) {
    if (!v || !Number.isFinite(v.atMs) || (nowMs - v.atMs) > ACK_TTL_MS || v.mode === 'auto-close' || v.mode === 'max-extend-cap') {
      delete nextAckMap[k];
    }
  }
  for (const [k, v] of Object.entries(nextDismissMap)) {
    if (!v || !Number.isFinite(v.atMs) || (nowMs - v.atMs) > DISMISS_TTL_MS) {
      delete nextDismissMap[k];
    }
  }
  for (const [k, v] of Object.entries(nextStateMap)) {
    if (!v || !Number.isFinite(v.updatedAtMs) || (nowMs - v.updatedAtMs) > STATE_TTL_MS) {
      delete nextStateMap[k];
    }
  }

  const branchList = (items || []).filter(it => it?.id && it.inBranch !== false);

  // 공유 관측소(예: 양전교를 공유하는 3개 콘존) 중 하나라도 주의·위험 유지 중이면 관측소 단위 Ack/Dismiss 보존
  const stnMaxCurrLevel = new Map();
  for (const it of branchList) {
    const lv = normalizeIceGrade(it.iceLevel);
    if (lv === null) continue;
    for (const sid of (it.stnIds || [])) {
      const key = String(sid);
      stnMaxCurrLevel.set(key, Math.max(stnMaxCurrLevel.get(key) ?? -1, lv));
    }
  }

  branchList.forEach((item, idx) => {
    const id = String(item.id);
    const stnIds = Array.isArray(item.stnIds) ? item.stnIds.map(String) : [];
    const ackStnIds = item.alertSource ? [] : stnIds;
    const sortOrder = Number.isFinite(item.sortOrder) ? item.sortOrder : idx;
    const reference = item.referenceTime ? formatAlertRefTime(item.referenceTime, nowMs) : '';
    const previousState = nextStateMap[id];
    const older = reference && previousState?.reference && reference < previousState.reference;
    const currLv = normalizeIceGrade(item.iceLevel == null ? null : older ? previousState.level : item.iceLevel);
    const announcedAt = item.escalatedAt ? formatAlertRefTime(item.escalatedAt, nowMs) : '';
    const newEpisode = !older && item.episodeId && previousState
      && item.episodeId !== previousState.episodeId && Number.isFinite(item.episodeFromLevel)
      && item.episodeFromLevel < currLv
      && announcedAt > (previousState.episodeId ? previousState.escalatedAt : previousState.reference || '');
    if (newEpisode) {
      for (const entries of [nextAckMap, nextDismissMap]) {
        if (entries[id]?.escalatedAt < announcedAt) delete entries[id];
      }
    }
    const otherSource = id.startsWith('frg-zone:') ? id.slice(4) : id.startsWith('zone:') ? 'frg-' + id : null;
    const prevLv = normalizeIceGrade(prevLevels[id] ?? (otherSource ? prevLevels[otherSource] : null));
    const shortLbl = item.shortLabel || compactCorridorLabel(item.label || id);
    const mobileLbl = item.mobileLabel || mobileCorridorLabel(item.label || id);

    if (currLv === null) {
      corridorOverview.push({
        id,
        stnIds,
        sortOrder,
        label: item.label || id,
        shortLabel: shortLbl,
        mobileLabel: mobileLbl,
        kmLabel: item.kmLabel || '',
        level: null,
        levelName: '정보없음',
        escalatedAt: nextStateMap[id]?.escalatedAt || '',
        escalatedHm: extractHmFromRefTime(nextStateMap[id]?.escalatedAt || ''),
        isNew: false
      });
      return; // 결측 시 이전 등급 유지·오경보 방지
    }

    nextLevels[id] = currLv;
    if (otherSource) delete nextLevels[otherSource];

    // 0 또는 1단계로 하강/해제되면 기존 확인(Ack)·자동닫힘·격상 시각 기록을 즉시 초기화해 재격상 시 새 시각으로 알림!
    if (currLv <= 1) {
      delete nextEscalations[id];
      delete nextAckMap[id];
      delete nextDismissMap[id];
      if (reference) {
        nextStateMap[id] = { level: currLv, reference: older ? previousState.reference : reference, updatedAtMs: nowMs };
      } else {
        delete nextStateMap[id];
      }
      for (const sid of ackStnIds) {
        if ((stnMaxCurrLevel.get(sid) ?? 0) <= 1) {
          delete nextAckMap[`stn:${sid}`];
          delete nextDismissMap[`stn:${sid}`];
        }
      }
      corridorOverview.push({
        id,
        stnIds,
        sortOrder,
        label: item.label || id,
        shortLabel: shortLbl,
        mobileLabel: mobileLbl,
        kmLabel: item.kmLabel || '',
        level: currLv,
        levelName: GRADE_LABELS[currLv] || '안전',
        escalatedAt: '',
        escalatedHm: '',
        isNew: false
      });
      return;
    }

    // 현재 주의(2) 또는 위험(3) 발효 구간 -> 지도·카드 점멸 표시 대상
    activeAlertIds.push(id);

    const saved = nextStateMap[id];
    if (newEpisode || !saved || !Number.isFinite(saved.level) || currLv > saved.level) {
      const inferredFrom = newEpisode ? item.episodeFromLevel : prevLv !== null && prevLv < currLv
        ? prevLv
        : (saved && Number.isFinite(saved.level) && saved.level < currLv ? saved.level : prevLv);
      nextStateMap[id] = {
        level: currLv,
        fromLevel: inferredFrom ?? null,
        escalatedAt: announcedAt || reference || refTimeText,
        updatedAtMs: nowMs
      };
    } else if (currLv === saved.level) {
      nextStateMap[id] = {
        ...saved,
        level: currLv,
        updatedAtMs: nowMs
      };
    } else {
      nextStateMap[id] = {
        level: currLv,
        fromLevel: saved.level,
        escalatedAt: announcedAt || reference || refTimeText,
        updatedAtMs: nowMs
      };
    }

    if (reference) nextStateMap[id].reference = older ? previousState.reference : reference;
    if (item.episodeId && !older) nextStateMap[id].episodeId = item.episodeId;
    if (saved?.level > currLv && nextAckMap[id]?.level > currLv) {
      nextAckMap[id] = { ...nextAckMap[id], level: currLv };
    }
    const activeMeta = nextStateMap[id];
    const jumpedUp = initialized && prevLv !== null && currLv > prevLv && currLv >= 2;
    // 다른 탭만 해제와 재격상을 수신했어도 새 격상 시각으로 구분한다.
    const previousEscalation = prevEscalations[id];
    const newEscalation = Boolean(reference && previousEscalation &&
      activeMeta.escalatedAt > previousEscalation &&
      Number.isFinite(activeMeta.fromLevel) && activeMeta.fromLevel < currLv);
    nextEscalations[id] = activeMeta.escalatedAt;
    const unackedActive = !isItemAcknowledged(nextAckMap, id, ackStnIds, currLv)
      && !coveredByFsm(item.alertSource, id, currLv, nextAckMap, nextDismissMap, nextStateMap);
    const dismissedSame = isItemDismissedSameState(nextDismissMap, id, ackStnIds, currLv, activeMeta.escalatedAt);
    // 다른 탭/페이지에서 이미 확인(Ack)되었거나 동일 격상 상태가 자동 닫힘 처리된 경우 jumpedUp에서도 중복 팝업 차단
    // A live baseline is per zone. Restored state and a first reading cannot create a new alert.
    const isTriggered = initialized && prevLv !== null && !older && unackedActive && !dismissedSame
      && Boolean(newEpisode || jumpedUp || newEscalation);
    if (isTriggered) escalatedIds.push(id);

    const weather = summarizeStationWeather(stnIds, roadStations);
    const enrichedItem = {
      id,
      ackStnIds,
      alertSource: item.alertSource,
      referenceTime: reference,
      episodeId: item.episodeId,
      eventId: item.eventId,
      episodeFromLevel: item.episodeFromLevel,
      stnIds,
      sortOrder,
      label: item.label || id,
      shortLabel: shortLbl,
      mobileLabel: mobileLbl,
      kmLabel: item.kmLabel || '',
      fromLevel: activeMeta.fromLevel,
      toLevel: currLv,
      toLabel: currLv === 3 ? '위험' : '주의',
      escalatedAt: activeMeta.escalatedAt,
      escalatedHm: extractHmFromRefTime(activeMeta.escalatedAt),
      isNewlyTriggered: isTriggered,
      isConfirmedEscalation: isTriggered && (newEpisode || jumpedUp || newEscalation),
      ...weather
    };

    activeItems.push(enrichedItem);
    if (isTriggered) {
      triggeredItems.push(enrichedItem);
    }

    corridorOverview.push({
      id,
      stnIds,
      sortOrder,
      label: item.label || id,
      shortLabel: shortLbl,
      mobileLabel: mobileLbl,
      kmLabel: item.kmLabel || '',
      level: currLv,
      levelName: GRADE_LABELS[currLv],
      escalatedAt: activeMeta.escalatedAt,
      escalatedHm: extractHmFromRefTime(activeMeta.escalatedAt),
      isNew: isTriggered
    });
  });

  corridorOverview.sort((a, b) => a.sortOrder - b.sortOrder);
  triggeredItems.sort((a, b) => (b.toLevel - a.toLevel) || ((a.roadTemp ?? 99) - (b.roadTemp ?? 99)));
  activeItems.sort((a, b) => (b.toLevel - a.toLevel) || (a.sortOrder - b.sortOrder));

  const heldCount = branchList.filter(item => item.heldLevel >= 2).length;
  const shouldPopup = triggeredItems.length > 0;
  const displayItems = shouldPopup ? activeItems : [];
  const escalationGroups = shouldPopup ? groupEscalatedItemsByTime(displayItems, refTimeText) : [];
  const popupLevel = shouldPopup
    ? Math.max(...triggeredItems.map(t => t.toLevel))
    : 0;

  return {
    heldCount,
    initialized: true,
    nextLevels,
    nextEscalations,
    nextAckMap,
    nextDismissMap,
    nextStateMap,
    activeAlertIds,
    escalatedIds,
    shouldPopup,
    popupLevel,
    refTimeText,
    headline: popupLevel === 3
      ? '도로살얼음 위험정보 위험 격상 알림'
      : popupLevel === 2
        ? '도로살얼음 위험정보 주의 격상 알림'
        : '',
    directive: popupLevel === 3
      ? '예비살포 실시'
      : popupLevel === 2
        ? '온도, 노면상태 확인 후 예비살포'
        : '',
    subDirective: popupLevel === 3
      ? '선(先)예비살포, 후(後)상황판단회의 (제설작업 지속 여부 판단)'
      : popupLevel === 2
        ? '고정식 기상정보(대기온도, 노면온도, 노면상태) 확인 후 예비살포 실시'
        : '',
    triggeredItems,
    activeItems,
    escalationGroups,
    corridorOverview
  };
}

function formatKstNoticeHm(ms) {
  if (!Number.isFinite(ms)) return '—';
  const k = new Date(ms + 9 * 3600000);
  const mo = String(k.getUTCMonth() + 1).padStart(2, '0');
  const d = String(k.getUTCDate()).padStart(2, '0');
  const hh = String(k.getUTCHours()).padStart(2, '0');
  const mm = String(k.getUTCMinutes()).padStart(2, '0');
  return `${mo}-${d} ${hh}:${mm}`;
}

function formatKstNoticeFull(ms) {
  if (!Number.isFinite(ms)) return '—';
  const k = new Date(ms + 9 * 3600000);
  const y = k.getUTCFullYear();
  const mo = String(k.getUTCMonth() + 1).padStart(2, '0');
  const d = String(k.getUTCDate()).padStart(2, '0');
  const hh = String(k.getUTCHours()).padStart(2, '0');
  const mm = String(k.getUTCMinutes()).padStart(2, '0');
  return `${y}-${mo}-${d} ${hh}:${mm}`;
}

function buildWarningNoticeActionNote(event, toLevel, nowMs) {
  const futureTxt = event.effectiveAt > nowMs ? ' (발효 예정)' : '';
  if (toLevel === 0) {
    if (event.level === '예비특보') return `✅ ${event.kind} 예비특보 취소 · 관할 구간 기상 변화 지속 확인`;
    if (event.kind === '대설') return `✅ ${event.kind}${event.level} 해제${futureTxt} · 잔설·재결빙 유무 최종 확인 후 복귀 검토`;
    return `✅ ${event.kind}${event.level} 해제${futureTxt} · 노면·배수 이상 유무 확인 후 평시 복귀 검토`;
  }
  if (toLevel >= 3) {
    if (event.kind === '대설') return `🚨 대설경보${futureTxt} · 관할 제설·살포 장비 즉시 가동 및 취약구간 집중 점검`;
    return `🚨 ${event.kind}경보${futureTxt} · 취약구간 배수·비탈면·강풍 집중 순찰 및 감속 유도`;
  }
  if (toLevel === 2) {
    if (event.kind === '대설') return `⚠️ 대설주의보${futureTxt} · 제설 대기태세 전환 및 노면온도·결빙 추세 밀착 감시`;
    return `⚠️ ${event.kind}주의보${futureTxt} · 배수로·교량 풍속 및 시정 변화 상시 감시`;
  }
  return `🟡 ${event.kind} 예비특보 · 발효 예정 시간대 장비·자재 사전 점검 및 기상 변화 주시`;
}

export function evaluateWarningNoticeModal(notices = [], {
  warningsPayload = null,
  ackMap = {},
  skipAckFilter = false,
  nowMs = Date.now()
} = {}) {
  const rawList = Array.isArray(notices) ? notices : [];
  const validItems = [];
  for (const event of rawList) {
    const matchedZone = matchWatchedWarningZone(event);
    if (!matchedZone) continue;
    const noticeKey = String(event.key || `${event.regionCode || matchedZone.regId}|${event.kind}|${event.level}|${event.action}|${event.announcedAt}`);
    if (!skipAckFilter && ackMap?.[noticeKey] && (nowMs - Number(ackMap[noticeKey].atMs || 0) <= ACK_TTL_MS)) {
      continue;
    }
    const isClear = ['해제', '대치해제', '변경해제'].includes(event.action);
    const toLevel = isClear
      ? 0
      : event.level === '경보'
        ? 3
        : event.level === '주의보'
          ? 2
          : 1;
    const title = warningNoticeTitle(event, nowMs);
    const announcedFull = formatKstNoticeFull(event.announcedAt);
    const announcedHm = formatKstNoticeHm(event.announcedAt);
    const effectiveHm = formatKstNoticeHm(event.effectiveAt);
    validItems.push({
      id: `warn-zone:${matchedZone.zoneSuffix || '210'}`,
      noticeKey,
      zoneId: matchedZone.id,
      zoneSuffix: matchedZone.zoneSuffix || '',
      region: matchedZone.name,
      regionCode: event.regionCode || matchedZone.regId,
      kind: event.kind,
      level: event.level,
      action: event.action,
      previousLevel: event.previousLevel || null,
      title,
      isClear,
      toLevel,
      announcedAt: event.announcedAt,
      effectiveAt: event.effectiveAt,
      announcedFull,
      announcedHm,
      effectiveHm,
      actionNote: buildWarningNoticeActionNote(event, toLevel, nowMs)
    });
  }

  if (!validItems.length) {
    return { shouldPopup: false, items: [], groups: [], zoneOverview: [], noticeKeys: [] };
  }

  validItems.sort((a, b) => (b.toLevel - a.toLevel) || (b.announcedAt - a.announcedAt));
  const maxActiveLevel = Math.max(...validItems.map(x => x.toLevel));
  const isAllClear = maxActiveLevel === 0;
  const popupLevel = isAllClear ? 0 : maxActiveLevel;

  // 감시 5개 특보구역(함양중부 · 거창군남부 · 합천군서북부 · 고령군 · 달성군남부) 한눈에 보기 현황
  const activeWarnItems = Object.values(warningsPayload?.items || {});
  const zoneOverview = WATCH_WARNING_REGIONS.map((z, idx) => {
    const zoneNotices = validItems.filter(it => it.region === z.name);
    if (zoneNotices.length) {
      const top = zoneNotices[0];
      const hm = top.announcedHm.slice(-5);
      const statusLabel = top.isClear
        ? (top.level === '예비특보' ? `${top.kind}취소` : `${top.kind}해제`)
        : (top.level === '예비특보' ? `${top.kind}예비` : `${top.kind}${top.level}`);
      return {
        id: `warn-zone:${z.zoneSuffix || ''}`,
        sortOrder: idx,
        label: z.name,
        shortLabel: z.name,
        mobileLabel: z.shortName || z.name,
        level: top.toLevel,
        levelName: statusLabel,
        escalatedHm: hm,
        isNew: true
      };
    }
    const payloadEntry = activeWarnItems.find(entry => entry?.name === z.name || entry?.name === z.countyName);
    const severeList = (payloadEntry?.warnings || []).filter(w => /^(대설|호우|태풍)/.test(String(w?.kind || w?.title || '')));
    if (severeList.length) {
      const topW = severeList[0];
      const lv = topW.level === '경보' ? 3 : topW.level === '주의보' ? 2 : 1;
      return {
        id: `warn-zone:${z.zoneSuffix || ''}`,
        sortOrder: idx,
        label: z.name,
        shortLabel: z.name,
        mobileLabel: z.shortName || z.name,
        level: lv,
        levelName: topW.level === '예비특보' ? `${topW.kind}예비` : `${topW.kind}${topW.level}`,
        escalatedHm: '',
        isNew: false
      };
    }
    return {
      id: `warn-zone:${z.zoneSuffix || ''}`,
      sortOrder: idx,
      label: z.name,
      shortLabel: z.name,
      mobileLabel: z.shortName || z.name,
      level: 0,
      levelName: '특보없음',
      escalatedHm: '',
      isNew: false
    };
  });

  // 발표 시각 기준 그룹 묶음 (기존 4칸 그리드 레이아웃 공유)
  const groupMap = new Map();
  for (const it of validItems) {
    const k = it.announcedFull;
    if (!groupMap.has(k)) groupMap.set(k, []);
    groupMap.get(k).push(it);
  }
  const groups = [...groupMap.entries()].map(([announcedFull, grpItems]) => {
    const count = grpItems.length;
    const spanCols = count >= 4 ? 4 : count;
    const innerCols = count >= 4 ? 4 : count;
    const maxLv = Math.max(...grpItems.map(x => x.toLevel));
    return {
      announcedFull,
      count,
      spanCols,
      innerCols,
      maxLevel: maxLv,
      items: grpItems
    };
  });
  if (groups.length === 1 && groups[0].count < 4) {
    groups[0].spanCols = 4;
    groups[0].innerCols = groups[0].count;
  }

  const top = validItems[0];
  const extraCount = validItems.length > 1 ? ` 외 ${validItems.length - 1}건` : '';
  const headline = `기상청 공식 특보 · ${top.region} ${top.title}${extraCount}`;
  const directive = isAllClear
    ? '관할 노면 잔류 결빙·배수 상태 확인 후 평시 복귀 검토'
    : popupLevel >= 3
      ? '관할 구간 제설·수방 비상대응 및 취약구간 집중 감시'
      : '관할 구간 기상·노면 변화 감시 및 제설·수방 사전 대비';
  const subDirective = '고령지사 감시 5개 특보구역(고령군·함양중부·거창군남부·합천군서북부·달성군남부) 공식 통보';
  const latestAnnouncedMs = Math.max(...validItems.map(x => x.announcedAt));

  return {
    shouldPopup: true,
    isAllClear,
    popupLevel,
    theme: isAllClear ? 'clear' : popupLevel >= 3 ? 'level-3' : popupLevel === 2 ? 'level-2' : 'level-1',
    arrowSymbol: isAllClear ? '✓' : popupLevel >= 3 ? '🚨' : '⚠',
    refTimeText: formatKstNoticeFull(latestAnnouncedMs),
    headline,
    directive,
    subDirective,
    countBadgeText: `공식 특보 통보 ${validItems.length}건 · 감시 5개 특보구역`,
    items: validItems,
    groups,
    zoneOverview,
    noticeKeys: validItems.map(x => x.noticeKey)
  };
}

function readJsonStorage(key) {
  try {
    return JSON.parse(localStorage.getItem(key) || '{}') || {};
  } catch {
    return {};
  }
}

function writeJsonStorage(key, map) {
  try {
    localStorage.setItem(key, JSON.stringify(map || {}));
  } catch {}
}

// One visual/audio announcement per observed hazard episode on this browser.
export function claimIceAnnouncements(state, items, nowMs = Date.now()) {
  const fresh = [];
  for (const item of items) {
    const zone = String(item.id).replace(/^frg-zone:/, 'zone:');
    const level = normalizeIceGrade(item.iceLevel);
    if (level === null) continue;
    const reference = formatAlertRefTime(item.referenceTime, nowMs);
    const previous = state[zone];
    if (previous && reference < previous.reference) continue;
    const newOccurrence = previous?.source === item.alertSource && item.episodeId && item.episodeId !== previous?.episodeId &&
      item.escalatedAt && formatAlertRefTime(item.escalatedAt) > (previous?.reference || '') &&
      Number.isFinite(item.episodeFromLevel) && item.episodeFromLevel < level;
    const continuous = previous?.level === level && nowMs - previous.atMs <= STATE_TTL_MS && !newOccurrence;
    const announced = continuous && previous.announced;
    if (item.notify && level >= 2 && !announced) fresh.push(item.id);
    state[zone] = { level, reference, atMs: nowMs, source: item.alertSource, episodeId: item.episodeId,
      announced: Boolean(announced || (item.notify && level >= 2)) };
  }
  return fresh;
}

const ICE_ACTIVITY_KEY = 'weather-watch:ice-activity:v1';
function recordIceActivity(kind, count) {
  if (!count) return;
  const day = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  const previous = readJsonStorage(ICE_ACTIVITY_KEY);
  const next = previous.day === day ? previous : { day };
  next[kind] = (Number(next[kind]) || 0) + count;
  writeJsonStorage(ICE_ACTIVITY_KEY, next);
}

export function readIceActivity() {
  const activity = readJsonStorage(ICE_ACTIVITY_KEY);
  const day = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
  return activity.day === day ? activity : { day };
}

function syncIceAnnouncements(items, onClaim, ready) {
  if (!items.length) return;
  const key = 'weather-watch:ice-announcements:v1';
  const apply = () => {
    if (ready && !ready()) return;
    const state = readJsonStorage(key);
    const fresh = claimIceAnnouncements(state, items);
    writeJsonStorage(key, state);
    if (onClaim) recordIceActivity('suppressed', items.length - fresh.length);
    if (fresh.length) onClaim?.(fresh);
  };
  if (globalThis.navigator?.locks) globalThis.navigator.locks.request(key, apply);
  else apply();
}

function injectModalStylesOnce() {
  if (typeof document === 'undefined' || document.getElementById('bionda-ice-alert-style')) return;
  const style = document.createElement('style');
  style.id = 'bionda-ice-alert-style';
  style.textContent = `
    @keyframes biondaIceBlink {
      0%, 100% { opacity: 1; filter: drop-shadow(0 0 8px rgba(251, 146, 60, 0.72)); }
      50% { opacity: 0.42; filter: drop-shadow(0 0 2px rgba(251, 146, 60, 0.2)); }
    }
    @keyframes biondaIceDangerBlink {
      0%, 100% { opacity: 1; filter: drop-shadow(0 0 11px rgba(244, 63, 94, 0.88)); }
      50% { opacity: 0.36; filter: drop-shadow(0 0 2px rgba(244, 63, 94, 0.25)); }
    }
    @keyframes biondaIceCardPulse {
      0%, 100% { box-shadow: 0 0 0 2px rgba(251, 146, 60, 0.88), 0 0 18px rgba(251, 146, 60, 0.34); }
      50% { box-shadow: 0 0 0 1px rgba(251, 146, 60, 0.28), 0 0 4px rgba(251, 146, 60, 0.08); }
    }
    @keyframes biondaIceCardDangerPulse {
      0%, 100% { box-shadow: 0 0 0 2.5px rgba(244, 63, 94, 0.95), 0 0 22px rgba(244, 63, 94, 0.46); }
      50% { box-shadow: 0 0 0 1px rgba(244, 63, 94, 0.3), 0 0 5px rgba(244, 63, 94, 0.1); }
    }
    .rwis-zone-blink-caution { animation: biondaIceBlink 1.15s ease-in-out infinite; }
    .rwis-zone-blink-danger { animation: biondaIceDangerBlink 0.9s ease-in-out infinite; }
    .is-ice-alert-caution { animation: biondaIceCardPulse 1.35s ease-in-out infinite !important; border-color: #fb923c !important; }
    .is-ice-alert-danger { animation: biondaIceCardDangerPulse 1.0s ease-in-out infinite !important; border-color: #f43f5e !important; }

    .kec-ice-backdrop {
      position: fixed;
      inset: 0;
      width: 100%;
      height: 100vh;
      height: 100dvh;
      box-sizing: border-box;
      z-index: 10500;
      background: rgba(3, 10, 22, 0.76);
      backdrop-filter: blur(5px);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: max(12px, env(safe-area-inset-top, 0px)) 18px max(12px, env(safe-area-inset-bottom, 0px));
    }
    .kec-ice-backdrop[hidden] { display: none !important; }
    .kec-ice-modal {
      width: min(1240px, 96vw);
      max-height: min(90vh, 100%);
      max-height: min(90dvh, 100%);
      background: #ffffff;
      color: #0f172a;
      border-radius: 14px;
      box-shadow: 0 28px 72px rgba(0, 0, 0, 0.62), 0 0 0 1px rgba(255, 255, 255, 0.16);
      overflow: hidden;
      display: flex;
      flex-direction: column;
      font-family: 'Pretendard', 'Noto Sans KR', system-ui, sans-serif;
    }
    .kec-ice-modal.is-level-3 { box-shadow: 0 28px 72px rgba(0, 0, 0, 0.68), 0 0 0 3.5px #e11d48; }
    .kec-ice-modal.is-level-2 { box-shadow: 0 28px 72px rgba(0, 0, 0, 0.62), 0 0 0 3.5px #f97316; }
    .kec-ice-modal.is-level-1 { box-shadow: 0 28px 72px rgba(0, 0, 0, 0.62), 0 0 0 3.5px #eab308; }
    .kec-ice-modal.is-warning-clear { box-shadow: 0 28px 72px rgba(0, 0, 0, 0.62), 0 0 0 3.5px #0d9488; }

    .kec-ice-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 11px 20px;
      border-bottom: 1px solid #e2e8f0;
      background: #f8fafc;
      flex-shrink: 0;
    }
    .kec-ice-head-left {
      display: flex;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .kec-ice-head strong {
      font-size: 16.5px;
      font-weight: 850;
      color: #0f172a;
      letter-spacing: -0.2px;
    }
    .kec-ice-reftime-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 10px;
      border-radius: 999px;
      background: #eef2f6;
      border: 1px solid #cbd5e1;
      font-size: 13px;
      font-weight: 700;
      color: #334155;
      font-variant-numeric: tabular-nums;
    }
    .kec-ice-close {
      background: transparent;
      border: 0;
      font-size: 20px;
      line-height: 1;
      color: #64748b;
      cursor: pointer;
      padding: 4px 8px;
      border-radius: 6px;
      flex-shrink: 0;
    }
    .kec-ice-close:hover { background: #e2e8f0; color: #0f172a; }

    .kec-ice-body {
      flex: 1 1 auto;
      min-height: 0;
      padding: 14px 20px 14px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      overflow-y: auto;
      -webkit-overflow-scrolling: touch;
      overscroll-behavior: contain;
    }

    .kec-ice-banner {
      border-radius: 10px;
      padding: 13px 18px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      flex-wrap: wrap;
      cursor: pointer;
      transition: filter 0.14s ease, transform 0.12s ease;
    }
    .kec-ice-banner:hover { filter: brightness(0.975); }
    .kec-ice-banner:active { transform: scale(0.996); }
    .kec-ice-banner:focus-visible { outline: 2.5px solid #2563eb; outline-offset: 2px; }
    .kec-ice-modal.is-level-2 .kec-ice-banner {
      background: linear-gradient(90deg, #fff7ed 0%, #ffedd5 100%);
      border: 1.5px solid #fdba74;
    }
    .kec-ice-modal.is-level-3 .kec-ice-banner {
      background: linear-gradient(90deg, #fff1f2 0%, #ffe4e6 100%);
      border: 1.5px solid #fda4af;
    }
    .kec-ice-modal.is-level-1 .kec-ice-banner {
      background: linear-gradient(90deg, #fefce8 0%, #fef9c3 100%);
      border: 1.5px solid #fde047;
    }
    .kec-ice-modal.is-warning-clear .kec-ice-banner {
      background: linear-gradient(90deg, #f0fdfa 0%, #ccfbf1 100%);
      border: 1.5px solid #5eead4;
    }
    .kec-ice-banner-main {
      display: flex;
      align-items: center;
      gap: 12px;
      min-width: 0;
    }
    .kec-ice-arrow {
      width: 40px;
      height: 40px;
      border-radius: 10px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 23px;
      font-weight: 900;
      flex-shrink: 0;
    }
    .kec-ice-modal.is-level-2 .kec-ice-arrow {
      background: #ea580c;
      color: #ffffff;
    }
    .kec-ice-modal.is-level-3 .kec-ice-arrow {
      background: #e11d48;
      color: #ffffff;
    }
    .kec-ice-modal.is-level-1 .kec-ice-arrow {
      background: #ca8a04;
      color: #ffffff;
    }
    .kec-ice-modal.is-warning-clear .kec-ice-arrow {
      background: #0d9488;
      color: #ffffff;
    }
    .kec-ice-modal.is-level-2 .kec-ice-banner-txt strong,
    .kec-ice-modal.is-level-2 .kec-ice-banner-txt em {
      color: #c2410c;
    }
    .kec-ice-modal.is-level-3 .kec-ice-arrow-txt strong,
    .kec-ice-modal.is-level-3 .kec-ice-banner-txt strong,
    .kec-ice-modal.is-level-3 .kec-ice-banner-txt em {
      color: #be123c;
    }
    .kec-ice-modal.is-level-1 .kec-ice-banner-txt strong,
    .kec-ice-modal.is-level-1 .kec-ice-banner-txt em {
      color: #a16207;
    }
    .kec-ice-modal.is-warning-clear .kec-ice-banner-txt strong,
    .kec-ice-modal.is-warning-clear .kec-ice-banner-txt em {
      color: #0f766e;
    }
    .kec-ice-banner-txt {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
    }
    .kec-ice-banner-txt strong {
      font-size: 19px;
      font-weight: 900;
      letter-spacing: -0.35px;
      line-height: 1.2;
    }
    .kec-ice-banner-txt em {
      font-style: normal;
      font-size: 16.5px;
      font-weight: 850;
      line-height: 1.25;
    }
    .kec-ice-banner-side {
      display: flex;
      flex-direction: column;
      align-items: flex-end;
      gap: 4px;
    }
    .kec-ice-sub-pill {
      font-size: 12.5px;
      font-weight: 750;
      color: #334155;
      background: rgba(255, 255, 255, 0.86);
      border: 1px solid rgba(148, 163, 184, 0.45);
      padding: 4px 11px;
      border-radius: 999px;
    }
    .kec-ice-summary-stat {
      font-size: 12.5px;
      font-weight: 800;
      color: #475569;
    }

    /* 8개 전 구간(함양IC~옥포JC) 한눈에 보기 상단 노선 바 */
    .kec-ice-corridor-strip {
      background: #f8fafc;
      border: 1px solid #cbd5e1;
      border-radius: 10px;
      padding: 9px 12px 10px;
      display: flex;
      flex-direction: column;
      gap: 7px;
    }
    .kec-ice-corridor-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
      font-size: 12.5px;
      font-weight: 800;
      color: #334155;
    }
    .kec-ice-corridor-legend {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      font-size: 11.5px;
      font-weight: 750;
      color: #475569;
    }
    .kec-ice-corridor-legend i {
      display: inline-block;
      width: 9px;
      height: 9px;
      border-radius: 2px;
      margin-right: 3px;
      vertical-align: -1px;
    }
    .kec-ice-corridor-cells {
      display: grid;
      grid-template-columns: repeat(var(--kec-corridor-cols, 8), minmax(0, 1fr));
      gap: 6px;
    }
    .kec-cor-cell {
      border-radius: 7px;
      padding: 6px 7px 5px;
      border: 1px solid #cbd5e1;
      background: #ffffff;
      border-top-width: 3.5px;
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
      cursor: pointer;
      transition: transform 0.12s ease, box-shadow 0.14s ease, border-color 0.14s ease;
    }
    .kec-cor-cell:hover { transform: translateY(-1px); box-shadow: 0 3px 10px rgba(15, 23, 42, 0.1); }
    .kec-cor-cell:focus-visible { outline: 2px solid #2563eb; outline-offset: 1px; }
    .kec-cor-cell.lv-0 { border-top-color: #0ea5e9; background: #f8fafc; }
    .kec-cor-cell.lv-1 { border-top-color: #eab308; background: #fefce8; border-color: #fde047; }
    .kec-cor-cell.lv-2 { border-top-color: #f97316; background: #fff7ed; border-color: #fb923c; }
    .kec-cor-cell.lv-3 { border-top-color: #e11d48; background: #fff1f2; border-color: #fb7185; }
    .kec-cor-cell.lv-null { border-top-color: #94a3b8; background: #f1f5f9; }
    .kec-cor-cell.is-new.lv-2 { box-shadow: 0 0 0 2px rgba(249, 115, 22, 0.35); }
    .kec-cor-cell.is-new.lv-3 { box-shadow: 0 0 0 2px rgba(225, 29, 72, 0.42); }
    .kec-cor-name {
      font-size: 11.5px;
      font-weight: 800;
      color: #0f172a;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      letter-spacing: -0.3px;
    }
    .kec-cor-name-mob { display: none; }
    .kec-cor-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 3px;
      font-size: 11px;
      font-weight: 800;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
    }
    .kec-cor-cell.lv-0 .kec-cor-meta { color: #0369a1; }
    .kec-cor-cell.lv-1 .kec-cor-meta { color: #a16207; }
    .kec-cor-cell.lv-2 .kec-cor-meta { color: #c2410c; }
    .kec-cor-cell.lv-3 .kec-cor-meta { color: #be123c; }
    .kec-cor-cell.lv-null .kec-cor-meta { color: #64748b; }

    /* 4칸(4열) 시간그룹 묶음 그리드 — TV 무스크롤 한눈에 보기 */
    .kec-ice-groups-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      grid-auto-flow: dense;
      gap: 10px;
      align-items: stretch;
    }
    .kec-ice-time-group {
      border-radius: 10px;
      padding: 9px 10px 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      background: #f8fafc;
      border: 1.5px solid #cbd5e1;
      min-width: 0;
    }
    .kec-ice-time-group.is-new-group.lv-2 {
      background: #fffaf5;
      border-color: #fb923c;
    }
    .kec-ice-time-group.is-new-group.lv-3 {
      background: #fff5f6;
      border-color: #fb7185;
    }
    .kec-ice-time-group.span-1 { grid-column: span 1; }
    .kec-ice-time-group.span-2 { grid-column: span 2; }
    .kec-ice-time-group.span-3 { grid-column: span 3; }
    .kec-ice-time-group.span-4 { grid-column: span 4; }

    .kec-ice-group-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      flex-wrap: wrap;
      padding-bottom: 5px;
      border-bottom: 1px dashed #cbd5e1;
    }
    .kec-ice-time-badge {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 13px;
      font-weight: 850;
      color: #0f172a;
      font-variant-numeric: tabular-nums;
      letter-spacing: -0.2px;
    }
    .kec-ice-time-group.is-new-group.lv-2 .kec-ice-time-badge { color: #9a3412; }
    .kec-ice-time-group.is-new-group.lv-3 .kec-ice-time-badge { color: #9f1239; }
    .kec-ice-group-tag {
      font-size: 11.5px;
      font-weight: 800;
      padding: 2px 8px;
      border-radius: 999px;
      background: #e2e8f0;
      color: #334155;
      white-space: nowrap;
    }
    .kec-ice-time-group.is-new-group.lv-2 .kec-ice-group-tag {
      background: #ffedd5;
      color: #c2410c;
      border: 1px solid #fdba74;
    }
    .kec-ice-time-group.is-new-group.lv-3 .kec-ice-group-tag {
      background: #ffe4e6;
      color: #be123c;
      border: 1px solid #fda4af;
    }

    .kec-ice-group-cards {
      display: grid;
      gap: 8px;
      flex: 1;
    }
    .kec-ice-group-cards.cols-1 { grid-template-columns: minmax(0, 1fr); }
    .kec-ice-group-cards.cols-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .kec-ice-group-cards.cols-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .kec-ice-group-cards.cols-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }

    .kec-ice-stn-item {
      background: #ffffff;
      border: 1px solid #cbd5e1;
      border-left-width: 4px;
      border-radius: 8px;
      padding: 9px 10px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 6px;
      min-width: 0;
      box-shadow: 0 1px 3px rgba(15, 23, 42, 0.05);
      cursor: pointer;
      transition: transform 0.12s ease, box-shadow 0.15s ease, border-color 0.15s ease;
    }
    .kec-ice-stn-item:hover {
      transform: translateY(-1px);
      box-shadow: 0 4px 12px rgba(15, 23, 42, 0.12);
      border-color: #94a3b8;
    }
    .kec-ice-stn-item:focus-visible { outline: 2.5px solid #2563eb; outline-offset: 1px; }
    .kec-ice-stn-item.lv-0 { border-left-color: #0d9488; background: #f8fafc; }
    .kec-ice-stn-item.lv-1 { border-left-color: #eab308; background: #fefef8; }
    .kec-ice-stn-item.lv-2 { border-left-color: #f97316; }
    .kec-ice-stn-item.lv-3 { border-left-color: #e11d48; background: #fffafb; }

    .kec-ice-stn-row1 {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 6px;
    }
    .kec-ice-stn-title-wrap {
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 1px;
    }
    .kec-ice-stn-title {
      font-size: 14px;
      font-weight: 850;
      color: #0f172a;
      letter-spacing: -0.3px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .kec-ice-stn-submeta {
      font-size: 11.5px;
      font-weight: 700;
      color: #64748b;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .kec-ice-lv-pill {
      font-size: 11.5px;
      font-weight: 850;
      padding: 2px 7px;
      border-radius: 999px;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .kec-ice-grade-details { text-align: right; }
    .kec-ice-grade-details summary { cursor: pointer; list-style: none; }
    .kec-ice-grade-details summary::-webkit-details-marker { display: none; }
    .kec-ice-grade-details small { display: block; padding-top: 3px; }
    .kec-ice-card-warnings { margin: 0; padding-inline-start: 1.2em; font-size: .82rem; font-weight: 700; }
    .kec-ice-lv-pill.lv-0 { background: #ccfbf1; color: #0f766e; border: 1px solid #5eead4; }
    .kec-ice-lv-pill.lv-1 { background: #fef9c3; color: #854d0e; border: 1px solid #fde047; }
    .kec-ice-lv-pill.lv-2 { background: #ffedd5; color: #c2410c; border: 1px solid #fdba74; }
    .kec-ice-lv-pill.lv-3 { background: #ffe4e6; color: #be123c; border: 1px solid #fda4af; }

    .kec-ice-chip-row {
      display: grid;
      grid-template-columns: 1fr 1fr auto;
      gap: 4px;
      align-items: center;
    }
    .kec-ice-chip {
      background: #f1f5f9;
      border: 1px solid #e2e8f0;
      border-radius: 6px;
      padding: 4px 6px;
      font-size: 12px;
      font-weight: 800;
      color: #1e293b;
      font-variant-numeric: tabular-nums;
      white-space: nowrap;
      text-align: center;
    }
    .kec-ice-chip small {
      font-size: 10.5px;
      font-weight: 700;
      color: #64748b;
      margin-right: 3px;
    }
    .kec-ice-chip.is-cold {
      background: #fff1f2;
      border-color: #fda4af;
      color: #be123c;
    }
    .kec-ice-chip.is-wet {
      background: #e0f2fe;
      border-color: #7dd3fc;
      color: #0369a1;
    }

    .kec-ice-stn-note {
      font-size: 11.5px;
      font-weight: 700;
      color: #475569;
      line-height: 1.3;
      letter-spacing: -0.2px;
    }
    .kec-ice-stn-note.is-cold { color: #b91c1c; font-weight: 800; }

    .kec-ice-foot-wrap {
      flex-shrink: 0;
      background: #f8fafc;
      border-top: 1px solid #e2e8f0;
    }
    .kec-ice-timer-track {
      width: 100%;
      height: 3.5px;
      background: #e2e8f0;
      overflow: hidden;
    }
    .kec-ice-timer-fill {
      height: 100%;
      width: 100%;
      background: linear-gradient(90deg, #f97316, #2563eb);
      transition: width 0.25s linear;
    }
    .kec-ice-modal.is-level-3 .kec-ice-timer-fill {
      background: linear-gradient(90deg, #e11d48, #f97316);
    }
    .kec-ice-foot {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 10px 20px calc(12px + env(safe-area-inset-bottom, 0px));
      gap: 12px;
      flex-wrap: wrap;
    }
    .kec-ice-scope-note {
      font-size: 12.5px;
      color: #475569;
      font-weight: 650;
    }
    .kec-ice-confirm {
      background: #1d6ce0;
      color: #ffffff;
      border: 0;
      border-radius: 8px;
      padding: 9px 22px;
      min-width: 136px;
      font-size: 14.5px;
      font-weight: 850;
      font-variant-numeric: tabular-nums;
      cursor: pointer;
      box-shadow: 0 2px 8px rgba(29, 108, 224, 0.28);
    }
    .kec-ice-confirm:hover { background: #1557b8; }

    @media (max-width: 1120px) {
      .kec-ice-corridor-cells {
        grid-template-columns: repeat(4, minmax(0, 1fr));
      }
      .kec-ice-groups-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
      .kec-ice-time-group.span-1,
      .kec-ice-time-group.span-2,
      .kec-ice-time-group.span-3,
      .kec-ice-time-group.span-4 {
        grid-column: span 2;
      }
      .kec-ice-group-cards.cols-3,
      .kec-ice-group-cards.cols-4 {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
    }

    @media (max-width: 680px) {
      .kec-ice-backdrop {
        padding: max(8px, env(safe-area-inset-top, 0px)) 10px max(8px, env(safe-area-inset-bottom, 0px));
      }
      .kec-ice-modal {
        width: 100%;
        border-radius: 12px;
      }
      .kec-ice-head {
        padding: 8px 12px;
        gap: 6px;
      }
      .kec-ice-head-left {
        gap: 6px;
      }
      .kec-ice-head strong {
        font-size: 14px;
      }
      .kec-ice-reftime-pill {
        font-size: 11px;
        padding: 2px 7px;
      }
      .kec-ice-close {
        min-width: 44px;
        min-height: 44px;
        font-size: 18px;
        padding: 2px 6px;
      }
      .kec-ice-body {
        padding: 8px 10px;
        gap: 7px;
      }
      .kec-ice-banner {
        padding: 8px 10px;
        gap: 5px;
        border-radius: 8px;
      }
      .kec-ice-banner-main {
        gap: 8px;
        width: 100%;
      }
      .kec-ice-arrow {
        width: 28px;
        height: 28px;
        border-radius: 7px;
        font-size: 16px;
      }
      .kec-ice-banner-txt strong {
        font-size: 14.5px;
        line-height: 1.2;
      }
      .kec-ice-banner-txt em {
        font-size: 12px;
        line-height: 1.2;
      }
      .kec-ice-banner-side {
        align-items: center;
        flex-direction: row;
        justify-content: space-between;
        width: 100%;
        padding-left: 36px;
      }
      .kec-ice-sub-pill {
        display: none;
      }
      .kec-ice-summary-stat {
        font-size: 11.5px;
      }
      .kec-ice-corridor-strip {
        padding: 6px 8px;
        gap: 5px;
        border-radius: 8px;
      }
      .kec-ice-corridor-head {
        font-size: 11.5px;
        gap: 4px;
      }
      .kec-ice-corridor-legend {
        gap: 6px;
        font-size: 10.5px;
      }
      .kec-ice-corridor-cells {
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 5px;
      }
      .kec-cor-cell {
        flex-direction: row;
        align-items: center;
        justify-content: space-between;
        gap: 4px;
        padding: 5px 7px;
        border-top-width: 1px;
        border-left-width: 3.5px;
      }
      .kec-cor-cell.lv-0 { border-top-color: #cbd5e1; border-left-color: #0ea5e9; }
      .kec-cor-cell.lv-1 { border-top-color: #fde047; border-left-color: #eab308; }
      .kec-cor-cell.lv-2 { border-top-color: #fb923c; border-left-color: #f97316; }
      .kec-cor-cell.lv-3 { border-top-color: #fb7185; border-left-color: #e11d48; }
      .kec-cor-cell.lv-null { border-top-color: #cbd5e1; border-left-color: #94a3b8; }
      .kec-cor-name-pc { display: none; }
      .kec-cor-name-mob { display: inline; }
      .kec-cor-name {
        font-size: 13px;
        white-space: normal;
        overflow: visible;
        overflow-wrap: anywhere;
        flex: 1 1 auto;
        min-width: 0;
      }
      .kec-cor-meta {
        flex: 0 0 auto;
        justify-content: flex-end;
        gap: 3px;
        font-size: 10.5px;
      }
      .kec-ice-groups-grid {
        grid-template-columns: 1fr;
        gap: 7px;
      }
      .kec-ice-time-group {
        padding: 7px 8px;
        gap: 6px;
        border-radius: 8px;
      }
      .kec-ice-time-group.span-1,
      .kec-ice-time-group.span-2,
      .kec-ice-time-group.span-3,
      .kec-ice-time-group.span-4 {
        grid-column: span 1;
      }
      .kec-ice-group-head {
        padding-bottom: 4px;
      }
      .kec-ice-time-badge {
        font-size: 12px;
      }
      .kec-ice-group-tag {
        font-size: 10.5px;
        padding: 1.5px 7px;
      }
      .kec-ice-group-cards {
        gap: 6px;
      }
      .kec-ice-group-cards.cols-2,
      .kec-ice-group-cards.cols-3,
      .kec-ice-group-cards.cols-4 {
        grid-template-columns: 1fr;
      }
      .kec-ice-stn-item {
        padding: 7px 9px;
        gap: 4px;
        border-radius: 7px;
      }
      .kec-ice-stn-title {
        font-size: 13px;
      }
      .kec-ice-stn-submeta {
        font-size: 10.5px;
      }
      .kec-ice-lv-pill {
        font-size: 10.5px;
        padding: 1.5px 6px;
      }
      .kec-ice-chip-row {
        gap: 4px;
      }
      .kec-ice-chip {
        padding: 3px 4px;
        font-size: 11px;
        border-radius: 5px;
      }
      .kec-ice-chip small {
        font-size: 9.5px;
        margin-right: 2px;
      }
      .kec-ice-stn-note {
        font-size: 10.5px;
        line-height: 1.25;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .kec-ice-foot {
        padding: 7px 12px calc(12px + env(safe-area-inset-bottom, 0px));
        gap: 6px;
      }
      .kec-ice-scope-note {
        font-size: 11px;
        line-height: 1.25;
      }
      .kec-ice-confirm {
        width: 100%;
        padding: 8px 14px;
        font-size: 14px;
      }
    }
  `;
  document.head.appendChild(style);
}

let sharedAudioCtx = null;
let activeChimeTimers = [];
let activeOscillators = [];

export function stopAlertChime() {
  for (const timer of activeChimeTimers) {
    clearTimeout(timer);
  }
  activeChimeTimers = [];
  for (const osc of activeOscillators) {
    try {
      osc.stop();
    } catch {}
  }
  activeOscillators = [];
}

function playSingleChimeBurst(kind = 'warning', level = 2) {
  try {
    if (typeof window === 'undefined') return false;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return false;
    if (!sharedAudioCtx || sharedAudioCtx.state === 'closed') {
      sharedAudioCtx = new Ctx();
    }
    if (sharedAudioCtx.state === 'suspended') {
      sharedAudioCtx.resume().catch(() => {});
    }
    const now = sharedAudioCtx.currentTime;
    const notes = kind === 'clear'
      ? [587.33, 783.99]
      : level >= 3
        ? [587.33, 783.99, 987.77, 1174.66]
        : [523.25, 659.25, 880.0];
    const oscType = kind === 'clear' ? 'sine' : 'triangle';
    const spacing = level >= 3 ? 0.14 : 0.17;
    const peak = level >= 3 ? 0.17 : 0.13;
    notes.forEach((freq, idx) => {
      const osc = sharedAudioCtx.createOscillator();
      const gain = sharedAudioCtx.createGain();
      osc.type = oscType;
      const at = now + idx * spacing;
      osc.frequency.setValueAtTime(freq, at);
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(peak, at + 0.045);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.39);
      osc.connect(gain);
      gain.connect(sharedAudioCtx.destination);
      activeOscillators.push(osc);
      osc.onended = () => {
        activeOscillators = activeOscillators.filter(o => o !== osc);
      };
      osc.start(at);
      osc.stop(at + 0.41);
    });
    return true;
  } catch {
    return false;
  }
}

export function startRepeatingAlertChime({
  kind = 'warning',
  level = 2,
  repeat = true,
  canPlay = () => true,
  intervalMs = ALERT_CHIME_INTERVAL_MS,
  repeatCount = ALERT_CHIME_REPEAT_COUNT
} = {}) {
  stopAlertChime();
  if (!canPlay()) return { burstsScheduled: 0, offsetsMs: [] };
  const totalBursts = repeat ? Math.max(1, repeatCount) : 1;
  const offsetsMs = Array.from({ length: totalBursts }, (_, idx) => idx * intervalMs);
  const played = playSingleChimeBurst(kind, level);
  if (!played || totalBursts <= 1) {
    return { burstsScheduled: played ? 1 : 0, offsetsMs: played ? [0] : [] };
  }
  for (let i = 1; i < totalBursts; i++) {
    const timer = setTimeout(() => {
      activeChimeTimers = activeChimeTimers.filter(t => t !== timer);
      if (!canPlay()) {
        stopAlertChime();
        return;
      }
      playSingleChimeBurst(kind, level);
    }, offsetsMs[i]);
    timer?.unref?.();
    activeChimeTimers.push(timer);
  }
  return { burstsScheduled: totalBursts, offsetsMs };
}

export function getActiveAlertChimeCount() {
  return activeChimeTimers.length;
}

export function mountIceAlertModal({
  soundEnabled = () => true,
  soundRepeat = () => ALERT_CHIME_REPEAT_COUNT,
  onAcknowledge = null,
  onAutoClose = null,
  onSelectItem = null,
  onShow = () => {},
  getSectorWarnings = () => [],
  autoCloseSec = POPUP_AUTO_CLOSE_SEC,
  maxExtendSec = POPUP_MAX_EXTEND_SEC
} = {}) {
  if (typeof document === 'undefined') {
    return {
      update: () => ({ activeAlertIds: [], escalatedIds: [] }),
      refreshWarningContext: () => {},
      showPreview: () => {},
      showWarningNotices: () => ({ shouldPopup: false }),
      close: () => {}
    };
  }
  injectModalStylesOnce();

  let prevLevels = {};
  let prevEscalations = {};
  let initialized = false;
  let activeEvaluation = null;
  let activeMode = null; // 'ice' | 'warning-notice' | null
  let activeWarningNoticeKeys = [];
  let pendingIcePopup = null;
  let countdownTimer = null;
  let modalOpenedAtMs = 0;
  let lastBodyInteractionMs = null;

  const DEFAULT_ICE_HEAD = '[알림] 고령지사 도로살얼음 위험정보';
  const DEFAULT_WARNING_HEAD = '[특보알림] 기상청 공식 특보 통보 (대설·호우·태풍)';
  const DEFAULT_SCOPE_NOTE = '* 기상청 RWIS · 결측 시 012 분석 · 고령지사 관할 알림 · 1분 후 자동 닫힘 (제목·카드 클릭 시 닫힘/지도 포커스)';
  const WARNING_SCOPE_NOTE = '* 기상청 공식 특보 통보문(대설·호우·태풍) · 고령지사 감시 5개 특보구역 · 1분 후 자동 닫힘 (확인·카드 클릭 시 닫힘)';
  const ICE_LEGEND_HTML = `
    <span><i style="background:#0ea5e9"></i>안전</span>
    <span><i style="background:#eab308"></i>관심</span>
    <span><i style="background:#f97316"></i>주의</span>
    <span><i style="background:#e11d48"></i>위험</span>
  `;
  const WARNING_LEGEND_HTML = `
    <span><i style="background:#e11d48"></i>경보</span>
    <span><i style="background:#f97316"></i>주의보</span>
    <span><i style="background:#eab308"></i>예비</span>
    <span><i style="background:#0ea5e9"></i>해제·평시</span>
  `;

  let backdrop = document.getElementById('kecIceAlertBackdrop');
  if (!backdrop) {
    backdrop = document.createElement('div');
    backdrop.id = 'kecIceAlertBackdrop';
    backdrop.className = 'kec-ice-backdrop';
    backdrop.hidden = true;
    backdrop.innerHTML = `
      <div class="kec-ice-modal is-level-2" role="alertdialog" aria-modal="true" aria-labelledby="kecIceAlertHeadline">
        <div class="kec-ice-head">
          <div class="kec-ice-head-left">
            <strong>[알림] 고령지사 도로살얼음 위험정보</strong>
            <span class="kec-ice-reftime-pill">🕒 최신 발표 : <span id="kecIceRefTime">—</span></span>
          </div>
          <button type="button" class="kec-ice-close" id="kecIceCloseBtn" aria-label="알림 닫기">✕</button>
        </div>
        <div class="kec-ice-body" id="kecIceBody">
          <div class="kec-ice-banner" id="kecIceBanner" role="button" tabindex="0" title="클릭하면 알림을 확인하고 닫습니다">
            <div class="kec-ice-banner-main">
              <span class="kec-ice-arrow" aria-hidden="true">⬆</span>
              <div class="kec-ice-banner-txt">
                <strong id="kecIceAlertHeadline">도로살얼음 위험정보 주의 격상 알림</strong>
                <em id="kecIceAlertDirective">온도, 노면상태 확인 후 예비살포</em>
              </div>
            </div>
            <div class="kec-ice-banner-side">
              <span class="kec-ice-sub-pill" id="kecIceAlertSub">고정식 기상정보 확인 후 예비살포 실시</span>
              <span class="kec-ice-summary-stat" id="kecIceCountBadge">—</span>
            </div>
          </div>

          <section class="kec-ice-corridor-strip" id="kecIceCorridorStrip" aria-label="고령지사 감시 전 구간 현황">
            <div class="kec-ice-corridor-head">
              <span id="kecIceCorridorTitle">🛣️ 고령지사 감시 8개 전 구간 한눈에 보기 (함양IC 95.0k → 옥포JC 176.0k)</span>
              <span class="kec-ice-corridor-legend">
                <span><i style="background:#0ea5e9"></i>안전</span>
                <span><i style="background:#eab308"></i>관심</span>
                <span><i style="background:#f97316"></i>주의</span>
                <span><i style="background:#e11d48"></i>위험</span>
              </span>
            </div>
            <div class="kec-ice-corridor-cells" id="kecIceCorridorCells"></div>
          </section>

          <div class="kec-ice-groups-grid" id="kecIceStnList"></div>
        </div>
        <div class="kec-ice-foot-wrap">
          <div class="kec-ice-timer-track" aria-hidden="true">
            <div class="kec-ice-timer-fill" id="kecIceTimerFill"></div>
          </div>
          <div class="kec-ice-foot">
            <span class="kec-ice-scope-note" id="kecIceScopeNote">${DEFAULT_SCOPE_NOTE}</span>
            <button type="button" class="kec-ice-confirm" id="kecIceConfirmBtn">확인 (60초)</button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
  }

  const modalEl = backdrop.querySelector('.kec-ice-modal');
  const bodyEl = backdrop.querySelector('#kecIceBody');
  const bannerEl = backdrop.querySelector('#kecIceBanner');
  const confirmBtn = backdrop.querySelector('#kecIceConfirmBtn');
  const timerFill = backdrop.querySelector('#kecIceTimerFill');
  const scopeNoteEl = backdrop.querySelector('#kecIceScopeNote');

  function stopCountdown() {
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  }

  function syncCountdownTickUI(tick) {
    if (confirmBtn) {
      confirmBtn.textContent = formatConfirmCountdownText(tick.remainSec, { paused: tick.paused });
    }
    if (timerFill) {
      timerFill.style.width = `${tick.progressPct.toFixed(1)}%`;
    }
    if (scopeNoteEl) {
      if (tick.extended || tick.paused) {
        const capMin = Math.floor(tick.maxRemainSec / 60);
        const capSec = String(tick.maxRemainSec % 60).padStart(2, '0');
        scopeNoteEl.textContent = `📖 읽는 중 자동 닫힘 보호 · 최초 노출 기준 최대 5분 내 닫힘 (최대 잔여 ${capMin}:${capSec})`;
      } else {
        scopeNoteEl.textContent = activeMode === 'warning-notice' ? WARNING_SCOPE_NOTE : DEFAULT_SCOPE_NOTE;
      }
    }
  }

  function getActiveItemsForClose() {
    const items = activeEvaluation?.activeItems?.length
      ? activeEvaluation.activeItems
      : (activeEvaluation?.triggeredItems || []);
    const states = readJsonStorage(ICE_ALERT_STATE_KEY);
    return items.filter(item => {
      if (!item.alertSource) return true;
      const current = states[item.id];
      // 이전 경보 화면을 닫아도 이후 격상의 확인·닫힘 이력은 변경하지 않는다.
      return current?.level === item.toLevel && current.escalatedAt === item.escalatedAt;
    });
  }

  function writeScopedEntries(storageKey, items, buildEntry) {
    const map = readJsonStorage(storageKey);
    for (const t of items) {
      const next = buildEntry(t, map[t.id]);
      map[t.id] = next;
      for (const sid of (t.ackStnIds ?? t.stnIds ?? [])) {
        const sk = `stn:${sid}`;
        map[sk] = buildEntry(t, map[sk]);
      }
    }
    writeJsonStorage(storageKey, map);
  }

  function recordWarningNoticeAck(mode = 'ack') {
    if (!activeWarningNoticeKeys.length) return;
    const nowMs = Date.now();
    const map = Object.fromEntries(Object.entries(readJsonStorage(WARNING_NOTICE_ACK_KEY))
      .filter(([, entry]) => Number.isFinite(entry?.atMs) && nowMs - entry.atMs <= ACK_TTL_MS));
    for (const k of activeWarningNoticeKeys) {
      map[k] = { atMs: nowMs, mode };
    }
    writeJsonStorage(WARNING_NOTICE_ACK_KEY, map);
    activeWarningNoticeKeys = [];
  }

  function flushPendingIcePopupIfAny() {
    if (!pendingIcePopup) return false;
    const nextEv = pendingIcePopup;
    pendingIcePopup = null;
    const checkList = nextEv.triggeredItems?.length ? nextEv.triggeredItems : (nextEv.activeItems || []);
    if (checkList.length) {
      const ack = readJsonStorage(ICE_ALERT_ACK_KEY);
      const dismiss = readJsonStorage(ICE_ALERT_DISMISS_KEY);
      const states = readJsonStorage(ICE_ALERT_STATE_KEY);
      const alreadyHandled = checkList.every(t => {
        const aliases = t.ackStnIds ?? t.stnIds;
        return isItemAcknowledged(ack, t.id, aliases, t.toLevel)
          || isItemDismissedSameState(dismiss, t.id, aliases, t.toLevel, t.escalatedAt)
          || coveredByFsm(t.alertSource, t.id, t.toLevel, ack, dismiss, states);
      });
      if (alreadyHandled) return false;
    }
    announceIcePopup(nextEv);
    return true;
  }

  // 사용자 직접 확인(Ack) — ICE_ALERT_ACK_KEY에 mode:'ack' 기록, 타 탭/페이지 동시 닫힘 및 중복 알림 차단
  const acknowledgeAndClose = (source = 'button') => {
    stopCountdown();
    stopAlertChime();
    if (activeMode === 'warning-notice') {
      recordWarningNoticeAck('ack');
      activeMode = null;
      backdrop.hidden = true;
      onAcknowledge?.({ mode: 'ack', source, kind: 'warning-notice' });
      flushPendingIcePopupIfAny();
      return;
    }
    const itemsToAck = getActiveItemsForClose();
    if (itemsToAck.length) {
      recordIceActivity('acknowledged', 1);
      const nowMs = Date.now();
      writeScopedEntries(ICE_ALERT_ACK_KEY, itemsToAck, (t, prev) => ({
        level: Math.max(Number(prev?.level || 0), Number(t.toLevel || 2)),
        atMs: nowMs,
        mode: 'ack',
        escalatedAt: t.escalatedAt || ''
      }));
      // 직접 확인 시 동일 항목의 자동 닫힘(dismiss) 기록은 정리해 상태 분리 유지
      const dismiss = readJsonStorage(ICE_ALERT_DISMISS_KEY);
      let dismissChanged = false;
      for (const t of itemsToAck) {
        if (dismiss[t.id]) { delete dismiss[t.id]; dismissChanged = true; }
        for (const sid of (t.ackStnIds ?? t.stnIds ?? [])) {
          if (dismiss[`stn:${sid}`]) { delete dismiss[`stn:${sid}`]; dismissChanged = true; }
        }
      }
      if (dismissChanged) writeJsonStorage(ICE_ALERT_DISMISS_KEY, dismiss);
    }
    activeMode = null;
    backdrop.hidden = true;
    onAcknowledge?.({ mode: 'ack', source });
  };

  // 1분 자동 닫힘 또는 5분 최대 유예 도달 — ICE_ALERT_ACK_KEY와 분리된 ICE_ALERT_DISMISS_KEY에 기록해 다음 폴링 재오픈 방지
  const autoCloseModal = (reason = 'auto-close') => {
    stopCountdown();
    stopAlertChime();
    if (activeMode === 'warning-notice') {
      recordWarningNoticeAck(reason);
      activeMode = null;
      backdrop.hidden = true;
      onAutoClose?.({ mode: reason, kind: 'warning-notice' });
      flushPendingIcePopupIfAny();
      return;
    }
    const itemsToDismiss = getActiveItemsForClose();
    if (itemsToDismiss.length) {
      const nowMs = Date.now();
      writeScopedEntries(ICE_ALERT_DISMISS_KEY, itemsToDismiss, (t, prev) => ({
        level: Math.max(Number(prev?.level || 0), Number(t.toLevel || 2)),
        atMs: nowMs,
        mode: reason,
        escalatedAt: t.escalatedAt || ''
      }));
    }
    activeMode = null;
    backdrop.hidden = true;
    onAutoClose?.({ mode: reason });
  };

  const selectItemAndClose = (item) => {
    acknowledgeAndClose('item');
    if (item && typeof onSelectItem === 'function') {
      try {
        onSelectItem(item);
      } catch {}
    }
  };

  function evaluateAndTickCountdown() {
    if (backdrop.hidden) {
      stopCountdown();
      return;
    }
    const tick = computeModalCountdownState({
      openedAtMs: modalOpenedAtMs,
      baseAutoCloseSec: autoCloseSec,
      maxExtendSec,
      lastInteractionMs: lastBodyInteractionMs,
      nowMs: Date.now()
    });
    if (tick.expired) {
      syncCountdownTickUI({ ...tick, remainSec: 0, progressPct: 0 });
      autoCloseModal(tick.reason || 'auto-close');
      return;
    }
    syncCountdownTickUI(tick);
  }

  function startCountdown() {
    stopCountdown();
    modalOpenedAtMs = Date.now();
    lastBodyInteractionMs = null;
    evaluateAndTickCountdown();
    countdownTimer = setInterval(evaluateAndTickCountdown, 250);
  }

  // 모달 본문 스크롤·터치 조작 시 읽는 도중 닫히지 않도록 타이머 일시정지/연장 (최초 노출 후 최대 5분 상한)
  const markBodyInteraction = () => {
    if (backdrop.hidden || !modalOpenedAtMs) return;
    lastBodyInteractionMs = Date.now();
    evaluateAndTickCountdown();
  };
  for (const evtName of ['scroll', 'wheel', 'touchstart', 'touchmove', 'pointerdown']) {
    bodyEl?.addEventListener(evtName, markBodyInteraction, { passive: true });
  }

  backdrop.querySelector('#kecIceCloseBtn')?.addEventListener('click', () => acknowledgeAndClose('close-btn'));
  confirmBtn?.addEventListener('click', () => acknowledgeAndClose('confirm-btn'));
  bannerEl?.addEventListener('click', () => acknowledgeAndClose('banner'));
  bannerEl?.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      acknowledgeAndClose('banner');
    }
  });
  backdrop.addEventListener('click', e => {
    if (e.target === backdrop) acknowledgeAndClose('backdrop');
  });
  document.addEventListener('keydown', e => {
    if (!backdrop.hidden && e.key === 'Escape') acknowledgeAndClose('escape');
  });

  // 타 탭/페이지에서 직접 확인(Ack) 처리된 경고는 즉시 닫기 (storage + visibilitychange 양쪽 연동)
  function syncExternalAck() {
    if (backdrop.hidden) return;
    if (activeMode === 'warning-notice') {
      if (!activeWarningNoticeKeys.length) return;
      const wAck = readJsonStorage(WARNING_NOTICE_ACK_KEY);
      const nowMs = Date.now();
      const allWarnAcked = activeWarningNoticeKeys.every(k => wAck[k] && (nowMs - Number(wAck[k].atMs || 0) <= ACK_TTL_MS));
      if (allWarnAcked) {
        stopCountdown();
        stopAlertChime();
        activeWarningNoticeKeys = [];
        activeMode = null;
        backdrop.hidden = true;
        flushPendingIcePopupIfAny();
      }
      return;
    }
    if (!activeEvaluation) return;
    const checkList = activeEvaluation.triggeredItems?.length
      ? activeEvaluation.triggeredItems
      : (activeEvaluation.activeItems || []);
    if (!checkList.length) return;
    const ack = readJsonStorage(ICE_ALERT_ACK_KEY);
    const dismiss = readJsonStorage(ICE_ALERT_DISMISS_KEY);
    const states = readJsonStorage(ICE_ALERT_STATE_KEY);
    const allAcked = checkList.every(t => {
      const aliases = t.ackStnIds ?? t.stnIds;
      return isItemAcknowledged(ack, t.id, aliases, t.toLevel)
        || isItemDismissedSameState(dismiss, t.id, aliases, t.toLevel, t.escalatedAt)
        || coveredByFsm(t.alertSource, t.id, t.toLevel, ack, dismiss, states);
    });
    if (allAcked) {
      stopCountdown();
      stopAlertChime();
      activeMode = null;
      backdrop.hidden = true;
    }
  }

  window.addEventListener('storage', e => {
    if (!e.key || e.key === ICE_ALERT_ACK_KEY || e.key === ICE_ALERT_DISMISS_KEY || e.key === WARNING_NOTICE_ACK_KEY) {
      syncExternalAck();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      syncExternalAck();
    }
  });

  function buildStnCardNode(item) {
    const box = document.createElement('div');
    box.className = `kec-ice-stn-item lv-${item.toLevel}`;
    box.dataset.iceZone = String(item.id).match(/^(?:frg-)?zone:(\d+)$/)?.[1] || '';
    if (item.eventId) box.dataset.iceEventId = item.eventId;
    box.setAttribute('role', 'button');
    box.setAttribute('tabindex', '0');
    box.title = `${item.label} 구간으로 이동하고 알림 닫기`;
    box.addEventListener('click', () => selectItemAndClose(item));
    box.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        selectItemAndClose(item);
      }
    });

    // Row 1: 구간명 + 이정/기준관측소 + 등급 상승 배지
    const r1 = document.createElement('div');
    r1.className = 'kec-ice-stn-row1';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'kec-ice-stn-title-wrap';
    const titleSpan = document.createElement('span');
    titleSpan.className = 'kec-ice-stn-title';
    titleSpan.textContent = item.label;
    const subMeta = document.createElement('span');
    subMeta.className = 'kec-ice-stn-submeta';
    const metaParts = [];
    if (item.kmLabel) metaParts.push(item.kmLabel);
    if (item.stationName) metaParts.push(`${item.stationName} 기준`);
    subMeta.textContent = metaParts.join(' · ') || '고정식 기상관측 확인';
    titleWrap.append(titleSpan, subMeta);

    const sourceDetails = document.createElement('details');
    sourceDetails.className = 'kec-ice-grade-details';
    const pill = document.createElement('summary');
    pill.className = `kec-ice-lv-pill lv-${item.toLevel}`;
    const fromPart = item.fromLevel !== null && item.fromLevel !== undefined ? `${item.fromLevel}→` : '';
    pill.textContent = `⬆ ${fromPart}${item.toLevel}단계 (${item.toLabel}) ⓘ`;
    pill.title = '등급 자료 출처 및 기준시각';
    const source = document.createElement('small');
    const sourceName = item.alertSource === 'FRG' ? '기상청 012 FRG' : item.alertSource === 'FSM' ? '기상청 RWIS FSM' : '도로살얼음 위험정보';
    source.textContent = [sourceName, item.referenceTime && `기준 ${item.referenceTime}`].filter(Boolean).join(' · ');
    sourceDetails.append(pill, source);
    sourceDetails.addEventListener('click', event => event.stopPropagation());
    sourceDetails.addEventListener('keydown', event => {
      if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
    });
    r1.append(titleWrap, sourceDetails);

    // Row 2: 3칸 센서 칩 (대기온도 | 노면온도 | 노면상태)
    const chips = document.createElement('div');
    chips.className = 'kec-ice-chip-row';

    const airChip = document.createElement('span');
    airChip.className = 'kec-ice-chip' + (item.airTemp !== null && item.airTemp <= 4.0 ? ' is-cold' : '');
    const airSmall = document.createElement('small');
    airSmall.textContent = '대기 ';
    airChip.append(airSmall, document.createTextNode(item.airTemp !== null ? `${item.airTemp.toFixed(1)}°C` : '—'));

    const roadChip = document.createElement('span');
    roadChip.className = 'kec-ice-chip' + (item.roadTemp !== null && item.roadTemp <= 2.0 ? ' is-cold' : '');
    const roadSmall = document.createElement('small');
    roadSmall.textContent = '노면 ';
    roadChip.append(roadSmall, document.createTextNode(item.roadTemp !== null ? `${item.roadTemp.toFixed(1)}°C` : '확인중'));

    const surfChip = document.createElement('span');
    const isWet = item.surfaceState && item.surfaceState !== '건조' && item.surfaceState !== '확인 필요';
    surfChip.className = 'kec-ice-chip' + (isWet ? ' is-wet' : '');
    surfChip.textContent = item.surfaceState || '확인 필요';

    chips.append(airChip, roadChip, surfChip);

    // Row 3: 의사결정 요약 문구
    const r3 = document.createElement('div');
    r3.className = 'kec-ice-stn-note' + ((item.isColdCondition || item.toLevel >= 3) ? ' is-cold' : '');
    r3.textContent = item.toLevel >= 3
      ? '🚨 위험단계 · 즉시 예비살포 실시 → 상황판단회의'
      : (item.shortNote || item.tempCheckNote || '온도·노면 확인 후 예비살포 판단');

    box.append(r1, chips, r3);
    return box;
  }

  function refreshWarningContext() {
    if (activeMode !== 'ice') return;
    const warnings = getSectorWarnings().filter(warning => !warning.pending);
    for (const card of backdrop.querySelectorAll('[data-ice-zone]')) {
      const counties = ZONE_INTEGRATION_MAP[card.dataset.iceZone]?.county.replace(/군/g, '').split('·') || [];
      const lines = warnings.filter(warning => counties.includes(warning.region.countyName.replace('군', '')))
        .map(warning => (warning.held ? '직전 확인 · ' : '') + warning.line);
      const current = card.querySelector('.kec-ice-card-warnings');
      if (!lines.length) {
        current?.remove();
        continue;
      }
      const list = current || document.createElement('ul');
      list.className = 'kec-ice-card-warnings';
      list.replaceChildren(...lines.map(line => {
        const li = document.createElement('li');
        li.textContent = line;
        return li;
      }));
      if (!current) card.append(list);
    }
  }

  function buildWarningCardNode(item) {
    const box = document.createElement('div');
    box.className = `kec-ice-stn-item lv-${item.toLevel}`;
    box.setAttribute('role', 'button');
    box.setAttribute('tabindex', '0');
    box.title = `${item.region} 특보구역 확인 및 닫기`;
    box.addEventListener('click', () => selectItemAndClose(item));
    box.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        selectItemAndClose(item);
      }
    });

    const r1 = document.createElement('div');
    r1.className = 'kec-ice-stn-row1';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'kec-ice-stn-title-wrap';
    const titleSpan = document.createElement('span');
    titleSpan.className = 'kec-ice-stn-title';
    titleSpan.textContent = item.region;
    const subMeta = document.createElement('span');
    subMeta.className = 'kec-ice-stn-submeta';
    subMeta.textContent = `특보구역 ${item.regionCode} · 기상청 공식 통보`;
    titleWrap.append(titleSpan, subMeta);

    const pill = document.createElement('span');
    pill.className = `kec-ice-lv-pill lv-${item.toLevel}`;
    const icon = item.isClear ? '✓ ' : item.toLevel >= 3 ? '🚨 ' : item.toLevel === 2 ? '⚠ ' : '🟡 ';
    pill.textContent = `${icon}${item.title}`;
    r1.append(titleWrap, pill);

    const chips = document.createElement('div');
    chips.className = 'kec-ice-chip-row';

    const kindChip = document.createElement('span');
    kindChip.className = 'kec-ice-chip' + (item.toLevel >= 3 ? ' is-cold' : item.toLevel === 2 ? ' is-wet' : '');
    const kindSmall = document.createElement('small');
    kindSmall.textContent = '특보 ';
    kindChip.append(kindSmall, document.createTextNode(`${item.kind} (${item.level})`));

    const fcChip = document.createElement('span');
    fcChip.className = 'kec-ice-chip';
    const fcSmall = document.createElement('small');
    fcSmall.textContent = '발표 ';
    fcChip.append(fcSmall, document.createTextNode(item.announcedHm));

    const efChip = document.createElement('span');
    efChip.className = 'kec-ice-chip' + (!item.isClear && item.toLevel >= 2 ? ' is-wet' : '');
    const efSmall = document.createElement('small');
    efSmall.textContent = '발효 ';
    efChip.append(efSmall, document.createTextNode(item.effectiveHm));

    chips.append(kindChip, fcChip, efChip);

    const r3 = document.createElement('div');
    r3.className = 'kec-ice-stn-note' + (item.toLevel >= 3 ? ' is-cold' : '');
    r3.textContent = item.actionNote;

    box.append(r1, chips, r3);
    return box;
  }

  function renderOverviewStrip(cells, { titleText, legendHtml, cols, showHmWhen = c => c.level >= 2 }) {
    const stripSec = backdrop.querySelector('#kecIceCorridorStrip');
    const stripCells = backdrop.querySelector('#kecIceCorridorCells');
    const stripTitle = backdrop.querySelector('#kecIceCorridorTitle');
    const legendEl = backdrop.querySelector('.kec-ice-corridor-legend');
    if (legendEl && legendHtml) legendEl.innerHTML = legendHtml;
    if (cells.length > 0) {
      stripSec.hidden = false;
      stripTitle.textContent = titleText;
      stripCells.style.removeProperty('grid-template-columns');
      stripCells.style.setProperty('--kec-corridor-cols', String(cols || Math.min(8, cells.length)));
      stripCells.replaceChildren(
        ...cells.map(c => {
          const cell = document.createElement('div');
          const lvKey = c.level === null || c.level === undefined ? 'null' : String(c.level);
          cell.className = `kec-cor-cell lv-${lvKey}${c.isNew ? ' is-new' : ''}`;
          cell.setAttribute('role', 'button');
          cell.setAttribute('tabindex', '0');
          cell.title = `${c.label} 확인 및 닫기`;
          cell.addEventListener('click', () => selectItemAndClose(c));
          cell.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              selectItemAndClose(c);
            }
          });
          const nm = document.createElement('div');
          nm.className = 'kec-cor-name';
          const pcName = document.createElement('span');
          pcName.className = 'kec-cor-name-pc';
          pcName.textContent = c.shortLabel || compactCorridorLabel(c.label);
          const mobName = document.createElement('span');
          mobName.className = 'kec-cor-name-mob';
          mobName.textContent = c.mobileLabel || mobileCorridorLabel(c.label);
          nm.append(pcName, mobName);

          const mt = document.createElement('div');
          mt.className = 'kec-cor-meta';
          const lvSpan = document.createElement('span');
          lvSpan.textContent = c.levelName || '안전';
          const tmSpan = document.createElement('span');
          tmSpan.textContent = showHmWhen(c) && c.escalatedHm ? c.escalatedHm : '';
          mt.append(lvSpan, tmSpan);
          cell.append(nm, mt);
          return cell;
        })
      );
    } else {
      stripSec.hidden = true;
    }
  }

  function renderWarningNoticePopup(ev, { silent = false } = {}) {
    activeMode = 'warning-notice';
    activeWarningNoticeKeys = [...(ev.noticeKeys || [])];
    modalEl.classList.toggle('is-level-3', ev.theme === 'level-3');
    modalEl.classList.toggle('is-level-2', ev.theme === 'level-2');
    modalEl.classList.toggle('is-level-1', ev.theme === 'level-1');
    modalEl.classList.toggle('is-warning-clear', ev.theme === 'clear');

    const headTitle = backdrop.querySelector('.kec-ice-head-left strong');
    if (headTitle) headTitle.textContent = DEFAULT_WARNING_HEAD;
    const arrowEl = backdrop.querySelector('.kec-ice-arrow');
    if (arrowEl) arrowEl.textContent = ev.arrowSymbol || '⚠';

    backdrop.querySelector('#kecIceRefTime').textContent = ev.refTimeText || '—';
    backdrop.querySelector('#kecIceAlertHeadline').textContent = ev.headline || '';
    backdrop.querySelector('#kecIceAlertDirective').textContent = ev.directive || '';
    backdrop.querySelector('#kecIceAlertSub').textContent = ev.subDirective || '';
    backdrop.querySelector('#kecIceCountBadge').textContent = ev.countBadgeText || '—';

    renderOverviewStrip(ev.zoneOverview || [], {
      titleText: '🧭 고령지사 감시 5개 특보구역 현황 (함양중부 · 거창군남부 · 합천군서북부 · 고령군 · 달성군남부)',
      legendHtml: WARNING_LEGEND_HTML,
      cols: 5,
      showHmWhen: c => Boolean(c.isNew)
    });

    const listEl = backdrop.querySelector('#kecIceStnList');
    listEl.replaceChildren(
      ...(ev.groups || []).map(grp => {
        const gBox = document.createElement('section');
        gBox.className = `kec-ice-time-group span-${grp.spanCols} lv-${grp.maxLevel} is-new-group`;

        const gHead = document.createElement('div');
        gHead.className = 'kec-ice-group-head';
        const tBadge = document.createElement('span');
        tBadge.className = 'kec-ice-time-badge';
        tBadge.textContent = `🔔 발표 시각 : ${grp.announcedFull}`;

        const gTag = document.createElement('span');
        gTag.className = 'kec-ice-group-tag';
        gTag.textContent = `기상청 공식 통보 · ${grp.count}건`;
        gHead.append(tBadge, gTag);

        const cardsWrap = document.createElement('div');
        cardsWrap.className = `kec-ice-group-cards cols-${grp.innerCols}`;
        cardsWrap.append(...grp.items.map(buildWarningCardNode));

        gBox.append(gHead, cardsWrap);
        return gBox;
      })
    );

    if (!silent) onShow();
    backdrop.hidden = false;
    if (bodyEl && !silent) bodyEl.scrollTop = 0;
    if (!silent) {
      startCountdown();
      confirmBtn?.focus({ preventScroll: true });
      if (soundEnabled()) {
        startRepeatingAlertChime({
          kind: ev.isAllClear ? 'clear' : 'warning',
          level: ev.isAllClear ? 2 : Math.max(2, ev.popupLevel || 2),
          repeatCount: soundRepeat(),
          canPlay: soundEnabled
        });
      }
    }
  }

  function announceIcePopup(ev) {
    const samples = ev.triggeredItems.map(item => ({ ...item, iceLevel: item.toLevel, notify: true }));
    syncIceAnnouncements(samples, fresh => {
      recordIceActivity('shown', 1);
      const ids = new Set(fresh);
      const activeItems = ev.activeItems.map(item => ({ ...item, isNewlyTriggered: ids.has(item.id) }));
      renderPopup({ ...ev, activeItems, triggeredItems: ev.triggeredItems.filter(item => ids.has(item.id)),
        corridorOverview: ev.corridorOverview.map(row => ({ ...row, isNew: ids.has(row.id) })),
        escalationGroups: groupEscalatedItemsByTime(activeItems, ev.refTimeText) }, { silent: false });
    }, () => {
      if (activeMode !== 'warning-notice' || backdrop.hidden) return true;
      pendingIcePopup = ev;
      return false;
    });
  }

  function renderPopup(ev, { silent = false } = {}) {
    activeMode = 'ice';
    activeEvaluation = ev;
    modalEl.classList.toggle('is-level-3', ev.popupLevel >= 3);
    modalEl.classList.toggle('is-level-2', ev.popupLevel === 2);
    modalEl.classList.remove('is-level-1', 'is-warning-clear');
    const headTitle = backdrop.querySelector('.kec-ice-head-left strong');
    if (headTitle) headTitle.textContent = DEFAULT_ICE_HEAD;
    const arrowEl = backdrop.querySelector('.kec-ice-arrow');
    if (arrowEl) arrowEl.textContent = '⬆';
    backdrop.querySelector('#kecIceRefTime').textContent = ev.refTimeText || '—';
    backdrop.querySelector('#kecIceAlertHeadline').textContent = ev.headline || '';
    backdrop.querySelector('#kecIceAlertDirective').textContent = ev.directive || '';
    backdrop.querySelector('#kecIceAlertSub').textContent = ev.subDirective || '';

    const displayItems = ev.activeItems?.length ? ev.activeItems : (ev.triggeredItems || []);
    const newCount = (ev.triggeredItems || []).filter(item => item.isConfirmedEscalation !== false).length;
    const corridor = ev.corridorOverview || [];
    const totalMonitored = corridor.length || 8;
    const held = ev.heldCount || 0;
    backdrop.querySelector('#kecIceCountBadge').textContent = held
      ? `신규 격상 ${newCount}구간 · 현재 ${displayItems.length + held}/${totalMonitored}구간 · 직전 확인 ${held}구간 포함`
      : newCount > 0 && displayItems.length > newCount
        ? `신규 격상 ${newCount}구간 · 현재 발효 총 ${displayItems.length}/${totalMonitored}구간`
        : `현재 주의·위험 발효 ${displayItems.length} / 전체 ${totalMonitored}구간`;

    // 1) 상단 8개 전 구간(함양IC~옥포JC) 한눈에 보기 바 렌더링 (CSS 미디어쿼리에 레이아웃 위임)
    renderOverviewStrip(corridor, {
      titleText: `🛣️ 고령지사 감시 ${corridor.length}개 전 구간 현황 (함양IC 95.0k → 옥포JC 176.0k)`,
      legendHtml: ICE_LEGEND_HTML,
      cols: Math.min(8, corridor.length || 8),
      showHmWhen: c => c.level >= 2
    });

    // 2) 격상 시각(escalatedAt) 기준 묶음 + 4칸(4열) 그리드 렌더링
    const groups = ev.escalationGroups?.length
      ? ev.escalationGroups
      : groupEscalatedItemsByTime(displayItems, ev.refTimeText);

    const listEl = backdrop.querySelector('#kecIceStnList');
    listEl.replaceChildren(
      ...groups.map(grp => {
        const gBox = document.createElement('section');
        gBox.className = `kec-ice-time-group span-${grp.spanCols} lv-${grp.maxLevel}${grp.hasNew ? ' is-new-group' : ''}`;

        const gHead = document.createElement('div');
        gHead.className = 'kec-ice-group-head';
        const tBadge = document.createElement('span');
        tBadge.className = 'kec-ice-time-badge';
        tBadge.textContent = `${grp.hasNew ? '🔔' : '⏱'} ${grp.hasConfirmedTime ? '격상 시각' : '확인 기준시각'} · ${grp.escalatedAt}`;

        const gTag = document.createElement('span');
        gTag.className = 'kec-ice-group-tag';
        if (grp.hasNew) {
          const existing = grp.count - grp.newCount;
          gTag.textContent = `신규 격상 ${grp.newCount}구간${existing ? ` · 기존 발효 ${existing}구간` : ''}`;
        } else {
          gTag.textContent = `기존 발효 유지 · ${grp.count}구간`;
        }
        gHead.append(tBadge, gTag);

        const cardsWrap = document.createElement('div');
        cardsWrap.className = `kec-ice-group-cards cols-${grp.innerCols}`;
        cardsWrap.append(...grp.items.map(buildStnCardNode));

        gBox.append(gHead, cardsWrap);
        return gBox;
      })
    );

    refreshWarningContext();
    if (!silent) onShow();
    backdrop.hidden = false;
    if (bodyEl && !silent) bodyEl.scrollTop = 0;
    if (!silent) {
      startCountdown();
      confirmBtn?.focus({ preventScroll: true });
      if (soundEnabled()) startRepeatingAlertChime({ level: ev.popupLevel, repeatCount: soundRepeat(), canPlay: soundEnabled });
    }
  }

  return {
    refreshWarningContext,
    update({ items = [], roadStations = [], tmKst = '' } = {}) {
      const ackMap = readJsonStorage(ICE_ALERT_ACK_KEY);
      const dismissMap = readJsonStorage(ICE_ALERT_DISMISS_KEY);
      const stateMap = readJsonStorage(ICE_ALERT_STATE_KEY);
      const ev = evaluateBranchIceEscalations({
        prevLevels,
        prevEscalations,
        ackMap,
        dismissMap,
        stateMap,
        initialized,
        items,
        roadStations,
        tmKst
      });
      if (pendingIcePopup && !pendingIcePopup.triggeredItems.every(trigger =>
        ev.activeItems.some(item => item.id === trigger.id && item.toLevel === trigger.toLevel &&
          item.escalatedAt === trigger.escalatedAt))) pendingIcePopup = null;
      const summary = document.getElementById('branchIceSummary');
      if (summary) {
        const held = items.filter(item => item.heldLevel >= 2);
        const unknown = items.filter(item => normalizeIceGrade(item.iceLevel) === null && !item.heldLevel);
        const labels = ev.activeItems.map(item => item.shortLabel + (item.toLevel === 3 ? ' 위험' : ' 주의'));
        for (const item of held) labels.push(item.label + (item.heldLevel === 3 ? ' 위험' : ' 주의') + ' (직전 확인)');
        summary.hidden = !labels.length && !unknown.length;
        summary.textContent = ['도로살얼음', ...labels, unknown.length ? '판정불가 ' + unknown.length + '구간' : ''].filter(Boolean).join(' · ');
      }
      prevLevels = ev.nextLevels;
      prevEscalations = ev.nextEscalations;
      initialized = ev.initialized;
      writeJsonStorage(ICE_ALERT_ACK_KEY, ev.nextAckMap);
      writeJsonStorage(ICE_ALERT_DISMISS_KEY, ev.nextDismissMap);
      writeJsonStorage(ICE_ALERT_STATE_KEY, ev.nextStateMap);

      syncIceAnnouncements(items.filter(item => !ev.triggeredItems.some(trigger => trigger.id === item.id)));
      if (ev.shouldPopup) {
        if (!backdrop.hidden && activeMode === 'warning-notice') {
          pendingIcePopup = ev;
        } else {
          announceIcePopup(ev);
        }
      } else if (!backdrop.hidden && activeMode === 'ice' && activeEvaluation) {
        syncExternalAck();
        if (!backdrop.hidden && activeMode === 'ice' && roadStations?.length) {
          const curList = activeEvaluation.activeItems?.length
            ? activeEvaluation.activeItems
            : (activeEvaluation.triggeredItems || []);
          const needsHydration = curList.some(t => t.roadTemp === null);
          if (needsHydration) {
            const itemById = new Map(items.map(it => [String(it?.id || ''), it]));
            const refreshOne = t => {
              const src = itemById.get(String(t.id));
              return src ? { ...t, ...summarizeStationWeather(src.stnIds || [], roadStations) } : t;
            };
            const refreshedActive = (activeEvaluation.activeItems || []).map(refreshOne);
            const refreshedTrig = (activeEvaluation.triggeredItems || []).map(refreshOne);
            const refreshedGroups = groupEscalatedItemsByTime(
              refreshedActive.length ? refreshedActive : refreshedTrig,
              activeEvaluation.refTimeText
            );
            renderPopup({
              ...activeEvaluation,
              activeItems: refreshedActive,
              triggeredItems: refreshedTrig,
              escalationGroups: refreshedGroups
            }, { silent: true });
          }
        }
      }
      return ev;
    },
    showWarningNotices(notices = [], { warningsPayload = null, skipAckFilter = false } = {}) {
      const ackMap = readJsonStorage(WARNING_NOTICE_ACK_KEY);
      const ev = evaluateWarningNoticeModal(notices, { warningsPayload, ackMap, skipAckFilter });
      if (!ev.shouldPopup) return ev;
      if (!backdrop.hidden && activeMode === 'ice' && activeEvaluation) {
        pendingIcePopup = activeEvaluation;
      }
      renderWarningNoticePopup(ev, { silent: false });
      return ev;
    },
    showPreview(ev) {
      if (ev && ev.popupLevel >= 2) renderPopup(ev, { silent: false });
    },
    close: acknowledgeAndClose
  };
}
