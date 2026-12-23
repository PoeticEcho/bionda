const { getForecastFreshness, withForecastFreshness, isOlderForecastEdition, canPromoteForecastSnapshot } = require('../public/forecast-freshness.js');
/**
 * 비온다? × 날씨봇 — 런타임 공통 순수 KMA 파싱·격자·도로관측·특보 엔진
 * Node.js (server.js)와 Cloudflare Workers (cloudflare/worker.js)가 동일 로직을 공유합니다.
 */
const DATA_GO_KR_BASE = 'https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/';
const APIHUB_FCST_BASE = 'https://apihub.kma.go.kr/api/typ02/openApi/VilageFcstInfoService_2.0/';

function getServiceKey(env = {}) {
  return env.KMA_SERVICE_KEY || env.KMA_API_KEY || env.KMA_ROAD_KEY || env.KMA_RADAR_KEY || '';
}
function getRadarKey(env = {}) {
  return env.KMA_RADAR_KEY || env.KMA_SERVICE_KEY || env.KMA_API_KEY || env.KMA_ROAD_KEY || '';
}
function getRoadKey(env = {}) {
  return env.KMA_ROAD_KEY || env.KMA_SERVICE_KEY || env.KMA_API_KEY || env.KMA_RADAR_KEY || '';
}
function getRoadLineCode(env = {}) {
  return String(env.ROAD_LINE_CODE || '14');
}

