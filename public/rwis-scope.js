// 8개 RWIS 구간 ↔ 기존 기상청 도로기상관측소(/api/road-obs, /api/road-risk) & 13개 단기예보(/api/short-term-12) 연계 매핑
// - stnIds: 구간 내부 실설치 관측소 (012 도로위험 FRG 폴백 및 격상 알림 스코프 엄격 유지)
// - nearStnIds: 내부 관측소가 없는 구간(180·200·220)의 최단거리 인접 관측소 참고 시계열(노면·기온·스파크라인 표시 전용, 경보 격상 미사용)
export const ZONE_INTEGRATION_MAP = {
  '160': { county: '함양군', stnIds: ['14206'], nearStnIds: [], regionIds: ['hamyang', 'jigok'] },
  '170': { county: '함양·거창군', stnIds: ['14409', '14207'], nearStnIds: [], regionIds: ['sudong', 'namsang', 'geochang'] },
  '180': { county: '거창군', stnIds: [], nearStnIds: ['14208', '14207'], regionIds: ['geochang', 'namha', 'gajo'] },
  '190': { county: '거창·합천군', stnIds: ['14208'], nearStnIds: [], regionIds: ['gajo', 'gaya', 'yaro'] },
  '200': { county: '합천·고령군', stnIds: [], nearStnIds: ['14209', '14208'], regionIds: ['yaro', 'ssangnim'] },
  '210': { county: '고령군', stnIds: ['14209'], nearStnIds: [], regionIds: ['daegaya', 'seongsan'] },
  '220': { county: '고령군', stnIds: [], nearStnIds: ['14103', '14209'], regionIds: ['seongsan'] },
  '230': { county: '달성군', stnIds: ['14103', '14410'], nearStnIds: [], regionIds: ['okpo'] }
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