const pad = (n) => String(n).padStart(2, '0');
const kst = (d = Date.now()) => new Date(d + 9 * 3600000);
const datePart = (d) => `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
const timePart = (d) => `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
const isoKst = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:00+09:00`;
const deEncodedKey = (key) => { try { return decodeURIComponent(key); } catch { return key; } };

function errMessage(e) {
  return String(e?.message || e).slice(0, 160).replace(/(ServiceKey|authKey)=[^& ]+/gi, '$1=[REDACTED]');
}

function baseUltra(now) {
  const d = kst(now);
  // KMA APIHub 초단기예보는 매시 30분대 중반(35분 무렵)부터 당해 시각(HH00, +1~+6h) 발표분이 조회 가능하므로
  // 35분 미만이면 직전 시각 HH30을 우선 시도하고, 아직 미생성 시 호출부 fallback으로 직전 발표분을 사용한다.
  if (d.getUTCMinutes() < 35) d.setUTCHours(d.getUTCHours() - 1);
  d.setUTCMinutes(30, 0, 0);
  return d;
}
function baseShort(now) {
  // KMA 단기예보(02·05·08·11·14·17·20·23시)는 매 발표시각 +10분경 API 개방되므로
  // 11분 안전 지연 후 즉시 조회를 시작하고, 미개방 시 호출부 fallback + 45초 단기 캐시로 신속 전환한다.
  const d = kst(now - 11 * 60000);
  const slots = [2, 5, 8, 11, 14, 17, 20, 23];
  let hour = slots.filter(x => x <= d.getUTCHours()).at(-1);
  if (hour === undefined) { d.setUTCDate(d.getUTCDate() - 1); hour = 23; }
  d.setUTCHours(hour, 0, 0, 0);
  return d;
}
function baseObservation(now) {
  const d = kst(now - 25 * 60000);
  d.setUTCMinutes(0, 0, 0);
  return d;
}

/** KMA's Lambert Conformal Conic DFS grid transform (official grid constants). */
function latlonToGrid(lat, lon) {
  const RE = 6371.00877, GRID = 5.0, SLAT1 = 30.0, SLAT2 = 60.0, OLON = 126.0, OLAT = 38.0, XO = 43, YO = 136;
  const DEGRAD = Math.PI / 180;
  const re = RE / GRID, slat1 = SLAT1 * DEGRAD, slat2 = SLAT2 * DEGRAD, olon = OLON * DEGRAD, olat = OLAT * DEGRAD;
  let sn = Math.tan(Math.PI * 0.25 + slat2 * 0.5) / Math.tan(Math.PI * 0.25 + slat1 * 0.5);
  sn = Math.log(Math.cos(slat1) / Math.cos(slat2)) / Math.log(sn);
  let sf = Math.tan(Math.PI * 0.25 + slat1 * 0.5);
  sf = Math.pow(sf, sn) * Math.cos(slat1) / sn;
  let ro = Math.tan(Math.PI * 0.25 + olat * 0.5);
  ro = re * sf / Math.pow(ro, sn);
  let ra = Math.tan(Math.PI * 0.25 + lat * DEGRAD * 0.5);
  ra = re * sf / Math.pow(ra, sn);
  let theta = lon * DEGRAD - olon;
  if (theta > Math.PI) theta -= 2 * Math.PI;
  if (theta < -Math.PI) theta += 2 * Math.PI;
  theta *= sn;
  return { nx: Math.floor(ra * Math.sin(theta) + XO + 0.5), ny: Math.floor(ro - ra * Math.cos(theta) + YO + 0.5) };
}

function grouped(items, field = 'fcstValue') {
  const out = new Map();
  for (const item of items || []) {
    const key = `${item.fcstDate || item.baseDate}${item.fcstTime || item.baseTime}`;
    if (!out.has(key)) out.set(key, {});
    out.get(key)[item.category] = String(item[field]);
  }
  return out;
}
function precipType(pty) {
  return ({ '0': '없음', '1': '비', '2': '비·눈', '3': '눈', '4': '소나기', '5': '빗방울', '6': '빗방울·눈날림', '7': '눈날림' })[String(pty)] || '강수';
}
function skyText(sky, pty) {
  const p = String(pty ?? '0');
  if (p !== '0') return precipType(p);
  const s = String(sky ?? '');
  if (s === '1') return '맑음';
  if (s === '3') return '구름많음';
  if (s === '4') return '흐림';
  return '대체로 맑음';
}
function kmaToWmoCode(sky, pty, lightning = false) {
  const p = String(pty ?? '0');
  if (lightning) return p !== '0' ? 95 : 95;
  if (p === '1' || p === '4') return 61;
  if (p === '2' || p === '6') return 68;
  if (p === '3' || p === '7') return 71;
  if (p === '5') return 51;
  const s = String(sky ?? '1');
  if (s === '1') return 0;
  if (s === '2' || s === '3') return 2;
  if (s === '4') return 3;
  return 1;
}
function amountNumber(v) {
  if (!v || /강수없음|적설없음|없음/.test(v)) return 0;
  if (/미만/.test(v)) return 0.1;
  return Number.parseFloat(v) || 0;
}
const WIND_DIRS_16 = ['북', '북북동', '북동', '동북동', '동', '동남동', '남동', '남남동', '남', '남남서', '남서', '서남서', '서', '서북서', '북서', '북북서'];
function windDirKo(deg) {
  if (deg == null || !Number.isFinite(Number(deg))) return '-';
  const idx = Math.floor(((Number(deg) % 360) + 360 + 11.25) / 22.5) % 16;
  return WIND_DIRS_16[idx];
}
function classify(hour) {
  const pty = String(hour.PTY ?? '0');
  const rainMm = amountNumber(hour.RN1 ?? hour.PCP);
  const snowCm = amountNumber(hour.SNO);
  const prob = hour.POP == null ? null : Number(hour.POP);
  const wet = pty !== '0' || rainMm > 0 || snowCm > 0;
  const lightning = hour.LGT != null && Number.isFinite(Number(hour.LGT)) && Number(hour.LGT) > 0;
  const wsd = hour.WSD != null && Number.isFinite(Number(hour.WSD)) ? Number(hour.WSD) : null;
  const vec = hour.VEC != null && Number.isFinite(Number(hour.VEC)) ? Number(hour.VEC) : null;
  return {
    type: wet ? precipType(pty !== '0' ? pty : (snowCm > 0 ? '3' : '1')) : '없음',
    wet,
    pty,
    lightning,
    chance: prob != null && Number.isFinite(prob) ? prob : null,
    risk: !wet && prob != null && prob >= 50,
    amount: hour.RN1 ?? hour.PCP ?? null,
    rainMm,
    snowCm,
    temp: hour.T1H ?? hour.TMP ?? null,
    humidity: hour.REH ?? null,
    wind: wsd,
    vec,
    windDir: windDirKo(vec),
    sky: hour.SKY ?? null,
    skyLabel: lightning ? (wet ? `${precipType(pty)}·번개` : '뇌우·번개') : skyText(hour.SKY, pty),
    weatherCode: kmaToWmoCode(hour.SKY, pty, lightning),
    snow: hour.SNO ?? null,
    source: hour.__source || '단기예보',
    popSource: hour.__popSource || null
  };
}
function analyze(hourly, observed) {
  const wet = hourly.map(h => !!h.wet);
  const startIndex = wet.findIndex(Boolean);
  let endIndex = null;
  if (startIndex >= 0) {
    for (let i = startIndex + 1; i < wet.length; i++) {
      if (!wet[i] && !wet[i + 1] && wet[i + 1] !== undefined) { endIndex = i; break; }
    }
  }
  const wetIndices = wet.reduce((acc, v, idx) => (v ? [...acc, idx] : acc), []);
  const lastWetIndex = wetIndices.length ? wetIndices.at(-1) : -1;
  const windowEndTime = hourly.length ? hourly.at(-1).time : null;
  const allWindowWet = hourly.length > 0 && wet.every(Boolean);

  let secondStartIndex = -1;
  if (endIndex != null) {
    for (let i = endIndex + 1; i < wet.length; i++) {
      if (wet[i]) { secondStartIndex = i; break; }
    }
  }

  const makeHorizon = n => {
    const block = hourly.filter(h => h.offset <= n);
    const possibilities = block.filter(h => h.wet || h.risk);
    const precip = block.filter(h => h.wet);
    return {
      hours: n,
      hasPrecipitation: precip.length > 0,
      hasRisk: possibilities.length > 0,
      kinds: [...new Set(precip.map(h => h.type))],
      maxChance: block.some(h => h.chance != null) ? Math.max(...block.map(h => h.chance ?? 0)) : null
    };
  };
  const makeRange = (minOffset, maxOffset, label) => {
    const block = hourly.filter(h => h.offset >= minOffset && h.offset <= maxOffset);
    const possibilities = block.filter(h => h.wet || h.risk);
    const precip = block.filter(h => h.wet);
    return {
      label,
      minOffset,
      maxOffset,
      hasPrecipitation: precip.length > 0,
      hasRisk: possibilities.length > 0,
      kinds: [...new Set(precip.map(h => h.type))],
      maxChance: block.some(h => h.chance != null) ? Math.max(...block.map(h => h.chance ?? 0)) : null
    };
  };
  return {
    now: observed,
    windowHours: hourly.length,
    windowEndTime,
    wetHoursCount: wetIndices.length,
    allWindowWet,
    lastWetTime: lastWetIndex >= 0 ? hourly[lastWetIndex].time : null,
    secondStartTime: secondStartIndex >= 0 ? hourly[secondStartIndex].time : null,
    start: startIndex >= 0 ? { time: hourly[startIndex].time, current: !!observed?.wet && startIndex === 0 } : null,
    end: endIndex != null ? { time: hourly[endIndex].time, rule: '연속 2시간 무강수 예보' } : null,
    extendsBeyondWindow: startIndex >= 0 && endIndex == null,
    noRainSignal: startIndex === -1,
    horizons: [makeHorizon(3), makeHorizon(6), makeHorizon(12)],
    horizonRanges: [
      makeRange(1, 3, '향후 3시간'),
      makeRange(4, 6, '3~6시간'),
      makeRange(7, 12, '향후 6~12시간')
    ]
  };
}

// Both the point forecast and comparison matrix use the same KMA release window.
function forecastWindowStart(now) {
  const start = baseUltra(now);
  start.setUTCHours(start.getUTCHours() + 1, 0, 0, 0);
  return start;
}

function forecastHour(near, far, start, index) {
  const date = new Date(start.getTime() + index * 3600000);
  const key = datePart(date) + timePart(date);
  const ultra = index < 6 ? near.get(key) : null;
  const short = far.get(key);
  if (!ultra && !short) return null;
  // KMA 초단기예보(getUltraSrtFcst)는 POP(강수확률)·SNO(신적설) 항목이 없으므로 동일 시각 단기예보 값을 보완하되 출처를 명시한다.
  const popFromShort = Boolean(ultra && ultra.POP == null && short?.POP != null);
  const values = {
    ...short,
    ...ultra,
    __source: ultra ? '초단기예보' : '단기예보',
    __popSource: popFromShort ? '단기예보' : (ultra?.POP != null ? '초단기예보' : (short?.POP != null ? '단기예보' : null))
  };
  return { date, values: classify(values) };
}

function buildForecastResult(grid, now, requests) {
  const [ultra, short, actual] = requests.map(x => x.status === 'fulfilled' ? x.value : null);
  if (!ultra && !short) throw new Error('초단기·단기 예보를 모두 가져오지 못했습니다. 발급된 API 키의 승인 여부를 확인하세요.');
  const near = grouped(ultra?.items), far = grouped(short?.items);
  const start = forecastWindowStart(now);
  const hourly = [];
  for (let i = 0; i < 12; i++) {
    const hour = forecastHour(near, far, start, i);
    if (hour) hourly.push({ time: isoKst(hour.date), offset: i + 1, ...hour.values });
  }
  const observations = actual?.items || [];
  const values = {}; for (const o of observations) values[o.category] = o.obsrValue;
  const observed = actual ? {
    type: precipType(values.PTY || '0'),
    wet: String(values.PTY || '0') !== '0' || amountNumber(values.RN1) > 0,
    amount: values.RN1 ?? null,
    temp: values.T1H ?? null,
    humidity: values.REH ?? null,
    wind: values.WSD ?? null,
    time: actual.base
  } : null;
  return {
    ok: true,
    grid,
    updatedAt: new Date(now).toISOString(),
    sources: { ultra: ultra?.base || null, short: short?.base || null, observed: actual?.base || null },
    notices: requests.filter(x => x.status === 'rejected').map(x => errMessage(x.reason)).slice(0, 3),
    windowStart: isoKst(start),
    hours: hourly,
    analysis: analyze(hourly, observed)
  };
}

function parseKmaForecastJson(rawText) {
  let obj;
  try { obj = JSON.parse(rawText); } catch { throw new Error('기상청 응답을 JSON으로 읽지 못했습니다. 키 또는 서비스 승인 상태를 확인하세요.'); }
  const response = obj?.response;
  if (response?.header?.resultCode !== '00') throw new Error(`기상청 오류: ${response?.header?.resultMsg || '알 수 없음'}`);
  const items = response?.body?.items?.item;
  if (!Array.isArray(items) || !items.length) throw new Error('해당 발표시각에 제공되는 자료가 없습니다.');
  return items;
}

/**
 * 3.1.2 고속도로 노선으로 조회API (road_stn_obs.php?mode=2&var=14 무안광주대구선 → 실제 고속국도 제12호선)
 * 이정(km)은 한국도로공사 고령지사 MMF 도로DB(roads-db-v3.json) 기준 실측 정합
 */
const ROUTE12_MILEPOST_BY_STN = {
  '14402': { routeNo: '12', section: '무안광주선', km: 8.9 },
  '14202': { routeNo: '12', section: '무안광주선', km: 12.4 },
  '14403': { routeNo: '12', section: '무안광주선', km: 29.6 },
  '14203': { routeNo: '12', section: '무안광주선', km: 38.8 },
  '14404': { routeNo: '12', section: '무안광주선', km: 41.1 },
  '14405': { routeNo: '12', section: '광주대구선', km: 19.2 },
  '14204': { routeNo: '12', section: '광주대구선', km: 27.0 },
  '14406': { routeNo: '12', section: '광주대구선', km: 30.6 },
  '14302': { routeNo: '12', section: '광주대구선', km: 36.5 },
  '14205': { routeNo: '12', section: '광주대구선', km: 50.8 },
  '14407': { routeNo: '12', section: '광주대구선', km: 72.9 },
  '14102': { routeNo: '12', section: '광주대구선', km: 75.4 },
  '14408': { routeNo: '12', section: '광주대구선', km: 86.2 },
  '14206': { routeNo: '12', section: '광주대구선', km: 95.0 },
  '14409': { routeNo: '12', section: '광주대구선', km: 102.9 },
  '14207': { routeNo: '12', section: '광주대구선', km: 115.3 },
  '14208': { routeNo: '12', section: '광주대구선', km: 134.1 },
  '14209': { routeNo: '12', section: '광주대구선', km: 158.2 },
  '14103': { routeNo: '12', section: '광주대구선', km: 169.2 },
  '14410': { routeNo: '12', section: '광주대구선', km: 171.3 }
};

const SURFACE_STATES = {
  1: '건조',
  2: '습윤',
  3: '적설',
  4: '결빙',
  5: '서리',
  6: '슬러시',
  7: '습윤(제설제)',
  10: '저시정',
  11: '수막',
  12: '화학습윤',
  13: '임계습윤',
  14: '습기',
  15: '눈·결빙'
};

const ICE_SURFACE_CODES = new Set([4, 5, 13, 15]);
const SNOW_SURFACE_CODES = new Set([3, 6]);
const MOIST_SURFACE_CODES = new Set([2, 3, 4, 5, 6, 7, 11, 12, 13, 14, 15]);
const SURFACE_HAZARD_CODES = new Set([3, 4, 5, 6, 11, 13, 15]);
const SURFACE_SEVERITY_RANK = {
  1: 1,  // 건조
  10: 2, // 저시정
  14: 3, // 습기 (Damp)
  7: 4,  // 습윤(제설제)
  12: 4, // 화학습윤
  2: 5,  // 습윤
  11: 6, // 수막
  3: 7,  // 적설
  6: 7,  // 슬러시
  5: 8,  // 서리
  13: 8, // 임계습윤
  4: 9,  // 결빙
  15: 9  // 눈·결빙
};

function isIceSurfaceCode(code) {
  return ICE_SURFACE_CODES.has(Number(code));
}

function isSnowSurfaceCode(code) {
  return SNOW_SURFACE_CODES.has(Number(code));
}

function isMoistSurfaceCode(code) {
  return MOIST_SURFACE_CODES.has(Number(code));
}

function surfaceSeverityRank(code) {
  return SURFACE_SEVERITY_RANK[Number(code)] || 0;
}

function parseRoadStations(rawText) {
  const stations = [];
  for (const rawLine of String(rawText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(',').map(s => s.trim());
    if (parts.length < 19) continue;
    const tmRaw = parts[0];
    const stnId = parts[1];
    const name = parts[2];
    const roadName = parts[3];
    const stationType = parts[4];
    const lat = Number(parts[5]);
    const lon = Number(parts[6]);
    const elevation = Number(parts[7]);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const numOrNull = (val, minValid = -90) => {
      const n = val ? Number(val) : NaN;
      return Number.isFinite(n) && n > minValid ? n : null;
    };
    const sfs = numOrNull(parts[8], 0);
    const tr1 = numOrNull(parts[9], -80);
    const vs = numOrNull(parts[10], 0);
    const hm = numOrNull(parts[11], 0);
    const rnDay = numOrNull(parts[12], -1);
    const sd = numOrNull(parts[13], -1);
    const ta = numOrNull(parts[14], -80);
    const wd1 = numOrNull(parts[15], -1);
    const ws1 = numOrNull(parts[16], -1);
    const wsIns = numOrNull(parts[18], -1);
    const ps = numOrNull(parts[19], 0);

    let isoTime = null;
    if (/^\d{12}$/.test(tmRaw)) {
      isoTime = `${tmRaw.slice(0, 4)}-${tmRaw.slice(4, 6)}-${tmRaw.slice(6, 8)}T${tmRaw.slice(8, 10)}:${tmRaw.slice(10, 12)}:00+09:00`;
    }
    const mp = ROUTE12_MILEPOST_BY_STN[stnId] || null;
    stations.push({
      tm: tmRaw,
      time: isoTime,
      stnId,
      name,
      roadName,
      routeNo: mp?.routeNo || '12',
      roadSection: mp?.section || roadName,
      milepostKm: mp?.km ?? null,
      stationType,
      lat,
      lon,
      elevation: Number.isFinite(elevation) ? elevation : null,
      surfaceCode: sfs,
      surfaceState: sfs ? (SURFACE_STATES[sfs] || '관측중') : null,
      roadTemp: tr1,
      visibility: vs,
      humidity: hm,
      dayPrecip: rnDay,
      snowDepth: sd,
      temp: ta,
      windDir: wd1,
      windSpeed: ws1,
      gustSpeed: wsIns,
      pressure: ps
    });
  }
  return stations;
}

function distanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371.0;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

function matchRoadStation(lat, lon, stations) {
  if (!Array.isArray(stations) || !stations.length) return null;
  const withDist = stations.map(s => ({ ...s, distanceKm: Number(distanceKm(lat, lon, s.lat, s.lon).toFixed(2)) }));
  const metStations = withDist.filter(s => s.temp !== null).sort((a, b) => a.distanceKm - b.distanceKm);
  const roadStations = withDist.filter(s => s.roadTemp !== null).sort((a, b) => a.distanceKm - b.distanceKm);
  const bridgeStations = withDist.filter(s => s.roadTemp !== null && s.stationType?.includes('결빙')).sort((a, b) => a.distanceKm - b.distanceKm);

  const primary = metStations[0] || roadStations[0] || withDist.sort((a, b) => a.distanceKm - b.distanceKm)[0];
  if (!primary) return null;
  const nearestRoad = roadStations[0] || primary;
  // 결빙취약교량(목표(결빙))은 생활권·동일 구간(14km 이내)으로 제한하고, 최근접 노면관측소 자체와 중복 매칭하지 않음
  const rawBridge = bridgeStations[0] && bridgeStations[0].distanceKm <= 14 ? bridgeStations[0] : null;
  const nearestBridge = rawBridge && rawBridge.stnId !== nearestRoad.stnId ? rawBridge : null;

  return {
    name: primary.name,
    stnId: primary.stnId,
    routeNo: primary.routeNo || '12',
    milepostKm: primary.milepostKm ?? null,
    roadName: primary.roadName || '무안광주대구선',
    stationType: primary.stationType,
    elevation: primary.elevation,
    distanceKm: primary.distanceKm,
    time: primary.time || nearestRoad.time,
    temp: primary.temp,
    humidity: primary.humidity,
    dayPrecip: primary.dayPrecip,
    snowDepth: primary.snowDepth,
    windSpeed: primary.windSpeed,
    gustSpeed: primary.gustSpeed,
    visibility: primary.visibility,
    roadStationName: nearestRoad.name,
    roadStationType: nearestRoad.stationType || null,
    roadMilepostKm: nearestRoad.milepostKm ?? null,
    roadDistanceKm: nearestRoad.distanceKm,
    roadTemp: nearestRoad.roadTemp,
    surfaceCode: nearestRoad.surfaceCode,
    surfaceState: nearestRoad.surfaceState,
    bridgeStationName: nearestBridge ? nearestBridge.name : null,
    bridgeMilepostKm: nearestBridge ? (nearestBridge.milepostKm ?? null) : null,
    bridgeDistanceKm: nearestBridge ? nearestBridge.distanceKm : null,
    bridgeRoadTemp: nearestBridge ? nearestBridge.roadTemp : null,
    bridgeSurfaceState: nearestBridge ? nearestBridge.surfaceState : null,
    source: `기상청 도로기상관측망 (고속국도 12호선 광주대구선 · API코드 14)`
  };
}

function parseNcstValues(res, grid) {
  if (!res) return null;
  const vals = {};
  for (const o of res.items || []) vals[o.category] = o.obsrValue;
  const pty = String(vals.PTY || '0');
  return {
    name: `기상청 격자(${grid.nx},${grid.ny})`,
    distanceKm: 0,
    time: res.base,
    temp: vals.T1H != null ? Number(vals.T1H) : null,
    humidity: vals.REH != null ? Number(vals.REH) : null,
    dayPrecip: vals.RN1 != null ? amountNumber(vals.RN1) : null,
    windSpeed: vals.WSD != null ? Number(vals.WSD) : null,
    pty,
    description: pty !== '0' ? precipType(pty) : null,
    source: '기상청 초단기실황'
  };
}

function mergeObservationResult(roadMatch, kmaNcst) {
  if (!roadMatch && !kmaNcst) throw new Error('기상청 실황 관측 자료를 불러오지 못했습니다.');
  return roadMatch ? {
    ...roadMatch,
    temp: roadMatch.temp ?? kmaNcst?.temp ?? null,
    humidity: roadMatch.humidity ?? kmaNcst?.humidity ?? null,
    dayPrecip: roadMatch.dayPrecip ?? kmaNcst?.dayPrecip ?? 0,
    windSpeed: roadMatch.windSpeed ?? kmaNcst?.windSpeed ?? null,
    description: kmaNcst?.description || (SURFACE_HAZARD_CODES.has(Number(roadMatch.surfaceCode)) ? `노면 ${roadMatch.surfaceState}` : null)
  } : {
    name: kmaNcst.name,
    roadName: null,
    stationType: '격자실황',
    distanceKm: 0,
    time: kmaNcst.time,
    temp: kmaNcst.temp,
    roadTemp: null,
    bridgeRoadTemp: null,
    surfaceCode: null,
    surfaceState: null,
    humidity: kmaNcst.humidity,
    dayPrecip: kmaNcst.dayPrecip ?? 0,
    snowDepth: null,
    windSpeed: kmaNcst.windSpeed,
    gustSpeed: null,
    visibility: null,
    description: kmaNcst.description,
    source: kmaNcst.source
  };
}

/**
 * 기상특보 전종 파싱 및 도로관리 위험도 우선순위 정렬 (요구사항 3)
 */
const WARNING_TYPE_PRIORITY = {
  '태풍': 1,
  '대설': 2,
  '호우': 3,
  '폭풍해일': 4,
  '지진해일': 5,
  '한파': 6,
  '강풍': 7,
  '안개': 8,
  '풍랑': 9,
  '폭염': 10,
  '건조': 11,
  '황사': 12,
  '열대야': 13
};
const WARNING_LEVEL_PRIORITY = {
  '경보': 1,
  '주의보': 2,
  '주의': 2,
  '예비특보': 3,
  '예비': 3
};

function normalizeLevel(lvl) {
  const s = String(lvl || '').trim();
  if (s.includes('경보') || /warning/i.test(s)) return '경보';
  if (s.includes('주의') || /advisory|watch/i.test(s)) return '주의보';
  if (s.includes('예비') || /preliminary/i.test(s)) return '예비특보';
  return '특보';
}

function formatKstStamp(raw) {
  const s = String(raw || '').trim();
  if (!/^\d{12}$/.test(s)) return s || '미정';
  const m = Number(s.slice(4, 6));
  const d = Number(s.slice(6, 8));
  const hh = s.slice(8, 10);
  const mm = s.slice(10, 12);
  const prelimMap = {
    '0259': '새벽(00~03시)', '0559': '새벽(03~06시)', '0859': '아침(06~09시)',
    '1159': '오전(09~12시)', '1459': '낮(12~15시)', '1759': '늦은오후(15~18시)',
    '2059': '저녁(18~21시)', '2359': '밤(21~24시)', '1158': '오전(06~12시)',
    '1758': '오후(12~18시)', '0558': '새벽(00~06시)', '2358': '밤(18~24시)', '1458': '오후(12~18시)'
  };
  if (prelimMap[hh + mm]) return `${pad(m)}-${pad(d)} ${prelimMap[hh + mm]}`;
  return `${pad(m)}-${pad(d)} ${hh}:${mm}`;
}

function parseWrnNow(rawText, referenceMs = Date.now()) {
  const list = [];
  for (const rawLine of String(rawText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(',').map(s => s.trim());
    if (parts.length < 10) continue;
    const [regUp, regUpKo, regId, regKo, tmFc, tmEf, wrn, lvl, cmd, edTm] = parts;
    if (/해제|취소/.test(cmd)) continue;
    const level = normalizeLevel(lvl);
    const title = level === '예비특보' ? `${wrn} 예비특보` : `${wrn}${level}`;
    const typeRank = WARNING_TYPE_PRIORITY[wrn] || 20;
    const levelRank = WARNING_LEVEL_PRIORITY[level] || 4;
    const priorityScore = levelRank * 100 + typeRank;
    const nowKstStr = (() => { const d = kst(referenceMs); return datePart(d) + timePart(d); })();
    const isFuture = /^\d{12}$/.test(tmEf) && tmEf > nowKstStr;
    list.push({
      regUp,
      regUpKo,
      regId,
      regKo,
      tmFc,
      tmEf,
      kind: wrn,
      level,
      title,
      cmd,
      announcedText: formatKstStamp(tmFc),
      effectiveText: formatKstStamp(tmEf),
      isFutureEffective: isFuture || level === '예비특보',
      expiresText: edTm ? edTm.replace(/,=$/, '').trim() : '기상청 추후 발표',
      priorityScore
    });
  }
  return list.sort((a, b) => a.priorityScore - b.priorityScore);
}

/** Validate the APIHub help=2 response before an empty list can clear active warnings. */
function parseWrnNowSnapshot(rawText, referenceMs) {
  const lines = String(rawText || '').trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const header = lines.findIndex(line => /^#\s*REG_UP\b.*\bREG_UP_KO\b.*\bREG_ID\b.*\bTM_FC\b.*\bTM_EF\b.*\bWRN\b.*\bLVL\b.*\bCMD\b/.test(line));
  const ended = /^#\s*7777END$/.test(lines.at(-1) || '');
  const rows = lines.slice(header + 1, ended ? -1 : lines.length);
  const validHeader = lines[0] === '#START7777' && header > 0
    && lines.slice(1, header).every(line => line.startsWith('#'));
  const complete = validHeader && (rows.length > 0 || ended)
    && rows.every(line => {
      const [parent, parentName, id, name, announced, effective, kind, level, command] = line.split(',').map(field => field.trim());
      return /^[A-Z]\d{7}$/.test(parent) && /^[A-Z]\d{7}$/.test(id)
        && parentName && name && /^\d{12}$/.test(announced) && /^\d{12}$/.test(effective)
        && kind && level && command && /,=$/.test(line) && !line.includes('\ufffd');
    });
  if (!complete) {
    const error = new Error('기상청 특보 현황 응답 형식 또는 완결성 확인 불가');
    // APIHub can omit #7777END when the national list is empty. The full
    // heading alone is ambiguous, so it only qualifies for a second check.
    if (validHeader && !ended && !rows.length && !lines.some(line => line.includes('\ufffd')) &&
        lines[header].slice(1).trim().replace(/[-\s]+/g, ' ') ===
          'REG_UP REG_UP_KO REG_ID REG_KO TM_FC TM_EF WRN LVL CMD ED_TM') {
      error.code = 'WRN_EMPTY_UNCONFIRMED';
    }
    throw error;
  }
  return parseWrnNow(rows.join('\n'), referenceMs);
}

async function readWrnNowSnapshot(text, referenceMs, url, signal, httpError, timing) {
  try {
    return parseWrnNowSnapshot(text, referenceMs);
  } catch (error) {
    if (error.code !== 'WRN_EMPTY_UNCONFIRMED') throw error;
    // Preserve fe, tm (including historical slots) and all original request parameters except disp.
    const jsonUrl = new URL(url);
    jsonUrl.searchParams.set('disp', '1');
    if (timing) timing.phase = 'confirm-empty';
    // Only a slow first scheduled request may borrow up to 8s for confirmation.
    // Public reads, retries and historical reads keep their original deadline.
    const reserve = timing?.channel === 'warnings-current' && timing.timeoutMs === 25000
      && timing.remainingMs < 8000 && !signal.aborted;
    const started = performance.now();
    if (timing) timing.confirmBudgetMs = reserve ? 8000 : timing.remainingMs;
    try {
      const response = await fetch(jsonUrl.toString(), { signal: reserve ? AbortSignal.timeout(8000) : signal });
      if (timing) timing.confirmStatus = response.status;
      if (response.status !== 200) throw httpError(response);
      // Only a complete, empty JSON array confirms the ambiguous heading.
      if (!/^\s*\[\s*\]\s*$/.test(await response.text())) throw error;
      return [];
    } finally {
      if (timing) timing.confirmMs = Math.round(performance.now() - started);
    }
  }
}

// KMA wrn_reg.php 기준 고령지사 감시 5개 특보구역 (상위 군 전체 발표 시 해당 관할 특보구역으로 귀속, 비관할 인접 특보구역 제외)
const WARNING_NOTICE_REGIONS = new Map(Object.entries({
  L1070800: '고령군',
  L1083210: '함양중부', L1083200: '함양중부',
  L1083320: '거창군남부', L1083300: '거창군남부',
  L1083410: '합천군서북부', L1083400: '합천군서북부',
  L1140220: '달성군남부', L1140200: '달성군남부'
}));
const WARNING_NOTICE_TYPES = { R: '호우', S: '대설', T: '태풍' };
const WARNING_NOTICE_LEVELS = { 1: '예비특보', 2: '주의보', 3: '경보' };
const WARNING_NOTICE_COMMANDS = {
  1: '발표', 2: '대치', 3: '해제', 4: '대치해제', 5: '연장', 6: '변경', 7: '변경해제'
};

function parseWarningNoticeTime(stamp) {
  const iso = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}T${stamp.slice(8, 10)}:${stamp.slice(10, 12)}:00+09:00`;
  return Date.parse(iso);
}

function parseWarningNotices(raw) {
  const lines = String(raw || '').trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const heading = lines.findIndex(line => /^#\s*TM_FC,\s*TM_EF,\s*TM_IN,.*REG_ID,\s*WRN,\s*LVL,\s*CMD,/.test(line));
  if (lines[0] !== '#START7777' || heading < 1 || lines.at(-1) !== '#7777END') {
    throw new Error('기상청 특보 통보자료 완결성 확인 불가');
  }

  const events = [];
  for (const line of lines.slice(heading + 1, -1)) {
    const [fc, ef, , , regionCode, type, grade, command, , status] = line.split(',').map(value => value.trim());
    if (!/^\d{12}$/.test(fc) || !/^\d{12}$/.test(ef) || !/^[A-Z]\d{7}$/.test(regionCode)
      || !/^[A-Z]$/.test(type) || !/^\d$/.test(grade) || !/^\d$/.test(command) || !/,\s*=$/.test(line)) {
      throw new Error('기상청 특보 통보자료 행 형식 오류');
    }
    const region = WARNING_NOTICE_REGIONS.get(regionCode);
    const kind = WARNING_NOTICE_TYPES[type];
    const level = WARNING_NOTICE_LEVELS[grade];
    const action = WARNING_NOTICE_COMMANDS[command];
    if (status !== '4' || !region || !kind || !level || !action) continue;
    const announcedAt = parseWarningNoticeTime(fc);
    const effectiveAt = parseWarningNoticeTime(ef);
    if (!Number.isFinite(announcedAt) || !Number.isFinite(effectiveAt)) throw new Error('기상청 특보 통보시각 오류');
    events.push({ key: [fc, ef, regionCode, type, grade, command].join('|'),
      regionCode, region, kind, level, action, announcedAt, effectiveAt });
  }
  const replacedLevels = new Map(events.filter(event => event.action === '대치해제').map(event =>
    [`${event.regionCode}|${event.kind}|${event.announcedAt}`, event.level]));
  for (const event of events) {
    if (event.action !== '대치') continue;
    const previousLevel = replacedLevels.get(`${event.regionCode}|${event.kind}|${event.announcedAt}`);
    if (previousLevel && previousLevel !== event.level) event.previousLevel = previousLevel;
  }
  return events;
}

function sortWarnings(warnings) {
  return [...(warnings || [])].sort((a, b) => (a.priorityScore ?? 999) - (b.priorityScore ?? 999));
}

function inPolygon(lat, lon, polygon) {
  const pts = String(polygon || '').trim().split(/\s+/).map(s => s.split(',').map(Number));
  if (pts.length < 3 || pts.some(p => p.length !== 2 || !p.every(Number.isFinite))) return false;
  let hit = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [y, x] = pts[i], [yy, xx] = pts[j];
    if ((y > lat) !== (yy > lat) && lon < (xx - x) * (lat - y) / (yy - y) + x) hit = !hit;
  }
  return hit;
}

function extractCapLinksFromRss(rssXml, limit = 12) {
  return [...String(rssXml || '').matchAll(/<link>(https?:\/\/[^<]+)<\/link>/g)]
    .map(m => m[1])
    .map(u => {
      const m = u.match(/\/w\/repositary\/xml\/wrn\/xml\/([^/]+\.xml)$/);
      return m ? m[1].replace(/_EN\.xml$/, '_KR.xml') : null;
    })
    .filter(Boolean)
    .slice(0, limit);
}

function populateCapPolygons(capXml, polyMap) {
  const areas = String(capXml || '').match(/<area>[\s\S]*?<\/area>/g) || [];
  for (const a of areas) {
    const desc = a.match(/<areaDesc>([^<]+)<\/areaDesc>/)?.[1]?.replace(/\s+/g, '');
    const polys = [...a.matchAll(/<polygon>([^<]+)<\/polygon>/g)].map(m => m[1]);
    if (desc && polys.length) {
      const prev = polyMap.get(desc) || [];
      polyMap.set(desc, [...prev, ...polys]);
    }
  }
}

function warningMatchesPlace(w, targetName, lat, lon, capPolyMap) {
  const clean = s => String(s || '').replace(/\s+/g, '');
  const target = clean(targetName);
  if (!target) return true;
  const rKo = clean(w.regKo);
  const rUp = clean(w.regUpKo);
  if (rKo === target || (rKo.length >= 2 && target.includes(rKo))) return true;

  const subZonePattern = /(서북|서남|동북|동남|중북|중남|동부|서부|남부|북부|중부|산지|평지)$/;
  const isSubZone = Boolean((rUp && /(군|시)$/.test(rUp) && rKo !== rUp) || subZonePattern.test(rKo));
  if (isSubZone) {
    const cleanDir = s => s.replace(/^(대구|경남|경북|전북|전남)/, '').replace(/군|시|구/g, '');
    if (subZonePattern.test(target)) {
      return cleanDir(rKo) === cleanDir(target);
    }
    if (Number.isFinite(lat) && Number.isFinite(lon) && capPolyMap?.has(rKo)) {
      return capPolyMap.get(rKo).some(poly => inPolygon(lat, lon, poly));
    }
    return cleanDir(rKo) === cleanDir(target);
  }

  if (rKo.includes(target)) return true;
  const cleanTarget = target.replace(/^(대구|경남|경북|전북|전남)/, '');
  const prefix2 = cleanTarget.slice(0, 2);
  if (prefix2.length === 2 && ['함양', '거창', '합천', '고령', '남원', '달성'].includes(prefix2)) {
    return rKo.includes(prefix2) || rUp.includes(prefix2);
  }
  return false;
}

function detectRadarImageType(bytes) {
  if (!bytes || bytes.length > 6_000_000) throw new Error('레이더 이미지 용량 제한 초과');
  const isPng = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const isGif = bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46;
  const isJpg = bytes[0] === 0xff && bytes[1] === 0xd8;
  if (!isPng && !isGif && !isJpg) throw new Error('레이더 API에서 이미지가 아닌 응답을 받았습니다. API허브 키 권한을 확인하세요.');
  return isPng ? 'image/png' : isGif ? 'image/gif' : 'image/jpeg';
}

/**
 * 3.1.3 도로 위험기상정보 파일 API (road_file_down.php · roadNum=012 무안광주대구선 · 5분 UTC 생산)
 * - 유효 위험수준: 0(안전) / 1(관심) / 2(주의) / 3(위험)
 * - null·미수신·결측은 절대 0(안전)으로 치환하지 않고 '정보 없음'으로 분리 (No False Safety)
 */
const ROAD_ICE_LABELS = ['안전', '관심', '주의', '위험'];
const ROAD_FOG_LABELS = ['안개없음', '관심', '주의', '위험'];

function normalizeRiskGrade(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 0 && raw <= 3 ? raw : null;
  }
  const str = String(raw).trim();
  if (!/^[0-3]$/.test(str)) return null;
  return Number(str);
}

function formatRoadIceLabel(grade) {
  const g = normalizeRiskGrade(grade);
  return g === null ? '정보 없음' : ROAD_ICE_LABELS[g];
}

function formatRoadFogLabel(grade) {
  const g = normalizeRiskGrade(grade);
  return g === null ? '정보 없음' : ROAD_FOG_LABELS[g];
}

function parseZipEntryTimestamp(entryName) {
  const m = String(entryName || '').match(/_(\d{12})\.csv$/i);
  if (!m) return null;
  const raw = m[1];
  const yr = Number(raw.slice(0, 4));
  const mo = Number(raw.slice(4, 6)) - 1;
  const da = Number(raw.slice(6, 8));
  const hr = Number(raw.slice(8, 10));
  const mi = Number(raw.slice(10, 12));
  // road_file_down.php 내부 파일명 시각은 UTC 12자리(YYYYMMDDHHmm)
  const utcMs = Date.UTC(yr, mo, da, hr, mi, 0);
  if (!Number.isFinite(utcMs)) return null;
  return {
    tmUtc: raw,
    tmKst: isoKst(kst(utcMs))
  };
}

const CORRIDOR_ANCHOR_STATIONS = [
  { stnId: '14205', name: '남원주차장(도)', stationType: '기본', km: 50.8, lat: 35.4162, lon: 127.3446 },
  { stnId: '14407', name: '번암교(도)', stationType: '목표(결빙)', km: 72.9, lat: 35.4748, lon: 127.5443 },
  { stnId: '14102', name: '지리산휴(도)', stationType: '거점', km: 75.4, lat: 35.4826, lon: 127.5692 },
  { stnId: '14408', name: '옥계1교(도)', stationType: '목표(결빙)', km: 86.2, lat: 35.5384, lon: 127.6553 },
  { stnId: '14206', name: '함양(도)', stationType: '기본', km: 95.0, lat: 35.5327, lon: 127.7495 },
  { stnId: '14409', name: '죽산천교(도)', stationType: '목표(결빙)', km: 102.9, lat: 35.5486, lon: 127.8289 },
  { stnId: '14207', name: '남상졸음(도)', stationType: '기본', km: 115.3, lat: 35.6366, lon: 127.9066 },
  { stnId: '14208', name: '거창휴(도)', stationType: '기본', km: 134.1, lat: 35.7074, lon: 128.0541 },
  { stnId: '14209', name: '양전교(도)', stationType: '기본', km: 158.2, lat: 35.7247, lon: 128.2979 },
  { stnId: '14103', name: '논공휴(도)', stationType: '거점', km: 169.2, lat: 35.7653, lon: 128.4015 },
  { stnId: '14410', name: '논공교(도)', stationType: '목표(결빙)', km: 171.3, lat: 35.7681, lon: 128.4230 }
];

const CORRIDOR_WATCHED_PLACES = [
  { name: '대구 달성군남부', site: '현풍읍', lat: 35.697, lon: 128.447 },
  { name: '함양중부', site: '지곡면', lat: 35.566, lon: 127.774 },
  { name: '거창군남부', site: '남상면', lat: 35.644, lon: 127.910 },
  { name: '합천군서북부', site: '야로면', lat: 35.706, lon: 128.168 },
  { name: '고령군', site: '대가야읍', lat: 35.728, lon: 128.263 },
  { name: '남원', site: '남원시청', lat: 35.416, lon: 127.390 },
  { name: '함양', site: '함양읍', lat: 35.520, lon: 127.725 },
  { name: '거창', site: '거창읍', lat: 35.687, lon: 127.910 }
];

function utcFiveMinSlot(ms = Date.now()) {
  const d = new Date(ms);
  const m = Math.floor(d.getUTCMinutes() / 5) * 5;
  d.setUTCMinutes(m, 0, 0);
  return {
    tmUtc: `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`,
    tmKst: isoKst(kst(d.getTime()))
  };
}

async function extractZipTextEntries(bytes, fileFilter = () => true) {
  if (!bytes || bytes.length < 22) throw new Error('유효한 ZIP 파일이 아닙니다.');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('ZIP 중앙 디렉터리를 찾지 못했습니다.');

  const totalEntries = view.getUint16(eocd + 10, true);
  let cdOff = view.getUint32(eocd + 16, true);
  const decUtf8 = new TextDecoder('utf-8');
  const out = {};

  for (let k = 0; k < totalEntries && cdOff + 46 <= bytes.length; k++) {
    if (view.getUint32(cdOff, true) !== 0x02014b50) break;
    const method = view.getUint16(cdOff + 10, true);
    const compSize = view.getUint32(cdOff + 20, true);
    const fnLen = view.getUint16(cdOff + 28, true);
    const exLen = view.getUint16(cdOff + 30, true);
    const cmLen = view.getUint16(cdOff + 32, true);
    const localOff = view.getUint32(cdOff + 42, true);
    const fileName = decUtf8.decode(bytes.subarray(cdOff + 46, cdOff + 46 + fnLen));
    cdOff += 46 + fnLen + exLen + cmLen;

    if (!fileFilter(fileName)) continue;
    if (localOff + 30 > bytes.length) continue;
    const lFnLen = view.getUint16(localOff + 26, true);
    const lExLen = view.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lFnLen + lExLen;
    const compBytes = bytes.subarray(dataStart, dataStart + compSize);

    let plainBytes;
    if (method === 0) {
      plainBytes = compBytes;
    } else if (method === 8) {
      const ds = new DecompressionStream('deflate-raw');
      const writer = ds.writable.getWriter();
      writer.write(compBytes);
      writer.close();
      plainBytes = new Uint8Array(await new Response(ds.readable).arrayBuffer());
    } else {
      continue;
    }
    out[fileName] = decUtf8.decode(plainBytes);
  }
  return out;
}

function parseRoadRiskCsv(csvText) {
  const lines = String(csvText || '').split(/\r?\n/);
  if (lines.length < 2) return [];
  const header = lines[0].trim().split(',');
  const is1Km = header[1] === 'S_NUM' || header.includes('FLAG');
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const p = line.split(',');
    let fLon, fLat, tLon, tLat, rawLv, flag;
    if (is1Km) {
      if (p.length < 8) continue;
      fLon = Number(p[2]); fLat = Number(p[3]); tLon = Number(p[4]); tLat = Number(p[5]);
      rawLv = p[6]; flag = Number(p[7]);
    } else {
      if (p.length < 8) continue;
      fLon = Number(p[3]); fLat = Number(p[4]); tLon = Number(p[5]); tLat = Number(p[6]);
      rawLv = p[7]; flag = 0;
    }
    if (!Number.isFinite(fLat) || !Number.isFinite(fLon)) continue;
    const lat = Number.isFinite(tLat) ? (fLat + tLat) / 2 : fLat;
    const lon = Number.isFinite(tLon) ? (fLon + tLon) / 2 : fLon;
    // 0~3 유효 등급만 인정하고 결측(-999 등)은 null로 보존하여 결측을 0(안전)으로 오인하지 않음
    const level = normalizeRiskGrade(rawLv);
    rows.push({ lat, lon, level, flag: flag === 1 ? 1 : 0 });
  }
  return rows;
}

function summarizeSegmentWindow(lat, lon, frgRows, fogRows, radiusKm = 2.5) {
  let maxIce = null, maxFog = null, sensorObserved = false;
  const iceCounts = [0, 0, 0, 0];
  const fogCounts = [0, 0, 0, 0];
  let nearestDist = Infinity, nearestIce = null, nearestFog = null;
  let segCount = 0, validIceCount = 0, missingIceCount = 0;
  let fogSegCount = 0, validFogCount = 0, missingFogCount = 0;

  // Rough bounding box (~1 deg lat ≈ 111km, lon ≈ 90km) before Haversine keeps loop < 1ms
  const latDeg = radiusKm / 100;
  const lonDeg = radiusKm / 80;

  for (let i = 0; i < frgRows.length; i++) {
    const r = frgRows[i];
    if (Math.abs(r.lat - lat) > latDeg || Math.abs(r.lon - lon) > lonDeg) continue;
    const d = distanceKm(lat, lon, r.lat, r.lon);
    if (d <= radiusKm) {
      segCount++;
      if (r.flag === 1) sensorObserved = true;
      if (r.level === null) {
        missingIceCount++;
      } else {
        validIceCount++;
        iceCounts[r.level] = (iceCounts[r.level] || 0) + 1;
        if (maxIce === null || r.level > maxIce) maxIce = r.level;
        if (d < nearestDist) { nearestDist = d; nearestIce = r.level; }
      }
    }
  }
  let nearestFogDist = Infinity;
  for (let i = 0; i < fogRows.length; i++) {
    const r = fogRows[i];
    if (Math.abs(r.lat - lat) > latDeg || Math.abs(r.lon - lon) > lonDeg) continue;
    const d = distanceKm(lat, lon, r.lat, r.lon);
    if (d <= radiusKm) {
      fogSegCount++;
      if (r.level === null) {
        missingFogCount++;
      } else {
        validFogCount++;
        fogCounts[r.level] = (fogCounts[r.level] || 0) + 1;
        if (maxFog === null || r.level > maxFog) maxFog = r.level;
        if (d < nearestFogDist) { nearestFogDist = d; nearestFog = r.level; }
      }
    }
  }

  const dataStatus = validIceCount > 0 ? (missingIceCount > 0 ? 'partial' : 'ok') : 'missing';

  return {
    segmentCount: segCount,
    validIceCount,
    missingIceCount,
    fogSegmentCount: fogSegCount,
    validFogCount,
    missingFogCount,
    dataStatus,
    nearestDistKm: Number.isFinite(nearestDist) ? Number(nearestDist.toFixed(2)) : null,
    nearestIce,
    nearestFog,
    iceLevel: maxIce,
    iceLabel: formatRoadIceLabel(maxIce),
    fogLevel: maxFog,
    fogLabel: formatRoadFogLabel(maxFog),
    iceCounts,
    fogCounts,
    flagLabel: sensorObserved ? '관측' : '분석'
  };
}

function combineRiskLevels(a, b) {
  const ga = normalizeRiskGrade(a);
  const gb = normalizeRiskGrade(b);
  if (ga === null && gb === null) return null;
  if (ga === null) return gb;
  if (gb === null) return ga;
  return Math.max(ga, gb);
}

function matchStationRiskForCoord(lat, lon, stationRisks, frgRows, fogRows, radiusKm = 6, branchFogRows = fogRows) {
  let bestStn = null, bestDist = Infinity;
  for (const s of stationRisks || []) {
    const d = distanceKm(lat, lon, s.lat, s.lon);
    if (d < bestDist) { bestDist = d; bestStn = s; }
  }
  // A place follows the road station it represents (e.g. 함양읍 → 함양IC),
  // even when the town centre itself is outside the road boundary.
  const localFog = bestStn?.inBranch ? branchFogRows : fogRows;
  const localWin = summarizeSegmentWindow(lat, lon, frgRows || [], localFog || [], radiusKm);

  const iceLevel = combineRiskLevels(localWin.iceLevel, bestStn?.iceLevel);
  const fogLevel = combineRiskLevels(localWin.fogLevel, bestStn?.fogLevel);
  const stnIceLv = normalizeRiskGrade(bestStn?.iceLevel);
  const stnFogLv = normalizeRiskGrade(bestStn?.fogLevel);
  return {
    stationId: bestStn?.stnId || null,
    stationName: bestStn?.name || null,
    stationKm: bestStn?.km ?? null,
    stationType: bestStn?.stationType || null,
    stationDistanceKm: Number.isFinite(bestDist) ? Number(bestDist.toFixed(2)) : null,
    stationIceLevel: stnIceLv,
    stationIceLabel: formatRoadIceLabel(stnIceLv),
    stationFogLevel: stnFogLv,
    stationFogLabel: formatRoadFogLabel(stnFogLv),
    iceLevel,
    iceLabel: formatRoadIceLabel(iceLevel),
    fogLevel,
    fogLabel: formatRoadFogLabel(fogLevel),
    dataStatus: iceLevel === null ? 'missing' : (localWin.dataStatus === 'partial' ? 'partial' : 'ok'),
    segmentCount: localWin.segmentCount || bestStn?.segmentCount || 0,
    iceCounts: localWin.iceCounts,
    fogCounts: localWin.fogCounts,
    flagLabel: localWin.flagLabel === '관측' || bestStn?.flagLabel === '관측' ? '관측' : '분석'
  };
}

function summarizeRoadRiskScope(frgSubset, fogSubset, meta = {}) {
  const iceCounts = [0, 0, 0, 0];
  const fogCounts = [0, 0, 0, 0];
  let maxIce = null, maxFog = null;
  let validIceCount = 0, missingIceCount = 0, sensorFlagCount = 0;
  let validFogCount = 0, missingFogCount = 0;

  for (const r of frgSubset) {
    if (r.flag === 1) sensorFlagCount++;
    if (r.level === null) {
      missingIceCount++;
    } else {
      validIceCount++;
      iceCounts[r.level] = (iceCounts[r.level] || 0) + 1;
      if (maxIce === null || r.level > maxIce) maxIce = r.level;
    }
  }
  for (const r of fogSubset) {
    if (r.level === null) {
      missingFogCount++;
    } else {
      validFogCount++;
      fogCounts[r.level] = (fogCounts[r.level] || 0) + 1;
      if (maxFog === null || r.level > maxFog) maxFog = r.level;
    }
  }

  return {
    ...meta,
    unit: '1km-segment',
    total1km: frgSubset.length,
    validIceCount,
    missingIceCount,
    sensorFlagCount,
    observedCount: sensorFlagCount, // 하위 호환 별칭 유지 (CSV FLAG=1 센서실측 세그먼트 수)
    maxIce,
    iceLabel: formatRoadIceLabel(maxIce),
    iceCounts,
    totalFog1km: fogSubset.length,
    validFogCount,
    missingFogCount,
    maxFog,
    fogLabel: formatRoadFogLabel(maxFog),
    fogCounts,
    dataStatus: validIceCount > 0 ? (missingIceCount > 0 ? 'partial' : 'ok') : 'missing'
  };
}

function buildRoadRiskPayload({
  roadNum = '012',
  tmUtc,
  tmKst,
  frgTmUtc = null,
  frgTmKst = null,
  fogTmUtc = null,
  fogTmKst = null,
  frgRows = [],
  fogRows = []
}) {
  // 1) 선행 감시 코리도: 남원주차장 인근(50.0k, 127.33E) ~ 옥포JC(176.0k, 128.48E) — 무안~순창(0~50k) 과집계 배제
  const inCorridor = r => r.lon >= 127.33 && r.lon <= 128.48 && r.lat >= 35.38 && r.lat <= 35.81;
  // 2) 고령지사 공식 관할 구간: 함양IC(95.0km, 127.745E) ~ 옥포JC(176.0km, 128.468E)
  const inBranch = r => r.lon >= 127.745 && r.lon <= 128.468 && r.lat >= 35.51 && r.lat <= 35.80;

  const allRouteSummary = summarizeRoadRiskScope(frgRows, fogRows, {
    scope: 'all-route',
    rangeLabel: '무안IC~옥포JC(012선 전구간)'
  });
  const corridorSummary = summarizeRoadRiskScope(
    frgRows.filter(inCorridor),
    fogRows.filter(inCorridor),
    {
      scope: 'corridor-50-176k',
      startKm: 50.0,
      endKm: 176.0,
      rangeLabel: '남원(50.0k)~옥포JC(176.0k)'
    }
  );
  const branchFog = fogRows.filter(inBranch);
  const approachFog = fogRows.filter(r => inCorridor(r) && !inBranch(r));
  const branchSummary = summarizeRoadRiskScope(
    frgRows.filter(inBranch),
    branchFog,
    {
      scope: 'goryeong-branch-95-176k',
      startKm: 95.0,
      endKm: 176.0,
      rangeLabel: '함양IC(95.0k)~옥포JC(176.0k)'
    }
  );

  const stationRisks = CORRIDOR_ANCHOR_STATIONS.map(stn => {
    const inBranch = stn.km >= 95.0 && stn.km <= 176.0;
    const win = summarizeSegmentWindow(stn.lat, stn.lon, frgRows, inBranch ? branchFog : approachFog, 2.5);
    return {
      stnId: stn.stnId,
      name: stn.name,
      stationType: stn.stationType,
      km: stn.km,
      inBranch,
      lat: stn.lat,
      lon: stn.lon,
      ...win
    };
  });

  const placeRisks = {};
  for (const p of CORRIDOR_WATCHED_PLACES) {
    const key = `${p.lat.toFixed(3)},${p.lon.toFixed(3)}`;
    placeRisks[key] = {
      name: p.name,
      site: p.site,
      ...matchStationRiskForCoord(p.lat, p.lon, stationRisks, frgRows, approachFog, 6, branchFog)
    };
  }

  return {
    ok: true,
    roadNum: String(roadNum).padStart(3, '0'),
    tmUtc: frgTmUtc || tmUtc,
    tmKst: frgTmKst || tmKst,
    sources: {
      frgTmUtc: frgTmUtc || tmUtc || null,
      frgTmKst: frgTmKst || tmKst || null,
      fogTmUtc: fogTmUtc || tmUtc || null,
      fogTmKst: fogTmKst || tmKst || null
    },
    updatedAt: new Date().toISOString(),
    allRouteSummary,
    corridorSummary,
    branchSummary,
    approachFogLevel: approachFog.reduce((max, row) => combineRiskLevels(max, row.level), null),
    stationRisks,
    placeRisks
  };
}

/**
 * 15개 읍·면·동 통합 1시간 단기예보 모니터 (고령지사 관내·고속국도 12호선 연계)
 * - 기상청 날씨누리(weather.go.kr/w/rest/zone/dong.do) 공식 읍면동 대표 좌표 및 DFS 격자(nx, ny) 일치
 *   ※ 거창읍·남하면은 공식 KMA 격자 (77, 86)를 공유 → API 호출은 고유 12격자만 수행해 중복 호출 제거
 * - "경상목도 고령군 대가야면" 표기는 공식 행정명 "경상북도 고령군 대가야읍"으로 정정
 */
const SHORT_TERM_12_REGIONS = [
  { id: 'ssangnim', admin: '경북', fullAdmin: '경상북도', county: '고령군', name: '쌍림면', dongCode: '4783037000', group: '고령', color: '#4c84e8', routeOrder: 10, lat: 35.6768, lon: 128.2441 },
  { id: 'gaejin', admin: '경북', fullAdmin: '경상북도', county: '고령군', name: '개진면', dongCode: '4783035000', group: '고령', color: '#4c84e8', routeOrder: 12, lat: 35.705193, lon: 128.3524 },
  { id: 'seongsan', admin: '경북', fullAdmin: '경상북도', county: '고령군', name: '성산면', dongCode: '4783033000', group: '고령', color: '#4c84e8', routeOrder: 13, lat: 35.7469, lon: 128.3621 },
  { id: 'daegaya', admin: '경북', fullAdmin: '경상북도', county: '고령군', name: '대가야읍', dongCode: '4783025300', group: '고령', color: '#4c84e8', routeOrder: 11, lat: 35.7305, lon: 128.2679 },
  { id: 'gaya', admin: '경남', fullAdmin: '경상남도', county: '합천군', name: '가야면', dongCode: '4889033000', group: '합천', color: '#9c6ade', routeOrder: 8, lat: 35.762683, lon: 128.139463 },
  { id: 'yaro', admin: '경남', fullAdmin: '경상남도', county: '합천군', name: '야로면', dongCode: '4889034000', group: '합천', color: '#9c6ade', routeOrder: 9, lat: 35.7022, lon: 128.1699 },
  { id: 'geochang', admin: '경남', fullAdmin: '경상남도', county: '거창군', name: '거창읍', dongCode: '4888025000', group: '거창', color: '#d98a36', routeOrder: 4, lat: 35.6849, lon: 127.9060 },
  { id: 'namha', admin: '경남', fullAdmin: '경상남도', county: '거창군', name: '남하면', dongCode: '4888038000', group: '거창', color: '#d98a36', routeOrder: 6, lat: 35.6647, lon: 127.9458 },
  { id: 'namsang', admin: '경남', fullAdmin: '경상남도', county: '거창군', name: '남상면', dongCode: '4888037000', group: '거창', color: '#d98a36', routeOrder: 5, lat: 35.6402, lon: 127.9122 },
  { id: 'gajo', admin: '경남', fullAdmin: '경상남도', county: '거창군', name: '가조면', dongCode: '4888040000', group: '거창', color: '#d98a36', routeOrder: 7, lat: 35.7080, lon: 128.0169 },
  { id: 'sudong', admin: '경남', fullAdmin: '경상남도', county: '함양군', name: '수동면', dongCode: '4887034000', group: '함양', color: '#2ea87e', routeOrder: 3, lat: 35.5191, lon: 127.7899 },
  { id: 'jigok', admin: '경남', fullAdmin: '경상남도', county: '함양군', name: '지곡면', dongCode: '4887035000', group: '함양', color: '#2ea87e', routeOrder: 2, lat: 35.5632, lon: 127.7764 },
  { id: 'hamyang', admin: '경남', fullAdmin: '경상남도', county: '함양군', name: '함양읍', dongCode: '4887025000', group: '함양', color: '#2ea87e', routeOrder: 1, lat: 35.5166, lon: 127.7288 },
  { id: 'nongong', admin: '대구', fullAdmin: '대구광역시', county: '달성군', name: '논공읍', dongCode: '2771025300', group: '달성', color: '#c47b50', routeOrder: 14, lat: 35.7711, lon: 128.42256 },
  { id: 'okpo', admin: '대구', fullAdmin: '대구광역시', county: '달성군', name: '옥포읍', dongCode: '2771026200', group: '달성', color: '#c47b50', routeOrder: 15, lat: 35.7866, lon: 128.4660 }
].map(r => ({ ...r, grid: latlonToGrid(r.lat, r.lon) }));

// 2026-12-17 KST API허브 stn_inf.php(inf=AWS)의 좌표와 15개 지역 대표 좌표를 대조한 최근접 지점.
const SHORT_TERM_AWS_STATIONS = {
  hamyang: ['264', '함양군'],
  jigok: ['912', '백천'],
  sudong: ['912', '백천'],
  geochang: ['284', '거창'],
  namsang: ['284', '거창'],
  namha: ['284', '거창'],
  gajo: ['284', '거창'],
  gaya: ['311', '가야산'],
  yaro: ['812', '고령'],
  ssangnim: ['812', '고령'],
  daegaya: ['812', '고령'],
  gaejin: ['812', '고령'],
  seongsan: ['828', '달성'],
  nongong: ['991', '옥포'],
  okpo: ['991', '옥포']
};

// API허브의 공백 또는 CSV 표에서 헤더 이름으로 열을 선택한다.
function awsTable(text, required) {
  const split = line => line.includes(',') ? line.split(',').map(v => v.trim()) : line.trim().split(/\s+/);
  let columns;
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('#')) {
      const names = split(trimmed.slice(1).trim()).map(v => v.toUpperCase().replaceAll('_', '-'));
      const indices = required.map(aliases => names.findIndex(name => aliases.includes(name)));
      if (indices.every(i => i >= 0)) columns = indices;
    } else if (columns && /^\d/.test(trimmed)) {
      const fields = split(trimmed);
      rows.push(columns.map(index => fields[index]));
    }
  }
  return rows;
}

async function fetchApiHubAwsRows(key, fetchImpl) {
  // 시각을 생략하면 API허브가 최신 전국 관측을 반환한다.
  const url = new URL('https://apihub.kma.go.kr/api/typ01/cgi-bin/url/nph-aws2_min');
  url.search = new URLSearchParams({ stn: '0', disp: '1', help: '1', authKey: deEncodedKey(key) });
  const signal = AbortSignal.timeout(5500);
  let response;
  let bytes;
  try {
    response = await fetchImpl(url, { signal });
    if (response.ok) bytes = await response.arrayBuffer();
  } catch (error) {
    if (signal.aborted || error?.name === 'TimeoutError') {
      throw Object.assign(new Error('기상청 AWS 응답 시간 초과'), { code: 'UPSTREAM_TIMEOUT' });
    }
    throw Object.assign(new Error('기상청 AWS 연결 실패'), { code: 'UPSTREAM_UNREACHABLE' });
  }
  if (!response.ok) {
    const error = Object.assign(new Error(`기상청 AWS HTTP ${response.status}`), {
      code: 'UPSTREAM_HTTP_ERROR', upstreamStatus: response.status
    });
    if (response.status === 429) {
      const retryAfter = response.headers?.get('Retry-After') || '';
      error.retryAt = /^\d+$/.test(retryAfter) ? Date.now() + Number(retryAfter) * 1000 : Date.parse(retryAfter);
    }
    throw error;
  }
  let table;
  try { table = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { table = new TextDecoder('euc-kr').decode(bytes); }
  const rows = awsTable(table, [
    ['YYMMDDHHMI', 'YYYYMMDDHHMI', 'TM'], ['STN', 'STN-ID'], ['TA'], ['RN-DAY'], ['RE'], ['RN-15M']
  ]);
  if (!rows.length) {
    throw Object.assign(new Error('기상청 AWS 응답에 관측행 없음'), { code: 'AWS_NO_ROWS' });
  }
  return rows;
}

async function fetchNuriAwsRows(fetchImpl) {
  const response = await fetchImpl(new URL('https://www.weather.go.kr/cgi-bin/aws/nph-aws_txt_min'), {
    signal: AbortSignal.timeout(7500)
  });
  if (!response.ok) throw new Error('날씨누리 AWS 관측표 수신 실패');
  const bytes = await response.arrayBuffer();
  let html;
  try { html = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { html = new TextDecoder('euc-kr').decode(bytes); }
  const tm = html.match(/매분관측자료\s*\]\s*(\d{4}\.\d{2}\.\d{2}\.\d{2}:\d{2})/)?.[1]?.replace(/\D/g, '');
  const rows = [];
  let columns;
  for (const [, contents] of html.matchAll(/<tr\b[^>]*\bclass=['"]?(?:name|text)\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [];
    for (const [, attrs, body] of contents.matchAll(/<td\b([^>]*)>([\s\S]*?)<\/td>/gi)) {
      const span = Number(attrs.match(/colspan=['"]?(\d+)/i)?.[1] || 1);
      if (span > 20) throw new Error('날씨누리 AWS 표 형식 변경');
      for (let i = 0; i < span; i++) cells.push(body.replace(/<[^>]*>/g, '').trim());
    }
    if (cells.includes('AWS 지점 / 고도')) {
      columns = ['기온', '일강수', '강수15'].map(label => cells.indexOf(label));
    } else if (tm && columns?.every(index => index >= 0) && /^\d+$/.test(cells[0])) {
      const [temp, dayRain, rain15] = columns.map(index => cells[index]);
      rows.push([tm, cells[0], temp, dayRain, null, rain15]);
    }
  }
  return rows;
}

function mapAwsRegions(rows, now) {
  const day = datePart(kst(now));
  const readRain = value => {
    const mm = value ? Number(value) : NaN;
    return Number.isFinite(mm) && mm >= 0 ? mm : null;
  };
  const latest = new Map();
  for (const [tm, id, ta, rain, detected, rain15m] of rows) {
    if (!/^\d{12}$/.test(tm) || !tm.startsWith(day) || tm <= (latest.get(id)?.tm || '')) continue;
    const obsTimeKst = `${tm.slice(0, 4)}-${tm.slice(4, 6)}-${tm.slice(6, 8)}T${tm.slice(8, 10)}:${tm.slice(10)}:00+09:00`;
    const age = now - Date.parse(obsTimeKst);
    if (!(age >= 0 && age < 15 * 60000)) continue;
    const temperature = ta ? Number(ta) : NaN;
    latest.set(id, {
      tm, obsTimeKst,
      obsTemp: Number.isFinite(temperature) && temperature > -50 ? temperature : null,
      obsDayRainMm: readRain(rain),
      obsRainDetected: detected === '1' ? true : detected === '0' ? false : null,
      obsRain15mMm: readRain(rain15m)
    });
  }
  const regions = SHORT_TERM_12_REGIONS.map(({ id }) => {
    const [obsStnId, obsStnName] = SHORT_TERM_AWS_STATIONS[id];
    const obs = latest.get(obsStnId);
    return {
      id, obsStnId, obsStnName,
      obsTemp: obs?.obsTemp ?? null,
      obsDayRainMm: obs?.obsDayRainMm ?? null,
      obsRainDetected: obs?.obsRainDetected ?? null,
      obsRain15mMm: obs?.obsRain15mMm ?? null,
      obsTimeKst: obs?.obsTimeKst ?? null
    };
  });
  return regions;
}

async function fetchAwsRegions(key, { getCached, setCached, fetchImpl = fetch, now = Date.now(), force = false }) {
  const day = datePart(kst(now));
  const cacheKey = `aws-observations|${day}`;
  const hit = force ? null : getCached(cacheKey);
  if (hit) return hit;
  let regions;
  let primaryError;
  try {
    regions = mapAwsRegions(await fetchApiHubAwsRows(key, fetchImpl), now);
  } catch (error) {
    primaryError = error;
  }
  let source = 'apihub';
  if (!regions?.some(row => Number.isFinite(row.obsTemp))) {
    try {
      const alternate = mapAwsRegions(await fetchNuriAwsRows(fetchImpl), now);
      if (alternate.some(row => Number.isFinite(row.obsTemp))) {
        regions = alternate;
        source = 'weather.go.kr';
      }
    } catch { /* Preserve the APIHub result when both publications are unavailable. */ }
    if (!regions) throw primaryError;
  }
  const payload = { ok: true, kind: 'aws-observations', source, regions };
  if (regions.some(row => Number.isFinite(row.obsTemp))) setCached(cacheKey, payload, 120000);
  return payload;
}

function summarizeAwsHealth(result, now = Date.now()) {
  const payload = result.value;
  const expected = SHORT_TERM_12_REGIONS.length;
  const day = datePart(kst(now));
  const rows = (payload?.regions || []).filter(row => {
    const age = now - Date.parse(row.obsTimeKst);
    return Number.isFinite(row.obsTemp) && age >= 0 && age < 15 * 60000
      && row.obsTimeKst.slice(0, 10).replaceAll('-', '') === day;
  });
  const preserved = new Set(payload?.preservedRegionIds || []);
  const preservedRegions = rows.filter(row => preserved.has(row.id)).map(row => row.id);
  return {
    status: rows.length === expected && !payload?.servedFromLastGood && !payload?.emergencyRead && !preservedRegions.length ? 'healthy' : 'degraded',
    received: rows.length, expected, source: payload?.source || null,
    latest: rows.map(row => row.obsTimeKst).sort().at(-1) || null,
    servedFromLastGood: Boolean(payload?.servedFromLastGood),
    ...(payload?.emergencyRead ? { emergencyRead: true } : {}),
    ...(preservedRegions.length ? { preservedRegionIds: preservedRegions } : {}),
    error: payload?.sourceError?.error || payload?.error || result.reason?.message || null
  };
}

const KMA_SHORT_TERM_BASE_URL = 'https://www.weather.go.kr/w/forecast/overall/short-term.do';
const ADMIN_FULL_NAME_MAP = {
  경남: '경상남도',
  경북: '경상북도',
  대구: '대구광역시'
};

/**
 * 기상청 날씨누리 단기예보(short-term.do) 해당 읍·면·동 직행 딥링크 생성
 * - 날씨누리 bookmark-dropdown.js 공식 해시 규격: #dong/{10자리동코드}/{lat}/{lon}/{시도 시군구 읍면동}/SEL/{읍면동}
 */
function buildKmaShortTermUrl(region) {
  if (!region || typeof region !== 'object') return KMA_SHORT_TERM_BASE_URL;
  const matched = SHORT_TERM_12_REGIONS.find(r => r.id === region.id) || null;
  const dongCode = region.dongCode || matched?.dongCode || '';
  const lat = Number(region.lat ?? matched?.lat);
  const lon = Number(region.lon ?? matched?.lon);
  if (!dongCode || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    return KMA_SHORT_TERM_BASE_URL;
  }
  const fullAdmin = region.fullAdmin || matched?.fullAdmin || ADMIN_FULL_NAME_MAP[region.admin] || region.admin || '';
  const county = region.county || matched?.county || '';
  const name = region.name || matched?.name || '';
  const fullName = [fullAdmin, county, name].filter(Boolean).join(' ').trim();
  const shortName = name || county || fullName;
  return `${KMA_SHORT_TERM_BASE_URL}#dong/${dongCode}/${lat}/${lon}/${encodeURI(fullName)}/SEL/${encodeURI(shortName)}`;
}

function summarizeHourlyWindow(hours = []) {
  let wetHours = 0, firstWetTime = null;
  let freezingHours = 0, firstFreezingTime = null;
  let overlapHours = 0, firstOverlapTime = null;
  let minTemp = null, maxTemp = null, maxPop = 0, totalRainMm = 0, maxSnowCm = 0, maxWind = 0;

  for (const h of hours) {
    const t = h.temp != null && Number.isFinite(Number(h.temp)) ? Number(h.temp) : null;
    const pop = h.pop != null && Number.isFinite(Number(h.pop)) ? Number(h.pop) : 0;
    const isWet = !!h.wet;
    const isSubzero = t !== null && t < 0;

    if (isWet) {
      wetHours++;
      if (!firstWetTime) firstWetTime = h.time;
    }
    if (isSubzero) {
      freezingHours++;
      if (!firstFreezingTime) firstFreezingTime = h.time;
    }
    if (isWet && isSubzero) {
      overlapHours++;
      if (!firstOverlapTime) firstOverlapTime = h.time;
    }
    if (t !== null) {
      minTemp = minTemp === null ? t : Math.min(minTemp, t);
      maxTemp = maxTemp === null ? t : Math.max(maxTemp, t);
    }
    if (pop > maxPop) maxPop = pop;
    if (Number.isFinite(h.rainMm)) totalRainMm += h.rainMm;
    if (Number.isFinite(h.snowCm) && h.snowCm > maxSnowCm) maxSnowCm = h.snowCm;
    if (Number.isFinite(h.wind) && h.wind > maxWind) maxWind = h.wind;
  }

  return {
    hoursCount: hours.length,
    wetHours,
    firstWetTime,
    freezingHours,
    firstFreezingTime,
    overlapHours,
    firstOverlapTime,
    minTemp,
    maxTemp,
    maxPop,
    totalRainMm: Math.round(totalRainMm * 10) / 10,
    maxSnowCm: Math.round(maxSnowCm * 10) / 10,
    maxWind: Math.round(maxWind * 10) / 10
  };
}

function buildShortTermRegionForecast({ region, now = Date.now(), shortRes = null, ultraRes = null, forceStartK = null }) {
  const near = grouped(ultraRes?.items);
  const far = grouped(shortRes?.items);
  const todayDayNum = kst(now).getUTCDate();
  const startK = forceStartK ?? forecastWindowStart(now);

  // 시작 시각 ~ 내일 23:00 KST 범위 (최소 24시간, 최대 48시간)
  const targetHours = Math.max(24, Math.min(48, (24 - startK.getUTCHours()) + 24));
  const hours = [];

  for (let i = 0; i < targetHours; i++) {
    const hour = forecastHour(near, far, startK, i);
    if (!hour) continue;
    const { date: d, values: c } = hour;
    const hKst = d.getUTCHours();
    const dNum = d.getUTCDate();
    hours.push({
      offset: i,
      time: isoKst(d),
      dateLabel: `${pad(d.getUTCMonth() + 1)}-${pad(dNum)}`,
      dayNum: dNum,
      isTomorrow: dNum !== todayDayNum,
      hourKst: hKst,
      isNight: hKst >= 18 || hKst < 6,
      temp: c.temp != null && Number.isFinite(Number(c.temp)) ? Number(c.temp) : null,
      humidity: c.humidity != null && Number.isFinite(Number(c.humidity)) ? Number(c.humidity) : null,
      pop: c.chance,
      pty: c.pty,
      lightning: !!c.lightning,
      sky: c.sky,
      skyLabel: c.skyLabel,
      type: c.type,
      wet: c.wet,
      rainMm: c.rainMm,
      snowCm: c.snowCm,
      amount: c.amount,
      snow: c.snow,
      wind: c.wind,
      vec: c.vec,
      windDir: c.windDir,
      source: c.source,
      popSource: c.popSource
    });
  }

  return {
    id: region.id,
    windowStart: isoKst(startK),
    admin: region.admin,
    fullAdmin: region.fullAdmin || ADMIN_FULL_NAME_MAP[region.admin] || region.admin || null,
    county: region.county,
    name: region.name,
    dongCode: region.dongCode || null,
    group: region.group,
    color: region.color,
    routeOrder: region.routeOrder,
    lat: region.lat,
    lon: region.lon,
    grid: region.grid,
    sources: {
      short: shortRes?.base || null,
      ultra: ultraRes?.base || null,
      shortFallback: Boolean(shortRes?.notice || shortRes?.stale),
      ultraFallback: Boolean(ultraRes?.notice || ultraRes?.stale),
      fallbackReason: shortRes?.notice || ultraRes?.notice || null
    },
    hours,
    summaries: {
      h6: summarizeHourlyWindow(hours.filter(h => h.offset < 6)),
      h12: summarizeHourlyWindow(hours.filter(h => h.offset < 12)),
      h24: summarizeHourlyWindow(hours.filter(h => h.offset < 24)),
      tomorrow: summarizeHourlyWindow(hours)
    }
  };
}

function buildShortTerm12Payload({ now = Date.now(), regionResults = [] }) {
  const gridGroups = new Map();
  for (const r of regionResults) {
    const gk = `${r.grid.nx},${r.grid.ny}`;
    if (!gridGroups.has(gk)) gridGroups.set(gk, []);
    gridGroups.get(gk).push(`${r.county} ${r.name}`);
  }
  const regions = regionResults.map(r => {
    const gk = `${r.grid.nx},${r.grid.ny}`;
    const peers = (gridGroups.get(gk) || []).filter(n => n !== `${r.county} ${r.name}`);
    return { ...r, sharedGridRegions: peers };
  });

  const kpiFor = (key) => {
    let wetRegions = 0, freezingRegions = 0, overlapRegions = 0;
    let earliestWetTime = null, earliestFreezingTime = null, earliestOverlapTime = null;
    let minTemp = null;
    for (const r of regions) {
      const s = r.summaries?.[key];
      if (!s) continue;
      if (s.wetHours > 0) {
        wetRegions++;
        if (!earliestWetTime || (s.firstWetTime && s.firstWetTime < earliestWetTime)) earliestWetTime = s.firstWetTime;
      }
      if (s.freezingHours > 0) {
        freezingRegions++;
        if (!earliestFreezingTime || (s.firstFreezingTime && s.firstFreezingTime < earliestFreezingTime)) earliestFreezingTime = s.firstFreezingTime;
      }
      if (s.overlapHours > 0) {
        overlapRegions++;
        if (!earliestOverlapTime || (s.firstOverlapTime && s.firstOverlapTime < earliestOverlapTime)) earliestOverlapTime = s.firstOverlapTime;
      }
      if (s.minTemp !== null) minTemp = minTemp === null ? s.minTemp : Math.min(minTemp, s.minTemp);
    }
    return {
      wetRegions,
      freezingRegions,
      overlapRegions,
      earliestWetTime,
      earliestFreezingTime,
      earliestOverlapTime,
      minTemp
    };
  };

  const shortBases = [...new Set(regions.map(r => r.sources?.short).filter(Boolean))].sort();
  const ultraBases = [...new Set(regions.map(r => r.sources?.ultra).filter(Boolean))].sort();
  // 보수적 기준시각: 격자 간 회차가 섞여 있으면 가장 오래된 회차를 shortBase로 표기해 구회차를 최신회차로 둔갑시키지 않음 (No Silent Stale)
  const oldestShort = shortBases[0] || null;
  const latestShort = shortBases.at(-1) || null;
  const oldestUltra = ultraBases[0] || null;
  const latestUltra = ultraBases.at(-1) || null;
  const mixedGeneration = shortBases.length > 1 || ultraBases.length > 1;
  const isFallback = regions.some(r => r.sources?.shortFallback || r.sources?.ultraFallback);
  const shortTag = oldestShort ? oldestShort.replace(/\D/g, '').slice(0, 12) : 'none';
  const ultraTag = oldestUltra ? oldestUltra.replace(/\D/g, '').slice(0, 12) : 'none';

  return {
    ok: true,
    mode: 'short-term-12',
    snapshotId: `kma-short15-${shortTag}-${ultraTag}${mixedGeneration ? '-mixed' : ''}`,
    updatedAt: new Date(now).toISOString(),
    uniqueGridCount: gridGroups.size,
    sources: {
      shortBase: oldestShort,
      latestShortBase: latestShort,
      ultraBase: oldestUltra,
      latestUltraBase: latestUltra,
      shortBases,
      ultraBases,
      mixedGeneration,
      isFallback,
      status: mixedGeneration ? 'mixed' : (isFallback ? 'fallback' : 'fresh')
    },
    windowKPIs: {
      h6: kpiFor('h6'),
      h12: kpiFor('h12'),
      h24: kpiFor('h24'),
      tomorrow: kpiFor('tomorrow')
    },
    regions
  };
}

const KMA_NURI_HOURLY_URL = 'https://www.weather.go.kr/w/wnuri-fct2021/main/digital-forecast.do';

function readNuriRelease(html, product, now) {
  const release = html.match(new RegExp(String.raw`(?:^|[\s>])` + product + String.raw`예보\(현재부터[^)]*\)\s*:\s*<b>\s*(\d{1,2})\.(\d{1,2})\.[^<]*?(\d{2}):(\d{2})\s*</b>`));
  if (!release) return null;
  const [month, day, hour, minute] = release.slice(1).map(Number);
  const year = kst(now).getUTCFullYear();
  // 새해 첫 호출에서 전날 발표시각의 연도를 복원한다.
  for (const y of [year, year - 1]) {
    const d = new Date(Date.UTC(y, month - 1, day, hour, minute));
    if (d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day || hour > 23 || minute > 59) return null;
    const age = now - Date.parse(isoKst(d));
    if (age >= 0 && age < 12 * 3600000) return isoKst(d);
  }
  return null;
}

function parseNuriHourlyRegion(html, region, now) {
  if (!html || html.length > 400000 || html.match(/const dongCode\s*=\s*"([0-9]+)"/)?.[1] !== region.dongCode) return null;
  const json = html.match(/const rawDailyItems\s*=\s*(\[[^\r\n]+\]);/)?.[1];
  if (!json) return null;
  const short = readNuriRelease(html, '단기', now);
  const ultra = readNuriRelease(html, '초단기', now);
  if (!short || !ultra) return null;
  if (now - Date.parse(ultra) > 75 * 60000 || Date.parse(short) < Date.parse(isoKst(baseShort(now)))) return null;

  const hours = [];
  const today = kst(now).toISOString().slice(0, 10);
  const tomorrow = kst(now + 86400000).toISOString().slice(0, 10);
  const yesterday = kst(now - 86400000).toISOString().slice(0, 10);
  const currentHour = Math.floor(now / 3600000) * 3600000;
  const readNumber = value => value != null && String(value).trim() !== '' && Number.isFinite(Number(value))
    ? Number(value) : null;
  const normalizeAmount = (value, unit) => {
    const text = String(value ?? '').trim();
    if (!text || text === '-') return null;
    const under = text.match(/^~\s*(\d+(?:\.\d+)?)$/);
    return under ? `${under[1]}${unit} 미만` : text;
  };

  for (const day of JSON.parse(json)) {
    if (day.date !== yesterday && day.date !== today && day.date !== tomorrow) continue;
    if (!Array.isArray(day.items)) return null;
    for (const item of day.items) {
      if (item.type !== 'V' && item.type !== 'S') continue;
      const timeMatch = String(item.time).match(/^(\d{1,2})시$/);
      if (!timeMatch || Number(timeMatch[1]) > 23) return null;
      const hourKst = Number(timeMatch[1]);
      // 날씨누리의 일별 묶음은 끝의 '0시'를 다음 날 자정으로 표현한다.
      const date = hourKst === 0
        ? new Date(Date.parse(day.date) + 86400000).toISOString().slice(0, 10) : day.date;
      const time = `${date}T${pad(hourKst)}:00:00+09:00`;
      if (Date.parse(time) < currentHour || date > tomorrow) continue;
      const temp = readNumber(item.temp);
      const humidity = readNumber(item.reh);
      const pop = readNumber(item.pop);
      const wind = readNumber(item.wsValue) ?? readNumber(item.ws);
      const pty = String(item.pty ?? '');
      if (temp === null || !/^[0-7]$/.test(pty) || !item.weatherText) return null;
      const amount = normalizeAmount(item.pcp, 'mm');
      const snow = normalizeAmount(item.sno, 'cm');
      const rainMm = amountNumber(amount);
      const snowCm = amountNumber(snow);
      const wet = pty !== '0' || rainMm > 0 || snowCm > 0;
      const sky = ({ '맑음': '1', '구름많음': '3', '흐림': '4' })[item.weatherText.replace(/\s/g, '')] || '4';
      const windDirection = WIND_DIRS_16.indexOf(item.wdKor);
      const source = item.type === 'V' ? '초단기예보' : '단기예보';
      hours.push({
        offset: hours.length, time, dateLabel: date.slice(5), dayNum: Number(date.slice(8)),
        isTomorrow: date !== today, hourKst, isNight: hourKst >= 18 || hourKst < 6,
        temp, humidity, pop, pty, lightning: item.lgtExists === true, sky, skyLabel: item.weatherText,
        type: wet ? precipType(pty !== '0' ? pty : (snowCm > 0 ? '3' : '1')) : '없음',
        wet, rainMm, snowCm, amount, snow, wind, vec: windDirection >= 0 ? windDirection * 22.5 : null,
        windDir: windDirection >= 0 ? item.wdKor : '-', source, popSource: pop === null ? null : source,
        release: item.type === 'V' ? ultra : short
      });
    }
  }

  const ultraCount = hours.filter(h => h.source === '초단기예보').length;
  if (hours.length < 24 || !ultraCount || ultraCount > 6 || hours[ultraCount - 1].source !== '초단기예보') return null;
  const firstMs = Date.parse(hours[0].time);
  // 날씨누리는 정시 전에 첫 칸을 다음 유효 시각으로 옮길 수 있다.
  if (firstMs > currentHour + 2 * 3600000) return null;
  for (const [idx, hour] of hours.entries()) {
    if (Date.parse(hour.time) !== firstMs + idx * 3600000 || (hour.source === '초단기예보') !== (idx < ultraCount)) return null;
  }
  return {
    ...region, windowStart: hours[0].time,
    sources: { short, ultra, provider: 'weather.go.kr' },
    hours,
    summaries: {
      h6: summarizeHourlyWindow(hours.slice(0, 6)),
      h12: summarizeHourlyWindow(hours.slice(0, 12)),
      h24: summarizeHourlyWindow(hours.slice(0, 24)),
      tomorrow: summarizeHourlyWindow(hours)
    }
  };
}

async function collectWeatherNuriShortTerm12({ now = Date.now(), fetchImpl = fetch } = {}) {
  // 날씨누리 페이지의 시간별 응답을 한 번에 파싱하고, 회차가 섞인 배치는 폐기한다.
  const signal = AbortSignal.timeout(6500);
  const results = [];
  for (let index = 0; index < SHORT_TERM_12_REGIONS.length; index += 4) {
    try {
      const group = await Promise.all(SHORT_TERM_12_REGIONS.slice(index, index + 4).map(async region => {
        const url = new URL(KMA_NURI_HOURLY_URL);
        url.search = new URLSearchParams({
          code: region.dongCode, unit: 'm/s', hr1: 'Y', lat: String(region.lat), lon: String(region.lon)
        });
        const response = await fetchImpl(url, { signal, headers: { Accept: 'text/html' } });
        if (!response.ok) return null;
        return parseNuriHourlyRegion(await response.text(), region, now);
      }));
      if (group.some(row => !row)) return null;
      results.push(...group);
    } catch {
      return null;
    }
  }
  const first = results[0];
  if (results.some(r => r.windowStart !== first.windowStart || r.hours.length !== first.hours.length ||
    r.sources.short !== first.sources.short || r.sources.ultra !== first.sources.ultra ||
    r.hours.some((hour, index) => hour.source !== first.hours[index].source))) return null;
  const payload = buildShortTerm12Payload({ now, regionResults: results });
  return { ...payload, sources: { ...payload.sources, provider: 'weather.go.kr' } };
}

function alignShortTermSnapshotToNow(payload, nowMs = Date.now(), { maxAgeMs = 12 * 3600000 } = {}) {
  if (!payload || !payload.ok || !Array.isArray(payload.regions) || !payload.regions.length) {
    return null;
  }
  const updatedMs = Date.parse(payload.updatedAt || '');
  if (Number.isFinite(updatedMs) && (nowMs - updatedMs) > maxAgeMs) {
    return null;
  }

  const startK = forecastWindowStart(nowMs);
  const nuriFirstHour = Date.parse(payload.regions[0]?.windowStart || '');
  if (payload.sources?.provider === 'weather.go.kr' && Number.isFinite(nuriFirstHour)) {
    startK.setTime(Math.max(startK.getTime(), kst(nuriFirstHour).getTime()));
  }
  const startIso = isoKst(startK);
  const startMs = Date.parse(startIso);
  const todayDayNum = kst(nowMs).getUTCDate();

  const alignedRegions = payload.regions.map(r => {
    const filtered = (Array.isArray(r?.hours) ? r.hours : []).filter(h => {
      const hm = Date.parse(h?.time || '');
      return Number.isFinite(hm) && hm >= startMs;
    });
    const hours = filtered.map((h, idx) => ({
      ...h,
      offset: idx,
      isTomorrow: h.dayNum !== todayDayNum
    }));
    return {
      ...r,
      windowStart: startIso,
      hours,
      summaries: {
        h6: summarizeHourlyWindow(hours.filter(h => h.offset < 6)),
        h12: summarizeHourlyWindow(hours.filter(h => h.offset < 12)),
        h24: summarizeHourlyWindow(hours.filter(h => h.offset < 24)),
        tomorrow: summarizeHourlyWindow(hours)
      }
    };
  });

  const validRegions = alignedRegions.filter(r => r.hours.length >= 6).length;
  if (validRegions < SHORT_TERM_12_REGIONS.length) return null;

  const rebuilt = buildShortTerm12Payload({
    now: Number.isFinite(updatedMs) ? updatedMs : nowMs,
    regionResults: alignedRegions
  });
  return withForecastFreshness({
    ...payload,
    ...rebuilt,
    updatedAt: payload.updatedAt || rebuilt.updatedAt,
    sources: {
      ...rebuilt.sources,
      ...(payload.sources || {}),
      servedFromLastGood: true,
      isFallback: true,
      status: 'stale-preserved',
      revalidating: true
    }
  }, nowMs);
}

async function collectShortTerm12({ now = Date.now(), fetchShort, fetchUltra }) {
  // 15개 읍·면·동을 고유 격자(nx, ny) 기준으로 중복 제거(거창읍·남하면 공유 → 14개 고유 격자)해 KMA 호출량을 최소화
  const uniqueGrids = new Map();
  for (const r of SHORT_TERM_12_REGIONS) {
    const gk = `${r.grid.nx},${r.grid.ny}`;
    if (!uniqueGrids.has(gk)) uniqueGrids.set(gk, r.grid);
  }
  const gridEntries = [...uniqueGrids.entries()];
  const gridData = new Map();
  // Cloudflare Workers 동시 아웃바운드 6연결 한도 내 여유 확보(도로관측·특보 병행 시 타임아웃 방지): 격자 2개(=최대 4요청)씩 분할
  const chunkSize = 2;
  for (let idx = 0; idx < gridEntries.length; idx += chunkSize) {
    const batch = gridEntries.slice(idx, idx + chunkSize);
    const settled = await Promise.allSettled(
      batch.map(async ([gk, grid]) => {
        const [shortSettled, ultraSettled] = await Promise.allSettled([
          fetchShort(grid),
          fetchUltra ? fetchUltra(grid) : Promise.resolve(null)
        ]);
        const shortRes = shortSettled.status === 'fulfilled' ? shortSettled.value : null;
        const ultraRes = ultraSettled.status === 'fulfilled' ? ultraSettled.value : null;
        if (!shortRes && !ultraRes) {
          throw shortSettled.reason || new Error(`격자(${gk}) 단기예보 조회 실패`);
        }
        return { gk, shortRes, ultraRes };
      })
    );
    for (let j = 0; j < settled.length; j++) {
      const [gk] = batch[j];
      if (settled[j].status === 'fulfilled') {
        gridData.set(gk, settled[j].value);
      } else {
        gridData.set(gk, { gk, shortRes: null, ultraRes: null });
      }
    }
  }

  // 1회 병렬 조회 중 일시 누락된 격자(단기 또는 초단기 null)만 최대 1회 보완 재시도
  const retryEntries = gridEntries.filter(([gk]) => {
    const e = gridData.get(gk);
    return !e?.shortRes || (fetchUltra && !e?.ultraRes);
  });
  for (let idx = 0; idx < retryEntries.length; idx += 2) {
    const batch = retryEntries.slice(idx, idx + 2);
    await Promise.allSettled(
      batch.map(async ([gk, grid]) => {
        const cur = gridData.get(gk) || { gk, shortRes: null, ultraRes: null };
        const [sTry, uTry] = await Promise.allSettled([
          !cur.shortRes ? fetchShort(grid) : Promise.resolve(cur.shortRes),
          (fetchUltra && !cur.ultraRes) ? fetchUltra(grid) : Promise.resolve(cur.ultraRes)
        ]);
        gridData.set(gk, {
          gk,
          shortRes: sTry.status === 'fulfilled' ? sTry.value : cur.shortRes,
          ultraRes: uTry.status === 'fulfilled' ? uTry.value : cur.ultraRes
        });
      })
    );
  }

  const uniformStartK = forecastWindowStart(now);
  const results = SHORT_TERM_12_REGIONS.map((region) => {
    const gk = `${region.grid.nx},${region.grid.ny}`;
    const entry = gridData.get(gk) || { shortRes: null, ultraRes: null };
    return buildShortTermRegionForecast({ region, now, shortRes: entry.shortRes, ultraRes: entry.ultraRes, forceStartK: uniformStartK });
  });
  if (!results.some(r => r.hours.length > 0)) {
    throw new Error('관심지역 기상청 단기예보를 불러오지 못했습니다. API 키 승인 상태를 확인하세요.');
  }
  return buildShortTerm12Payload({ now, regionResults: results });
}

function parseOverviewPlacesParam(rawPlaces = '') {
  const s = String(rawPlaces || '').trim();
  if (!s) {
    return CORRIDOR_WATCHED_PLACES.map(p => ({
      name: p.name,
      lat: p.lat,
      lon: p.lon,
      key: `${Number(p.lat).toFixed(3)},${Number(p.lon).toFixed(3)}`,
      grid: latlonToGrid(p.lat, p.lon)
    }));
  }
  const out = [];
  const seen = new Set();
  for (const part of s.split(';')) {
    if (out.length >= 10) break;
    const chunks = part.split('|');
    const coordStr = chunks.length >= 2 ? chunks.slice(-1)[0] : chunks[0];
    const name = chunks.length >= 2 ? chunks.slice(0, -1).join('|').trim().slice(0, 40) : '';
    const [latRaw, lonRaw] = String(coordStr || '').split(',');
    const lat = Number(latRaw), lon = Number(lonRaw);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < 32 || lat > 39.5 || lon < 124 || lon > 132) continue;
    const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name: name || key, lat, lon, key, grid: latlonToGrid(lat, lon) });
  }
  return out;
}

function canonicalOverviewPlacesKey(places = []) {
  return [...(places || [])]
    .filter(p => p && p.key)
    .sort((a, b) => String(a.key).localeCompare(String(b.key)))
    .map(p => `${p.name || p.key}|${p.key}`)
    .join(';');
}

/**
 * 과거 N시간(기본 6시간) 도로기상관측 이력 조회용 KST 슬롯 목록을 생성한다.
 * - 과거 구간은 stepMin(기본 30분) 정각 경계에 정렬해 불변 캐시 적중률을 극대화
 * - 마지막 슬롯은 KMA 3분 발표 지연을 반영한 최신 관측 시각(now - 3분)
 */
function buildRoadTrendSlots(nowMs = Date.now(), { hours = 6, stepMin = 30 } = {}) {
  const safeHours = Math.max(1, Math.min(12, Math.round(Number(hours) || 6)));
  const allowedSteps = [15, 30, 60];
  const safeStep = allowedSteps.includes(Number(stepMin)) ? Number(stepMin) : 30;
  const stepMs = safeStep * 60000;
  const latestMs = Math.floor((nowMs - 3 * 60000) / 60000) * 60000;
  const windowStartMs = nowMs - safeHours * 3600000;
  const firstAlignedMs = Math.ceil(windowStartMs / stepMs) * stepMs;

  const slotMsList = [];
  for (let ms = firstAlignedMs; ms <= latestMs - 6 * 60000; ms += stepMs) {
    slotMsList.push(ms);
  }
  slotMsList.push(latestMs);

  return slotMsList.map((ms, idx) => {
    const d = kst(ms);
    return {
      ms,
      tm1: datePart(d) + timePart(d),
      iso: isoKst(d),
      isLatest: idx === slotMsList.length - 1,
      immutable: (nowMs - ms) >= 10 * 60000
    };
  });
}

/**
 * 슬롯별 parseRoadStations() 결과를 관측소별 초경량 시계열(~2.5KB)로 조립한다.
 */
function assembleRoadTrendPayload({ line = '14', hours = 6, stepMin = 30, slotResults = [], requestedSlots = [], nowMs = Date.now() } = {}) {
  const validSlots = [...(slotResults || [])]
    .filter(r => r && r.slot && Array.isArray(r.stations) && r.stations.some(s => Number.isFinite(s?.roadTemp) || Number.isFinite(s?.temp)))
    .sort((a, b) => a.slot.ms - b.slot.ms);

  const times = validSlots.map(r => r.slot.iso);
  const stnMeta = new Map();
  for (const r of validSlots) {
    for (const s of r.stations) {
      if (!s?.stnId) continue;
      const id = String(s.stnId);
      if (!stnMeta.has(id)) {
        stnMeta.set(id, {
          name: s.name || id,
          km: Number.isFinite(s.milepostKm) ? Number(s.milepostKm.toFixed(1)) : null
        });
      }
    }
  }

  const stations = {};
  for (const [id, meta] of stnMeta.entries()) {
    const tr = [];
    const ta = [];
    for (const r of validSlots) {
      const found = r.stations.find(s => String(s?.stnId) === id);
      tr.push(found && Number.isFinite(found.roadTemp) ? Number(found.roadTemp.toFixed(1)) : null);
      ta.push(found && Number.isFinite(found.temp) ? Number(found.temp.toFixed(1)) : null);
    }
    if (tr.some(v => v !== null) || ta.some(v => v !== null)) {
      stations[id] = { name: meta.name, km: meta.km, tr, ta };
    }
  }

  return {
    ok: true,
    line: String(line || '14'),
    hours: Math.max(1, Math.min(12, Math.round(Number(hours) || 6))),
    stepMin: Number(stepMin) || 30,
    updatedAt: new Date(nowMs).toISOString(),
    times,
    stations
  };
}

/**
 * 제설 사후분석용 단일 시점·관측소 예비살포/결빙 조건 자동 분류
 */
function classifyPresaltConditionRow({ temp = null, roadTemp = null, surfaceCode = null, dayPrecip = null } = {}) {
  const tr = Number.isFinite(roadTemp) ? roadTemp : null;
  const ta = Number.isFinite(temp) ? temp : null;
  const sc = Number.isFinite(surfaceCode) ? surfaceCode : Number(surfaceCode || 0);
  const rn = Number.isFinite(dayPrecip) ? dayPrecip : 0;

  if (sc === 4 || sc === 15) return { flag: 'ice', label: '실측결빙' };
  if (sc === 3 || sc === 6) return { flag: 'snow', label: '적설·슬러시' };
  if ((sc === 5 || sc === 13) && (tr === null || tr <= 2.0)) return { flag: 'frost', label: sc === 13 ? '임계습윤(결빙임박)' : '서리(노면≤2℃)' };
  if (tr !== null && tr <= 2.0 && (ta === null || ta <= 4.0) && (isMoistSurfaceCode(sc) || rn > 0)) {
    return { flag: 'presalt', label: '예비살포조건(저온습윤)' };
  }
  if (tr !== null && tr <= 0.0) return { flag: 'subzero', label: '노면영하(건조)' };
  if (tr !== null && tr <= 2.0) return { flag: 'cold', label: '노면저온(≤2℃)' };
  return { flag: 'normal', label: '정상' };
}

/**
 * STEP 5 (72시간 제설근무 매칭·CSV 추출용) 청크 단위 KST 슬롯 생성기
 * - Cloudflare Workers 단일 요청 50 subrequest 한도 준수를 위해 1회 최대 37슬롯으로 안전 제한
 */
function buildRoadHistoryWindowSlots({ endMs = Date.now(), hours = 12, stepMin = 30, nowMs = Date.now(), slotsParam = null } = {}) {
  const allowedSteps = [10, 15, 30, 60];
  const safeStep = allowedSteps.includes(Number(stepMin)) ? Number(stepMin) : 30;
  const maxHoursForStep = Math.min(24, Math.floor((36 * safeStep) / 60));
  const safeHours = Math.max(1, Math.min(maxHoursForStep, Math.round(Number(hours) || 12)));
  const stepMs = safeStep * 60000;

  const latestAllowedMs = Math.floor((nowMs - 2 * 60000) / 60000) * 60000;
  const clampedEndMs = Math.min(Number.isFinite(Number(endMs)) ? Number(endMs) : latestAllowedMs, latestAllowedMs);
  const alignedEndMs = Math.floor(clampedEndMs / stepMs) * stepMs;
  const startMs = alignedEndMs - safeHours * 3600000;
  const firstAlignedMs = Math.ceil(startMs / stepMs) * stepMs;

  let slotMsList;
  if (slotsParam !== null) {
    const values = slotsParam.split(',');
    if (values.length > 13 || values.some(value => !/^\d{13}$/.test(value)
      || Number(value) > latestAllowedMs || Number(value) % stepMs !== 0)) {
      return null;
    }
    slotMsList = [...new Set(values.map(Number))].sort((a, b) => a - b);
  } else {
    slotMsList = [];
    for (let ms = firstAlignedMs; ms <= alignedEndMs && slotMsList.length < 37; ms += stepMs) {
      slotMsList.push(ms);
    }
  }

  return slotMsList.map((ms, idx) => {
    const d = kst(ms);
    return {
      ms,
      tm1: datePart(d) + timePart(d),
      iso: isoKst(d),
      isLatest: idx === slotMsList.length - 1,
      immutable: (nowMs - ms) >= 10 * 60000
    };
  });
}

async function readRoadHistorySlots(slots, read) {
  // Keep slow responses from blocking a whole wave. Never start more than three
  // upstream requests at a time, and stop scheduling work on rate limits.
  const slotResults = [];
  let next = 0;
  const timedOutSlots = [];
  let throttled = false;
  async function drain() {
    while (!throttled && next < slots.length) {
      const slot = slots[next++];
      let stations;
      try {
        stations = await read(slot);
      } catch (error) {
        if (['TimeoutError', 'AbortError'].includes(error?.name)) timedOutSlots.push(slot.iso);
        continue;
      }
      if (stations?.throttled) throttled = true;
      else if (stations?.length) slotResults.push({ slot, stations });
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, slots.length) }, drain));
  return { slotResults, throttled, timedOutSlots: timedOutSlots.sort() };
}

function assembleRoadHistoryChunk({ line = '14', hours = 12, stepMin = 30, slotResults = [], requestedSlots = [], nowMs = Date.now() } = {}) {
  const validSlots = [...(slotResults || [])]
    .map(({ slot, stations }) => ({ slot, stations: stations.filter(row => row.tm === slot.tm1) }))
    .filter(({ stations }) => stations.some(row => Number.isFinite(row.roadTemp) || Number.isFinite(row.temp)))
    .sort((a, b) => a.slot.ms - b.slot.ms);

  const times = validSlots.map(r => r.slot.iso);
  const tm1s = validSlots.map(r => r.slot.tm1);
  const stnMeta = new Map();
  for (const r of validSlots) {
    for (const s of r.stations) {
      if (!s?.stnId) continue;
      const id = String(s.stnId);
      if (!stnMeta.has(id)) {
        stnMeta.set(id, {
          stnId: id,
          name: s.name || id,
          km: Number.isFinite(s.milepostKm) ? Number(s.milepostKm.toFixed(1)) : null,
          stationType: s.stationType || '',
          elevation: Number.isFinite(s.elevation) ? s.elevation : null
        });
      }
    }
  }

  // KMA can return tm=0 for a station for the entire query. Preserve its
  // identity only, never assign an observation to the requested timestamp.
  const expected = String(line) === '14' ? CORRIDOR_ANCHOR_STATIONS : [];
  for (const { stnId, name, km, stationType } of expected) {
    if (!stnMeta.has(stnId)) stnMeta.set(stnId, { stnId, name, km, stationType, elevation: null });
  }
  const stations = {};
  for (const [id, meta] of stnMeta.entries()) {
    const tr = [], ta = [], rh = [], sc = [], ss = [], rn = [], sd = [], ws = [], vis = [], presalt = [];
    let anyValid = false;
    for (const r of validSlots) {
      const f = r.stations.find(s => String(s?.stnId) === id);
      if (!f) {
        tr.push(null); ta.push(null); rh.push(null); sc.push(null); ss.push(null);
        rn.push(null); sd.push(null); ws.push(null); vis.push(null); presalt.push(null);
        continue;
      }
      const trVal = Number.isFinite(f.roadTemp) ? Number(f.roadTemp.toFixed(1)) : null;
      const taVal = Number.isFinite(f.temp) ? Number(f.temp.toFixed(1)) : null;
      if (trVal !== null || taVal !== null) anyValid = true;
      tr.push(trVal);
      ta.push(taVal);
      rh.push(Number.isFinite(f.humidity) ? Math.round(f.humidity) : null);
      sc.push(Number.isFinite(f.surfaceCode) ? f.surfaceCode : null);
      ss.push(f.surfaceState || null);
      rn.push(Number.isFinite(f.dayPrecip) ? Number(f.dayPrecip.toFixed(1)) : null);
      sd.push(Number.isFinite(f.snowDepth) ? Number(f.snowDepth.toFixed(1)) : null);
      ws.push(Number.isFinite(f.windSpeed) ? Number(f.windSpeed.toFixed(1)) : null);
      vis.push(Number.isFinite(f.visibility) ? Math.round(f.visibility) : null);
      presalt.push(trVal === null ? null : classifyPresaltConditionRow(f).label);
    }
    if (anyValid || expected.some(s => s.stnId === id)) {
      stations[id] = { ...meta, tr, ta, rh, sc, ss, rn, sd, ws, vis, presalt };
    }
  }

  const returned = new Set(tm1s);
  const missingSlots = requestedSlots.filter(slot => !returned.has(slot.tm1)).map(slot => slot.iso);
  return {
    ok: true,
    line: String(line || '14'),
    hours: Number(hours) || 12,
    stepMin: Number(stepMin) || 30,
    slotCount: times.length,
    expectedSlotCount: requestedSlots.length,
    missingSlots,
    complete: missingSlots.length === 0,
    updatedAt: new Date(nowMs).toISOString(),
    times,
    tm1s,
    stations
  };
}

const SHORT_TERM_HARD_COOLDOWN_SEC = 600; // 강제 업데이트(hard=1) 10분(600초) 쿨타임
const SHORT_TERM_HARD_META_URL = 'https://bionda-edge-cache.internal/api/short-term-12-hard-meta-r15';
const KMA_DFS_GRID_NX = 149;
const KMA_DFS_GRID_NY = 253;

/**
 * 강제 업데이트(hard=1) 10분 쿨타임 메타 판정 순수 함수
 * - Edge Cache 전용 메타 키에 저장된 마지막 성공 시각(lastHardSuccessAt) 기준으로 10분 이내 여부 계산
 */
function evaluateHardRefreshCooldown(meta, nowMs = Date.now(), cooldownSec = SHORT_TERM_HARD_COOLDOWN_SEC) {
  const safeCooldownSec = Math.max(1, Number(cooldownSec) || SHORT_TERM_HARD_COOLDOWN_SEC);
  const lastAt = meta?.lastHardSuccessAt || null;
  const lastMs = lastAt ? Date.parse(lastAt) : NaN;
  const hasPayload = Boolean(meta?.payload?.ok && Array.isArray(meta.payload.regions) && meta.payload.regions.length >= SHORT_TERM_12_REGIONS.length);
  if (!hasPayload || !Number.isFinite(lastMs)) {
    return {
      active: false,
      cooldownSec: safeCooldownSec,
      cooldownRemainingSec: 0,
      lastHardSuccessAt: Number.isFinite(lastMs) ? lastAt : null,
      source: meta?.source || null
    };
  }
  const elapsedMs = nowMs - lastMs;
  if (elapsedMs >= 0 && elapsedMs < safeCooldownSec * 1000) {
    return {
      active: true,
      cooldownSec: safeCooldownSec,
      cooldownRemainingSec: Math.max(1, Math.ceil((safeCooldownSec * 1000 - elapsedMs) / 1000)),
      lastHardSuccessAt: lastAt,
      source: meta.source || 'edge-hard-meta',
      vsrt10mBase: meta.vsrt10mBase || null
    };
  }
  return {
    active: false,
    cooldownSec: safeCooldownSec,
    cooldownRemainingSec: 0,
    lastHardSuccessAt: lastAt,
    source: meta.source || null,
    vsrt10mBase: meta.vsrt10mBase || null
  };
}

function attachHardRefreshMeta(payload, {
  active = false,
  cooldownSec = SHORT_TERM_HARD_COOLDOWN_SEC,
  cooldownRemainingSec = 0,
  lastHardSuccessAt = null,
  source = 'typ02-force',
  vsrt10mBase = null,
  failedFallback = false
} = {}) {
  if (!payload || typeof payload !== 'object') return payload;
  const hc = {
    active: Boolean(active),
    cooldownSec: Number(cooldownSec) || SHORT_TERM_HARD_COOLDOWN_SEC,
    cooldownRemainingSec: Math.max(0, Math.round(Number(cooldownRemainingSec) || 0)),
    lastHardSuccessAt: lastHardSuccessAt || null,
    source: source || null,
    ...(vsrt10mBase ? { vsrt10mBase } : {}),
    ...(failedFallback ? { failedFallback: true } : {})
  };
  return {
    ...payload,
    hardCooldown: hc,
    sources: {
      ...(payload.sources || {}),
      lastHardSuccessAt: hc.lastHardSuccessAt,
      cooldownRemainingSec: hc.cooldownRemainingSec,
      hardCooldownActive: hc.active,
      hardSource: hc.source,
      ...(vsrt10mBase ? { vsrt10mBase } : {}),
      servedFromLastGood: false,
      revalidating: false
    }
  };
}

/**
 * 기상청 API허브 10분 간격 초단기예보 격자(nph-dfs_vsrt_grd) 최신 발표시각(tmfc) 및 대상 발효시각(tmef) 계산
 * - KMA 10분 격자 파일은 발표시각 기준 약 12~15분 뒤 생성되므로 기본 15분 안전 지연 적용(미생성 시 직전 10분 슬롯 prevTmfc 보완)
 * - 발효시각(tmef)은 발표시각(tmfc) 이후 최초 정시(+1h ~ +6h) 6개 시각을 반환해 날씨누리 초단기예보(+6시간)와 완전 정합
 */
function buildVsrtTargetHours(tmfcDate, count = 6) {
  const firstValidHour = new Date(Date.UTC(
    tmfcDate.getUTCFullYear(),
    tmfcDate.getUTCMonth(),
    tmfcDate.getUTCDate(),
    tmfcDate.getUTCHours() + 1,
    0,
    0
  ));
  return Array.from({ length: count }, (_, offsetH) => {
    const d = new Date(firstValidHour.getTime() + offsetH * 3600000);
    return datePart(d) + pad(d.getUTCHours());
  });
}

function computeLatestVsrt10MinTmfc(nowMs = Date.now(), lagMinutes = 15) {
  const lagged = kst(nowMs - lagMinutes * 60000);
  const flooredMin = Math.floor(lagged.getUTCMinutes() / 10) * 10;
  const tmfcDate = new Date(Date.UTC(
    lagged.getUTCFullYear(),
    lagged.getUTCMonth(),
    lagged.getUTCDate(),
    lagged.getUTCHours(),
    flooredMin,
    0
  ));
  const prevDate = new Date(tmfcDate.getTime() - 10 * 60000);
  const tmfc = datePart(tmfcDate) + pad(tmfcDate.getUTCHours()) + pad(tmfcDate.getUTCMinutes());
  const prevTmfc = datePart(prevDate) + pad(prevDate.getUTCHours()) + pad(prevDate.getUTCMinutes());
  const tmfcIso = isoKst(tmfcDate);
  const prevTmfcIso = isoKst(prevDate);
  const targetHours = buildVsrtTargetHours(tmfcDate, 6);
  const prevTargetHours = buildVsrtTargetHours(prevDate, 6);
  return { tmfc, tmfcIso, prevTmfc, prevTmfcIso, targetHours, prevTargetHours };
}

/**
 * 기상청 149x253(nx x ny) 평탄화 CSV 격자 텍스트에서 요청 지점(nx, ny) 값만 O(N) 단일 패스로 추출
 * - 전체 37,697개 배열 할당 없이 최대 인덱스까지만 스캔해 Cloudflare Workers 메모리·CPU 사용 최소화
 */
function parseVsrtGridValuesAtPoints(text, points = []) {
  if (!text || typeof text !== 'string' || !Array.isArray(points) || !points.length) return null;
  if (/<\s*(?:!doctype|html|xml)\b|NO\s*DATA|ERROR/i.test(text.slice(0, 400))) return null;

  const targetByIdx = new Map();
  let maxIdx = -1;
  for (const pt of points) {
    const nx = Number(pt?.nx);
    const ny = Number(pt?.ny);
    if (!Number.isInteger(nx) || !Number.isInteger(ny) || nx < 1 || nx > KMA_DFS_GRID_NX || ny < 1 || ny > KMA_DFS_GRID_NY) {
      continue;
    }
    const idx = (ny - 1) * KMA_DFS_GRID_NX + (nx - 1);
    const gk = `${nx},${ny}`;
    if (!targetByIdx.has(idx)) targetByIdx.set(idx, []);
    targetByIdx.get(idx).push(gk);
    if (idx > maxIdx) maxIdx = idx;
  }
  if (maxIdx < 0) return null;

  const values = new Map();
  let cellIdx = 0;
  let tokenStart = -1;
  let inComment = false;
  let lineStart = true;

  const flushToken = (endPos) => {
    if (tokenStart < 0) return;
    if (targetByIdx.has(cellIdx)) {
      const raw = text.slice(tokenStart, endPos).trim();
      const num = Number(raw);
      if (Number.isFinite(num) && num > -90 && num < 990) {
        for (const gk of targetByIdx.get(cellIdx)) {
          values.set(gk, num);
        }
      }
    }
    cellIdx++;
    tokenStart = -1;
  };

  const len = text.length;
  for (let i = 0; i < len; i++) {
    const ch = text.charCodeAt(i);
    if (inComment) {
      if (ch === 10 || ch === 13) {
        inComment = false;
        lineStart = true;
      }
      continue;
    }
    if (lineStart && ch === 35 /* '#' */) {
      inComment = true;
      lineStart = false;
      continue;
    }
    const isSep = ch === 44 /* ',' */ || ch === 32 || ch === 9 || ch === 10 || ch === 13;
    if (isSep) {
      if (tokenStart >= 0) {
        flushToken(i);
        if (cellIdx > maxIdx) break;
      }
      if (ch === 10 || ch === 13) lineStart = true;
      else if (ch !== 32 && ch !== 9) lineStart = false;
    } else {
      if (tokenStart < 0) tokenStart = i;
      lineStart = false;
    }
  }
  if (tokenStart >= 0 && cellIdx <= maxIdx) {
    flushToken(len);
  }

  return cellIdx > maxIdx && values.size > 0 ? values : null;
}

/**
 * 10분 간격 초단기 격자(nph-dfs_vsrt_grd) 핵심 변수(T1H, RN1, PTY, SKY, POP)를 기존 15개소 예보 스냅샷에 안전 보강
 * - typ02(:30 발표)에 남아 있던 취소 강수(예: PTY=6/7 + 1mm 미만)가 10분 초단기(:40/:50/:00...)에서 PTY=0으로 해제된 경우
 *   rainMm·amount·snowCm·wet·skyLabel·pop까지 일괄 정합화하여 날씨누리(short-term.do)와 오차를 제거
 */
function applyVsrt10MinOverlay(payload, overlayByTmef, { tmfcIso = null, nowMs = Date.now() } = {}) {
  if (!payload?.ok || !Array.isArray(payload.regions) || !overlayByTmef || !overlayByTmef.size) {
    return null;
  }
  let appliedCells = 0;
  const updatedRegions = payload.regions.map(region => {
    const gk = `${region?.grid?.nx},${region?.grid?.ny}`;
    const updatedHours = (region.hours || []).map(h => {
      const hmKey = String(h.time || '').replace(/\D/g, '').slice(0, 10);
      const ov = overlayByTmef.get(hmKey);
      if (!ov) return h;

      const t1h = ov.T1H?.get(gk);
      const rn1 = ov.RN1?.get(gk);
      const ptyRaw = ov.PTY?.get(gk);
      const skyRaw = ov.SKY?.get(gk);
      const popRaw = ov.POP?.get(gk);
      if (
        t1h === undefined &&
        rn1 === undefined &&
        ptyRaw === undefined &&
        skyRaw === undefined &&
        popRaw === undefined
      ) {
        return h;
      }

      const prevPty = String(h.pty ?? '0');
      const next = { ...h };
      let cellUpdated = false;

      const baseSource = h.temperatureSource || (h.source !== 'vsrt-10m' ? h.source : null);
      next.temperatureSource = baseSource;
      next.temperatureBase = h.temperatureBase || h.release ||
        (baseSource === '초단기예보' ? region.sources?.ultra : baseSource === '단기예보' ? region.sources?.short : null);
      if (t1h !== undefined && t1h >= -45 && t1h <= 50) {
        next.temp = Math.round(t1h * 10) / 10;
        next.temperatureSource = 'vsrt-10m';
        next.temperatureBase = tmfcIso;
        cellUpdated = true;
      }
      if (skyRaw !== undefined && skyRaw >= 1 && skyRaw <= 4) {
        next.sky = String(Math.round(skyRaw));
        cellUpdated = true;
      }
      if (ptyRaw !== undefined && ptyRaw >= 0 && ptyRaw <= 7) {
        next.pty = String(Math.round(ptyRaw));
        next.type = precipType(next.pty);
        cellUpdated = true;
      }
      if (rn1 !== undefined && rn1 >= 0 && rn1 <= 300) {
        const roundedRn = Math.round(rn1 * 10) / 10;
        if (roundedRn === 0 && ['5', '6', '7'].includes(String(next.pty))) {
          next.rainMm = 0;
          next.amount = '1mm 미만';
        } else {
          next.rainMm = roundedRn;
          next.amount = roundedRn > 0 ? `${roundedRn}mm` : '강수없음';
        }
        cellUpdated = true;
      } else if (ptyRaw !== undefined && String(next.pty) === '0') {
        // 10분 초단기 PTY=0(무강수) 확정 시, 구 typ02(:30)에 남아 있던 1mm 미만/강수량·적설 잔재를 완전히 정리
        next.rainMm = 0;
        next.amount = '강수없음';
        next.snowCm = 0;
        next.snow = '적설없음';
      } else if (ptyRaw !== undefined && prevPty === '0' && String(next.pty) !== '0' && (!next.amount || /없음/.test(String(next.amount)))) {
        next.amount = ['5', '6', '7'].includes(String(next.pty)) ? '1mm 미만' : next.amount;
      }

      if (popRaw !== undefined && popRaw >= 0 && popRaw <= 100) {
        next.pop = Math.round(popRaw);
        next.popSource = 'vsrt-10m';
        cellUpdated = true;
      } else if (ptyRaw !== undefined && prevPty !== '0' && String(next.pty) === '0' && Number(next.pop) > 30) {
        // POP 미수신 폴백: PTY가 취소된 경우 하늘상태 기준 기본 강수확률(맑음 0 / 구름많음 20 / 흐림 30)로 보수 정합
        const skyStr = String(next.sky ?? '3');
        next.pop = skyStr === '1' ? 0 : (skyStr === '4' ? 30 : 20);
      }

      if (!cellUpdated) return h;
      appliedCells++;

      next.wet = (Number(next.pty || 0) > 0) || (Number(next.rainMm || 0) > 0) || (Number(next.snowCm || 0) > 0);
      next.skyLabel = next.lightning
        ? (next.wet ? `${precipType(next.pty)}·번개` : '뇌우·번개')
        : skyText(next.sky, next.pty);
      next.source = 'vsrt-10m';
      return next;
    });

    return {
      ...region,
      sources: {
        ...(region.sources || {}),
        ...(tmfcIso ? { vsrt10m: tmfcIso } : {})
      },
      hours: updatedHours,
      summaries: {
        h6: summarizeHourlyWindow(updatedHours.filter(h => h.offset < 6)),
        h12: summarizeHourlyWindow(updatedHours.filter(h => h.offset < 12)),
        h24: summarizeHourlyWindow(updatedHours.filter(h => h.offset < 24)),
        tomorrow: summarizeHourlyWindow(updatedHours)
      }
    };
  });

  if (appliedCells === 0) return null;
  const rebuilt = buildShortTerm12Payload({ now: nowMs, regionResults: updatedRegions });
  return {
    ...payload,
    ...rebuilt,
    sources: {
      ...payload.sources,
      ...rebuilt.sources,
      ...(tmfcIso ? { vsrt10mBase: tmfcIso } : {})
    }
  };
}

/**
 * typ02(:30 1시간 단위) 기반 15개소 단기·초단기예보를 기상청 10분 초단기 격자(nph-dfs_vsrt_grd)와
 * 순차(1연결)·저비용으로 정합화하는 공통 오케스트레이터 (Worker/Node 공용)
 * - 1단계: 초단기 +1h~+6h 전체 PTY 순차 조회(최대 6회) → 날씨누리 대비 강수 유무·취소·신규발생을 전 지역 즉시 동기화
 * - 2단계: 신규 강수 시간대만 RN1 조회, PTY 변동(또는 기존 강수 취소) 시간대만 POP·SKY 조회
 * - 3단계: 예산 내 근접 +1h(+2h) T1H 보강 (hard=1 강제갱신 시 +1h RN1 포함)
 */
async function reconcileShortTerm12WithVsrt10Min({
  payload,
  nowMs = Date.now(),
  fetchVsrtVar,
  forceOverlay = false,
  maxCalls = 14,
  timeBudgetMs = 4500
} = {}) {
  if (!payload?.ok || !Array.isArray(payload.regions) || !payload.regions.length || typeof fetchVsrtVar !== 'function') {
    return null;
  }
  const presentHourKeys = new Set();
  const regionHoursByTmef = new Map();
  for (const r of payload.regions) {
    const gk = `${r?.grid?.nx},${r?.grid?.ny}`;
    for (const h of r.hours || []) {
      const hmKey = String(h?.time || '').replace(/\D/g, '').slice(0, 10);
      if (!hmKey) continue;
      presentHourKeys.add(hmKey);
      if (!regionHoursByTmef.has(hmKey)) regionHoursByTmef.set(hmKey, new Map());
      regionHoursByTmef.get(hmKey).set(gk, h);
    }
  }

  const ultraMs = Date.parse(payload.sources?.ultraBase || '');
  const { tmfc, tmfcIso, prevTmfc, prevTmfcIso, targetHours, prevTargetHours } = computeLatestVsrt10MinTmfc(nowMs);
  const tmfcMs = Date.parse(tmfcIso);
  const prevTmfcMs = Date.parse(prevTmfcIso);

  if (!forceOverlay && Number.isFinite(ultraMs) && Number.isFinite(tmfcMs) && tmfcMs <= ultraMs) {
    return null;
  }

  const startedAt = Date.now();
  let callsUsed = 0;
  const canCall = () => callsUsed < maxCalls && (Date.now() - startedAt) < timeBudgetMs;

  let activeTmfc = tmfc;
  let activeTmfcIso = tmfcIso;
  let activeHours = targetHours.filter(h => presentHourKeys.has(h));
  if (!activeHours.length) activeHours = targetHours.slice(0, 2);

  const safeFetch = async (useTmfc, tmef, varName) => {
    if (!canCall()) return { map: null, fileMissing: false, skipped: true };
    callsUsed++;
    try {
      const res = await fetchVsrtVar(useTmfc, tmef, varName);
      return res || { map: null, fileMissing: false };
    } catch {
      return { map: null, fileMissing: false };
    }
  };

  // 1) 최신 10분 슬롯 프로브 (+1h PTY) — 미생성(dfs_file_read error) 시 직전 10분 슬롯(prevTmfc)으로 1회 안전 폴백
  let probe = await safeFetch(activeTmfc, activeHours[0], 'PTY');
  if (probe.fileMissing && prevTmfc) {
    if (!forceOverlay && Number.isFinite(ultraMs) && Number.isFinite(prevTmfcMs) && prevTmfcMs <= ultraMs) {
      return null;
    }
    activeTmfc = prevTmfc;
    activeTmfcIso = prevTmfcIso;
    activeHours = prevTargetHours.filter(h => presentHourKeys.has(h));
    if (!activeHours.length) activeHours = prevTargetHours.slice(0, 2);
    probe = await safeFetch(activeTmfc, activeHours[0], 'PTY');
  }
  if (!probe.map) return null;

  const overlayByTmef = new Map();
  const ensureSlot = (tmef) => {
    if (!overlayByTmef.has(tmef)) overlayByTmef.set(tmef, {});
    return overlayByTmef.get(tmef);
  };
  ensureSlot(activeHours[0]).PTY = probe.map;

  // 2) 나머지 +2h~+6h PTY 순차 조회
  for (let i = 1; i < activeHours.length; i++) {
    if (!canCall()) break;
    const res = await safeFetch(activeTmfc, activeHours[i], 'PTY');
    if (res.map) ensureSlot(activeHours[i]).PTY = res.map;
  }

  // 3) 시간대별 변동 분석: 신규 강수(RN1 필요) & PTY 변동/취소(POP·SKY 필요) 식별
  const needRn1 = [];
  const needPopSky = [];
  for (const tmef of activeHours) {
    const ptyMap = overlayByTmef.get(tmef)?.PTY;
    if (!ptyMap) continue;
    const oldByGrid = regionHoursByTmef.get(tmef) || new Map();
    let hasNewWet = false;
    let hadOldWet = false;
    let ptyChanged = false;
    for (const [gk, newVal] of ptyMap.entries()) {
      const newPty = Math.round(newVal);
      if (newPty > 0) hasNewWet = true;
      const oldH = oldByGrid.get(gk);
      if (oldH) {
        const oldPty = Number(oldH.pty || 0);
        if (oldH.wet || oldPty > 0) hadOldWet = true;
        if (oldPty !== newPty) ptyChanged = true;
      }
    }
    if (hasNewWet) needRn1.push(tmef);
    if (ptyChanged || (hadOldWet && !hasNewWet)) needPopSky.push(tmef);
  }
  if (forceOverlay && activeHours[0] && !needRn1.includes(activeHours[0])) {
    needRn1.unshift(activeHours[0]);
  }

  // 4) 강수량(RN1) 및 변동 시간대 강수확률(POP)·하늘상태(SKY) 정밀 보강
  for (const tmef of needRn1) {
    if (!canCall()) break;
    const res = await safeFetch(activeTmfc, tmef, 'RN1');
    if (res.map) ensureSlot(tmef).RN1 = res.map;
  }
  for (const tmef of needPopSky) {
    if (!canCall()) break;
    const popRes = await safeFetch(activeTmfc, tmef, 'POP');
    if (popRes.map) ensureSlot(tmef).POP = popRes.map;
    if (!canCall()) break;
    const skyRes = await safeFetch(activeTmfc, tmef, 'SKY');
    if (skyRes.map) ensureSlot(tmef).SKY = skyRes.map;
  }

  // 5) 근접 +1h(+2h) 기온(T1H) 보강
  for (const tmef of activeHours.slice(0, 2)) {
    if (!canCall()) break;
    const t1hRes = await safeFetch(activeTmfc, tmef, 'T1H');
    if (t1hRes.map) ensureSlot(tmef).T1H = t1hRes.map;
  }

  const overlaid = applyVsrt10MinOverlay(payload, overlayByTmef, { tmfcIso: activeTmfcIso, nowMs });
  if (!overlaid) return null;
  return { payload: overlaid, tmfcIso: activeTmfcIso, callsUsed };
}

module.exports = {
  getForecastFreshness,
  withForecastFreshness,
  isOlderForecastEdition,
  canPromoteForecastSnapshot,
  DATA_GO_KR_BASE,
  APIHUB_FCST_BASE,
  SHORT_TERM_HARD_COOLDOWN_SEC,
  SHORT_TERM_HARD_META_URL,
  getServiceKey,
  getRadarKey,
  getRoadKey,
  getRoadLineCode,
  pad,
  kst,
  datePart,
  timePart,
  isoKst,
  deEncodedKey,
  errMessage,
  baseUltra,
  baseShort,
  baseObservation,
  latlonToGrid,
  grouped,
  precipType,
  skyText,
  kmaToWmoCode,
  amountNumber,
  classify,
  analyze,
  buildForecastResult,
  forecastWindowStart,
  parseKmaForecastJson,
  ROUTE12_MILEPOST_BY_STN,
  SURFACE_STATES,
  isIceSurfaceCode,
  isSnowSurfaceCode,
  isMoistSurfaceCode,
  surfaceSeverityRank,
  parseRoadStations,
  distanceKm,
  matchRoadStation,
  parseNcstValues,
  mergeObservationResult,
  WARNING_TYPE_PRIORITY,
  WARNING_LEVEL_PRIORITY,
  normalizeLevel,
  formatKstStamp,
  parseWrnNow,
  parseWrnNowSnapshot,
  readWrnNowSnapshot,
  parseWarningNotices,
  sortWarnings,
  inPolygon,
  extractCapLinksFromRss,
  populateCapPolygons,
  warningMatchesPlace,
  detectRadarImageType,
  ROAD_ICE_LABELS,
  ROAD_FOG_LABELS,
  normalizeRiskGrade,
  formatRoadIceLabel,
  formatRoadFogLabel,
  parseZipEntryTimestamp,
  CORRIDOR_ANCHOR_STATIONS,
  CORRIDOR_WATCHED_PLACES,
  utcFiveMinSlot,
  extractZipTextEntries,
  parseRoadRiskCsv,
  summarizeSegmentWindow,
  matchStationRiskForCoord,
  buildRoadRiskPayload,
  WIND_DIRS_16,
  windDirKo,
  SHORT_TERM_12_REGIONS,
  fetchAwsRegions,
  summarizeAwsHealth,
  KMA_SHORT_TERM_BASE_URL,
  buildKmaShortTermUrl,
  summarizeHourlyWindow,
  buildShortTermRegionForecast,
  buildShortTerm12Payload,
  alignShortTermSnapshotToNow,
  collectShortTerm12,
  collectWeatherNuriShortTerm12,
  evaluateHardRefreshCooldown,
  attachHardRefreshMeta,
  computeLatestVsrt10MinTmfc,
  parseVsrtGridValuesAtPoints,
  applyVsrt10MinOverlay,
  reconcileShortTerm12WithVsrt10Min,
  parseOverviewPlacesParam,
  canonicalOverviewPlacesKey,
  buildRoadTrendSlots,
  assembleRoadTrendPayload,
  classifyPresaltConditionRow,
  buildRoadHistoryWindowSlots,
  readRoadHistorySlots,
  assembleRoadHistoryChunk
};
