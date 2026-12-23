// Auto-generated standalone single-file Cloudflare Worker bundle
// Build: npm run build:worker

// Shared by the browser, Node server, and Cloudflare Worker.
(function () {
  const minute = 60000;
  const kstOffset = 9 * 60 * minute;
  const shortHours = [2, 5, 8, 11, 14, 17, 20, 23];

  function getForecastFreshness(payload, now = Date.now()) {
    const sources = payload?.sources || {};
    const shortClock = new Date(now + kstOffset - 11 * minute);
    const shortHour = shortHours.filter(hour => hour <= shortClock.getUTCHours()).at(-1) ?? -1;
    const expectedShort = shortClock.setUTCHours(shortHour, 0, 0, 0) - kstOffset;
    // Weather Nuri uses its own minute-stamped editions and can legitimately differ from APIHub.
    const expectedUltra = sources.provider === 'weather.go.kr' ? now - 75 * minute
      : Math.floor((now - 35 * minute) / (60 * minute)) * 60 * minute + 30 * minute;
    const expectedVsrt = Math.floor((now - 15 * minute) / (10 * minute)) * 10 * minute;
    const compare = (stamp, expected, optional = false) => {
      const actual = Date.parse(stamp || '');
      const valid = Number.isFinite(actual) && actual <= now;
      return {
        actual: valid ? new Date(actual).toISOString() : null,
        expected: new Date(expected).toISOString(),
        state: !valid ? (optional && !stamp ? 'unavailable' : 'missing') : actual < expected ? 'behind' : 'current'
      };
    };
    const products = {
      short: compare(sources.shortBase, expectedShort),
      ultra: compare(sources.ultraBase, expectedUltra),
      vsrt10m: compare(sources.vsrt10mBase, expectedVsrt, true)
    };
    const stale = [products.short, products.ultra].some(({ state }) => state !== 'current') ||
      !['current', 'unavailable'].includes(products.vsrt10m.state);
    const partial = Array.isArray(payload?.regions) && payload.regions.filter(region => region?.hours?.length).length < 15;
    const status = sources.mixedGeneration ? 'mixed' : stale ? 'stale' : partial ? 'partial' : sources.isFallback ? 'fallback' : 'fresh';
    const generated = Date.parse(payload?.updatedAt || '');
    const servedFromLastGood = Boolean(sources.servedFromLastGood || sources.status === 'stale-preserved');
    return { status, stale, partial, servedFromLastGood, products,
      ageMinutes: Number.isFinite(generated) && generated <= now ? Math.floor((now - generated) / minute) : null };
  }

  function withForecastFreshness(payload, now = Date.now()) {
    if (!payload?.ok || !payload.sources || !Array.isArray(payload.regions)) return payload;
    const freshness = getForecastFreshness(payload, now);
    const status = freshness.servedFromLastGood ? 'stale-preserved' : freshness.status;
    return { ...payload, sources: { ...payload.sources, status, freshness } };
  }

  function isOlderForecastEdition(next, previous) {
    const editions = sources => {
      const short = Date.parse(sources?.shortBase || '');
      const ultra = [sources?.ultraBase, sources?.vsrt10mBase]
        .map(stamp => Date.parse(stamp || '')).filter(Number.isFinite);
      return { short, ultra: Math.max(...ultra) };
    };
    const before = editions(previous?.sources);
    const after = editions(next?.sources);
    return (Number.isFinite(before.short) && (!Number.isFinite(after.short) || after.short < before.short)) ||
      (Number.isFinite(before.ultra) && after.ultra < before.ultra);
  }

  function canPromoteForecastSnapshot(next, previous) {
    return Boolean(next?.ok && Number.isFinite(Date.parse(next.sources?.shortBase)) &&
      Number.isFinite(Date.parse(next.sources?.ultraBase)) &&
      !next.sources.mixedGeneration && !next.sources.isFallback && !next.sources.servedFromLastGood &&
      (next.regions || []).filter(region => region.hours?.length).length >= 15 &&
      !isOlderForecastEdition(next, previous));
  }

  const api = { getForecastFreshness, withForecastFreshness, isOlderForecastEdition, canPromoteForecastSnapshot };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.biondaForecastFreshness = api;
})();

const { getForecastFreshness, withForecastFreshness, isOlderForecastEdition, canPromoteForecastSnapshot } = globalThis.biondaForecastFreshness;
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


const CARTO_TILE_PATH = '/api/rwis-map-tile/';
const cartoKeyRequiredHash = '69be4aecf9f814ba45d585801a5aa41e79b16fc88eafec5b1954a9f06a69e6be';
const cartoCacheControl = 'public, max-age=86400';

function getCartoKey(env = {}) {
  return String(env.CARTO_API_KEY || env.carto_api_key || '').trim();
}

const cartoError = (status, error, upstreamStatus) => Response.json({ error, upstreamStatus }, {
  status, headers: { 'Cache-Control': 'no-store' },
});

async function serveCartoTile(request, env, ctx) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
  }
  const url = new URL(request.url);
  const match = /^(?:(color)\/)?(0|[1-9]\d?)\/(0|[1-9]\d{0,5})\/(0|[1-9]\d{0,5})$/.exec(url.pathname.slice(CARTO_TILE_PATH.length));
  if (!url.pathname.startsWith(CARTO_TILE_PATH) || !match) return cartoError(404, 'TILE_NOT_FOUND');
  const [z, x, y] = match.slice(2).map(Number);
  if (z > 19 || x >= 2 ** z || y >= 2 ** z) return cartoError(404, 'TILE_NOT_FOUND');
  const key = getCartoKey(env);
  if (!key) return cartoError(503, 'CARTO_KEY_MISSING');

  const cache = globalThis.caches?.default;
  const cacheKey = new Request(url.origin + url.pathname);
  const cached = await cache?.match(cacheKey).catch(() => null);
  if (cached) return request.method === 'HEAD' ? new Response(null, { headers: cached.headers }) : cached;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const style = match[1] === 'color' ? 'rastertiles/voyager' : 'light_all';
    const tileUrl = new URL(`https://basemaps.cartocdn.com/${style}/${z}/${x}/${y}.png`);
    tileUrl.searchParams.set('key', key);
    const upstream = await fetch(tileUrl.toString(), {
      headers: { Accept: 'image/png', Referer: url.origin + '/' },
      signal: controller.signal,
      redirect: 'manual',
    });
    if (!upstream.ok || !/^image\/png(?:$|;)/i.test(upstream.headers.get('Content-Type') || '')) {
      await upstream.body?.cancel().catch(() => {});
      return cartoError(502, 'CARTO_TILE_UNAVAILABLE', upstream.status);
    }

    const body = await upstream.arrayBuffer();
    // CARTO returns the same 200 image at every coordinate when a key is missing or rejected.
    if (body.byteLength === 2049) {
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', body));
      const hash = [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
      if (hash === cartoKeyRequiredHash) return cartoError(502, 'CARTO_KEY_REJECTED');
    }
    const result = new Response(body, { headers: {
      'Content-Type': 'image/png',
      'Cache-Control': cartoCacheControl,
      'X-Content-Type-Options': 'nosniff',
    } });
    if (cache) {
      const write = cache.put(cacheKey, result.clone()).catch(() => {});
      if (ctx?.waitUntil) ctx.waitUntil(write);
      else await write;
    }
    return request.method === 'HEAD' ? new Response(null, { headers: result.headers }) : result;
  } catch {
    return cartoError(502, controller.signal.aborted ? 'CARTO_TILE_TIMEOUT' : 'CARTO_TILE_FETCH_FAILED');
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 광주대구선(남원~대구) 고속도로 CCTV 목록 조회 및 19개 지점 매칭 모듈
 * - 국토교통부 국가교통정보센터(ITS) Open API (https://openapi.its.go.kr:9443/cctvInfo)
 * - 선택 환경변수 CCTV_SOURCE_URL 지정 시 해당 URL에서 동일 형식의 JSON을 받아옵니다.
 */

const CCTV_CACHE_TTL_SECONDS = 900; // 15분
const CCTV_STALE_MAX_SECONDS = 1800; // ITS 스트림 토큰 유효기간 고려 최대 30분 stale 허용
const CCTV_UPSTREAM_TIMEOUT_MS = 18000; // 해외 PoP/냉시동 TLS 핸드셰이크(11~17초) 수용
const CCTV_ITS_ENDPOINT = 'https://openapi.its.go.kr:9443/cctvInfo';

// 남원 127.39°E ~ 대구 논공 128.45°E, 35.38°N ~ 35.80°N 전체 커버
const CCTV_BOUNDS = {
  minX: 127.25,
  maxX: 128.65,
  minY: 35.3,
  maxY: 35.9
};

/**
 * 19개 지점(관심지역 8 + 도로관측소 11) → 최인접/보조 CCTV 이름 매핑
 */
const CCTV_SITES = [
  // ── 관심지역 (8) ─────────────────────────────────────────────
  {
    id: 'dalseong-nambu',
    group: 'interest',
    name: '대구 달성군남부',
    sub: '현풍읍',
    nearest: { label: '논공교2', km: 8.09, note: '종점부' },
    aux: [{ label: '논공교3' }, { label: '논공휴게소' }]
  },
  {
    id: 'hamyang-jungbu',
    group: 'interest',
    name: '함양중부',
    sub: '지곡면',
    nearest: { label: '우명교', km: 2.68 },
    aux: [{ label: '원평교' }, { label: '죽산천교1' }]
  },
  {
    id: 'geochang-nambu',
    group: 'interest',
    name: '거창군남부',
    sub: '남상면',
    nearest: { label: '무촌2교', km: 0.56 },
    aux: [{ label: '송변교' }, { label: '오계교' }]
  },
  {
    id: 'hapcheon-seobuk',
    group: 'interest',
    name: '합천군서북부',
    sub: '야로면',
    nearest: { label: '야로대교1', km: 1.46 },
    aux: [{ label: '야로대교2' }, { label: '해인사' }]
  },
  {
    id: 'goryeong',
    group: 'interest',
    name: '고령군',
    sub: '대가야읍',
    nearest: { label: '안림천교', km: 2.29 },
    aux: [{ label: '회천대교' }, { label: '양전교' }]
  },
  {
    id: 'namwon',
    group: 'interest',
    name: '남원',
    sub: '남원시청',
    nearest: { label: '남원', km: 1.59 },
    aux: [{ label: '산곡' }, { label: '남원휴게소' }]
  },
  {
    id: 'hamyang-eup',
    group: 'interest',
    name: '함양',
    sub: '함양읍',
    nearest: { label: '교산', km: 1.8 },
    aux: [{ label: '두산' }, { label: '함양' }]
  },
  {
    id: 'geochang-eup',
    group: 'interest',
    name: '거창',
    sub: '거창읍',
    nearest: { label: '정장교', km: 2.29 },
    aux: [{ label: '거창' }, { label: '무촌2교' }]
  },

  // ── 도로관측소 (11) ──────────────────────────────────────────
  {
    id: '14205',
    group: 'observatory',
    code: '14205',
    name: '남원주차장(도)',
    sub: '50.8k',
    nearest: { label: '남원휴게소', km: 0.13 },
    aux: [{ label: '생태터널' }, { label: '남원' }]
  },
  {
    id: '14407',
    group: 'observatory',
    code: '14407',
    name: '번암교(도)',
    sub: '72.9k',
    tag: '목표·결빙',
    nearest: { label: '번암교', km: 0.04 },
    aux: [{ label: '번암1터널' }, { label: '지리산휴게소' }]
  },
  {
    id: '14102',
    group: 'observatory',
    code: '14102',
    name: '지리산휴(도)',
    sub: '75.4k',
    tag: '거점',
    nearest: { label: '지리산휴게소', km: 0.5 },
    aux: [{ label: '당동' }, { label: '번암교' }]
  },
  {
    id: '14408',
    group: 'observatory',
    code: '14408',
    name: '옥계1교(도)',
    sub: '86.2k',
    tag: '목표·결빙',
    nearest: { label: '옥계1교', km: 0.04 },
    aux: [{ label: '백전교' }]
  },
  {
    id: '14206',
    group: 'observatory',
    code: '14206',
    name: '함양(도)',
    sub: '95.0k',
    nearest: { label: '함양', km: 0.08 },
    aux: [{ label: '두산' }, { label: '교산' }]
  },
  {
    id: '14409',
    group: 'observatory',
    code: '14409',
    name: '죽산천교(도)',
    sub: '102.9k',
    tag: '목표·결빙',
    nearest: { label: '죽산천교1', km: 0.13 },
    aux: [{ label: '죽산교' }]
  },
  {
    id: '14207',
    group: 'observatory',
    code: '14207',
    name: '남상졸음(도)',
    sub: '115.3k',
    nearest: { label: '오계교', km: 0.75 },
    aux: [{ label: '무촌2교' }]
  },
  {
    id: '14208',
    group: 'observatory',
    code: '14208',
    name: '거창휴(도)',
    sub: '134.1k',
    nearest: { label: '거창휴게소', km: 0.19 },
    aux: [{ label: '가조터널', note: '외부대구' }]
  },
  {
    id: '14209',
    group: 'observatory',
    code: '14209',
    name: '양전교(도)',
    sub: '158.2k',
    nearest: { label: '양전교', km: 0.32 },
    aux: [{ label: '양전리2' }, { label: '안림천교' }]
  },
  {
    id: '14103',
    group: 'observatory',
    code: '14103',
    name: '논공휴(도)',
    sub: '169.2k',
    tag: '거점',
    nearest: { label: '논공휴게소', km: 0.16 },
    aux: [{ label: '논공휴게소2' }]
  },
  {
    id: '14410',
    group: 'observatory',
    code: '14410',
    name: '논공교(도)',
    sub: '171.3k',
    tag: '목표·결빙',
    nearest: { label: '논공교2', km: 0.3 },
    aux: [{ label: '논공교3' }, { label: '논공휴게소' }]
  }
];

function cctvUpstreamError(code, message, detail = {}) {
  const err = new Error(message);
  err.code = code;
  err.detail = detail;
  return err;
}

function cctvFirstString(obj, keys) {
  for (const key of keys) {
    const value = obj[key];
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return String(value).trim();
    }
  }
  return '';
}

function cctvToNumber(value) {
  if (value === '' || value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** CCTV 이름 비교용 정규화: 괄호 주석·공백 제거, 소문자 */
function normalizeCctvName(value) {
  return String(value || '')
    .replace(/\([^)]*\)/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

/**
 * ITS 응답의 다양한 item 배열 위치를 재귀적으로 탐색합니다.
 */
function findCctvArray(node, depth = 0) {
  const looksLikeCctv = (item) =>
    item &&
    typeof item === 'object' &&
    (cctvFirstString(item, ['cctvurl', 'cctvUrl']) || (item.url && (item.name || item.cctvname)));

  if (Array.isArray(node)) {
    if (node.some(looksLikeCctv)) return node;
    return null;
  }
  if (!node || typeof node !== 'object' || depth > 6) return null;

  for (const key of ['item', 'items', 'data', 'list', 'body', 'response']) {
    if (key in node) {
      const found = findCctvArray(node[key], depth + 1);
      if (found) return found;
    }
  }
  for (const value of Object.values(node)) {
    const found = findCctvArray(value, depth + 1);
    if (found) return found;
  }
  return null;
}

function readItsResultHeader(json) {
  const header = json && json.response && json.response.header;
  if (!header) return null;
  return {
    code: cctvFirstString(header, ['resultCode', 'resultcode', 'code']),
    message: cctvFirstString(header, ['resultMsg', 'resultmsg', 'message'])
  };
}

function upgradeKnownHttpsStreamUrl(url) {
  return String(url || '').replace(/^http:\/\/(cctvsec\.ktict\.co\.kr\/)/i, 'https://$1');
}

function normalizeCctvItem(item) {
  const rawUrl = cctvFirstString(item, ['cctvurl', 'cctvUrl', 'url']);
  if (!rawUrl) return null;
  const url = upgradeKnownHttpsStreamUrl(rawUrl);
  const name = cctvFirstString(item, ['cctvname', 'cctvName', 'name']);
  const format = cctvFirstString(item, ['cctvformat', 'cctvFormat', 'format']);
  const x = cctvToNumber(cctvFirstString(item, ['coordx', 'coordX', 'x']));
  const y = cctvToNumber(cctvFirstString(item, ['coordy', 'coordY', 'y']));
  const label = name || '(이름 없음)';
  return {
    id: cctvFirstString(item, ['cctvid', 'cctvId', 'id']) || [label, y, x].join('|'),
    name: label,
    url,
    format: format || (url.includes('.m3u8') ? 'HLS' : 'MP4'),
    x,
    y
  };
}

/** 이름 하나로 후보를 찾습니다: 정확 일치 → 부분 일치 */
function matchCctvLabel(label, cctvs) {
  const target = normalizeCctvName(label);
  if (!target) return { label, mode: 'none', items: [] };

  const exact = cctvs.filter((c) => normalizeCctvName(c.name) === target);
  if (exact.length) return { label, mode: 'exact', items: exact };

  const containsTarget = cctvs.filter((c) => normalizeCctvName(c.name).includes(target));
  if (containsTarget.length) return { label, mode: 'partial', items: containsTarget };

  const targetContainsName = cctvs.filter((c) => {
    const name = normalizeCctvName(c.name);
    return name.length >= 2 && target.includes(name);
  });
  if (targetContainsName.length) return { label, mode: 'partial', items: targetContainsName };

  return { label, mode: 'none', items: [] };
}

function buildCctvSites(cctvs) {
  let labelCount = 0;
  let matchedCount = 0;
  const unmatchedLabels = [];

  const sites = CCTV_SITES.map((site) => {
    const nearest = { ...site.nearest, ...matchCctvLabel(site.nearest.label, cctvs) };
    const aux = site.aux.map((entry) => ({ ...entry, ...matchCctvLabel(entry.label, cctvs) }));

    for (const entry of [nearest, ...aux]) {
      labelCount += 1;
      if (entry.items.length) matchedCount += 1;
      else unmatchedLabels.push(entry.label);
    }

    return {
      id: site.id,
      group: site.group,
      code: site.code || null,
      name: site.name,
      sub: site.sub || '',
      tag: site.tag || null,
      nearest: {
        label: nearest.label,
        km: nearest.km != null ? nearest.km : null,
        note: nearest.note || null,
        mode: nearest.mode,
        count: nearest.items.length,
        items: nearest.items
      },
      aux: aux.map((entry) => ({
        label: entry.label,
        note: entry.note || null,
        mode: entry.mode,
        count: entry.items.length,
        items: entry.items
      }))
    };
  });

  return {
    sites,
    stats: {
      sites: CCTV_SITES.length,
      labels: labelCount,
      matchedLabels: matchedCount,
      unmatchedLabels
    }
  };
}

function buildItsCctvUrl(apiKey) {
  const url = new URL(CCTV_ITS_ENDPOINT);
  url.searchParams.set('apiKey', apiKey);
  url.searchParams.set('type', 'ex');
  url.searchParams.set('cctvType', '1');
  url.searchParams.set('minX', String(CCTV_BOUNDS.minX));
  url.searchParams.set('maxX', String(CCTV_BOUNDS.maxX));
  url.searchParams.set('minY', String(CCTV_BOUNDS.minY));
  url.searchParams.set('maxY', String(CCTV_BOUNDS.maxY));
  url.searchParams.set('getType', 'json');
  return url.toString();
}

function isCctvConfigured(env = {}) {
  return Boolean(String(env.ITS_API_KEY || '').trim() || String(env.CCTV_SOURCE_URL || '').trim());
}

async function fetchItsCctvJson(env = {}, fetchImpl = fetch, timeoutMs = CCTV_UPSTREAM_TIMEOUT_MS) {
  const customSource = String(env.CCTV_SOURCE_URL || '').trim();
  const apiKey = String(env.ITS_API_KEY || '').trim();

  if (!customSource && !apiKey) {
    throw cctvUpstreamError('ITS_API_KEY_MISSING', 'ITS_API_KEY 시크릿이 설정되지 않았습니다.', {
      howTo: [
        '배포: wrangler secret put ITS_API_KEY  (발급받은 키 붙여넣기)',
        '로컬: 프로젝트 루트 .dev.vars 또는 .env 파일에 ITS_API_KEY=발급받은키 추가',
        '이 키는 코드에 하드코딩하지 마세요. 저장소에 커밋되면 즉시 노출됩니다.'
      ]
    });
  }

  const sourceUrl = customSource || buildItsCctvUrl(apiKey);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(sourceUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw cctvUpstreamError('UPSTREAM_HTTP_ERROR', `업스트림이 HTTP ${res.status}로 응답했습니다.`, {
        status: res.status,
        sample: body.slice(0, 300)
      });
    }

    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw cctvUpstreamError('UPSTREAM_BAD_JSON', '업스트림 응답을 JSON으로 해석하지 못했습니다.', {
        sample: text.slice(0, 200)
      });
    }

    return { json, source: customSource ? 'custom' : 'its' };
  } catch (err) {
    if (err && err.detail) throw err;
    const aborted = controller.signal.aborted || (err && err.name === 'AbortError');
    throw cctvUpstreamError(
      aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNREACHABLE',
      aborted
        ? `업스트림 응답이 ${timeoutMs / 1000}초 안에 오지 않았습니다.`
        : '업스트림에 연결하지 못했습니다.',
      { cause: String((err && err.message) || err) }
    );
  } finally {
    clearTimeout(timer);
  }
}

async function readCctvPayload(env, fetchImpl, timeoutMs) {
  const { json, source } = await fetchItsCctvJson(env, fetchImpl, timeoutMs);

  const rawItems = findCctvArray(json) || [];
  const cctvs = [];
  const seen = new Set();
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const cctv = normalizeCctvItem(item);
    if (!cctv) continue;
    const key = `${cctv.name}|${cctv.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cctvs.push(cctv);
  }

  if (cctvs.length === 0) {
    const header = readItsResultHeader(json);
    if (header && header.code && !['0', '00', '000', 'SUCCESS'].includes(header.code.toUpperCase())) {
      throw cctvUpstreamError('ITS_API_ERROR', `ITS API가 오류를 반환했습니다. (${header.code})`, {
        resultCode: header.code,
        resultMsg: header.message
      });
    }
  }

  cctvs.sort((a, b) => a.name.localeCompare(b.name, 'ko'));
  const { sites, stats } = buildCctvSites(cctvs);

  return {
    ok: true,
    source: source === 'its' ? 'ITS 국가교통정보센터 Open API' : 'CCTV_SOURCE_URL',
    bounds: CCTV_BOUNDS,
    fetchedAt: new Date(Date.now()).toISOString(),
    cacheTtlSeconds: CCTV_CACHE_TTL_SECONDS,
    count: cctvs.length,
    cctvs,
    sites,
    stats
  };
}

async function buildCctvPayload(env = {}, fetchImpl = fetch, timeoutMs = CCTV_UPSTREAM_TIMEOUT_MS) {
  if (!String(env.CCTV_SOURCE_URL || '').trim() || !String(env.ITS_API_KEY || '').trim()) {
    return readCctvPayload(env, fetchImpl, timeoutMs);
  }
  try {
    const mirror = await readCctvPayload(env, fetchImpl, timeoutMs);
    if (mirror.count) return mirror;
  } catch {
    // An unavailable mirror must not disable the configured ITS feed.
  }
  return readCctvPayload({ ...env, CCTV_SOURCE_URL: '' }, fetchImpl, timeoutMs);
}


// ─── 광주대구선 RWIS·CCTV (/rwis) ───
const { fetchFsmCollectionSlot, fetchVirCollectionSlot, handleRwisFetch } = (() => {
/**
 * 광주대구선(무안광주대구선 12호선) CCTV + 도로기상(RWIS) 통합 Worker
 * ─ Cloudflare Workers · ES Module 형식 · v2.0
 *
 *   GET /api/status            CCTV(123대) + RWIS(16개 구간)를 한 번에 (권장)
 *   GET /api/cctv              ITS Open API CCTV 목록 + 123대 마스터 매칭 (15분 캐시)
 *   GET /api/rwis              기상청 RWIS 도로살얼음(FSM)·가시거리(VIR) 등급 (5분 캐시)
 *   GET /api/stream?cctvId=…   로드플러스 CCTV 실시간 HLS 주소 + 스냅샷 (2분 캐시)
 *   ?refresh=1                 해당 엔드포인트의 캐시를 무시하고 즉시 갱신
 *   OPTIONS …                  CORS preflight
 *   GET /                      사용 안내(JSON)
 *
 * 환경변수(모두 선택)
 *   ITS_API_KEY       ITS 국가교통정보센터 Open API 키 (wrangler secret put ITS_API_KEY)
 *   CCTV_SOURCE_URL   ITS 대신 같은 형식 JSON을 받아올 주소 (9443 포트가 막힐 때)
 *   RWIS_SOURCE_URL   RWIS 대신 tools/rwis_export.py가 만든 사전 계산 JSON 주소
 *                     (무료 플랜 CPU 한도 때문에 권장 — README 4장)
 *   RWIS_BASE         RWIS 호스트 교체용 (기본 https://rwis.kma.go.kr)
 *
 * 영상 트래픽은 Worker를 지나가지 않습니다. Worker는 목록·주소(JSON)만 중계하고
 * .m3u8/영상 조각은 브라우저의 hls.js가 *.hscdn.com에서 직접 받습니다.
 */

const VERSION = '2.3.0';

const CACHE_TTL = {
  cctv: 900,      // 15분 — ITS 원본 갱신 주기
  rwis: 120,      // 2분  — RWIS 5분 슬롯 신속 반영 (스트리밍 파서 경량화 적용)
  stream: 120,    // 2분  — 로드플러스 HLS 주소
  conzone: 21600, // 6시간 — 구간·링크 구성(거의 안 바뀜)
};

const UPSTREAM_TIMEOUT_MS = 15000;
const RWIS_READ_BUDGET_MS = 6500;
const RWIS_PARTIAL_TTL_SECONDS = 15;
const ITS_ENDPOINT = 'https://openapi.its.go.kr:9443/cctvInfo';
const ROADPLUS_ENDPOINT = 'https://www.roadplus.co.kr/api/main/selectCctvInfoAjax';
const ROADPLUS_TIMEOUT_MS = 10000;

// 남원 127.39°E ~ 대구 논공 128.45°E, 35.38°N ~ 35.80°N 전체 커버
const BOUNDS = { minX: 127.25, maxX: 128.65, minY: 35.3, maxY: 35.9 };

// 무안광주대구선 노선 코드 (getConZoneByRoadNo.do 파라미터)
const ROAD = { roadNo: '012', roadNoN1: '12', roadNoN2: '0120', name: '무안광주대구선' };

/**
 * RWIS 방향 코드
 *   E = cdpntTmnlDirDvCd '종점' 방향 = 무안 → 대구 (대구방향)
 *   S = '기점' 방향 = 대구 → 무안 (광주방향)
 */
const RWIS_DIRS = [
  { code: 'E', label: '대구방향', short: '대구' },
  { code: 'S', label: '광주방향', short: '광주' },
];

/** 위험등급 이름(기상청 RWIS 공식): 0 안전 · 1 관심 · 2 주의 · 3 위험 */
const LEVEL_NAME = ['안전', '관심', '주의', '위험'];
const LEVEL_DETAIL = ['0단계 · 안전', '1단계 · 관심', '2단계 · 주의', '3단계 · 위험'];

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
};

/* @MASTER_START */
const MASTER = {"route":"광주대구선","routeNo":"012","range":{"startKm":95.0,"endKm":176.0,"startName":"함양IC","endName":"옥포JC"},"zones":[{"suffix":"160","startKm":95.0,"endKm":97.3,"name":"함양IC–함양JC","nearIds":[],"nearNames":[]},{"suffix":"170","startKm":97.3,"endKm":121.1,"name":"함양JC–거창IC","nearIds":[],"nearNames":[]},{"suffix":"180","startKm":121.1,"endKm":131.1,"name":"거창IC–가조IC","nearIds":[],"nearNames":[]},{"suffix":"190","startKm":131.1,"endKm":146.4,"name":"가조IC–해인사IC","nearIds":[],"nearNames":[]},{"suffix":"200","startKm":146.4,"endKm":152.9,"name":"해인사IC–고령IC","nearIds":[],"nearNames":[]},{"suffix":"210","startKm":152.9,"endKm":165.52,"name":"고령IC–동고령IC","nearIds":[],"nearNames":[]},{"suffix":"220","startKm":165.52,"endKm":166.99,"name":"동고령IC–고령JC","nearIds":["p50","p51","p52"],"nearNames":["기산2교","기족교","고령분기점_광주대구"]},{"suffix":"230","startKm":166.99,"endKm":176.0,"name":"고령JC–옥포JC","nearIds":[],"nearNames":[]}],"points":[{"name":"두산","km":95.0,"kmSource":"산출","facility":"일반(마을)","address":"경남 함양군 함양읍 신관리 산 87-6","lat":35.533423,"lon":127.748989,"cctvId":"cctv00001457","note":"이정 산출(좌표→노선 투영, 오차 ±0.5km) / 함양IC 인접(경계)","cams":[{"dir":"G","seq":3,"cctvId":"cctv00001457"}],"id":"p01","zone":"160"},{"name":"함양","km":95.0,"kmSource":"공식","facility":"IC","address":"경남 함양군 함양읍 신관리 산 87-6","lat":35.533199,"lon":127.748835,"cctvId":"cctv00005751","note":"","cams":[{"dir":"D","seq":1,"cctvId":"cctv00005751"},{"dir":"G","seq":2,"cctvId":"cctv00005751"}],"id":"p02","zone":"160"},{"name":"지곡","km":96.23,"kmSource":"산출","facility":"IC","address":"경남 함양군 함양읍 백천리 산 56-1","lat":35.532314,"lon":127.760938,"cctvId":"cctv00005752","note":"이정 산출(좌표→노선 투영, 오차 ±0.5km)","cams":[{"dir":"D","seq":4,"cctvId":"cctv00005752"},{"dir":"G","seq":5,"cctvId":"cctv00005752"}],"id":"p03","zone":"160"},{"name":"원평교","km":98.19,"kmSource":"공식","facility":"교량","address":"경남 함양군 지곡면 도촌리 241-1","lat":35.538839,"lon":127.777535,"cctvId":"cctv00005754","note":"","cams":[{"dir":"D","seq":6,"cctvId":"cctv00005754"},{"dir":"G","seq":7,"cctvId":"cctv00005754"}],"id":"p04","zone":"170"},{"name":"우명교","km":99.93,"kmSource":"산출","facility":"교량","address":"경남 함양군 수동면 우명리 산 97-1","lat":35.548953,"lon":127.794978,"cctvId":"cctv00005755","note":"이정 산출(좌표→노선 투영, 오차 ±0.5km)","cams":[{"dir":"D","seq":8,"cctvId":"cctv00005755"},{"dir":"G","seq":9,"cctvId":"cctv00005755"}],"id":"p05","zone":"170"},{"name":"함양산삼골휴게소","km":100.8,"kmSource":"공식","facility":"휴게소","address":"경남 함양군 수동면 하교리 산 12-2","lat":35.550969,"lon":127.808505,"cctvId":"cctv00005756","note":"","cams":[{"dir":"D","seq":10,"cctvId":"cctv00005756"},{"dir":"G","seq":11,"cctvId":"cctv00005756"}],"id":"p06","zone":"170"},{"name":"죽산천교1","km":102.68,"kmSource":"공식","facility":"교량","address":"경남 함양군 수동면 죽산리 1282-15","lat":35.548226,"lon":127.827499,"cctvId":"cctv00005757","note":"","cams":[{"dir":"D","seq":12,"cctvId":"cctv00005757"},{"dir":"G","seq":13,"cctvId":"cctv00005757"}],"id":"p07","zone":"170"},{"name":"죽산교","km":104.75,"kmSource":"공식","facility":"교량","address":"경남 함양군 수동면 죽산리 403","lat":35.554471,"lon":127.834004,"cctvId":"cctv00005758","note":"","cams":[{"dir":"D","seq":14,"cctvId":"cctv00005758"},{"dir":"G","seq":15,"cctvId":"cctv00005758"}],"id":"p08","zone":"170"},{"name":"춘전리","km":107.45,"kmSource":"산출","facility":"일반(마을)","address":"경남 거창군 남상면 춘전리 381-1","lat":35.57966,"lon":127.852194,"cctvId":"cctv00005759","note":"이정 산출(좌표→노선 투영, 오차 ±0.5km)","cams":[{"dir":"D","seq":16,"cctvId":"cctv00005759"},{"dir":"G","seq":17,"cctvId":"cctv00005759"}],"id":"p09","zone":"170"},{"name":"춘전1육교","km":107.85,"kmSource":"산출","facility":"교량","address":"경남 거창군 남상면 춘전리 293-3","lat":35.582185,"lon":127.854997,"cctvId":"cctv00005760","note":"이정 산출(좌표→노선 투영, 오차 ±0.5km)","cams":[{"dir":"D","seq":18,"cctvId":"cctv00005760"},{"dir":"G","seq":19,"cctvId":"cctv00005760"}],"id":"p10","zone":"170"},{"name":"춘전재 토석류","km":108.2,"kmSource":"산출","facility":"일반(마을)","address":"경남 거창군 남상면 춘전리 산 89-3","lat":35.586785,"lon":127.859683,"cctvId":"cctv00000110","note":"이정 산출(좌표→노선 투영, 오차 ±0.5km)","cams":[{"dir":"D","seq":20,"cctvId":"cctv00000110"},{"dir":"G","seq":21,"cctvId":"cctv00000110"}],"id":"p11","zone":"170"},{"name":"남상","km":109.58,"kmSource":"산출","facility":"일반(마을)","address":"경남 거창군 남상면 둔동리 산 50-1","lat":35.593586,"lon":127.873424,"cctvId":"cctv00001458","note":"이정 산출(좌표→노선 투영, 오차 ±0.5km)","cams":[{"dir":"D","seq":22,"cctvId":"cctv00001458"},{"dir":"G","seq":23,"cctvId":"cctv00001458"}],"id":"p12","zone":"170"},{"name":"둔동리","km":111.37,"kmSource":"산출","facility":"일반(마을)","address":"경남 거창군 남상면 둔동리 산 120-1","lat":35.605886,"lon":127.881771,"cctvId":"cctv00005762","note":"이정 산출(좌표→노선 투영, 오차 ±0.5km)","cams":[{"dir":"D","seq":24,"cctvId":"cctv00005762"},{"dir":"G","seq":25,"cctvId":"cctv00005762"}],"id":"p13","zone":"170"},{"name":"오계교","km":113.38,"kmSource":"공식","facility":"교량","address":"경남 거창군 남상면 무촌리 1162","lat":35.631986,"lon":127.900542,"cctvId":"cctv00005763","note":"","cams":[{"dir":"D","seq":26,"cctvId":"cctv00005763"},{"dir":"G","seq":27,"cctvId":"cctv00005763"}],"id":"p14","zone":"170"},{"name":"무촌1교","km":114.76,"kmSource":"공식","facility":"교량","address":"경남 거창군 남상면 오계리 279","lat":35.62791,"lon":127.897323,"cctvId":"cctv00005764","note":"","cams":[{"dir":"D","seq":28,"cctvId":"cctv00005764"},{"dir":"G","seq":29,"cctvId":"cctv00005764"}],"id":"p15","zone":"170"},{"name":"무촌2교","km":116.02,"kmSource":"공식","facility":"교량","address":"경남 거창군 남상면 무촌리 1855-114","lat":35.641846,"lon":127.915623,"cctvId":"cctv00005765","note":"","cams":[{"dir":"D","seq":30,"cctvId":"cctv00005765"},{"dir":"G","seq":31,"cctvId":"cctv00005765"}],"id":"p16","zone":"170"},{"name":"송변교","km":117.1,"kmSource":"공식","facility":"교량","address":"경남 거창군 남상면 대산리 984-5","lat":35.648955,"lon":127.924449,"cctvId":"cctv00005766","note":"","cams":[{"dir":"D","seq":32,"cctvId":"cctv00005766"},{"dir":"G","seq":33,"cctvId":"cctv00005766"}],"id":"p17","zone":"170"},{"name":"대산육교","km":117.91,"kmSource":"산출","facility":"교량","address":"경남 거창군 남상면 월평리 산 45-8","lat":35.655854,"lon":127.925911,"cctvId":"cctv00005767","note":"이정 산출(좌표→노선 투영, 오차 ±0.5km)","cams":[{"dir":"D","seq":34,"cctvId":"cctv00005767"},{"dir":"G","seq":35,"cctvId":"cctv00005767"}],"id":"p18","zone":"170"},{"name":"정장교","km":119.54,"kmSource":"공식","facility":"교량","address":"경남 거창군 거창읍 정장리 266-9","lat":35.674607,"lon":127.930313,"cctvId":"cctv00005768","note":"","cams":[{"dir":"D","seq":36,"cctvId":"cctv00005768"},{"dir":"G","seq":37,"cctvId":"cctv00005768"}],"id":"p19","zone":"170"},{"name":"거창","km":121.1,"kmSource":"공식","facility":"IC","address":"경남 거창군 거창읍 대평리 120","lat":35.679166,"lon":127.93523,"cctvId":"cctv00005769","note":"","cams":[{"dir":"D","seq":38,"cctvId":"cctv00005769"},{"dir":"G","seq":39,"cctvId":"cctv00005769"}],"id":"p20","zone":"180"},{"name":"황강천교","km":121.49,"kmSource":"공식","facility":"교량","address":"경남 거창군 거창읍 대평리 1454-2","lat":35.681873,"lon":127.938929,"cctvId":"cctv00005770","note":"","cams":[{"dir":"D","seq":40,"cctvId":"cctv00005770"},{"dir":"G","seq":41,"cctvId":"cctv00005770"}],"id":"p21","zone":"180"},{"name":"둔마1교","km":124.16,"kmSource":"공식","facility":"교량","address":"경남 거창군 남하면 둔마리 산 83-13","lat":35.699756,"lon":127.94605,"cctvId":"cctv00005771","note":"","cams":[{"dir":"D","seq":42,"cctvId":"cctv00005771"},{"dir":"G","seq":43,"cctvId":"cctv00005771"}],"id":"p22","zone":"180"},{"name":"둔마2교","km":125.34,"kmSource":"공식","facility":"교량","address":"경남 거창군 남하면 둔마리 산 216-4","lat":35.706707,"lon":127.959538,"cctvId":"cctv00005772","note":"","cams":[{"dir":"D","seq":44,"cctvId":"cctv00005772"},{"dir":"G","seq":45,"cctvId":"cctv00005772"}],"id":"p23","zone":"180"},{"name":"살피재터널(외부광주)","km":126.58,"kmSource":"공식","facility":"터널","address":"경남 거창군 가조면 동례리 산 251-4","lat":35.707317,"lon":127.988983,"cctvId":"cctv00000509","note":"터널 등록 이정 기준(갱구 CCTV)","cams":[{"dir":"D","seq":48,"cctvId":"cctv00000509"},{"dir":"G","seq":49,"cctvId":"cctv00000509"}],"id":"p24","zone":"180"},{"name":"살피재터널(외부대구)","km":126.58,"kmSource":"공식","facility":"터널","address":"경남 거창군 남하면 둔마리 산 131-5","lat":35.70834,"lon":127.966184,"cctvId":"cctv00000508","note":"터널 등록 이정 기준(갱구 CCTV)","cams":[{"dir":"D","seq":46,"cctvId":"cctv00000508"},{"dir":"G","seq":47,"cctvId":"cctv00000508"}],"id":"p25","zone":"180"},{"name":"동례교","km":129.51,"kmSource":"공식","facility":"교량","address":"경남 거창군 가조면 동례리 1017-13","lat":35.702633,"lon":128.000653,"cctvId":"cctv00005773","note":"","cams":[{"dir":"D","seq":50,"cctvId":"cctv00005773"},{"dir":"G","seq":51,"cctvId":"cctv00005773"}],"id":"p26","zone":"180"},{"name":"가조","km":131.1,"kmSource":"공식","facility":"IC","address":"경남 거창군 가조면 일부리 1060-3","lat":35.701972,"lon":128.021152,"cctvId":"cctv00005774","note":"","cams":[{"dir":"D","seq":52,"cctvId":"cctv00005774"},{"dir":"G","seq":53,"cctvId":"cctv00005774"}],"id":"p27","zone":"190"},{"name":"일부육교","km":132.58,"kmSource":"산출","facility":"교량","address":"경남 거창군 가조면 일부리 259-2","lat":35.706627,"lon":128.035333,"cctvId":"cctv00005775","note":"이정 산출(좌표→노선 투영, 오차 ±0.5km)","cams":[{"dir":"D","seq":54,"cctvId":"cctv00005775"},{"dir":"G","seq":55,"cctvId":"cctv00005775"}],"id":"p28","zone":"190"},{"name":"거창휴게소","km":134.4,"kmSource":"공식","facility":"휴게소","address":"경남 거창군 가조면 도리 444-7","lat":35.70725,"lon":128.056167,"cctvId":"cctv00005776","note":"","cams":[{"dir":"D","seq":56,"cctvId":"cctv00005776"},{"dir":"G","seq":57,"cctvId":"cctv00005776"}],"id":"p29","zone":"190"},{"name":"가조터널(외부대구)","km":135.18,"kmSource":"공식","facility":"터널","address":"경남 거창군 가조면 도리 1529-102","lat":35.70675,"lon":128.06404,"cctvId":"cctv00005810","note":"터널 등록 이정 기준(갱구 CCTV)","cams":[{"dir":"D","seq":58,"cctvId":"cctv00005810"},{"dir":"G","seq":59,"cctvId":"cctv00005810"}],"id":"p30","zone":"190"},{"name":"가야1터널(외부광주)","km":137.24,"kmSource":"공식","facility":"터널","address":"경남 합천군 가야면 성기리 산 70-1","lat":35.708827,"lon":128.095382,"cctvId":"cctv00005812","note":"터널 등록 이정 기준(갱구 CCTV)","cams":[{"dir":"D","seq":62,"cctvId":"cctv00005812"},{"dir":"G","seq":63,"cctvId":"cctv00005812"}],"id":"p31","zone":"190"},{"name":"가야1터널(외부대구)","km":137.24,"kmSource":"공식","facility":"터널","address":"경남 합천군 가야면 성기리 산 105-19","lat":35.708448,"lon":128.088435,"cctvId":"cctv00005811","note":"터널 등록 이정 기준(갱구 CCTV)","cams":[{"dir":"D","seq":60,"cctvId":"cctv00005811"},{"dir":"G","seq":61,"cctvId":"cctv00005811"}],"id":"p32","zone":"190"},{"name":"가야2터널(외부대구)","km":139.05,"kmSource":"공식","facility":"터널","address":"경남 합천군 가야면 청현리 535","lat":35.707825,"lon":128.11897,"cctvId":"cctv00005813","note":"터널 등록 이정 기준(갱구 CCTV)","cams":[{"dir":"D","seq":64,"cctvId":"cctv00005813"},{"dir":"G","seq":65,"cctvId":"cctv00005813"}],"id":"p33","zone":"190"},{"name":"가야3터널(외부대구)","km":140.25,"kmSource":"공식","facility":"터널","address":"경남 합천군 야로면 묵촌리 산 34-10","lat":35.70028,"lon":128.13881,"cctvId":"cctv00005814","note":"터널 등록 이정 기준(갱구 CCTV)","cams":[{"dir":"D","seq":66,"cctvId":"cctv00005814"},{"dir":"G","seq":67,"cctvId":"cctv00005814"}],"id":"p34","zone":"190"},{"name":"야로2터널(외부광주)","km":143.43,"kmSource":"공식","facility":"터널","address":"경남 합천군 야로면 정대리 산 19-1","lat":35.692768,"lon":128.15625,"cctvId":"cctv00005815","note":"터널 등록 이정 기준(갱구 CCTV)","cams":[{"dir":"D","seq":68,"cctvId":"cctv00005815"},{"dir":"G","seq":69,"cctvId":"cctv00005815"}],"id":"p35","zone":"190"},{"name":"야로대교1","km":144.58,"kmSource":"공식","facility":"교량","address":"경남 합천군 야로면 정대리 1048-1","lat":35.692831,"lon":128.168477,"cctvId":"cctv00005777","note":"","cams":[{"dir":"D","seq":70,"cctvId":"cctv00005777"},{"dir":"G","seq":72,"cctvId":"cctv00005777"}],"id":"p36","zone":"190"},{"name":"야로대교2","km":144.58,"kmSource":"공식","facility":"교량","address":"경남 합천군 야로면 정대리 1048-1","lat":35.692831,"lon":128.168477,"cctvId":"cctv00005778","note":"","cams":[{"dir":"D","seq":71,"cctvId":"cctv00005778"},{"dir":"G","seq":73,"cctvId":"cctv00005778"}],"id":"p37","zone":"190"},{"name":"해인사","km":146.4,"kmSource":"공식","facility":"IC","address":"경남 합천군 야로면 금평리 산 47-2","lat":35.69651,"lon":128.184314,"cctvId":"cctv00005779","note":"","cams":[{"dir":"D","seq":74,"cctvId":"cctv00005779"},{"dir":"G","seq":75,"cctvId":"cctv00005779"}],"id":"p38","zone":"200"},{"name":"야로3터널(외부대구)","km":147.36,"kmSource":"공식","facility":"터널","address":"경남 합천군 야로면 청계리 산 31","lat":35.699323,"lon":128.200595,"cctvId":"cctv00000515","note":"터널 등록 이정 기준(갱구 CCTV)","cams":[{"dir":"D","seq":76,"cctvId":"cctv00000515"},{"dir":"G","seq":77,"cctvId":"cctv00000515"}],"id":"p39","zone":"200"},{"name":"쌍림터널(외부광주)","km":148.34,"kmSource":"공식","facility":"터널","address":"경북 고령군 쌍림면 월막리 산 42-9","lat":35.705333,"lon":128.215363,"cctvId":"cctv00000516","note":"터널 등록 이정 기준(갱구 CCTV)","cams":[{"dir":"D","seq":78,"cctvId":"cctv00000516"},{"dir":"G","seq":79,"cctvId":"cctv00000516"}],"id":"p40","zone":"200"},{"name":"월막리","km":150.21,"kmSource":"산출","facility":"일반(마을)","address":"경북 고령군 쌍림면 월막리 633-2","lat":35.704485,"lon":128.226124,"cctvId":"cctv00005780","note":"이정 산출(좌표→노선 투영, 오차 ±0.5km)","cams":[{"dir":"D","seq":80,"cctvId":"cctv00005780"},{"dir":"G","seq":81,"cctvId":"cctv00005780"}],"id":"p41","zone":"200"},{"name":"용동천1교","km":151.6,"kmSource":"공식","facility":"교량","address":"경북 고령군 쌍림면 고곡리 987-89","lat":35.700241,"lon":128.238169,"cctvId":"cctv00005781","note":"","cams":[{"dir":"D","seq":82,"cctvId":"cctv00005781"},{"dir":"G","seq":83,"cctvId":"cctv00005781"}],"id":"p42","zone":"200"},{"name":"고령","km":152.9,"kmSource":"공식","facility":"IC","address":"경북 고령군 쌍림면 고곡리 717-2","lat":35.700934,"lon":128.244782,"cctvId":"cctv00005782","note":"","cams":[{"dir":"D","seq":84,"cctvId":"cctv00005782"},{"dir":"G","seq":85,"cctvId":"cctv00005782"}],"id":"p43","zone":"210"},{"name":"안림천교","km":153.35,"kmSource":"공식","facility":"교량","address":"경북 고령군 대가야읍 외리 847-29","lat":35.707473,"lon":128.264529,"cctvId":"cctv00005783","note":"","cams":[{"dir":"D","seq":86,"cctvId":"cctv00005783"},{"dir":"G","seq":87,"cctvId":"cctv00005783"}],"id":"p44","zone":"210"},{"name":"회천대교","km":156.29,"kmSource":"산출","facility":"교량","address":"경북 고령군 대가야읍 외리 1178-68","lat":35.71189,"lon":128.285993,"cctvId":"cctv00005784","note":"이정 산출(좌표→노선 투영, 오차 ±0.5km)","cams":[{"dir":"D","seq":88,"cctvId":"cctv00005784"},{"dir":"G","seq":89,"cctvId":"cctv00005784"}],"id":"p45","zone":"210"},{"name":"양전리1","km":156.77,"kmSource":"산출","facility":"일반(마을)","address":"경북 고령군 대가야읍 장기리 산 74","lat":35.713581,"lon":128.291796,"cctvId":"cctv00005785","note":"이정 산출(좌표→노선 투영, 오차 ±0.5km)","cams":[{"dir":"D","seq":90,"cctvId":"cctv00005785"},{"dir":"G","seq":91,"cctvId":"cctv00005785"}],"id":"p46","zone":"210"},{"name":"양전리2","km":157.28,"kmSource":"산출","facility":"일반(마을)","address":"경북 고령군 개진면 양전리 419-3","lat":35.719463,"lon":128.295286,"cctvId":"cctv00005786","note":"이정 산출(좌표→노선 투영, 오차 ±0.5km)","cams":[{"dir":"D","seq":92,"cctvId":"cctv00005786"},{"dir":"G","seq":93,"cctvId":"cctv00005786"}],"id":"p47","zone":"210"},{"name":"양전교","km":158.58,"kmSource":"공식","facility":"교량","address":"경북 고령군 개진면 양전리 860-3","lat":35.724719,"lon":128.301446,"cctvId":"cctv00005787","note":"","cams":[{"dir":"D","seq":94,"cctvId":"cctv00005787"},{"dir":"G","seq":95,"cctvId":"cctv00005787"}],"id":"p48","zone":"210"},{"name":"사부1교","km":159.5,"kmSource":"공식","facility":"교량","address":"경북 고령군 성산면 사부리 413-1","lat":35.736026,"lon":128.306395,"cctvId":"cctv00005788","note":"","cams":[{"dir":"D","seq":96,"cctvId":"cctv00005788"},{"dir":"G","seq":97,"cctvId":"cctv00005788"}],"id":"p49","zone":"210"},{"name":"기산2교","km":163.0,"kmSource":"공식","facility":"교량","address":"경북 고령군 성산면 기산리 378","lat":35.745125,"lon":128.334454,"cctvId":"cctv00005790","note":"","cams":[{"dir":"D","seq":98,"cctvId":"cctv00005790"},{"dir":"G","seq":99,"cctvId":"cctv00005790"}],"id":"p50","zone":"210","nearZones":["220"]},{"name":"기족교","km":163.54,"kmSource":"공식","facility":"교량","address":"경북 고령군 성산면 기족리 976","lat":35.747618,"lon":128.346851,"cctvId":"cctv00005791","note":"","cams":[{"dir":"D","seq":100,"cctvId":"cctv00005791"},{"dir":"G","seq":101,"cctvId":"cctv00005791"}],"id":"p51","zone":"210","nearZones":["220"]},{"name":"고령분기점_광주대구","km":166.99,"kmSource":"산출","facility":"JC","address":"경북 고령군 성산면 박곡리 647","lat":35.758949,"lon":128.379322,"cctvId":"cctv00003535","note":"이정 산출(좌표→노선 투영, 오차 ±0.5km)","cams":[{"dir":"D","seq":102,"cctvId":"cctv00003535"},{"dir":"G","seq":103,"cctvId":"cctv00003535"}],"id":"p52","zone":"230","nearZones":["220"]},{"name":"논공휴게소","km":169.2,"kmSource":"공식","facility":"휴게소","address":"대구 달성군 논공읍 삼리리 458-4","lat":35.766174,"lon":128.402933,"cctvId":"cctv00003534","note":"","cams":[{"dir":"D","seq":104,"cctvId":"cctv00003534"},{"dir":"G","seq":105,"cctvId":"cctv00003534"}],"id":"p53","zone":"230"},{"name":"논공휴게소2","km":169.4,"kmSource":"산출","facility":"휴게소","address":"대구 달성군 논공읍 삼리리 458-4","lat":35.766936,"lon":128.40415,"cctvId":"cctv00000147","note":"이정 산출(좌표→노선 투영, 오차 ±0.5km)","cams":[{"dir":"D","seq":106,"cctvId":"cctv00000147"},{"dir":"G","seq":107,"cctvId":"cctv00000147"}],"id":"p54","zone":"230"},{"name":"금포2교","km":170.99,"kmSource":"공식","facility":"교량","address":"대구 달성군 논공읍 금포리 산 8-1","lat":35.769926,"lon":128.417653,"cctvId":"cctv00006019","note":"","cams":[{"dir":"D","seq":108,"cctvId":"cctv00006019"},{"dir":"G","seq":109,"cctvId":"cctv00006019"}],"id":"p55","zone":"230"},{"name":"논공교","km":171.84,"kmSource":"공식","facility":"교량","address":"대구 달성군 논공읍 금포리 산 35-11","lat":35.770323,"lon":128.43169,"cctvId":"cctv00003533","note":"","cams":[{"dir":"D","seq":114,"cctvId":"cctv00003533"},{"dir":"G","seq":115,"cctvId":"cctv00003533"}],"id":"p56","zone":"230"},{"name":"논공교2","km":171.84,"kmSource":"공식","facility":"교량","address":"대구 달성군 논공읍 금포리 1665-4","lat":35.767748,"lon":128.426271,"cctvId":"cctv00000191","note":"논공교 일대 개별 카메라(개별 이정은 미고시)","cams":[{"dir":"D","seq":110,"cctvId":"cctv00000191"},{"dir":"G","seq":111,"cctvId":"cctv00000191"}],"id":"p57","zone":"230"},{"name":"논공교3","km":171.84,"kmSource":"공식","facility":"교량","address":"대구 달성군 논공읍 금포리 1635-1","lat":35.768671,"lon":128.428551,"cctvId":"cctv00005595","note":"논공교 일대 개별 카메라(개별 이정은 미고시)","cams":[{"dir":"D","seq":112,"cctvId":"cctv00005595"},{"dir":"G","seq":113,"cctvId":"cctv00005595"}],"id":"p58","zone":"230"},{"name":"논공교4","km":171.84,"kmSource":"공식","facility":"교량","address":"대구 달성군 옥포읍 강림리 1076-4","lat":35.774703,"lon":128.437564,"cctvId":"cctv00000192","note":"논공교 일대 개별 카메라(개별 이정은 미고시)","cams":[{"dir":"D","seq":116,"cctvId":"cctv00000192"},{"dir":"G","seq":117,"cctvId":"cctv00000192"}],"id":"p59","zone":"230"},{"name":"금포리","km":172.14,"kmSource":"산출","facility":"일반(마을)","address":"대구 달성군 논공읍 금포리 산 39-5","lat":35.774215,"lon":128.437093,"cctvId":"cctv00000111","note":"이정 산출(좌표→노선 투영, 오차 ±0.5km)","cams":[{"dir":"D","seq":118,"cctvId":"cctv00000111"},{"dir":"G","seq":119,"cctvId":"cctv00000111"}],"id":"p60","zone":"230"},{"name":"금포리2","km":172.71,"kmSource":"산출","facility":"일반(마을)","address":"대구 달성군 옥포읍 교항리 산 161-3","lat":35.778109,"lon":128.444047,"cctvId":"cctv00001459","note":"이정 산출(좌표→노선 투영, 오차 ±0.5km)","cams":[{"dir":"D","seq":120,"cctvId":"cctv00001459"},{"dir":"G","seq":121,"cctvId":"cctv00001459"}],"id":"p61","zone":"230"},{"name":"옥포분기점_광주대구","km":176.0,"kmSource":"공식","facility":"JC","address":"대구 달성군 옥포읍 교항리 산 139-1","lat":35.781373,"lon":128.451706,"cctvId":"cctv00003532","note":"","cams":[{"dir":"D","seq":122,"cctvId":"cctv00003532"},{"dir":"G","seq":123,"cctvId":"cctv00003532"}],"id":"p62","zone":"230"}],"bridgeKm":4.0};
/* @MASTER_END */

/* ─────────────────────────── 유틸 ─────────────────────────── */

function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function httpError(code, message, detail = {}) {
  const err = new Error(message);
  err.code = code;
  err.detail = detail;
  return err;
}

function firstString(obj, keys) {
  for (const key of keys) {
    const value = obj[key];
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return String(value).trim();
    }
  }
  return '';
}

function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** CCTV 이름 비교용 정규화: 괄호 주석·공백 제거, 소문자 */
function normalizeName(value) {
  return String(value || '')
    .replace(/\([^)]*\)/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

function isRefresh(url) {
  const value = url.searchParams.get('refresh');
  return value === '1' || value === 'true';
}

/** 캐시 계층: Cloudflare Cache API → 같은 isolate 메모 → 없음 */
const MEMO = (globalThis.__GDC_MEMO = globalThis.__GDC_MEMO || new Map());

function cacheStore() {
  return typeof caches !== 'undefined' && caches.default ? caches.default : null;
}

async function cacheRead(key) {
  const store = cacheStore();
  if (store) {
    try {
      const hit = await store.match(new Request(`https://cache.gdc.invalid/${key}`));
      if (hit) return await hit.json();
    } catch (e) {
      /* 캐시가 깨졌으면 무시하고 새로 만듭니다. */
    }
  }
  const memo = MEMO.get(key);
  if (memo && memo.expires > Date.now()) return memo.data;
  return null;
}

async function cacheWrite(key, data, ttl) {
  const store = cacheStore();
  if (store) {
    try {
      await store.put(
        new Request(`https://cache.gdc.invalid/${key}`),
        new Response(JSON.stringify(data), {
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': `public, max-age=${ttl}` },
        })
      );
    } catch (e) {
      /* 저장 실패는 응답에 영향을 주지 않습니다. */
    }
  }
  MEMO.set(key, { data, expires: Date.now() + ttl * 1000 });
}

/**
 * 캐시 조회 → 없으면 build() 실행 → 저장.
 * refresh=true 이면 캐시를 건너뜁니다.
 */
async function withCache(key, ttl, refresh, build) {
  if (!refresh) {
    const hit = await cacheRead(key);
    if (hit) return { data: hit, cache: 'HIT' };
  }
  const data = await build();
  await cacheWrite(key, data, typeof ttl === 'function' ? ttl(data) : ttl);
  return { data, cache: refresh ? 'REFRESH' : 'MISS' };
}

/* ─────────────────────── 업스트림 공통 호출 ─────────────────────── */

async function fetchJson(url, init = {}, timeoutMs = UPSTREAM_TIMEOUT_MS, label = 'upstream', retries = 0) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fetchJsonOnce(url, init, timeoutMs, label);
    } catch (err) {
      lastError = err;
      const code = err && err.code;
      const retryable = code === 'UPSTREAM_UNREACHABLE' || code === 'UPSTREAM_TIMEOUT' || code === 'UPSTREAM_HTTP_ERROR';
      if (!retryable || attempt === retries) throw err;
      // 로드플러스·기상청 서버가 간헐적으로 연결을 거부합니다. 짧게 쉬고 한 번 더.
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
  throw lastError;
}

async function fetchJsonOnce(url, init, timeoutMs, label) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      method: init.method || 'GET',
      headers: { Accept: 'application/json', ...(init.headers || {}) },
      body: init.body,
      redirect: 'follow',
      signal: controller.signal,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const error = httpError('UPSTREAM_HTTP_ERROR', `${label}가 HTTP ${res.status}로 응답했습니다.`, {
        status: res.status,
        sample: body.slice(0, 300),
      });
      if (res.status === 429) {
        const retry = res.headers.get('Retry-After') || '';
        const retryAt = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
        error.retryAt = Number.isFinite(retryAt) ? retryAt : Date.now() + 5 * 60000;
      }
      throw error;
    }

    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch (parseError) {
      throw httpError('UPSTREAM_BAD_JSON', `${label} 응답을 JSON으로 해석하지 못했습니다.`, {
        sample: text.slice(0, 200),
      });
    }
  } catch (err) {
    // DOMException(중단)은 code 가 숫자(20=ABORT_ERR)라 아래 httpError 의 code 검사에 걸립니다.
    // 먼저 중단 여건을 판정해야 타임아웃이 UNKNOWN(20) 대신 UPSTREAM_TIMEOUT 으로 분류되고
    // fetchJson 의 재시도도 동작합니다.
    const aborted = controller.signal.aborted || (err && err.name === 'AbortError');
    if (!aborted && err && err.code) throw err;
    throw httpError(
      aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNREACHABLE',
      aborted
        ? `${label} 응답이 ${timeoutMs / 1000}초 안에 오지 않았습니다.`
        : `${label}에 연결하지 못했습니다.`,
      { cause: String((err && err.message) || err) }
    );
  } finally {
    clearTimeout(timer);
  }
}

function postForm(url, params, timeoutMs, label) {
  const body = new URLSearchParams(params).toString();
  return fetchJson(
    url,
    { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' }, body },
    timeoutMs,
    label
  );
}

/* ─────────────────────── ITS 응답 해석 (/api/cctv) ─────────────────────── */

/**
 * ITS 응답은 문서·버전에 따라 item 배열 위치가 다릅니다.
 *   { response: { body: { items: { item: [...] } } } }
 *   { response: { data: [...] } }
 *   { items: [...] } / [...] 등
 * cctvurl을 가진 객체 배열을 찾아낼 때까지 훑습니다.
 */
function findCctvArray(node, depth = 0) {
  const looksLikeCctv = (item) =>
    item &&
    typeof item === 'object' &&
    (firstString(item, ['cctvurl', 'cctvUrl']) || (item.url && (item.name || item.cctvname)));

  if (Array.isArray(node)) {
    return node.some(looksLikeCctv) ? node : null;
  }
  if (!node || typeof node !== 'object' || depth > 6) return null;

  for (const key of ['item', 'items', 'data', 'list', 'body', 'response']) {
    if (key in node) {
      const found = findCctvArray(node[key], depth + 1);
      if (found) return found;
    }
  }
  for (const value of Object.values(node)) {
    const found = findCctvArray(value, depth + 1);
    if (found) return found;
  }
  return null;
}

function readResultHeader(json) {
  const header = json && json.response && json.response.header;
  if (!header) return null;
  return {
    code: firstString(header, ['resultCode', 'resultcode', 'code']),
    message: firstString(header, ['resultMsg', 'resultmsg', 'message']),
  };
}

function normalizeCctv(item) {
  const url = firstString(item, ['cctvurl', 'cctvUrl', 'url']);
  if (!url) return null;
  const name = firstString(item, ['cctvname', 'cctvName', 'name']);
  const format = firstString(item, ['cctvformat', 'cctvFormat', 'format']);
  return {
    name: name || '(이름 없음)',
    url,
    format: format || (url.includes('.m3u8') ? 'HLS' : 'MP4'),
    x: toNumber(firstString(item, ['coordx', 'coordX'])),
    y: toNumber(firstString(item, ['coordy', 'coordY'])),
  };
}

function buildItsUrl(apiKey) {
  const url = new URL(ITS_ENDPOINT);
  url.searchParams.set('apiKey', apiKey);
  url.searchParams.set('type', 'ex');
  url.searchParams.set('cctvType', '1');
  url.searchParams.set('minX', String(BOUNDS.minX));
  url.searchParams.set('maxX', String(BOUNDS.maxX));
  url.searchParams.set('minY', String(BOUNDS.minY));
  url.searchParams.set('maxY', String(BOUNDS.maxY));
  url.searchParams.set('getType', 'json');
  return url.toString();
}

async function fetchItsList(env) {
  const customSource = String(env.CCTV_SOURCE_URL || '').trim();
  const apiKey = String(env.ITS_API_KEY || '').trim();

  if (!customSource && !apiKey) {
    throw httpError('ITS_API_KEY_MISSING', 'ITS_API_KEY 시크릿이 설정되지 않았습니다.', {
      howTo: [
        '배포: wrangler secret put ITS_API_KEY  (발급받은 키 붙여넣기)',
        '로컬: 프로젝트 루트 .dev.vars 파일에 ITS_API_KEY=발급받은키 한 줄 추가 후 wrangler dev',
        '이 키는 코드에 하드코딩하지 마세요. 저장소에 커밋되면 즉시 노출됩니다.',
      ],
    });
  }

  // ITS 목록은 가끔 15초 안에 응답하지 않습니다. 한 번은 짧게 쉬고 다시 시도해
  // 대시보드가 'CCTV 목록 오류'로 비지 않게 합니다.
  const json = await fetchJson(customSource || buildItsUrl(apiKey), {}, UPSTREAM_TIMEOUT_MS, 'ITS Open API', 1);
  return { json, source: customSource ? 'CCTV_SOURCE_URL' : 'ITS 국가교통정보센터 Open API' };
}

/**
 * 123대 마스터(points) 기준으로 ITS 목록을 매칭합니다.
 * 같은 이름이 여러 지점에 있으면(예: 논공교2) 후보를 모두 붙입니다.
 */
function matchToMaster(cctvs) {
  const byName = new Map();
  for (const cctv of cctvs) {
    const key = normalizeName(cctv.name);
    if (!key) continue;
    if (!byName.has(key)) byName.set(key, []);
    byName.get(key).push(cctv);
  }

  const used = new Set();
  const points = MASTER.points.map((point) => {
    const key = normalizeName(point.name);
    const exact = byName.get(key) || [];
    // 괄호 주석·공백을 지운 정확 일치만 매칭합니다. ITS 이름의 (외부) 같은 주석은
    // 이미 정규화에서 빠지므로, '함양'이 '함양산삼골휴게소'에 끌려가지 않습니다.
    const matched = byName.get(key) || [];
    const items = matched.map((c) => {
      used.add(c);
      return { name: c.name, url: c.url, format: c.format, mode: 'exact' };
    });
    return {
      ...point,
      its: items,
      itsMode: items.length ? 'exact' : 'none',
    };
  });

  const unmatched = [...new Set(cctvs.filter((c) => !used.has(c)).map((c) => c.name))].sort((a, b) =>
    a.localeCompare(b, 'ko')
  );

  return { points, unmatched };
}

async function buildCctvPayload(env) {
  const { json, source } = await fetchItsList(env);

  const rawItems = findCctvArray(json) || [];
  const cctvs = [];
  const seen = new Set();
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const cctv = normalizeCctv(item);
    if (!cctv) continue;
    const key = `${cctv.name}|${cctv.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    cctvs.push(cctv);
  }

  if (cctvs.length === 0) {
    const header = readResultHeader(json);
    if (header && header.code && !['0', '00', '000', 'SUCCESS'].includes(header.code.toUpperCase())) {
      throw httpError('ITS_API_ERROR', `ITS API가 오류를 반환했습니다. (${header.code})`, {
        resultCode: header.code,
        resultMsg: header.message,
      });
    }
  }

  cctvs.sort((a, b) => a.name.localeCompare(b.name, 'ko'));
  const { points, unmatched } = matchToMaster(cctvs);

  const matchedPoints = points.filter((p) => p.its.length > 0).length;
  const matchedCameras = points.reduce((sum, p) => sum + p.its.length, 0);

  return {
    ok: true,
    kind: 'cctv',
    source,
    bounds: BOUNDS,
    fetchedAt: new Date().toISOString(),
    cacheTtlSeconds: CACHE_TTL.cctv,
    count: cctvs.length,
    cctvs,
    route: { name: MASTER.route, no: MASTER.routeNo, range: MASTER.range },
    points,
    stats: {
      itsCctvCount: cctvs.length,
      masterPoints: points.length,
      masterCameras: points.reduce((sum, p) => sum + p.cams.length, 0),
      matchedPoints,
      matchedCctvItems: matchedCameras,
      pointsWithoutIts: points.filter((p) => p.its.length === 0).map((p) => p.name),
      itsUnmatchedNames: unmatched,
      // 이전 팝업 대시보드(downloads/cctv_popup_dashboard.html) 호환용 별명
      unmatchedLabels: unmatched,
    },
  };
}

/* ─────────────────────── RWIS (/api/rwis) ─────────────────────── */

function rwisBase(env) {
  const base = String(env.RWIS_BASE || 'https://rwis.kma.go.kr').trim().replace(/\/+$/, '');
  return base;
}

function conzoneIdFor(dirCode, suffix) {
  // 예: E + 170 → 0120CZE170
  return `0120CZ${dirCode}${suffix}`;
}

/** ① 노선의 IC~IC 구간과 구간별 LINK_ID 목록 */
async function fetchConzones(env) {
  const base = rwisBase(env);
  const url = `${base}/comis5/uis/gis/api/getConZoneByRoadNo.do`;
  const map = new Map();

  const results = await Promise.all(
    RWIS_DIRS.map((dir) =>
      postForm(
        url,
        {
          roadNo: ROAD.roadNo,
          roadNoN1: ROAD.roadNoN1,
          roadNoN2: ROAD.roadNoN2,
          cdpntTmnlDirDvCd: dir.code,
        },
        UPSTREAM_TIMEOUT_MS,
        `RWIS 구간조회(${dir.code})`
      )
    )
  );

  results.forEach((res, index) => {
    const dir = RWIS_DIRS[index];
    const items = Array.isArray(res && res.data) ? res.data : [];
    if (!items.length) {
      throw httpError('RWIS_NO_CONZONE', 'RWIS 구간 조회 결과가 비어 있습니다.', { dir: dir.code });
    }
    for (const item of items) {
      const id = firstString(item, ['conzoneId']);
      if (!id) continue;
      map.set(id, {
        id,
        dir: dir.code,
        name: firstString(item, ['conzoneNm']),
        len: toNumber(firstString(item, ['conzoneLen'])),
        links: (firstString(item, ['linkIdArrStr']) || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      });
    }
  });

  return map;
}

/** ② 최신 유효 기준시각 nrmMaxTm (YYYYMMDDHHmm) */
async function fetchRiskTm(env, riskCd, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  const base = rwisBase(env);
  const json = await fetchJson(
    `${base}/rrw/algo/info/getNrmRoadRiskTimeSet?riskCd=${encodeURIComponent(riskCd)}`,
    {},
    timeoutMs,
    `RWIS 기준시각(${riskCd})`
  );
  const items = (json && json.body && json.body.items) || [];
  const tm = firstString(items[0] || {}, ['nrmMaxTm']);
  if (!/^\d{12}$/.test(tm)) {
    throw httpError('RWIS_NO_TM', 'RWIS 최신 기준시각(nrmMaxTm)을 받지 못했습니다.', { riskCd, body: json });
  }
  return tm;
}

/** 최신 5분 슬롯 표가 아직 안 올라왔을 때(NODATA_ERROR·빈 표) 5분씩 직전 슬롯으로 후퇴하는 한도 */
const RWIS_SLOT_MINUTES = 5;
const RWIS_FALLBACK_STEPS = 4; // 최신 + 4단계 = 최대 20분 전까지

/** 202611230935 에서 분 단위로 이동한 관측시각 (UTC 연산 — 표기만 KST) */
function shiftTm(tm, minutes) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(tm || ''));
  if (!m) return String(tm || '');
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])));
  d.setUTCMinutes(d.getUTCMinutes() + minutes);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
}

/** ③-1 한 슬롯의 표(약 5.6MB, 전국 ~4만 링크)를 스트리밍으로 훑어 대상 LINK_ID(~100개)만 파싱한다.
 *  전체 JSON.parse(수만 객체 할당)를 생략해 Cloudflare Workers 무료 플랜 CPU·메모리 피크를 90%+ 절감한다.
 */
function createRiskTableScanner(field, wantedLinks) {
  const levels = new Map();
  let code = '';
  let itemCount = 0;
  let inItems = false;
  let doneItems = false;
  let buf = '';
  const fsmRe = /"FSM"\s*:\s*(?:"([0-3])"|([0-3])(?:\.0+)?)(?=\s*[,}])/;
  const idRe = /"(?:LINK_ID|linkId)"\s*:\s*"?([^",\s}]+)"?/;
  const codeRe = /"(?:resultCode|resultcode|code)"\s*:\s*"([^"]+)"/;

  const processObj = (objText) => {
    itemCount += 1;
    const idMatch = idRe.exec(objText);
    if (!idMatch) return;
    const id = idMatch[1];
    if (!wantedLinks) {
      const level = fsmRe.exec(objText);
      if (/^\d{10}$/.test(id) && level) levels.set(id, Number(level[1] ?? level[2]));
      return;
    }
    if (!wantedLinks.has(id)) return;
    try {
      const item = JSON.parse(objText);
      const raw = item[field];
      if (raw === null || raw === undefined || raw === '') return;
      const value = Number(raw);
      if (!Number.isFinite(value) || value < 0 || value > 3) return;
      levels.set(id, Math.round(value));
    } catch {}
  };

  const push = (chunk) => {
    if (!chunk || doneItems) return;
    buf += chunk;
    if (!code) {
      const cm = codeRe.exec(buf);
      if (cm) code = cm[1];
    }
    if (!inItems) {
      const itemsIdx = buf.indexOf('"items"');
      if (itemsIdx < 0) {
        if (buf.length > 512) buf = buf.slice(-64);
        return;
      }
      const arrIdx = buf.indexOf('[', itemsIdx + 7);
      if (arrIdx < 0) {
        buf = buf.slice(itemsIdx);
        return;
      }
      inItems = true;
      buf = buf.slice(arrIdx + 1);
    }

    let pos = 0;
    const len = buf.length;
    const closeArrIdx = buf.indexOf(']');
    while (pos < len) {
      const openIdx = buf.indexOf('{', pos);
      if (closeArrIdx >= 0 && (openIdx < 0 || closeArrIdx < openIdx)) {
        doneItems = true;
        buf = '';
        return;
      }
      if (openIdx < 0) {
        buf = '';
        return;
      }
      const closeIdx = buf.indexOf('}', openIdx + 1);
      if (closeIdx < 0) {
        buf = buf.slice(openIdx);
        return;
      }
      processObj(buf.slice(openIdx, closeIdx + 1));
      pos = closeIdx + 1;
    }
    buf = '';
  };

  return {
    push,
    result: (tm) => ({ levels, tm, code, itemCount, complete: doneItems, empty: levels.size === 0 }),
  };
}

async function fetchRiskTableSlot(env, riskCd, tm, field, wantedLinks, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  const base = rwisBase(env);
  const url = `${base}/rrw/algo/data/getNrmRiskRoadTableAll?riskCd=${encodeURIComponent(riskCd)}&tm=${encodeURIComponent(tm)}`;
  const label = `RWIS 위험표(${riskCd})`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const error = httpError('UPSTREAM_HTTP_ERROR', `${label}가 HTTP ${res.status}로 응답했습니다.`, {
        status: res.status,
        sample: body.slice(0, 300),
      });
      if (res.status === 429) {
        const retry = res.headers.get('Retry-After') || '';
        const retryAt = /^\d+$/.test(retry) ? Date.now() + Number(retry) * 1000 : Date.parse(retry);
        error.retryAt = Number.isFinite(retryAt) ? retryAt : Date.now() + 5 * 60000;
      }
      throw error;
    }

    const scanner = createRiskTableScanner(field, wantedLinks);
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) scanner.push(decoder.decode(value, { stream: true }));
      }
      const tail = decoder.decode();
      if (tail) scanner.push(tail);
      return scanner.result(tm);
    }

    const text = await res.text();
    scanner.push(text);
    const scanned = scanner.result(tm);
    if (scanned.itemCount > 0 || scanned.code) return scanned;

    // 예외적인 JSON 구조 폴백
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw httpError('UPSTREAM_BAD_JSON', `${label} 응답을 JSON으로 해석하지 못했습니다.`, {
        sample: text.slice(0, 200),
      });
    }
    const header = (json && json.header) || {};
    const code = firstString(header, ['resultCode', 'resultcode', 'code']);
    const items = (json && json.body && json.body.items) || [];
    const levels = new Map();
    if (Array.isArray(items)) {
      for (const item of items) {
        const id = firstString(item, ['LINK_ID', 'linkId']);
        if (!id || (wantedLinks ? !wantedLinks.has(id) : !/^\d{10}$/.test(id))) continue;
        const raw = item[field];
        if (raw === null || raw === undefined || raw === '') continue;
        const value = Number(raw);
        if (!Number.isFinite(value) || value < 0 || value > 3) continue;
        levels.set(id, Math.round(value));
      }
    }
    return { levels, tm, code, itemCount: Array.isArray(items) ? items.length : 0, complete: Array.isArray(items), empty: levels.size === 0 };
  } catch (err) {
    const aborted = controller.signal.aborted || (err && err.name === 'AbortError');
    if (!aborted && err && err.code) throw err;
    throw httpError(
      aborted ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNREACHABLE',
      aborted ? `${label} 응답 시간 초과` : `${label} 서버에 연결할 수 없습니다.`,
      { cause: String(err && err.message ? err.message : err) }
    );
  } finally {
    clearTimeout(timer);
  }
}

/**
 * ③ 위험등급 표 → 대상 LINK_ID만 추출. 최신 슬롯이 비면 5분씩 직전 슬롯으로 후퇴합니다.
 * 기상청 표는 nrmMaxTm 보다 몇 분 늦게 올라오는 일이 있고, 그때 HTTP 200 + resultCode 03
 * (NODATA_ERROR) + 빈 items 로 돌아옵니다. 실제 사용한 관측시각을 tm 으로 돌려줍니다.
 */
async function fetchRiskTable(env, riskCd, tm, field, wantedLinks, deadline) {
  const tried = [];
  for (let step = 0; step <= RWIS_FALLBACK_STEPS; step += 1) {
    const slot = shiftTm(tm, -RWIS_SLOT_MINUTES * step);
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw httpError('UPSTREAM_TIMEOUT', `RWIS 위험표(${riskCd}) 응답 시간 초과`);
    const result = await fetchRiskTableSlot(env, riskCd, slot, field, wantedLinks, remaining);
    if (!result.empty) return { ...result, latest: tm, steps: step, tried };
    tried.push({ tm: slot, resultCode: result.code || null, items: result.itemCount });
  }
  throw httpError(
    'RWIS_EMPTY_TABLE',
    `RWIS 위험등급 표가 비어 있습니다. 최근 ${RWIS_FALLBACK_STEPS + 1}개 슬롯(${
      RWIS_FALLBACK_STEPS * RWIS_SLOT_MINUTES
    }분 전까지) 모두 비었습니다.`,
    { riskCd, latest: tm, tried }
  );
}

function levelCounts(levelsByLink, links) {
  const counts = [0, 0, 0, 0];
  let known = 0;
  let max = null;
  for (const link of links) {
    if (!levelsByLink.has(link)) continue;
    const level = levelsByLink.get(link);
    counts[level] += 1;
    known += 1;
    if (max === null || level > max) max = level;
  }
  return { level: max, counts: known ? counts : null, known, total: links.length };
}

function riskView(info) {
  return {
    level: info.level,
    levelName: info.level === null ? '결측' : LEVEL_NAME[info.level],
    levelDetail: info.level === null ? '등급 없음' : LEVEL_DETAIL[info.level],
    counts: info.counts, // [0단계,1단계,2단계,3단계] 링크 수
    knownLinks: info.known,
    totalLinks: info.total,
  };
}

async function loadRiskZones(env) {
  const zoneDefs = [];
  for (const zone of MASTER.zones) {
    for (const dir of RWIS_DIRS) {
      const id = conzoneIdFor(dir.code, zone.suffix);
      zoneDefs.push({ id, zone, dir });
    }
  }

  // 구간(conzone) 목록은 Map 이라 그대로 캐시에 넣으면 JSON 직렬화에서 {} 로 깨어집니다.
  // (엣지 캐시에서 되살아난 값에 .get 이 없어 'conzones.get is not a function' 으로 죽던 원인)
  // 캐시에는 [id, conzone] 배열로만 넣고, 읽을 때 Map 으로 되살립니다.
  const { data: conzoneRows } = await withCache('rwis:conzones:v2', CACHE_TTL.conzone, false, async () =>
    [...(await fetchConzones(env)).entries()]
  );
  const conzones = conzoneRows instanceof Map
    ? conzoneRows
    : new Map(Array.isArray(conzoneRows) ? conzoneRows : []);

  const wantedLinks = new Set();
  for (const def of zoneDefs) {
    const conzone = conzones.get(def.id);
    if (conzone) for (const link of conzone.links) wantedLinks.add(link);
  }

  return { zoneDefs, conzones, wantedLinks };
}

async function fetchRwisCollectionSlot(env, tm, riskCode, field, { checkPublication = true } = {}) {
  const metric = field.toLowerCase();
  const unavailable = `RWIS ${field} 대상 회차 미수신`;
  const pending = `RWIS ${field} 대상 회차 발행 대기`;
  const sourceUrl = String(env.RWIS_SOURCE_URL || '').trim();
  if (sourceUrl) {
    const data = await buildRwisFromSource(sourceUrl);
    const sourceTime = typeof data.tm === 'string' && riskCode === 'FR' ? data.tm : data.tm?.[riskCode];
    if (checkPublication && sourceTime && sourceTime < tm) throw httpError('RWIS_NOT_PUBLISHED', pending);
    if (sourceTime !== tm || data.stale) throw new Error(unavailable);
    return data.zones;
  }

  if (checkPublication && (await fetchRiskTm(env, riskCode)) < tm) {
    throw httpError('RWIS_NOT_PUBLISHED', pending);
  }
  const { zoneDefs, conzones, wantedLinks } = await loadRiskZones(env);
  const table = await fetchRiskTableSlot(env, riskCode, tm, field, wantedLinks);
  if (checkPublication && /^0*3$/.test(table.code) && table.empty) {
    throw httpError('RWIS_NOT_PUBLISHED', pending);
  }
  if (table.empty || (table.code && !/^0+$/.test(table.code))) {
    throw httpError('RWIS_SLOT_UNAVAILABLE', unavailable);
  }
  return zoneDefs.map(({ id, zone, dir }) => ({
    suffix: zone.suffix,
    dir: dir.code,
    [metric]: riskView(levelCounts(table.levels, conzones.get(id)?.links || []))
  }));
}

function fetchFsmCollectionSlot(env, tm, options) {
  return fetchRwisCollectionSlot(env, tm, 'FR', 'FSM', options);
}

function fetchVirCollectionSlot(env, tm, options) {
  return fetchRwisCollectionSlot(env, tm, 'VR', 'VIR', options);
}

async function buildRwisPayload(env) {
  const sourceUrl = String(env.RWIS_SOURCE_URL || '').trim();
  if (sourceUrl) return buildRwisFromSource(sourceUrl);

  const { zoneDefs, conzones, wantedLinks } = await loadRiskZones(env);

  const read = async (code, field) => {
    const deadline = Date.now() + RWIS_READ_BUDGET_MS;
    const latest = await fetchRiskTm(env, code, RWIS_READ_BUDGET_MS);
    return fetchRiskTable(env, code, latest, field, wantedLinks, deadline);
  };
  const [fr, vr] = await Promise.allSettled([read('FR', 'FSM'), read('VR', 'VIR')]);
  if (fr.status === 'rejected' && vr.status === 'rejected') throw fr.reason;
  const frTable = fr.value;
  const vrTable = vr.value;
  const empty = new Map();
  const frLevels = frTable?.levels || empty;
  const vrLevels = vrTable?.levels || empty;
  // tm 은 실제로 등급을 읽어 온 관측시각(후퇴했으면 그 슬롯)
  const frTm = frTable?.tm || null;
  const vrTm = vrTable?.tm || null;
  const metricStatus = result => result.status === 'fulfilled'
    ? { status: result.value.steps > 0 ? 'fallback' : 'current' }
    : { status: 'unavailable', error: result.reason?.code || 'UPSTREAM_UNAVAILABLE' };
  const sources = { FR: metricStatus(fr), VR: metricStatus(vr) };
  const partial = !frTable || !vrTable;

  const zones = zoneDefs.map(({ id, zone, dir }) => {
    const conzone = conzones.get(id) || null;
    const links = conzone ? conzone.links : [];
    const describeLinks = levels => ({
      ...riskView(levelCounts(levels, links)),
      linkGrades: links.map(link => [link, levels.get(link) ?? null]),
    });
    const fsm = describeLinks(frLevels);
    const vir = describeLinks(vrLevels);
    return {
      id,
      suffix: zone.suffix,
      name: conzone ? conzone.name || zone.name : zone.name,
      dir: dir.code,
      dirLabel: dir.label,
      dirShort: dir.short,
      startKm: zone.startKm,
      endKm: zone.endKm,
      lengthM: conzone ? conzone.len : null,
      linkCount: links.length,
      missing: !conzone,
      fsm,
      vir,
    };
  });

  const summary = {
    fsmMax: zones.reduce((m, z) => (z.fsm.level === null ? m : Math.max(m ?? 0, z.fsm.level)), null),
    virMax: zones.reduce((m, z) => (z.vir.level === null ? m : Math.max(m ?? 0, z.vir.level)), null),
    fsmZoneCounts: [0, 1, 2, 3].map((level) => zones.filter((z) => z.fsm.level === level).length),
    virZoneCounts: [0, 1, 2, 3].map((level) => zones.filter((z) => z.vir.level === level).length),
    missingZones: zones.filter((z) => z.missing).map((z) => z.id),
    zonesWithoutData: zones.filter((z) => !z.missing && z.fsm.level === null && z.vir.level === null).map((z) => z.id),
  };

  const alerts = zones
    .filter((z) => (z.fsm.level !== null && z.fsm.level >= 2) || (z.vir.level !== null && z.vir.level >= 2))
    .map((z) => ({
      id: z.id,
      name: z.name,
      dirLabel: z.dirLabel,
      fsm: z.fsm.level,
      vir: z.vir.level,
      text:
        `${z.name}(${z.dirLabel}) ` +
        [z.fsm.level >= 2 ? `도로살얼음 ${LEVEL_NAME[z.fsm.level]}` : null, z.vir.level >= 2 ? `가시거리 ${LEVEL_NAME[z.vir.level]}` : null]
          .filter(Boolean)
          .join(' · '),
    }));

  return {
    ok: true,
    kind: 'rwis',
    source: 'rwis.kma.go.kr 도로기상정보시스템',
    fetchedAt: new Date().toISOString(),
    cacheTtlSeconds: rwisCacheTtl({ partial, sources }),
    road: { no: ROAD.roadNo, n2: ROAD.roadNoN2, name: ROAD.name, range: MASTER.range },
    tm: { FR: frTm, VR: vrTm },
    tmLabel: { FR: formatTm(frTm), VR: formatTm(vrTm) },
    tmLatest: { FR: frTable?.latest || null, VR: vrTable?.latest || null },
    tmFallbackSteps: { FR: frTable?.steps ?? null, VR: vrTable?.steps ?? null },
    tmFallback: {
      FR: frTable?.steps > 0,
      VR: vrTable?.steps > 0,
      note:
        frTable?.steps > 0 || vrTable?.steps > 0
          ? `최신 기준시각 표가 아직 없어 ${RWIS_SLOT_MINUTES}분 단위로 직전 슬롯을 씁니다.`
          : null,
    },
    sources,
    partial,
    levelNames: LEVEL_NAME,
    levelDetails: LEVEL_DETAIL,
    summary,
    alerts,
    zones,
  };
}

/**
 * 사전 계산 JSON(RWIS_SOURCE_URL) 사용 경로.
 * 표 전체(약 2.8MB×2) 파싱을 Worker가 하지 않으므로 무료 플랜 CPU 한도에서도 안전합니다.
 * JSON 형식은 tools/rwis_export.py 출력(= /api/rwis 응답 형태)과 같습니다.
 */
async function buildRwisFromSource(sourceUrl) {
  const json = await fetchJson(sourceUrl, {}, UPSTREAM_TIMEOUT_MS, 'RWIS_SOURCE_URL');
  const zones = json && json.zones;
  if (!Array.isArray(zones) || zones.length === 0 || !json.tm) {
    throw httpError('RWIS_SOURCE_BAD_SHAPE', 'RWIS_SOURCE_URL 응답이 예상 형식(16개 zones + tm)이 아닙니다.', {
      got: json ? Object.keys(json) : null,
    });
  }
  return {
    ...json,
    ok: true,
    kind: 'rwis',
    via: 'source-url',
    source: json.source || 'RWIS_SOURCE_URL(사전 계산)',
    fetchedAt: json.generatedAt || new Date().toISOString(),
  };
}

/** 202611210020 → 2026-11-21 00:20 (KST) */
function formatTm(tm) {
  const s = String(tm || '');
  if (!/^\d{12}$/.test(s)) return s;
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(8, 10)}:${s.slice(10, 12)}`;
}

/* ─────────────────────── 스트림 주소 (/api/stream) ─────────────────────── */

async function buildStreamPayload(cctvId) {
  const url = `${ROADPLUS_ENDPOINT}?cctvId=${encodeURIComponent(cctvId)}`;
  const json = await fetchJson(url, {}, ROADPLUS_TIMEOUT_MS, '로드플러스 CCTV API', 1);
  const info = json && Array.isArray(json.cctvInfo) ? json.cctvInfo[0] : null;
  if (!info || !info.CCTVURL) {
    throw httpError('STREAM_NOT_FOUND', '로드플러스에서 이 CCTV의 영상 주소를 받지 못했습니다.', {
      cctvId,
      got: json ? Object.keys(json) : null,
    });
  }
  return {
    ok: true,
    kind: 'stream',
    cctvId,
    name: firstString(info, ['CCTV_NM']),
    streamUrl: firstString(info, ['CCTVURL']),
    snapshotUrl: firstString(info, ['NOWCCTVIMG']),
    prev: { cctvId: firstString(info, ['PREV_CCTV_ID']), name: firstString(info, ['PREVCCTVNM']) },
    next: { cctvId: firstString(info, ['NEXT_CCTV_ID']), name: firstString(info, ['NEXTCCTVNM']) },
    camId: toNumber(info.CAMRID),
    fetchedAt: new Date().toISOString(),
    cacheTtlSeconds: CACHE_TTL.stream,
  };
}

/* ─────────────────────────── 핸들러 ─────────────────────────── */

function errorPayload(err, kind) {
  const code = (err && err.code) || 'UNKNOWN_ERROR';
  return {
    ok: false,
    kind,
    error: code,
    message: (err && err.message) || '알 수 없는 오류',
    detail: (err && err.detail) || null,
    at: new Date().toISOString(),
  };
}

function hintsFor(code, kind) {
  if (kind === 'cctv') {
    if (code === 'ITS_API_KEY_MISSING') return 'Worker 시크릿 ITS_API_KEY를 설정한 뒤 다시 호출하세요. (wrangler secret put ITS_API_KEY)';
    return 'Cloudflare Workers에서 openapi.its.go.kr:9443 연결이 막히는 경우가 있습니다. 그때는 NAS나 GitHub Actions에서 같은 JSON을 주기적으로 받아 KV/R2/정적 호스팅에 올리고, Worker 환경변수 CCTV_SOURCE_URL 에 그 주소를 지정하세요. (README.md 참고)';
  }
  if (kind === 'rwis') {
    return 'rwis.kma.go.kr 응답이 일시적으로 비어 있을 수 있습니다. 잠시 뒤 ?refresh=1 로 다시 호출해 보세요. 계속 실패하면 RWIS_BASE 환경변수와 기상청 점검 공지를 확인하세요. (무료 플랜 CPU 한도가 걱정되면 tools/rwis_export.py + RWIS_SOURCE_URL 방식을 쓰세요 — README 4장)';
  }
  return null;
}

async function handleCctv(url, env) {
  const refresh = isRefresh(url);
  try {
    const { data, cache } = await withCache('cctv:v2', CACHE_TTL.cctv, refresh, () => buildCctvPayload(env));
    return jsonResponse({ ...data, cache }, 200, {
      'X-Cache': cache,
      'Cache-Control': `public, max-age=${CACHE_TTL.cctv}`,
    });
  } catch (err) {
    const code = (err && err.code) || 'UNKNOWN_ERROR';
    const status = code === 'ITS_API_KEY_MISSING' ? 500 : 502;
    return jsonResponse(
      { ...errorPayload(err, 'cctv'), hint: hintsFor(code, 'cctv') },
      status,
      { 'X-Cache': 'BYPASS' }
    );
  }
}

async function handleRwis(url, env) {
  const refresh = isRefresh(url);
  try {
    const { data, cache } = await readCachedRwis(env, refresh);
    return jsonResponse({ ...data, cache }, 200, {
      'X-Cache': cache,
      'Cache-Control': `public, max-age=${rwisCacheTtl(data)}`,
    });
  } catch (err) {
    const code = (err && err.code) || 'UNKNOWN_ERROR';
    return jsonResponse(
      { ...errorPayload(err, 'rwis'), hint: hintsFor(code, 'rwis') },
      502,
      { 'X-Cache': 'BYPASS' }
    );
  }
}

function rwisCacheTtl(data) {
  if (data.partial) return RWIS_PARTIAL_TTL_SECONDS;
  // A table published after the first lookup can replace a fallback sooner.
  if (data.sources?.VR?.status === 'fallback' || data.sources?.FR?.status === 'fallback') return 45;
  return CACHE_TTL.rwis;
}

function readCachedRwis(env, refresh) {
  return withCache('rwis:v5:all', rwisCacheTtl, refresh, () => buildRwisPayload(env));
}

async function handleStatus(url, env) {
  const refresh = isRefresh(url);
  const [cctvResult, rwisResult] = await Promise.allSettled([
    withCache('cctv:v2', CACHE_TTL.cctv, refresh, () => buildCctvPayload(env)),
    readCachedRwis(env, refresh),
  ]);

  const errors = {};
  let cctv = null;
  let rwis = null;

  if (cctvResult.status === 'fulfilled') {
    cctv = { ...cctvResult.value.data, cache: cctvResult.value.cache };
  } else {
    const err = cctvResult.reason;
    errors.cctv = { ...errorPayload(err, 'cctv'), hint: hintsFor((err && err.code) || '', 'cctv') };
  }

  if (rwisResult.status === 'fulfilled') {
    rwis = { ...rwisResult.value.data, cache: rwisResult.value.cache };
  } else {
    const err = rwisResult.reason;
    errors.rwis = { ...errorPayload(err, 'rwis'), hint: hintsFor((err && err.code) || '', 'rwis') };
  }

  const ok = Boolean(cctv || rwis);
  return jsonResponse(
    {
      ok,
      version: VERSION,
      fetchedAt: new Date().toISOString(),
      master: { route: MASTER.route, no: MASTER.routeNo, range: MASTER.range, zones: MASTER.zones },
      cctv,
      rwis,
      errors,
    },
    ok ? 200 : 502,
    { 'X-Cache': refresh ? 'REFRESH' : 'MIXED' }
  );
}

async function handleStream(url, env) {
  const cctvId = String(url.searchParams.get('cctvId') || '').trim().toLowerCase();
  if (!/^cctv\d{8}$/.test(cctvId)) {
    return jsonResponse(
      {
        ok: false,
        kind: 'stream',
        error: 'INVALID_CCTV_ID',
        message: 'cctvId는 cctv + 8자리 숫자 형식이어야 합니다. 예: ?cctvId=cctv00005751',
      },
      400
    );
  }

  const refresh = isRefresh(url);
  try {
    const { data, cache } = await withCache(`stream:v1:${cctvId}`, CACHE_TTL.stream, refresh, () =>
      buildStreamPayload(cctvId)
    );
    return jsonResponse({ ...data, cache }, 200, {
      'X-Cache': cache,
      'Cache-Control': `public, max-age=${CACHE_TTL.stream}`,
    });
  } catch (err) {
    return jsonResponse(
      {
        ...errorPayload(err, 'stream'),
        hint: '로드플러스 CCTV API가 일시적으로 응답하지 않을 수 있습니다. 잠시 뒤 다시 시도하세요.',
      },
      502,
      { 'X-Cache': 'BYPASS' }
    );
  }
}

function handleIndex(env) {
  const cameraCount = MASTER.points.reduce((sum, p) => sum + p.cams.length, 0);
  return jsonResponse({
    ok: true,
    service: '광주대구선 CCTV + RWIS 통합 Worker',
    version: VERSION,
    route: { name: MASTER.route, no: MASTER.routeNo, range: MASTER.range },
    master: { points: MASTER.points.length, cameras: cameraCount, rwisZones: MASTER.zones.length * RWIS_DIRS.length },
    endpoints: {
      'GET /api/status': 'CCTV(123대) + RWIS(16개 구간) 통합 응답 (권장)',
      'GET /api/cctv': 'ITS Open API CCTV 목록 + 123대 마스터 매칭 (15분 캐시)',
      'GET /api/cctv?refresh=1': '캐시를 무시하고 ITS에서 즉시 갱신',
      'GET /api/rwis': 'RWIS 도로살얼음(FSM)·가시거리(VIR) 16개 구간 등급 (5분 캐시)',
      'GET /api/rwis?refresh=1': 'RWIS 캐시 무시',
      'GET /api/stream?cctvId=cctv00005751': '로드플러스 CCTV HLS 주소 + 스냅샷 (2분 캐시)',
      'OPTIONS *': 'CORS preflight',
    },
    coverage: BOUNDS,
    env: {
      ITS_API_KEY: Boolean(String(env.ITS_API_KEY || '').trim()),
      CCTV_SOURCE_URL: Boolean(String(env.CCTV_SOURCE_URL || '').trim()),
      RWIS_SOURCE_URL: Boolean(String(env.RWIS_SOURCE_URL || '').trim()),
      RWIS_BASE: String(env.RWIS_BASE || 'https://rwis.kma.go.kr'),
      rwisMode: String(env.RWIS_SOURCE_URL || '').trim() ? 'source-url(사전 계산 JSON)' : 'direct(3단계 API 직접 호출)',
    },
  });
}

let nationwidePending;
const nationwideKey = 'rwis:nationwide:fsm:v1';

async function readNationwideRisk(env) {
  const cached = await cacheRead(nationwideKey);
  if (cached) return cached;
  nationwidePending ??= (async () => {
    const previous = await cacheRead(`${nationwideKey}:last`);
    const deadline = Date.now() + 14000;
    for (let attempt = 0; ; attempt++) {
      try {
        const tm = await fetchRiskTm(env, 'FR', Math.min(4500, deadline - Date.now()));
        const tmKst = `${tm.slice(0, 4)}-${tm.slice(4, 6)}-${tm.slice(6, 8)}T${tm.slice(8, 10)}:${tm.slice(10, 12)}:00+09:00`;
        if (previous && previous.tmKst > tmKst) throw httpError('RWIS_SLOT_REGRESSED', '전국 RWIS 기준시각 지연');
        let data = previous;
        if (previous?.tmKst !== tmKst) {
          const budget = deadline - Date.now();
          if (budget < 500) throw httpError('RWIS_SLOT_UNAVAILABLE', '전국 RWIS 조회 지연');
          const table = await fetchRiskTableSlot(env, 'FR', tm, 'FSM', null, Math.min(12000, budget));
          if (!table.complete || table.empty || !table.levels.size || (table.code && !/^0+$/.test(table.code))) {
            throw httpError('RWIS_SLOT_UNAVAILABLE', '전국 RWIS 위험등급 표 미수신');
          }
          data = { ok: true, tmKst, levels: Object.fromEntries(table.levels) };
          await cacheWrite(`${nationwideKey}:last`, data, 3600);
        }
        await cacheWrite(nationwideKey, data, 60);
        return data;
      } catch (error) {
        if (!attempt && !error.retryAt && Date.now() + 3000 < deadline) {
          await new Promise(resolve => setTimeout(resolve, 750));
          if (Date.now() + 1000 < deadline) continue;
        }
        const age = Date.now() - Date.parse(previous?.tmKst);
        if (!previous?.ok || !(age >= 0 && age <= 45 * 60000)) throw error;
        // Do not extend the last-good TTL or announce a cached risk as new.
        return { ...previous, stale: true, servedFromLastGood: true, sourceError: error.code || 'UPSTREAM_ERROR' };
      }
    }
  })().finally(() => { nationwidePending = null; });
  return nationwidePending;
}

async function handleNationwideRisk(env) {
  try {
    const result = await readNationwideRisk(env);
    return jsonResponse(result, 200, {
      'Cache-Control': result.stale ? 'no-store' : 'public, max-age=30, s-maxage=60',
    });
  } catch (err) {
    return jsonResponse(errorPayload(err, 'rwis'), 502, { 'Cache-Control': 'no-store' });
  }
}

function stationValue(raw, min, max) {
  if (raw == null || String(raw).trim() === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= min && value <= max ? value : null;
}

async function handleNationwideObservations(env) {
  try {
    const { data } = await withCache('rwis:nationwide:observations:v3', 60, false, async () => {
      const result = await postForm(
        `${rwisBase(env)}/ops/gis/getRoadTxtDataList.do`,
        { condition: '', keyword: '', excludeNamhae: 'false' },
        4500,
        'RWIS 전국 도로기상관측'
      );
      if (result?.success !== true || !Array.isArray(result.data)) {
        throw httpError('RWIS_OBS_UNAVAILABLE', '전국 도로기상관측 자료 미수신');
      }
      const stations = result.data.flatMap(row => {
        const [lat, lon] = [Number(row.lat), Number(row.lon)];
        const time = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(row.tm);
        const roadTemp = stationValue(row.tr1, -70, 90);
        const airTemp = stationValue(row.ta, -70, 70);
        const humidity = stationValue(row.hm, 0, 100);
        if (!(lat >= 32 && lat <= 40 && lon >= 124 && lon <= 132) ||
            !row.roadNm || !row.stnId || !time || (roadTemp === null && airTemp === null && humidity === null)) return [];
        const [, year, month, day, hour, minute] = time;
        const observedAt = `${year}-${month}-${day}T${hour}:${minute}:00+09:00`;
        return [{
          id: String(row.stnId), name: row.stnKo || String(row.stnId), road: row.roadNm,
          area: typeof row.areaName === 'string' ? row.areaName.trim() : '',
          lat, lon, observedAt, roadTemp, airTemp, humidity,
        }];
      });
      return { ok: true, stations };
    });
    return jsonResponse(data, 200, { 'Cache-Control': 'public, max-age=30, s-maxage=60' });
  } catch (err) {
    return jsonResponse(errorPayload(err, 'rwis'), 502);
  }
}

const rwisWorker = {
  async fetch(request, env = {}) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...CORS_HEADERS, 'Content-Length': '0' } });
    }

    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse(
        { ok: false, error: 'METHOD_NOT_ALLOWED', message: 'GET과 OPTIONS만 지원합니다.' },
        405,
        { Allow: 'GET, HEAD, OPTIONS' }
      );
    }

    if (path === '/api/cctv') return handleCctv(url, env);
    if (path === '/api/rwis') return handleRwis(url, env);
    if (path === '/nationwide') return handleNationwideRisk(env);
    if (path === '/observations') return handleNationwideObservations(env);
    if (path === '/api/status') return handleStatus(url, env);
    if (path === '/api/stream') return handleStream(url, env);
    if (path === '/' || path === '') return handleIndex(env);

    return jsonResponse(
      { ok: false, error: 'NOT_FOUND', message: `${path} 경로는 없습니다. /api/status, /api/cctv, /api/rwis, /api/stream 을 사용하세요.` },
      404
    );
  },
};

/**
 * bionda/cloudflare/worker.js 의 /rwis 프리픽스 라우터가 호출하는 진입점.
 * (/rwis/api/status 처럼 프리픽스가 제거된 요청이 들어옵니다.)
 */
async function handleRwisFetch(request, env = {}, ctx = null) {
  return rwisWorker.fetch(request, env);
}

// 이 파일만 따로 배포(단독 Worker)할 때를 위해 기본 export 도 그대로 둡니다.

return { fetchFsmCollectionSlot, fetchVirCollectionSlot, handleRwisFetch };
})();

const RWIS_SECTIONS = [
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
const ZONE_INTEGRATION_MAP = {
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
const WATCH_WARNING_REGIONS = [
  { id: 'hamyang', name: '함양중부', countyName: '함양군', shortName: '함양중부', zoneSuffix: '160', regId: 'L1083210', parentRegId: 'L1083200', lat: 35.566, lon: 127.774 },
  { id: 'geochang', name: '거창군남부', countyName: '거창군', shortName: '거창군남부', zoneSuffix: '170', regId: 'L1083320', parentRegId: 'L1083300', lat: 35.644, lon: 127.910 },
  { id: 'hapcheon', name: '합천군서북부', countyName: '합천군', shortName: '합천군서북부', zoneSuffix: '190', regId: 'L1083410', parentRegId: 'L1083400', lat: 35.706, lon: 128.168 },
  { id: 'goryeong', name: '고령군', countyName: '고령군', shortName: '고령군', zoneSuffix: '210', regId: 'L1070800', parentRegId: 'L1070800', lat: 35.728, lon: 128.263 },
  { id: 'dalseong', name: '달성군남부', countyName: '달성군', shortName: '달성군남부', zoneSuffix: '230', regId: 'L1140220', parentRegId: 'L1140200', lat: 35.697, lon: 128.447 }
];

function matchWatchedWarningZone(warning) {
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
function mergeRoadReadings(previous, next, now = Date.now()) {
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
function summarizeRoadObservations(ro, nowMs = Date.now()) {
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

function summarizeRoadFetchFailure(previous, error, now = Date.now()) {
  const report = summarizeRoadObservations({ ...previous, stale: true, servedFromLastGood: true }, now);
  const usable = Boolean(report.branchStationsActive && !report.expired);
  return {
    ...(usable ? report : { status: 'critical' }), servedFromLastGood: usable, error,
    reasonCodes: ['ROAD_OBS_FETCH_FAILED', ...(usable ? report.reasonCodes : [])]
  };
}

function summarizeRwisHealth(raw, nowMs = Date.now()) {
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

function summarizeAlertCollector(report, nowMs = Date.now()) {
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

function isWarningNoticeClear(event) {
  return ['해제', '대치해제', '변경해제'].includes(event.action);
}

function warningNoticeTimeLabel(event) {
  if (event.action === '해제' && event.level === '예비특보') return '취소';
  return isWarningNoticeClear(event) ? '해제' : '발효';
}

function warningNoticeTitle(event, now = Date.now()) {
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

function isReplacedWarningNotice(event, notices) {
  return event.action === '대치해제' && notices.some(replacement =>
    replacement.previousLevel === event.level && replacement.regionCode === event.regionCode
    && replacement.kind === event.kind && replacement.announcedAt === event.announcedAt);
}

const WEB_ALERT_CATEGORIES = [
  { id: 'ice', label: '도로살얼음' },
  { id: 'warning', label: '기상특보' },
  { id: 'briefing', label: '18시 브리핑' }
];

function groupBranchNotices(notices) {
  const groups = new Map();
  for (const n of notices) {
    const key = [n.announcedAt, n.effectiveAt, n.kind, n.level, n.action, n.previousLevel].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(n);
  }
  return [...groups.values()];
}

function branchNoticeText(notices, now) {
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
function separateWarningProbe(probe, collector, now = Date.now()) {
  const head = collector?.sources?.warnings;
  const checked = Date.parse(probe?.checkedAt);
  if (!probe?.stale || !probe.fromCollector || collector?.currentStatus !== 'healthy'
      || collector.backlogStatus !== 'healthy' || head?.status !== 'complete' || head.stale
      || checked !== head.lastCompleteAt || checked > now || now - checked > 180000) return probe;
  return { ...probe, status: 'healthy', probeStatus: 'degraded', collectorVerified: true };
}

function summarizeServiceHealth(pipelines) {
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

const pushEncoder = new TextEncoder();

function pushBytes(...parts) {
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

function pushDecode(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new TypeError('base64url');
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
}

function pushEncode(value) {
  return btoa(String.fromCharCode(...new Uint8Array(value))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function pushEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return null;
  try {
    const url = new URL(endpoint);
    const host = url.hostname;
    const official = host === 'fcm.googleapis.com' || host === 'updates.push.services.mozilla.com'
      || host === 'web.push.apple.com' || /^(?:[a-z0-9-]+\.)+notify\.windows\.com$/.test(host);
    return official && url.protocol === 'https:' && !url.port && !url.username && !url.password
      && !url.hash && url.pathname.length > 1 ? url : null;
  } catch {
    return null;
  }
}

async function validatePushSubscription(value) {
  const endpoint = pushEndpoint(value?.endpoint);
  if (!endpoint) return null;
  try {
    const receiver = pushDecode(value.keys.p256dh);
    const auth = pushDecode(value.keys.auth);
    if (receiver.length !== 65 || receiver[0] !== 4 || auth.length !== 16) return null;
    await crypto.subtle.importKey('raw', receiver, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    return { endpoint: endpoint.href, keys: { p256dh: pushEncode(receiver), auth: pushEncode(auth) } };
  } catch {
    return null;
  }
}

async function pushHKDF(ikm, salt, info, bytes) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8));
}

// RFC 8291 single-record aes128gcm with RFC 8188 framing.
async function encryptWebPush(subscription, payload) {
  const receiver = pushDecode(subscription.keys.p256dh);
  const auth = pushDecode(subscription.keys.auth);
  const data = pushEncoder.encode(JSON.stringify(payload));
  if (data.length > 3993) throw new RangeError('push payload');
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const sender = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const publicKey = await crypto.subtle.importKey('raw', receiver, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const secret = await crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, pair.privateKey, 256);
  const ikm = await pushHKDF(secret, auth, pushBytes(pushEncoder.encode('WebPush: info\0'), receiver, sender), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const aes = await pushHKDF(ikm, salt, pushEncoder.encode('Content-Encoding: aes128gcm\0'), 16);
  const iv = await pushHKDF(ikm, salt, pushEncoder.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', aes, 'AES-GCM', false, ['encrypt']);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, pushBytes(data, Uint8Array.of(2))));
  return pushBytes(salt, Uint8Array.of(0, 0, 16, 0, sender.length), sender, encrypted);
}

async function loadVapid(env) {
  if (!env.WEB_PUSH_VAPID_PUBLIC || !env.WEB_PUSH_VAPID_PRIVATE_JWK ||
      !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(env.WEB_PUSH_VAPID_SUBJECT || '')) return null;
  try {
    const jwk = JSON.parse(env.WEB_PUSH_VAPID_PRIVATE_JWK);
    const publicKey = pushEncode(pushBytes(Uint8Array.of(4), pushDecode(jwk.x), pushDecode(jwk.y)));
    if (publicKey !== env.WEB_PUSH_VAPID_PUBLIC || pushDecode(publicKey).length !== 65) return null;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    return { key, publicKey, subject: env.WEB_PUSH_VAPID_SUBJECT };
  } catch {
    return null;
  }
}

async function pushAuthorization(vapid, audience, now) {
  const header = pushEncode(pushEncoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claim = pushEncode(pushEncoder.encode(JSON.stringify({
    aud: audience, exp: Math.floor(now / 1000) + 3600, sub: vapid.subject
  })));
  const unsigned = `${header}.${claim}`;
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, vapid.key, pushEncoder.encode(unsigned));
  return `vapid t=${unsigned}.${pushEncode(signature)}, k=${vapid.publicKey}`;
}

async function sendWebPush(vapid, subscription, payload, now, expiresAt, topic, canTransmit = () => true) {
  const endpoint = pushEndpoint(subscription.endpoint);
  if (!endpoint) return { state: 'permanent_failure', code: 'invalid_endpoint' };
  const [body, authorization] = await Promise.all([
    encryptWebPush(subscription, payload), pushAuthorization(vapid, endpoint.origin, now)
  ]);
  const ttl = Math.floor((expiresAt - Date.now()) / 1000);
  if (ttl < 1) return { state: 'expired', code: 'ttl' };
  if (!canTransmit()) return { state: 'cancelled', code: 'state_changed' };
  let status;
  let retryAfter;
  try {
    const response = await fetch(endpoint.href, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000), body,
      headers: { Authorization: authorization, 'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream', TTL: String(ttl), Topic: topic,
        Urgency: payload.level === 3 ? 'high' : 'normal' }
    });
    status = response.status;
    retryAfter = response.headers.get('Retry-After');
    await response.body?.cancel().catch(() => {});
  } catch {
    return { state: 'result_unknown', code: 'transport_unknown' };
  }
  if (status >= 200 && status < 300) return { state: 'accepted' };
  if (status === 404 || status === 410) return { state: 'permanent_failure', code: 'endpoint_gone' };
  if (status === 401 || status === 403) return { state: 'permanent_failure', code: 'push_auth' };
  if (status === 429 || status >= 500) {
    const retryAt = retryAfter && /^\d+$/.test(retryAfter) ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter || '');
    return { state: 'retry_wait', code: `http_${status}`, retryAt: Number.isFinite(retryAt) ? retryAt : null };
  }
  return { state: 'permanent_failure', code: `http_${status}` };
}


const ROAD_PUSH_POLICY = '012-ice-both-v1';
const PUSH_SECTIONS = new Map(RWIS_SECTIONS.map(section => [section.suffix, section]));
const pushMinute = 60000;

// Match the shared dashboard's published-slot windows, including FSM's normal +9 min publication wait.
const sourceWindow = { FSM: 14 * pushMinute, FRG: 12 * pushMinute };
const PUSH_FAILURE_GAP = 15 * pushMinute;

function roadPushObservation(zone, section, now) {
  if (!Number.isInteger(zone?.level) || zone.level < 0 || zone.level > 3 ||
      !Object.hasOwn(sourceWindow, zone.source) || !Number.isFinite(zone.slot) ||
      !Number.isFinite(zone.receivedAt) || zone.slot > now || zone.receivedAt > now ||
      zone.held || zone.referenceOnly || (zone.level >= 2 && zone.notifiable === false && !zone.recoveryBaseline) || now - zone.slot >= sourceWindow[zone.source] ||
      (zone.level < 2 && !zone.complete)) return null;
  return {
    ...(zone.recoveryBaseline ? { recoveryBaseline: true } : {}),
    section, level: zone.level, slot: zone.slot, source: zone.source, receivedAt: zone.receivedAt,
    expiresAt: Math.min(zone.slot + sourceWindow[zone.source], zone.receivedAt + 10 * pushMinute),
    snapshotId: zone.snapshotId, complete: zone.complete, routeId: zone.routeId ?? '012', directionScope: 'both',
    sourceRevision: zone.sourceRevision ?? null, quality: zone.quality ?? (zone.complete ? 'complete' : 'partial'),
    reason: zone.reason ?? (zone.source === 'FSM' ? 'fsm_preferred' : 'fsm_both_unavailable')
  };
}

function roadPushTransition(previous, observation, now) {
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
  const event = trusted && !observation.recoveryBaseline && (raised || reduced || cleared) && observation.expiresAt > now;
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

function warningPushEvent(notice, receivedAt) {
  const expiresAt = notice.announcedAt + 30 * pushMinute;
  if (expiresAt <= receivedAt) return null;
  return {
    id: 'warning-' + notice.key.replaceAll('|', '-'), kind: 'warning', notice,
    slot: notice.announcedAt, receivedAt, detectedAt: receivedAt, expiresAt
  };
}

function roadPushPayload(event) {
  if (event.kind === 'warning') return {
    v: 1, id: event.id, kind: 'warning', at: event.slot, expiresAt: event.expiresAt,
    ...branchNoticeText(event.notices || [event.notice], event.detectedAt)
  };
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


const branchClock = time => new Date(time + 9 * 3600000).toISOString().slice(11, 16);
const branchGrade = ['안전', '관심', '주의', '위험'];
const branchCategories = { ice: '도로살얼음', warning: '기상특보', briefing: '매일 18시 브리핑' };

function branchSnapshot(zones, now, sections = [...PUSH_SECTIONS.keys()]) {
  const rows = [];
  const missing = [];
  for (const section of sections) {
    const zone = zones[section];
    const obs = roadPushObservation(zone, section, now);
    if (!obs?.complete || obs.expiresAt <= now) missing.push({ section, last: zone?.slot ?? null });
    if (obs && obs.expiresAt > now) rows.push(obs);
  }
  const peak = Math.max(0, ...rows.map(row => row.level));
  const risk = rows.filter(row => row.level === peak && peak >= 2);
  const relevant = risk.length ? risk : rows;
  return { rows, missing, peak, risk, total: sections.length, slot: relevant.length ? Math.max(...relevant.map(row => row.slot)) : null };
}

function branchTransition(previous, snapshot) {
  const grades = { ...previous?.grades };
  for (const row of snapshot.rows) {
    const old = grades[row.section];
    if (old && (row.slot < old.slot || (row.slot === old.slot && row.level !== old.level))) continue;
    if (row.complete || row.level >= (old?.level ?? 0)) grades[row.section] = { slot: row.slot, level: row.level };
  }
  const highest = Math.max(0, ...Object.values(grades).map(row => row.level));
  const peak = highest >= 2 ? Math.max(previous?.peak ?? 0, highest) : highest;
  const raised = snapshot.peak >= 2 && snapshot.peak === peak && peak > (previous?.peak ?? 0)
    && snapshot.rows.some(row => row.level === peak && !row.recoveryBaseline);
  return { grades, peak, raised };
}

function branchStationIds(snapshot) {
  const ids = new Set();
  for (const { section } of snapshot.risk.length ? snapshot.risk : snapshot.rows) {
    const { stnIds, nearStnIds } = ZONE_INTEGRATION_MAP[section];
    for (const id of stnIds.length ? stnIds : nearStnIds) ids.add(id);
  }
  return ids;
}

function branchWeather(snapshot, context, now) {
  const ids = branchStationIds(snapshot);
  const rows = (context.stations || []).filter(row => {
    const age = now - Date.parse(row.time);
    return ids.has(String(row.stnId)) && age >= 0 && age <= 10 * 60000;
  });
  const min = key => {
    const values = rows.map(row => row[key]).filter(Number.isFinite);
    return values.length ? Math.min(...values).toFixed(1).replace('-', '−') + '°C' : '미수신';
  };
  const age = now - Date.parse(context.precipitation?.time);
  const precip = age >= 0 && age <= 90 * 60000 ? context.precipitation.description : '';
  return { temperatures: '🌡️ 관측 최저 노면 ' + min('roadTemp') + ' · 기온 ' + min('temp'),
    precipitation: precip ? ' (' + precip + ')' : '',
    time: rows.length ? branchClock(Math.max(...rows.map(row => Date.parse(row.time)))) : '미수신' };
}

function branchWarning(context) {
  if (!Array.isArray(context.warnings)) return '';
  const rank = { 경보: 3, 주의보: 2, 예비특보: 1 };
  const items = context.warnings.filter(w => !w.missingSince && (!w.isFutureEffective || w.level === '예비특보'))
    .sort((a, b) => rank[b.level] - rank[a.level] || a.priorityScore - b.priorityScore);
  const top = items[0];
  if (!top) return '';
  const regions = [...new Set(items.filter(w => w.kind === top.kind && w.level === top.level).map(w => w.region))];
  const icon = { 호우: '🌧️', 대설: '🌨️' }[top.kind] || '⚠️';
  return icon + ' ' + top.title + (top.level === '예비특보' ? ' 발표' : ' 발효 중') + ' · ' + regions.join(' · ');
}

function branchPayload(event, snapshot, categories, context, now) {
  const { peak, risk, missing } = snapshot;
  const total = snapshot.total;
  const coverage = missing.length ? '관할 ' + total + '구간 중 ' + (total - missing.length) + '구간 확인'
    : '관할 ' + total + '구간 모두 확인';
  const selected = Object.keys(branchCategories).filter(id => categories.includes(id)).map(id => branchCategories[id]);
  const isTest = event.kind === 'test';
  const welcome = event.kind === 'welcome';
  const daily = event.kind === 'briefing';
  const active = risk.length > 0 && (categories.includes('ice') || daily);
  const desc = '살얼음 ' + branchGrade[peak];
  const icon = peak === 3 ? '🚨' : '⚠️';
  const weather = branchWeather(snapshot, context, now);
  const warning = categories.includes('warning') || daily ? branchWarning(context) : '';
  const lines = [];
  let title;
  if (active) {
    if (isTest) title = '🔔 [시험] 고령지사 현재 ' + desc + ' · ' + risk.length + '구간';
    else if (welcome) title = icon + ' 고령지사 알림 시작 · 현재 ' + desc + ' ' + risk.length + '구간';
    else if (daily) title = '🌙 고령지사 18시 브리핑 · ' + desc + ' ' + risk.length + '구간' + (event.ongoing ? ' 지속' : '');
    else title = icon + ' 고령지사 도로' + desc + (peak === 3 && event.from === 2 ? ' 격상' : '') + ' · ' + risk.length + '구간';
    lines.push('🛣️ 광주대구선 ' + PUSH_SECTIONS.get(risk[0].section).name + (risk.length > 1 ? ' 외 ' + (risk.length - 1) + '구간' : ''));
    lines.push((!isTest && warning) || weather.temperatures + (isTest ? '' : weather.precipitation));
    if (missing.length) lines.push(coverage + ' · ' + missing.length + '구간 확인 지연');
    lines.push(isTest ? '⏰ ' + branchClock(snapshot.slot) + ' 기준 상황입니다. 알림을 누르면 해당 구간을 엽니다.'
      : daily ? '✔️ 야간 근무 전 ' + branchGrade[peak] + ' 구간의 노면 상태를 확인하세요.'
      : welcome && peak === 3 ? '✔️ 위험 구간의 위치·온도·노면 상태를 확인하세요.'
      : peak === 3 ? '❗ 위험 구간에 즉시 살포작업을 수행하세요.' : '✔️ 주의 구간의 위치·온도·노면 상태를 확인하세요.');
  } else {
    title = isTest ? '🔔 [시험] 고령지사 알림이 도착했습니다' : welcome ? '🔔 고령지사 알림이 켜졌습니다'
      : '🌙 고령지사 18시 브리핑 · ' + (missing.length ? missing.length + '구간 확인 지연' : '주의·위험 없음');
    if (welcome) lines.push('받을 알림 · ' + selected.join(', '));
    if (categories.includes('ice') || daily) {
      if (missing.length) {
        lines.push(coverage + (snapshot.rows.length ? ' · 확인된 구간에는 주의·위험 없음' : ' · 위험 여부 확인 대기'));
        const latest = Math.max(...missing.map(row => row.last ?? -Infinity));
        lines.push(missing.length + '구간 확인 지연' + (Number.isFinite(latest) ? ' · 마지막 자료 ' + branchClock(latest) : ''));
        if (daily) lines.push('🗺️ 지도를 열어 해당 구간과 마지막 관측 시각을 확인하세요.');
      } else if (daily) {
        lines.push(coverage + ' · ' + (warning || (context.warnings && !context.warnings.some(n => n.missingSince) ? '발효 중인 기상특보 없음' : '기상특보 확인 지연')), weather.temperatures);
        const source = [...new Set(snapshot.rows.map(row => row.source))].join('/');
        lines.push('살얼음 ' + branchClock(snapshot.slot) + ' 기준 (' + source + ') · 도로관측 ' + weather.time);
      } else lines.push('현재 ' + coverage + ' · 살얼음 주의·위험 없음');
    }
    if (isTest) lines.push('수신 설정 · 도로살얼음 ' + (categories.includes('ice') ? '켜짐' : '꺼짐') + ' · 기상특보 ' + (categories.includes('warning') ? '켜짐' : '꺼짐'));
  }
  // Keep v1 kinds readable by service workers already installed on closed devices.
  return { v: 1, id: event.id, kind: event.kind === 'branch' ? 'raised' : 'test', branch: true,
    section: active ? risk[0].section : null, level: peak, from: event.from ?? 0,
    at: event.slot ?? now, expiresAt: event.expiresAt, title, body: lines.join('\n') };
}


const pushDay = 86400000;
const pushMaxInstallations = 500;
const pushAttempts = 3;
const pushRetention = 30 * pushDay;
const pushDurationOptions = [8, 12, 24, 72, null];
const allPushCategories = WEB_ALERT_CATEGORIES.map(category => category.id);
const icePushEvent = event => ['raised', 'reduced', 'cleared'].includes(event.kind);
const pushApiHeaders = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const pushJson = (data, status = 200) => Response.json(data, { status, headers: pushApiHeaders });
const pushError = (code, status) => pushJson({ ok: false, code }, status);
const pushHash = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
  byte => byte.toString(16).padStart(2, '0')).join('');

function pushMode(env) {
  if (env.ROAD_WEB_PUSH === 'live' && env.ALERT_COLLECTION_READS === '1' && env.ROAD_WEB_PUSH_ORIGIN) return 'live';
  return ['shadow', 'live'].includes(env.ROAD_WEB_PUSH) ? 'shadow' : 'off';
}

async function readPushJson(request) {
  if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/json' || !request.body) throw new TypeError('JSON');
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) return JSON.parse(text + decoder.decode());
    size += value.length;
    if (size > 4096) {
      await reader.cancel();
      throw new RangeError('JSON');
    }
    text += decoder.decode(value, { stream: true });
  }
}

class RoadPushStore {
  constructor(storage, env, getZones, transmit = sendWebPush, getContext = async () => ({})) {
    this.storage = storage;
    this.sql = storage.sql;
    this.mode = pushMode(env);
    this.recovery = env.ROAD_WEB_PUSH_RECOVERY === '1';
    this.env = env;
    this.getZones = getZones;
    this.transmit = transmit;
    this.getContext = getContext;
    this.baselineRevision = 0;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS road_push_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS road_push_installations (
        credential TEXT PRIMARY KEY, endpoint_hash TEXT UNIQUE, subscription TEXT, key_id TEXT,
        scopes TEXT, levels TEXT, categories TEXT, recovery INTEGER NOT NULL DEFAULT 0, duration INTEGER,
        started_at INTEGER, ends_at INTEGER, enabled INTEGER NOT NULL DEFAULT 0,
        changed_at INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 0, last_test INTEGER, last_write INTEGER
      );
      CREATE INDEX IF NOT EXISTS road_push_active ON road_push_installations(enabled, ends_at);
      CREATE TABLE IF NOT EXISTS road_push_baseline (section TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS road_push_events (
        id TEXT PRIMARY KEY, section TEXT, episode TEXT, kind TEXT NOT NULL, source_at INTEGER,
        detected_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS road_push_event_time ON road_push_events(detected_at);
      CREATE INDEX IF NOT EXISTS road_push_event_episode ON road_push_events(episode, kind);
      CREATE TABLE IF NOT EXISTS road_push_deliveries (
        credential TEXT NOT NULL, event TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, checked_at INTEGER, requested_at INTEGER,
        lease TEXT, lease_until INTEGER, code TEXT, PRIMARY KEY(credential, event)
      );
      CREATE INDEX IF NOT EXISTS road_push_due ON road_push_deliveries(next_at) WHERE state IN ('pending','retry_wait');
      CREATE INDEX IF NOT EXISTS road_push_sending_lease ON road_push_deliveries(lease_until) WHERE state = 'sending';
      CREATE INDEX IF NOT EXISTS road_push_delivery_event ON road_push_deliveries(event);
      CREATE TABLE IF NOT EXISTS road_push_limits (bucket TEXT PRIMARY KEY, resets_at INTEGER NOT NULL, count INTEGER NOT NULL);
    `);
    if (![...this.sql.exec('PRAGMA table_info(road_push_installations)')].some(column => column.name === 'categories')) {
      this.sql.exec('ALTER TABLE road_push_installations ADD COLUMN categories TEXT');
    }
    if (this.mode === 'live' && !this.row("SELECT 1 FROM road_push_meta WHERE key = 'branch-subscriptions-v1'")) {
      this.storage.transactionSync(() => {
        this.sql.exec(`UPDATE road_push_installations SET categories = '["ice"]'
          WHERE categories IS NULL AND scopes = ? AND levels = '[2,3]' AND recovery = 0`,
        JSON.stringify([...PUSH_SECTIONS.keys()].sort()));
        this.sql.exec("INSERT OR IGNORE INTO road_push_meta VALUES ('branch-subscriptions-v1', '1')");
      });
    }
  }

  row(query, ...params) {
    return [...this.sql.exec(query, ...params)][0];
  }

  syncMode(now) {
    const values = [this.mode, this.env.WEB_PUSH_VAPID_PUBLIC || '', this.recovery];
    const mark = JSON.stringify(values);
    if (this.row("SELECT value FROM road_push_meta WHERE key = 'mode'")?.value === mark) return;
    this.sql.exec("INSERT INTO road_push_meta VALUES ('mode', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", mark);
    this.sql.exec('DELETE FROM road_push_baseline');
    this.sql.exec("DELETE FROM road_push_meta WHERE key = 'branch'");
    this.baselineRevision++;
    this.sql.exec(`UPDATE road_push_deliveries SET state = 'cancelled', checked_at = ?, code = 'mode_change'
      WHERE state IN ('pending','retry_wait')`, now);
  }

  observe(now, zones) {
    this.syncMode(now);
    if (this.mode === 'off') return;
    if (this.mode === 'live') this.observeBranch(now, zones);
    for (const [section, zone] of Object.entries(zones)) {
      if (!PUSH_SECTIONS.has(section)) continue;
      const observation = roadPushObservation(zone, section, now);
      if (!observation) continue;
      const previous = this.row('SELECT data FROM road_push_baseline WHERE section = ?', section);
      const result = roadPushTransition(previous ? JSON.parse(previous.data) : null, observation, now);
      if (!result) continue;
      this.sql.exec(`INSERT INTO road_push_baseline VALUES (?, ?) ON CONFLICT(section) DO UPDATE SET data = excluded.data`,
        section, JSON.stringify(result.state));
      this.baselineRevision++;
      const event = result.event;
      if (!event) continue;
      this.recordEvent(event);
      if (this.mode !== 'live') continue;

      let audience = '0';
      const args = [];
      if (event.kind === 'raised') {
        audience = 'EXISTS (SELECT 1 FROM json_each(i.levels) WHERE value = ?)';
        args.push(event.level);
      } else if (event.kind === 'cleared' && this.recovery) {
        audience = `i.recovery = 1 AND EXISTS (SELECT 1 FROM road_push_deliveries d JOIN road_push_events e ON e.id = d.event
          WHERE d.credential = i.credential AND d.revision = i.revision AND d.state = 'accepted'
          AND e.episode = ? AND e.kind = 'raised')`;
        args.push(event.episodeId);
      }
      this.enqueue(event, now, `i.categories IS NULL AND EXISTS (SELECT 1 FROM json_each(i.scopes) WHERE value = ?) AND (${audience})`,
      section, ...args);
    }
  }

  observeBranch(now, zones) {
    const snapshot = branchSnapshot(zones, now);
    const saved = this.row("SELECT value FROM road_push_meta WHERE key = 'branch'")?.value;
    let previous = saved ? JSON.parse(saved) : null;
    if (!saved) {
      // Adopt the pre-hotfix baseline once, so unchanged live incidents are not replayed on deployment.
      const legacy = [...this.sql.exec('SELECT section, data FROM road_push_baseline')];
      const rows = legacy.map(row => JSON.parse(row.data)).filter(row => !row.uncertain && row.expiresAt > now);
      if (rows.length) previous = { ...branchTransition(null, { rows, peak: Math.max(...rows.map(row => row.level)) }), since: now };
    }
    // Drop the old branch peak only when all sections have fresh post-gap evidence.
    if (previous && !snapshot.missing.length && snapshot.rows.every(row => row.recoveryBaseline &&
        row.slot - (previous.grades[row.section]?.slot ?? 0) > PUSH_FAILURE_GAP)) previous = null;
    const { grades, peak, raised } = branchTransition(previous, snapshot);
    const since = peak === previous?.peak ? previous.since : now;
    const eventId = raised ? 'branch-' + snapshot.slot + '-' + peak : peak >= 2 ? previous?.eventId ?? null : null;
    const state = JSON.stringify({ grades, peak, since, eventId });
    if (state !== saved) this.sql.exec("INSERT OR REPLACE INTO road_push_meta VALUES ('branch', ?)", state);
    if (!raised || !previous) return;
    const audience = "EXISTS (SELECT 1 FROM json_each(i.categories) WHERE value = 'ice')";
    if (!this.row("SELECT 1 AS found FROM road_push_installations i WHERE i.enabled = 1 AND " + audience + " LIMIT 1")) return;
    const event = { id: eventId, kind: 'branch', from: previous.peak,
      level: peak, slot: snapshot.slot, detectedAt: now, expiresAt: Math.max(...snapshot.risk.map(row => row.expiresAt)) };
    this.recordEvent(event);
    this.enqueue(event, now, audience);
    // A new urgent event takes precedence over an undelivered welcome or briefing for the same recipient.
    this.sql.exec(`UPDATE road_push_deliveries AS d SET state = 'cancelled', checked_at = ?, code = 'superseded'
      WHERE state IN ('pending','retry_wait') AND event IN
      (SELECT id FROM road_push_events WHERE detected_at >= ? AND kind IN ('welcome','briefing'))
      AND EXISTS (SELECT 1 FROM road_push_deliveries newer WHERE newer.event = ? AND newer.credential = d.credential)`,
    now, now - 10 * 60000, event.id);
  }

  scheduleBriefing(now) {
    const kst = new Date(now + 9 * 3600000).toISOString();
    if (kst.slice(11, 13) !== '18') return;
    const id = 'briefing-' + kst.slice(0, 10);
    if (this.row('SELECT 1 AS found FROM road_push_events WHERE id = ?', id)) return;
    const cutoff = Date.parse(kst.slice(0, 10) + 'T18:00:00+09:00');
    const previous = JSON.parse(this.row("SELECT value FROM road_push_meta WHERE key = 'branch'")?.value || '{}');
    const event = { id, kind: 'briefing', slot: cutoff, detectedAt: now, expiresAt: cutoff + 3600000,
      ongoing: previous.peak >= 2 && previous.since < cutoff };
    this.recordEvent(event);
    this.enqueue(event, now, `EXISTS (SELECT 1 FROM json_each(i.categories) WHERE value = 'briefing')
      AND NOT EXISTS (SELECT 1 FROM road_push_events e JOIN road_push_deliveries d ON d.event = e.id
        WHERE e.detected_at >= ? AND d.credential = i.credential AND e.kind = 'branch'
        AND d.state IN ('pending','sending','accepted','retry_wait'))`, cutoff - 5 * 60000);
  }

  observeWarnings(notices, now) {
    if (this.mode === 'off') return;
    this.syncMode(now);
    for (const group of groupBranchNotices(notices)) {
      const event = warningPushEvent(group[0], now);
      if (!event) continue;
      event.notices = group;
      this.recordEvent(event);
      if (this.mode === 'live') this.enqueue(event, now, "EXISTS (SELECT 1 FROM json_each(i.categories) WHERE value = 'warning')");
    }
  }

  enqueue(event, now, audience, ...args) {
    this.sql.exec(`INSERT OR IGNORE INTO road_push_deliveries(credential,event,revision,state,next_at)
      SELECT i.credential, ?, i.revision, 'pending', ? FROM road_push_installations i
      WHERE i.enabled = 1 AND i.subscription IS NOT NULL AND i.key_id = ?
        AND i.started_at <= ? AND (i.ends_at IS NULL OR i.ends_at > ?) AND (${audience})`,
    event.id, now, this.env.WEB_PUSH_VAPID_PUBLIC || '', event.kind === 'branch' ? event.detectedAt : event.slot, now, ...args);
  }

  attachEventIds(zones) {
    if (this.mode !== 'live') return;
    for (const row of this.sql.exec('SELECT section, data FROM road_push_baseline')) {
      const zone = zones[row.section];
      const state = JSON.parse(row.data);
      if (zone?.level >= 2 && !zone.recoveryBaseline && zone.level === state.level && zone.source === state.source && state.lastEventId) {
        zone.eventId = state.lastEventId;
      }
    }
  }

  branchCurrent(event, now) {
    const state = JSON.parse(this.row("SELECT value FROM road_push_meta WHERE key = 'branch'")?.value || '{}');
    return state.eventId === event.id && branchSnapshot(this.getZones(now), now).peak === event.level;
  }

  currentEvent(section, id) {
    const row = this.row('SELECT data FROM road_push_baseline WHERE section = ?', section);
    return row ? JSON.parse(row.data).lastEventId === id : false;
  }

  recordEvent(event) {
    this.sql.exec('INSERT OR IGNORE INTO road_push_events VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      event.id, event.section ?? null, event.episodeId ?? null, event.kind,
      event.slot ?? null, event.detectedAt, event.expiresAt, JSON.stringify(event));
  }

  installation(credential) {
    return this.row('SELECT * FROM road_push_installations WHERE credential = ?', credential);
  }

  preferences(row, now, vapid) {
    const connected = Boolean(row.subscription && vapid && row.key_id === vapid.publicKey);
    const expired = row.ends_at !== null && row.ends_at <= now;
    return {
      enabled: Boolean(row.enabled && connected && this.mode === 'live' && !expired),
      stored: Boolean(row.subscription), connected, expired, endpointProof: connected ? row.endpoint_hash : null,
      categories: row.categories ? JSON.parse(row.categories) : row.scopes ? ['ice'] : ['ice', 'warning'],
      scopes: row.scopes ? JSON.parse(row.scopes) : [...PUSH_SECTIONS.keys()],
      levels: row.levels ? JSON.parse(row.levels) : [2, 3],
      recovery: this.recovery && Boolean(row.recovery), duration: row.scopes ? row.duration : null,
      startedAt: row.started_at, endsAt: row.ends_at, revision: row.revision
    };
  }

  rate(bucket, now, limit, interval) {
    const row = this.row('SELECT count, resets_at FROM road_push_limits WHERE bucket = ?', bucket);
    if (row?.resets_at > now && row.count >= limit) return false;
    this.sql.exec(`INSERT INTO road_push_limits VALUES (?, ?, 1) ON CONFLICT(bucket) DO UPDATE SET
      count = CASE WHEN resets_at <= ? THEN 1 ELSE count + 1 END,
      resets_at = CASE WHEN resets_at <= ? THEN excluded.resets_at ELSE resets_at END`, bucket, now + interval, now, now);
    return true;
  }

  async route(request, clientIp) {
    const { pathname } = new URL(request.url);
    const method = request.method;
    const now = Date.now();
    const vapid = await loadVapid(this.env);
    const live = this.mode === 'live' && Boolean(vapid);
    if (pathname === '/push/config' && method === 'GET') return pushJson({
      ok: true, available: live, vapidPublicKey: live ? vapid.publicKey : null, recovery: this.recovery,
      categories: WEB_ALERT_CATEGORIES,
      sections: [...PUSH_SECTIONS.values()].map(({ suffix, name }) => ({ id: suffix, name }))
    });
    if (pathname === '/push/installations' && method === 'POST') {
      if (!live) return pushError('PUSH_UNAVAILABLE', 503);
      const token = crypto.randomUUID() + '.' + crypto.randomUUID();
      const [credential, bucket] = await Promise.all([pushHash(token), pushHash('register:' + clientIp)]);
      return this.storage.transactionSync(() => {
        if (!this.rate(bucket, now, 10, 3600000)) return pushError('RATE_LIMITED', 429);
        if (this.row('SELECT COUNT(*) AS count FROM road_push_installations').count >= pushMaxInstallations) {
          return pushError('CAPACITY', 503);
        }
        this.sql.exec('INSERT INTO road_push_installations(credential, changed_at) VALUES (?, ?)', credential, now);
        return pushJson({ ok: true, token }, 201);
      });
    }

    const token = request.headers.get('Authorization')?.match(/^Bearer ([a-f0-9-]{36}\.[a-f0-9-]{36})$/)?.[1];
    if (!token) return pushError('INSTALLATION_REQUIRED', 401);
    const credential = await pushHash(token);
    const row = this.installation(credential);
    if (!row) return pushError('INSTALLATION_REQUIRED', 401);
    if (pathname === '/push/preferences' && method === 'GET') {
      const preferences = this.preferences(row, now, vapid);
      const active = preferences.categories.includes('ice') ? Object.entries(this.getZones(now)).filter(
        ([section, zone]) => preferences.scopes.includes(section) && zone.level >= 2) : [];
      return pushJson({ ok: true, preferences,
        current: active.map(([section, zone]) => ({ section, level: zone.level, slot: zone.slot, held: zone.held })) });
    }
    if (pathname === '/push/history' && method === 'GET') {
      const events = [...this.sql.exec(`SELECT e.data, d.state, d.code, d.attempts, d.checked_at
        FROM road_push_deliveries d JOIN road_push_events e ON e.id = d.event
        WHERE d.credential = ? ORDER BY e.detected_at DESC LIMIT 25`, credential)];
      return pushJson({ ok: true, events: events.map(({ data, ...delivery }) => ({ ...JSON.parse(data), ...delivery })) });
    }
    if (pathname === '/push/preferences' && method === 'PUT') {
      if (!live) return pushError('PUSH_UNAVAILABLE', 503);
      return this.savePreferences(request, credential, now, vapid);
    }
    if (pathname === '/push/subscription' && method === 'DELETE') {
      const remove = new URL(request.url).searchParams.get('remove') === '1';
      return this.storage.transactionSync(() => {
        if (remove) {
          this.sql.exec('DELETE FROM road_push_deliveries WHERE credential = ?', credential);
          this.sql.exec('DELETE FROM road_push_installations WHERE credential = ?', credential);
        } else {
          this.sql.exec(`UPDATE road_push_installations SET enabled = 0, revision = revision + 1,
            changed_at = ? WHERE credential = ? AND enabled = 1`, now, credential);
          this.sql.exec(`UPDATE road_push_deliveries SET state = 'cancelled', checked_at = ?, code = 'paused'
            WHERE credential = ? AND state IN ('pending','retry_wait')`, now, credential);
        }
        return pushJson({ ok: true });
      });
    }
    if (pathname === '/push/test' && method === 'POST') {
      if (!live) return pushError('PUSH_UNAVAILABLE', 503);
      return this.testDelivery(credential, now, vapid);
    }
    return pushError('NOT_FOUND', 404);
  }

  async savePreferences(request, credential, now, vapid) {
    let input;
    try { input = await readPushJson(request); } catch { return pushError('INVALID_SETTINGS', 400); }
    if (!Number.isSafeInteger(input?.revision) || !pushDurationOptions.includes(input.duration)) {
      return pushError('INVALID_SETTINGS', 400);
    }
    const duration = input.duration;
    let categories = Array.isArray(input.categories) ? [...new Set(input.categories)].sort() : null;
    let scopes = [...PUSH_SECTIONS.keys()];
    let levels = [2, 3];
    let recovery = false;
    if (Object.hasOwn(input, 'categories')) {
      if (!categories?.length || !categories.every(category => allPushCategories.includes(category))) {
        return pushError('INVALID_SETTINGS', 400);
      }
    } else {
      scopes = Array.isArray(input.scopes) ? [...new Set(input.scopes)].sort() : [];
      levels = Array.isArray(input.levels) ? [...new Set(input.levels)].sort() : [];
      recovery = input.recovery;
      if (!scopes.length || !scopes.every(scope => PUSH_SECTIONS.has(scope)) ||
          !levels.length || !levels.every(level => level === 2 || level === 3) ||
          typeof recovery !== 'boolean' || (recovery && !this.recovery)) return pushError('INVALID_SETTINGS', 400);
    }
    if (!categories && scopes.length === PUSH_SECTIONS.size && levels.length === 2 && !recovery) categories = ['ice'];
    const subscription = await validatePushSubscription(input.subscription);
    if (!subscription) return pushError('INVALID_SUBSCRIPTION', 400);
    const endpointHash = await pushHash(subscription.endpoint);
    return this.storage.transactionSync(() => {
      const old = this.installation(credential);
      if (!old || old.revision !== input.revision) return pushError('SETTINGS_CHANGED', 409);
      if (old.last_write && now - old.last_write < 3000) return pushError('RATE_LIMITED', 429);
      const owner = this.row('SELECT credential FROM road_push_installations WHERE endpoint_hash = ?', endpointHash);
      if (owner && owner.credential !== credential) return pushError('SUBSCRIPTION_ALREADY_REGISTERED', 409);
      const welcome = categories && !this.preferences(old, now, vapid).enabled;
      if (welcome) {
        this.syncMode(now);
        this.observeBranch(now, this.getZones(now));
      }
      const endsAt = duration === null ? null : now + duration * 3600000;
      this.sql.exec(`UPDATE road_push_installations SET endpoint_hash = ?, subscription = ?, key_id = ?, scopes = ?, levels = ?, categories = ?,
        recovery = ?, duration = ?, started_at = ?, ends_at = ?, enabled = 1, changed_at = ?,
        revision = revision + 1, last_write = ? WHERE credential = ?`,
      endpointHash, JSON.stringify(subscription), vapid.publicKey, JSON.stringify(scopes), JSON.stringify(levels),
      categories ? JSON.stringify(categories) : null, Number(recovery), duration, now, endsAt, now, now, credential);
      this.sql.exec(`UPDATE road_push_deliveries SET state = 'cancelled', checked_at = ?, code = 'settings_changed'
        WHERE credential = ? AND state IN ('pending','retry_wait')`, now, credential);
      if (welcome) {
        const event = { id: crypto.randomUUID(), kind: 'welcome', slot: now, detectedAt: now, expiresAt: now + 10 * 60000 };
        this.recordEvent(event);
        this.enqueue(event, now, 'i.credential = ?', credential);
      }
      return pushJson({ ok: true, preferences: this.preferences(this.installation(credential), now, vapid) });
    });
  }

  async testDelivery(credential, now, vapid) {
    const event = this.storage.transactionSync(() => {
      this.syncMode(now);
      const row = this.installation(credential);
      if (!row || !this.preferences(row, now, vapid).enabled) return null;
      if (row.last_test && now - row.last_test < 60000) return false;
      this.sql.exec('UPDATE road_push_installations SET last_test = ? WHERE credential = ?', now, credential);
      const record = { id: crypto.randomUUID(), kind: 'test', detectedAt: now, expiresAt: now + 60000 };
      this.recordEvent(record);
      this.sql.exec("INSERT INTO road_push_deliveries(credential,event,revision,state,next_at) VALUES (?, ?, ?, 'pending', ?)",
        credential, record.id, row.revision, now);
      return record;
    });
    if (event === null) return pushError('SUBSCRIPTION_INACTIVE', 409);
    if (!event) return pushError('RATE_LIMITED', 429);
    await this.deliver(credential, event.id, vapid);
    const result = this.row('SELECT state, code FROM road_push_deliveries WHERE credential = ? AND event = ?', credential, event.id);
    return pushJson({ ok: true, state: result?.state || 'cancelled', code: result?.code || null }, 202);
  }

  claimDelivery(credential, id, now, vapid) {
    return this.storage.transactionSync(() => {
      const row = this.row(`SELECT d.state, d.next_at, d.revision AS delivery_revision, d.attempts, e.data, i.*
        FROM road_push_deliveries d JOIN road_push_installations i USING(credential)
        JOIN road_push_events e ON e.id = d.event WHERE d.credential = ? AND e.id = ?`, credential, id);
      if (!row || !['pending', 'retry_wait'].includes(row.state) || row.next_at > now) return null;
      const event = JSON.parse(row.data);
      const disabled = !this.preferences(row, now, vapid).enabled || row.revision !== row.delivery_revision;
      const observation = icePushEvent(event) ? roadPushObservation(this.getZones(now)[event.section], event.section, now) : null;
      const obsolete = (icePushEvent(event) && row.categories != null) ||
        (event.kind === 'branch' && !this.branchCurrent(event, now)) || icePushEvent(event) && (!this.currentEvent(event.section, id) ||
        (observation && (observation.level !== event.level || observation.source !== event.source || observation.slot < event.slot)));
      if (disabled || obsolete || event.expiresAt <= now) {
        this.sql.exec('UPDATE road_push_deliveries SET state = ?, checked_at = ?, code = ? WHERE credential = ? AND event = ?',
          disabled || obsolete ? 'cancelled' : 'expired', now, disabled ? 'subscription_changed' : obsolete ? 'superseded' : 'ttl', credential, id);
        return null;
      }
      if (icePushEvent(event) && !observation) return null;
      const lease = crypto.randomUUID();
      this.sql.exec(`UPDATE road_push_deliveries SET state = 'sending', attempts = attempts + 1, lease = ?, lease_until = ?
        WHERE credential = ? AND event = ?`, lease, now + 20000, credential, id);
      return { lease, event, row, expiresAt: Math.min(event.expiresAt, observation?.expiresAt ?? Infinity) };
    });
  }

  async deliver(credential, id, vapid, contexts = new Map()) {
    const now = Date.now();
    const claim = this.claimDelivery(credential, id, now, vapid);
    if (!claim) return;
    const { lease, event, row, expiresAt } = claim;
    let result;
    try {
      const canTransmit = () => {
        const current = this.installation(credential);
        const time = Date.now();
        if (!current || current.revision !== row.revision || !this.preferences(current, time, vapid).enabled) return false;
        if (time >= expiresAt || (event.kind === 'branch' && !this.branchCurrent(event, time))) return false;
        if (icePushEvent(event)) {
          const obs = roadPushObservation(this.getZones(time)[event.section], event.section, time);
          if (!this.currentEvent(event.section, id) || obs?.level !== event.level ||
              obs.source !== event.source || obs.slot < event.slot) return false;
        }
        this.sql.exec('UPDATE road_push_deliveries SET requested_at = COALESCE(requested_at, ?) WHERE credential = ? AND event = ? AND lease = ?',
          time, credential, id, lease);
        return true;
      };
      let payload;
      if (['test', 'welcome', 'briefing', 'branch', 'raised'].includes(event.kind)) {
        const sections = event.kind === 'raised' ? [event.section] : !row.categories && row.scopes ? JSON.parse(row.scopes) : undefined;
        const snapshot = branchSnapshot(this.getZones(now), now, sections);
        const ids = [...branchStationIds(snapshot)];
        const categories = this.preferences(row, now, vapid).categories;
        const includePrecipitation = snapshot.risk.length > 0 && event.kind !== 'test';
        const key = [ids.join(','), includePrecipitation].join('|');
        if (!contexts.has(key)) contexts.set(key, this.getContext(now, ids, includePrecipitation).catch(() => ({})));
        const context = await contexts.get(key);
        payload = branchPayload(event.kind === 'raised' ? { ...event, kind: 'branch' } : event, snapshot, categories, context, now);
      } else payload = roadPushPayload(event);
      result = await this.transmit(vapid, JSON.parse(row.subscription), payload, now, expiresAt,
        (await pushHash(id)).slice(0, 32), canTransmit);
    } catch {
      result = { state: 'permanent_failure', code: 'push_configuration' };
    }
    const checkedAt = Date.now();
    this.storage.transactionSync(() => {
      const existing = this.row('SELECT lease FROM road_push_deliveries WHERE credential = ? AND event = ?', credential, id);
      if (existing?.lease !== lease) return;
      const { code = null } = result;
      let state = result.state;
      const nextAt = Math.max(result.retryAt || 0, checkedAt + 15000 * 2 ** row.attempts + Math.floor(Math.random() * 5000));
      if (state === 'retry_wait' && (row.attempts + 1 >= pushAttempts || event.kind === 'test')) state = 'permanent_failure';
      if (state === 'retry_wait' && nextAt >= expiresAt) state = 'expired';
      this.sql.exec(`UPDATE road_push_deliveries SET state = ?, code = ?, next_at = ?, checked_at = ?,
        lease = NULL, lease_until = NULL WHERE credential = ? AND event = ?`, state, code, nextAt, checkedAt, credential, id);
      if (code === 'endpoint_gone') {
        this.sql.exec(`UPDATE road_push_installations SET enabled = 0, subscription = NULL, endpoint_hash = NULL,
          changed_at = ?, revision = revision + 1 WHERE credential = ? AND revision = ?`,
        checkedAt, credential, row.revision);
      }
    });
  }

  async tick(now) {
    this.storage.transactionSync(() => {
      this.observe(now, this.mode === 'off' ? {} : this.getZones(now));
      if (this.mode === 'live') this.scheduleBriefing(now);
      this.sql.exec(`UPDATE road_push_deliveries INDEXED BY road_push_sending_lease SET state = 'result_unknown', code = 'interrupted',
        checked_at = ?, lease = NULL, lease_until = NULL WHERE state = 'sending' AND lease_until <= ?`, now, now);
      this.sql.exec(`UPDATE road_push_deliveries SET state = 'expired', code = 'ttl', checked_at = ?
        WHERE state IN ('pending','retry_wait') AND EXISTS
        (SELECT 1 FROM road_push_events e WHERE e.id = event AND e.expires_at <= ?)`, now, now);
      if (!this.rate('daily-maintenance', now, 1, pushDay)) return;
      this.sql.exec('DELETE FROM road_push_limits WHERE resets_at <= ?', now);
      this.sql.exec('DELETE FROM road_push_deliveries WHERE event IN (SELECT id FROM road_push_events WHERE detected_at < ?)', now - pushRetention);
      this.sql.exec('DELETE FROM road_push_events WHERE detected_at < ?', now - pushRetention);
      this.sql.exec(`DELETE FROM road_push_installations WHERE (subscription IS NULL AND changed_at < ?)
        OR (enabled = 0 AND changed_at < ?) OR ends_at < ?`, now - pushDay, now - pushRetention, now - pushRetention);
    });
    if (this.mode !== 'live') return;
    const vapid = await loadVapid(this.env);
    if (!vapid) return;
    const requested = Number(this.env.ROAD_WEB_PUSH_BATCH || 30);
    const batchSize = Number.isInteger(requested) ? Math.max(1, Math.min(requested, 100)) : 30;
    const due = [...this.sql.exec(`SELECT d.credential, d.event FROM road_push_deliveries d JOIN road_push_events e ON e.id = d.event
      WHERE d.state IN ('pending','retry_wait') AND d.next_at <= ? AND e.expires_at > ?
      ORDER BY json_extract(e.data,'$.level') DESC, e.detected_at, d.event LIMIT ?`, now, now, batchSize)];
    const contexts = new Map(); // Share enrichment only within this scheduled request.
    for (let start = 0; start < due.length; start += 10) {
      await Promise.all(due.slice(start, start + 10).map(row => this.deliver(row.credential, row.event, vapid, contexts)));
    }
  }

  status(now) {
    const p95 = (query) => {
      const delay = [...this.sql.exec(query, now - pushDay)];
      return delay[0]?.ms ?? null;
    };
    const latencies = {
      publicationToReceiptMs: p95(`WITH delays AS (
          SELECT json_extract(data,'$.receivedAt') - source_at AS ms FROM road_push_events
          WHERE source_at IS NOT NULL AND detected_at >= ?
        ) SELECT ms FROM delays ORDER BY ms LIMIT 1 OFFSET (SELECT MAX(0, CAST((COUNT(*) * 95 + 99) / 100 AS INT) - 1) FROM delays)`),
      receiptToDetectionMs: p95(`WITH delays AS (
          SELECT detected_at - json_extract(data,'$.receivedAt') AS ms FROM road_push_events
          WHERE source_at IS NOT NULL AND detected_at >= ?
        ) SELECT ms FROM delays ORDER BY ms LIMIT 1 OFFSET (SELECT MAX(0, CAST((COUNT(*) * 95 + 99) / 100 AS INT) - 1) FROM delays)`),
      detectionToRequestMs: p95(`WITH delays AS (
          SELECT requested_at - detected_at AS ms FROM road_push_deliveries d
          JOIN road_push_events e ON e.id = d.event WHERE e.source_at IS NOT NULL AND e.detected_at >= ? AND requested_at IS NOT NULL
        ) SELECT ms FROM delays ORDER BY ms LIMIT 1 OFFSET (SELECT MAX(0, CAST((COUNT(*) * 95 + 99) / 100 AS INT) - 1) FROM delays)`),
      requestToAcceptanceMs: p95(`WITH delays AS (
          SELECT checked_at - requested_at AS ms FROM road_push_deliveries
          WHERE checked_at >= ? AND requested_at IS NOT NULL AND state = 'accepted'
        ) SELECT ms FROM delays ORDER BY ms LIMIT 1 OFFSET (SELECT MAX(0, CAST((COUNT(*) * 95 + 99) / 100 AS INT) - 1) FROM delays)`)
    };
    return {
      latencies,
      mode: this.mode, policyVersion: ROAD_PUSH_POLICY, retentionDays: pushRetention / pushDay,
      active: this.row(`SELECT COUNT(*) AS count FROM road_push_installations
        WHERE enabled = 1 AND key_id = ? AND (ends_at IS NULL OR ends_at > ?)`, this.env.WEB_PUSH_VAPID_PUBLIC || '', now).count,
      events: [...this.sql.exec(`SELECT kind, json_extract(data,'$.level') AS level, COUNT(*) AS count
        FROM road_push_events WHERE detected_at >= ? GROUP BY kind, level`, now - pushDay)],
      deliveries: [...this.sql.exec(`SELECT state, code, COUNT(*) AS count FROM road_push_deliveries
        JOIN road_push_events ON road_push_events.id = road_push_deliveries.event
        WHERE detected_at >= ? OR state IN ('pending','retry_wait','sending') GROUP BY state, code`, now - pushDay)],
      overdueSending: this.row("SELECT COUNT(*) AS count FROM road_push_deliveries WHERE state = 'sending' AND lease_until <= ?", now).count
    };
  }
}


const WEATHER_ALERT_COLLECTION_NAME = 'goryeong-012';
const MINUTE = 60000;
const NOTICE_HISTORY_MS = 24 * 60 * MINUTE;
const NOTICE_WINDOW_MS = 30 * MINUTE;
const WARNING_NOTICE_SOURCE = 'official-warning-notices';
const FSM_RECOVERY_OFFSETS = [20, 30, 45, 60];
const FSM_RECOVERY_WINDOW = 120 * MINUTE;
const SCHEDULE = {
  warnings: { interval: 2, delay: 0, regularAttempts: 3 },
  fsm: { interval: 5, delay: 9, regularAttempts: 5, backfillAt: 14 },
  vir: { interval: 5, delay: 19, regularAttempts: 5, backfillAt: 29 },
  frg: { interval: 5, delay: 3, backfillAt: 16 }
};
const ZONES = Object.entries(ZONE_INTEGRATION_MAP);

function nextMinuteChange(now) {
  // Some freshness comparisons are inclusive at the minute boundary.
  return now % MINUTE === 0 ? now + 1 : (Math.floor(now / MINUTE) + 1) * MINUTE;
}

function currentSlot(source, now) {
  const { interval, delay } = SCHEDULE[source];
  return Math.floor((now - delay * MINUTE) / (interval * MINUTE)) * interval * MINUTE;
}

function grade(value) {
  return /^[0-3]$/.test(String(value)) ? Number(value) : null;
}

function normalize(source, data) {
  if (source === 'warnings') {
    const rows = {};
    for (const warning of data) {
      const region = matchWatchedWarningZone(warning);
      if (!region) continue;
      const key = `${warning.regId}|${warning.kind}`;
      if (!rows[key] || rows[key].tmFc <= warning.tmFc) rows[key] = { ...warning, region: region.name };
    }
    return { complete: true, rows, timing: data.warningTiming };
  }

  if (source === 'fsm' || source === 'vir') {
    const input = new Map(data.filter(row => !row.fromRoadRiskFallback).map(row => [
      `${row.suffix || String(row.id).slice(-3)}:${row.dir || String(row.id).match(/CZ([ES])/)?.[1]}`, row[source]
    ]));
    const rows = Object.fromEntries(ZONES.flatMap(([zone]) => ['E', 'S'].map(direction => {
      const key = `${zone}:${direction}`;
      const obs = input.get(key);
      const level = grade(obs?.level);
      const complete = level !== null && Number.isInteger(obs?.totalLinks)
        && obs.totalLinks > 0 && obs.knownLinks === obs.totalLinks;
      return [key, { zone, direction, level, complete }];
    })));
    return { complete: Object.values(rows).every(row => row.complete), rows };
  }

  const byStation = new Map(data.map(row => [String(row.stnId), grade(row.iceLevel)]));
  const rows = Object.fromEntries(ZONES.filter(([, zone]) => zone.stnIds.length).map(([zone, { stnIds }]) => {
    const stations = Object.fromEntries(stnIds.map(id => [id, byStation.get(id) ?? null]));
    const known = Object.values(stations).filter(Number.isFinite);
    return [zone, { zone, stations, level: known.length ? Math.max(...known) : null, complete: known.length === stnIds.length }];
  }));
  return { complete: Object.values(rows).every(row => row.complete), rows };
}

function reconcile(source, snapshot, head, slot, checkedAt) {
  const active = { ...head.active };
  const events = [];
  const firstSnapshot = head.lastReceivedAt == null;
  for (const [key, row] of Object.entries(snapshot.rows)) {
    const previous = active[key];
    if (source !== 'warnings') {
      // Partial snapshots can establish higher danger. A lower grade needs complete coverage.
      if (row.level === null || (!row.complete && row.level < Math.max(2, previous?.level ?? 0))) continue;
      if (source === 'vir' && row.level < previous?.level) {
        const opposite = snapshot.rows[`${row.zone}:${row.direction === 'E' ? 'S' : 'E'}`];
        if (!opposite?.complete) continue;
      }
    }
    const changed = !previous || row.level !== previous.level
      || (source === 'warnings' && (row.tmFc !== previous.tmFc || row.tmEf !== previous.tmEf));
    if (changed) {
      const discontinuity = source !== 'warnings' && previous &&
        (slot - previous.slot > PUSH_FAILURE_GAP || checkedAt - previous.checkedAt > PUSH_FAILURE_GAP);
      const kind = firstSnapshot || discontinuity ? 'baseline' : !previous ? 'first_seen'
        : source !== 'warnings' && row.level > previous.level ? 'escalated'
          : source !== 'warnings' && row.level < previous.level ? 'reduced' : 'changed';
      events.push({ key, kind, previous: previous ?? null, value: row });
    }
    active[key] = { ...row, slot, checkedAt };
  }

  if (source === 'warnings') {
    for (const [key, previous] of Object.entries(active)) {
      if (Object.hasOwn(snapshot.rows, key)) continue;
      if (previous.missingSlot !== slot - SCHEDULE.warnings.interval * MINUTE) {
        active[key] = { ...previous, missingSince: checkedAt, missingSlot: slot };
        continue;
      }
      events.push({ key, kind: 'no_longer_listed', previous, value: null,
        firstAbsentAt: previous.missingSince, endedAt: null });
      delete active[key];
    }
  }
  return { active, events };
}

function zoneRows(head, zone) {
  return Object.values(head.active).filter(row => row.zone === zone);
}

function updateIceEpisodes(head, previousActive, slot, checkedAt) {
  const episodes = { ...head.episodes };
  for (const [zone] of ZONES) {
    const rows = zoneRows(head, zone);
    if (!rows.length) continue;
    const level = Math.max(...rows.map(row => row.level));
    const previous = Object.values(previousActive).filter(row => row.zone === zone);
    // A gap breaks continuity even when the two observed grades are equal.
    // Never re-date a held high grade using only a newer, lower direction.
    if (!rows.some(row => row.slot === slot && row.level === level)) continue;
    const interrupted = previous.length && previous.every(row =>
      slot - row.slot > PUSH_FAILURE_GAP || checkedAt - row.checkedAt > PUSH_FAILURE_GAP);
    if (interrupted) {
      episodes[zone] = { level, since: slot, fromLevel: null, recoveryBaseline: true };
      continue;
    }
    if (episodes[zone]?.level === level) continue;
    const fromLevel = previous.length ? Math.max(...previous.map(row => row.level)) : null;
    episodes[zone] = { level, fromLevel, since: slot };
  }
  head.episodes = episodes;
}

// Grant the publication grace period only if the preceding slot was confirmed.
function warningIsDelayed(head, expected, now) {
  return !head.lastCompleteAt || (head.lastCompleteSlot !== expected &&
    (head.lastAttemptedSlot === expected || now >= expected + MINUTE ||
      head.lastCompleteSlot !== expected - SCHEDULE.warnings.interval * MINUTE));
}

function alertDashboard(heads, now) {
  const summaries = Object.fromEntries(Object.entries(heads).map(([source, head]) => {
    const slot = currentSlot(source, now);
    const grace = 60 * 1000;
    const due = slot + SCHEDULE[source].delay * MINUTE;
    const failed = head.lastAttemptedSlot === slot && head.status === 'failed';
    // FRG may arrive between the FSM slot boundary and its first result.
    // Keep the previous confirmed FSM baseline through this short race.
    const previousSlot = slot - SCHEDULE[source].interval * MINUTE;
    const beforeFirstResult = source === 'fsm' && now < due + grace &&
      head.lastAttemptedSlot === previousSlot && head.lastReceivedSlot === previousSlot &&
      head.status === 'complete';
    const awaitingPublication = (source === 'fsm' || source === 'vir') &&
      head.lastCompleteSlot === previousSlot &&
      (beforeFirstResult || (head.lastAttemptedSlot === slot && head.errorCode === 'RWIS_NOT_PUBLISHED' &&
        now < due + SCHEDULE[source].regularAttempts * MINUTE));
    const stale = source === 'warnings' ? warningIsDelayed(head, slot, now)
      : failed || (head.lastReceivedSlot !== slot && (now > due + grace || !head.lastReceivedAt));
    return [source, {
      lastReceivedAt: head.lastReceivedAt ?? null,
      lastCompleteAt: head.lastCompleteAt ?? null,
      lastReceivedSlot: head.lastReceivedSlot ?? null,
      expectedSlot: slot,
      awaitingPublication,
      status: head.status || 'pending',
      stale
    }];
  }));
  const select = (source, zone, direction) => {
    const head = heads[source];
    const row = head?.active[direction ? `${zone}:${direction}` : zone];
    if (!row) return null;
    const { delay, interval } = SCHEDULE[source];
    const maxAge = Math.max(source === 'vir' ? 30 : 12, delay + interval) * MINUTE;
    const current = row.slot === head.lastReceivedSlot && now - row.slot <= maxAge;
    // Explicitly distinguish one pending edition from a failed/partial feed.
    // Retain the previous complete directions for display, never as a new alert.
    const waiting = summaries[source].awaitingPublication && row.slot === head.lastCompleteSlot && row.complete;
    return current || waiting || row.level >= 2 ? { ...row, current } : null;
  };
  const describeZone = (source, zone, east, south, fallback = null) => {
    const rows = [east, south, fallback].filter(Boolean);
    if (!rows.length) return { E: null, S: null, level: null };
    const level = Math.max(...rows.map(row => row.level));
    const controlling = rows.filter(row => row.level === level);
    const latest = Math.max(...controlling.map(row => row.slot));
    const episode = heads[source].episodes?.[zone];
    const since = episode?.level === level ? episode.since : null;
    const recoveryBaseline = Boolean(since != null && episode.recoveryBaseline);
    const held = !controlling.some(row => row.current) || summaries[source].stale || summaries[source].awaitingPublication
      || (source === 'vir' && heads.vir.lastReceivedWasLate === true);
    return {
      E: east?.level ?? fallback?.level ?? null,
      S: south?.level ?? fallback?.level ?? null,
      level,
      source: source.toUpperCase(),
      slot: latest,
      since,
      fromLevel: episode?.level === level ? episode.fromLevel : null,
      episodeId: since == null ? null : `${source}:${zone}:${level}:${since}`,
      held,
      ...(recoveryBaseline ? { recoveryBaseline, eventId: episode.eventId ?? null } : {}),
      notifiable: level >= 2 && !held && !recoveryBaseline
    };
  };
  const zones = Object.fromEntries(ZONES.map(([zone]) => {
    const east = select('fsm', zone, 'E');
    const south = select('fsm', zone, 'S');
    const analysis = select('frg', zone);
    const useHigherAnalysis = summaries.fsm.awaitingPublication && analysis?.current && analysis.level >= 2 &&
      analysis.level > Math.max(east?.level ?? -1, south?.level ?? -1);
    const frg = useHigherAnalysis || (!east && !south) ? analysis : null;
    const state = frg ? describeZone('frg', zone, null, null, frg) : describeZone('fsm', zone, east, south);
    if (state.level === null) return [zone, state];
    const controlling = [east, south, frg].filter(row => row?.level === state.level && row.slot === state.slot);
    const receivedAt = Math.max(...controlling.map(row => row.checkedAt));
    const complete = frg ? Boolean(frg.current && frg.complete)
      : Boolean(east?.current && south?.current && east.complete && south.complete);
    const reason = frg ? 'fsm_both_unavailable' : 'fsm_preferred';
    // A projected FRG increase during the normal FSM publication wait is display-only.
    const referenceOnly = Boolean(frg && summaries.fsm.awaitingPublication);
    return [zone, { ...state, referenceOnly, notifiable: state.notifiable && !referenceOnly,
      complete, receivedAt, routeId: '012', directionScope: 'both',
      quality: state.held ? 'held' : complete ? 'complete' : 'partial', reason, sourceRevision: null,
      snapshotId: `${state.source}:${zone}:${state.slot}`, policyVersion: ROAD_PUSH_POLICY,
      frgLevel: analysis?.level ?? null, frgSlot: analysis?.slot ?? null }];
  }));
  const visibilityZones = Object.fromEntries(ZONES.map(([zone]) => {
    const east = select('vir', zone, 'E');
    const south = select('vir', zone, 'S');
    const state = describeZone('vir', zone, east, south);
    return [zone, { ...state, complete: Boolean(east?.current && south?.current && east.complete && south.complete) }];
  }));
  return { sources: summaries, zones, ...(heads.vir ? { visibilityZones } : {}), warnings: Object.values(heads.warnings.active) };
}

class AlertCollection {
  constructor(ctx, sources) {
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.sources = sources;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS alert_heads (
        source TEXT PRIMARY KEY, data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS alert_slots (
        source TEXT NOT NULL, slot INTEGER NOT NULL, attempts INTEGER NOT NULL,
        token TEXT, lease_until INTEGER, attempt_minute INTEGER, status TEXT NOT NULL, checked_at INTEGER,
        data TEXT, error TEXT, PRIMARY KEY (source, slot)
      );
      CREATE INDEX IF NOT EXISTS alert_slots_unfinished ON alert_slots(source, slot) WHERE status <> 'complete';
      CREATE INDEX IF NOT EXISTS alert_slots_retry_order ON alert_slots(source, COALESCE(attempt_minute,-1), slot)
        WHERE status <> 'complete';
      CREATE INDEX IF NOT EXISTS warning_first_recovery ON alert_slots(slot)
        WHERE source = 'warnings' AND status <> 'complete' AND COALESCE(attempt_minute,-1) < slot/60000 + 2;
      CREATE TABLE IF NOT EXISTS alert_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, slot INTEGER NOT NULL,
        recorded_at INTEGER NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS alert_history_source_slot ON alert_history(source, slot, kind);
      CREATE INDEX IF NOT EXISTS alert_history_source_id ON alert_history(source, id);
      CREATE INDEX IF NOT EXISTS alert_history_gaps ON alert_history(id)
        WHERE kind IN ('gap', 'gap_recovered');
      CREATE INDEX IF NOT EXISTS alert_history_ended ON alert_history(recorded_at, id)
        WHERE kind IN ('no_longer_listed', 'reduced');
      CREATE TABLE IF NOT EXISTS warning_notices (
        id INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT NOT NULL UNIQUE,
        announced_at INTEGER NOT NULL, received_at INTEGER NOT NULL, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS warning_notices_announced ON warning_notices(announced_at);
    `);
  }

  head(source) {
    const row = [...this.sql.exec('SELECT data FROM alert_heads WHERE source = ?', source)][0];
    return row ? JSON.parse(row.data) : { active: {} };
  }

  saveHead(source, head) {
    this.sql.exec('INSERT INTO alert_heads VALUES (?, ?) ON CONFLICT(source) DO UPDATE SET data = excluded.data',
      source, JSON.stringify(head));
    if (Object.hasOwn(SCHEDULE, source) || source === 'scheduler') this.dashboardCache = null;
    if (source === 'warnings' || source === WARNING_NOTICE_SOURCE) this.noticeCache = null;
  }

  history(source, slot, at, kind, data) {
    this.sql.exec('INSERT INTO alert_history(source, slot, recorded_at, kind, data) VALUES (?, ?, ?, ?, ?)',
      source, slot, at, kind, JSON.stringify(data));
    this.dashboardCache = null;
    if (kind === 'no_longer_listed' || kind === 'reduced') this.endedHistoryCache = null;
  }

  recordFsmTransition(slot, recordedAt, head) {
    const previousSlot = slot - SCHEDULE.fsm.interval * MINUTE;
    const pair = [...this.sql.exec(`SELECT data FROM alert_slots WHERE source = 'fsm' AND status = 'complete'
      AND slot IN (?, ?) ORDER BY slot`, previousSlot, slot)];
    if (pair.length !== 2) return;
    const [before, after] = pair.map(row => JSON.parse(row.data).rows);
    // Only two complete, adjacent official snapshots can establish a transition.
    // The history ID is not a push receipt. Never enqueue a replay here.
    for (const [zone, episode] of Object.entries(head?.episodes ?? {})) {
      if (!episode.recoveryBaseline || episode.since !== slot || episode.eventId) continue;
      const peak = rows => Math.max(rows[zone + ':E'].level, rows[zone + ':S'].level);
      const from = peak(before);
      const level = peak(after);
      if (level !== episode.level || from === level || level < 2) continue;
      episode.fromLevel = from;
      episode.eventId = `history-fsm-${zone}-${from}-${level}-${slot}`;
      this.history('fsm', slot, recordedAt, 'recovered_episode', {
        zone, previousSlot, fromLevel: from, level, episodeId: `fsm:${zone}:${level}:${slot}`, eventId: episode.eventId, notifiable: false
      });
    }
    const changes = Object.entries(after).filter(([key, row]) =>
      row.complete && before[key]?.complete && before[key].level !== row.level);
    if (!changes.length) return;
    const recorded = [...this.sql.exec(`SELECT kind, data FROM alert_history WHERE source = 'fsm' AND slot = ?
      AND kind IN ('reduced','escalated','historical_transition')`, slot)].map(row => JSON.parse(row.data));
    for (const [key, value] of changes) {
      const previous = before[key];
      if (recorded.some(event => event.key === key && event.previous?.level === previous.level
          && event.value?.level === value.level)) continue;
      this.history('fsm', slot, recordedAt, 'historical_transition', { key, previous, value, previousSlot,
        transition: value.level > previous.level ? 'escalated' : 'reduced' });
    }
  }

  // Resume across Worker upgrades. Only a bounded page of existing snapshots is read per tick.
  auditStoredFsm(now) {
    this.storage.transactionSync(() => {
      const progress = this.head('fsm-history-audit');
      if (progress.done) return;
      const [latest] = this.sql.exec("SELECT MAX(slot) AS slot FROM alert_slots WHERE source = 'fsm'");
      const end = progress.end ?? latest.slot;
      const slots = [...this.sql.exec(`SELECT slot FROM alert_slots WHERE source = 'fsm' AND status = 'complete'
        AND slot > ? AND slot <= ? ORDER BY slot LIMIT 24`, progress.after ?? -1, end ?? -1)];
      for (const { slot } of slots) this.recordFsmTransition(slot, now);
      this.saveHead('fsm-history-audit', { end, after: slots.at(-1)?.slot ?? progress.after ?? -1, done: slots.length < 24 });
    });
  }

  countCompleteWarningSlots(from, until) {
    if (from >= until) return 0;
    const [{ count }] = this.sql.exec(`SELECT COUNT(*) AS count FROM alert_slots
      WHERE source = 'warnings' AND slot >= ? AND slot < ? AND status = 'complete'`, from, until);
    return count;
  }

  warningHealth(now) {
    const head = this.head('warnings');
    const step = SCHEDULE.warnings.interval * MINUTE;
    const expected = currentSlot('warnings', now);
    const first = Math.max(expected - NOTICE_HISTORY_MS, head.firstExpectedSlot ?? expected);
    const previous = this.warningWindow;
    let count;
    if (previous && previous.first <= first && first <= previous.expected && previous.expected <= expected) {
      count = previous.count - this.countCompleteWarningSlots(previous.first, first)
        + this.countCompleteWarningSlots(previous.expected, expected);
    } else {
      count = this.countCompleteWarningSlots(first, expected);
    }
    this.warningWindow = { first, expected, count };
    const unresolved = Math.max(0, (expected - first) / step - count);
    const delayed = warningIsDelayed(head, expected, now);
    return { lastCompleteAt: head.lastCompleteAt ?? null, unresolved, delayed,
      status: delayed || unresolved ? 'degraded' : 'healthy' };
  }

  // One off-cycle request per source, only after the current slot has succeeded.
  // Existing failed rows in alert_slots are also the durable backlog across deployments.
  retryGap(source, now, head, current) {
    if (source === 'fsm' || head.lastCompleteSlot !== current || head.recoveryAfter > now) return null;
    const spec = SCHEDULE[source];
    const minute = Math.floor(now / MINUTE);
    const eligibleSlot = Math.min(current - spec.interval * MINUTE, now - ((spec.backfillAt || 0) + 1) * MINUTE);
    const row = source === 'warnings' ? this.warningGap(head, current, eligibleSlot, now, minute)
      : [...this.sql.exec(`SELECT slot FROM alert_slots INDEXED BY alert_slots_retry_order WHERE source = ?
        AND status <> 'complete' AND slot <= ? AND COALESCE(lease_until,0) <= ?
        AND COALESCE(attempt_minute,-1) < ? ORDER BY COALESCE(attempt_minute,-1), slot LIMIT 1`,
        source, eligibleSlot, now, minute)][0];
    if (!row) return null;
    const token = crypto.randomUUID();
    this.sql.exec(`UPDATE alert_slots SET attempts = attempts + 1, token = ?, lease_until = ?, attempt_minute = ?
      WHERE source = ? AND slot = ?`, token, now + 55000, minute, source, row.slot);
    head.recoveryAfter = source === 'warnings' ? now + 2 * MINUTE : (minute + 1) * MINUTE;
    if (source === 'warnings') {
      if (head.priorityGap === row.slot) delete head.priorityGap;
      head.recoverRecent = head.recoverRecent === false;
    }
    this.saveHead(source, head);
    return { slot: row.slot, token, late: true, recovery: true };
  }

  warningGap(head, current, eligible, now, minute) {
    // Within a two-minute slot both regular and quick attempts belong to live
    // collection. A later attempt_minute means a historical request was made.
    const floor = current - NOTICE_HISTORY_MS;
    const untried = newest => [...this.sql.exec(`SELECT slot FROM alert_slots INDEXED BY warning_first_recovery
      WHERE source = 'warnings' AND status <> 'complete' AND COALESCE(attempt_minute,-1) < slot/60000 + 2
        AND slot BETWEEN ? AND ? AND COALESCE(lease_until,0) <= ?
      ORDER BY slot ${newest ? 'DESC' : 'ASC'} LIMIT 1`,
      newest ? current - 60 * MINUTE : floor, eligible, now)][0];
    // Alternate a new gap with the oldest untried gap. Never let an old
    // upstream timeout block a different slot for the full retry interval.
    const first = (head.recoverRecent !== false && untried(true)) || untried(false);
    if (first) return first;
    const [retry] = this.sql.exec(`SELECT slot FROM alert_slots INDEXED BY alert_slots_unfinished
      WHERE source = 'warnings' AND status <> 'complete' AND slot BETWEEN ? AND ?
        AND attempts < 7 AND attempt_minute <= ? AND COALESCE(lease_until,0) <= ?
      ORDER BY slot LIMIT 1`, floor, eligible, minute - 5, now);
    if (retry) return retry;
    // Leave a bounded trickle for older history without consuming live capacity.
    if (head.archiveAfter > now) return null;
    const [archive] = this.sql.exec(`SELECT slot FROM alert_slots INDEXED BY alert_slots_retry_order
      WHERE source = 'warnings' AND status <> 'complete' AND slot < ?
        AND COALESCE(lease_until,0) <= ? AND COALESCE(attempt_minute,-1) <= ?
      ORDER BY COALESCE(attempt_minute,-1), slot LIMIT 1`, floor, now, minute - 30);
    if (archive) head.archiveAfter = now + 30 * MINUTE;
    return archive;
  }

  claim(source, now) {
    const spec = SCHEDULE[source];
    const slot = currentSlot(source, now);
    const elapsed = Math.floor((now - slot) / MINUTE);
    const regularAttempts = spec.regularAttempts ?? Math.min(3, spec.interval);
    const due = elapsed < spec.delay + regularAttempts;
    return this.storage.transactionSync(() => {
      const head = this.head(source);
      if (head.firstExpectedSlot == null && !due) return null;
      const step = spec.interval * MINUTE;
      if (head.lastExpectedSlot == null || slot > head.lastExpectedSlot) {
        if (head.lastExpectedSlot != null && slot - head.lastExpectedSlot > step) {
          this.history(source, slot, now, 'gap', { startSlot: head.lastExpectedSlot + step, endSlot: slot - step, reason: 'schedule_gap' });
        }
        const previous = [...this.sql.exec("SELECT status FROM alert_slots WHERE source = ? AND slot = ?", source, head.lastExpectedSlot ?? -1)][0];
        if (head.lastExpectedSlot != null && previous?.status !== 'complete') {
          this.history(source, head.lastExpectedSlot, now, 'gap', { reason: previous?.status || 'not_attempted' });
        }
        if (head.lastExpectedSlot != null) {
          const window = source === 'fsm' ? FSM_RECOVERY_WINDOW : 2 * NOTICE_HISTORY_MS;
          const first = Math.max(head.lastExpectedSlot, slot - window);
          this.sql.exec(`WITH RECURSIVE missing(tm) AS (SELECT ? UNION ALL SELECT tm + ? FROM missing WHERE tm + ? < ?)
            INSERT OR IGNORE INTO alert_slots(source, slot, attempts, status)
            SELECT ?, tm, 0, 'not_attempted' FROM missing`, first, step, step, slot, source);
        }
        head.firstExpectedSlot ??= slot;
        head.lastExpectedSlot = slot;
        this.saveHead(source, head);
      }
      if (head.retryAt > now) return null;
      // At the publication boundary an unfinished previous slot gets priority.
      const backfillMs = now - spec.backfillAt * MINUTE;
      const minute = Math.floor(now / MINUTE);
      const candidates = [];
      if (spec.backfillAt && Math.floor(backfillMs / MINUTE) % spec.interval === 0) {
        candidates.push({ slot: Math.floor(backfillMs / step) * step, late: true });
      }
      if (due && slot === head.lastExpectedSlot) candidates.push({ slot, late: false });
      for (const { slot: target, late } of candidates) {
        if (target < head.firstExpectedSlot) continue;
        const row = [...this.sql.exec('SELECT * FROM alert_slots WHERE source = ? AND slot = ?', source, target)][0];
        if (row?.attempt_minute === minute) return null;
        if (row?.status === 'complete' || row?.lease_until > now || row?.attempts >= regularAttempts + Number(late)) continue;

        const token = crypto.randomUUID();
        this.sql.exec(`INSERT INTO alert_slots(source, slot, attempts, token, lease_until, attempt_minute, status)
          VALUES (?, ?, 1, ?, ?, ?, 'pending') ON CONFLICT(source, slot) DO UPDATE SET
          attempts = attempts + 1, token = excluded.token, lease_until = excluded.lease_until,
          attempt_minute = excluded.attempt_minute`,
        source, target, token, now + 55000, minute);
        return { slot: target, token, late, attempt: (row?.attempts || 0) + 1 };
      }
      return this.retryGap(source, now, head, slot);
    });
  }

  claimFsmRecovery(now) {
    return this.storage.transactionSync(() => {
      const head = this.head('fsm');
      if (head.retryAt > now || head.nextFsmRecovery > now) return null;
      const minute = Math.floor(now / MINUTE);
      // Spend the existing recovery allowance on the exact predecessor first.
      const adjacent = Object.values(head.episodes || {}).some(e => e.recoveryBaseline && e.since === head.lastReceivedSlot)
        ? head.lastReceivedSlot - SCHEDULE.fsm.interval * MINUTE : -1;
      const rows = [...this.sql.exec(`SELECT slot, attempt_minute FROM alert_slots
        WHERE source = 'fsm' AND status <> 'complete' AND slot > ? AND (slot <= ? OR slot = ?)
        AND COALESCE(lease_until,0) <= ? ORDER BY slot`,
        now - FSM_RECOVERY_WINDOW, now - FSM_RECOVERY_OFFSETS[0] * MINUTE, adjacent, now)];
      // A missed opportunity is superseded by the latest eligible offset, never replayed in a burst.
      const eligible = rows.filter(row => {
        const due = FSM_RECOVERY_OFFSETS.findLast(offset => row.slot + offset * MINUTE <= now);
        return due != null && (row.attempt_minute ?? -1) < row.slot / MINUTE + due;
      });
      const row = rows.find(r => r.slot === adjacent && r.attempt_minute == null)
        ?? (head.recoverFsmOldest ? eligible[0] : eligible.at(-1));
      if (!row) return null;
      const token = crypto.randomUUID();
      this.sql.exec(`UPDATE alert_slots SET attempts = attempts + 1, token = ?, lease_until = ?, attempt_minute = ?
        WHERE source = 'fsm' AND slot = ?`, token, now + 55000, minute, row.slot);
      head.nextFsmRecovery = now + 5 * MINUTE;
      head.recoverFsmOldest = !head.recoverFsmOldest;
      this.saveHead('fsm', head);
      return { slot: row.slot, token, late: true };
    });
  }

  claimQuickRetry(slot, now) {
    if (now < slot || now + 12000 >= slot + 2 * MINUTE) return null;
    return this.storage.transactionSync(() => {
      const head = this.head('warnings');
      if (head.retryAt > now || head.lastExpectedSlot !== slot || head.lastCompleteSlot === slot) return null;
      const token = crypto.randomUUID();
      // Keep the scheduled attempt's minute. A quick retry crossing :00 must
      // not consume the next cron opportunity. Token and lease still serialize it.
      const [row] = this.sql.exec(`UPDATE alert_slots SET attempts = 2, token = ?, lease_until = ?
        WHERE source = 'warnings' AND slot = ? AND status = 'failed' AND attempts = 1 AND token IS NULL
        RETURNING slot`, token, now + 55000, slot);
      return row ? { slot, token, late: false, attempt: 2, quick: true } : null;
    });
  }

  async collect(source, now) {
    const claim = this.claim(source, now);
    if (!claim) return;
    const timedOut = await this.collectClaim(source, now, claim);
    if (source === 'warnings' && timedOut && !claim.late && claim.attempt === 1 &&
        Date.now() + 17000 < claim.slot + 2 * MINUTE) {
      await new Promise(resolve => setTimeout(resolve, 5000));
      now = Date.now();
      const retry = this.claimQuickRetry(claim.slot, now);
      if (retry) await this.collectClaim(source, now, retry);
    }
    // Recover one priority gap only after live collection succeeds, respecting the retry budget.
    if (source === 'warnings' && !claim.late) {
      const recovery = this.storage.transactionSync(() => {
        const head = this.head(source);
        if (head.retryAt > now || !Number.isFinite(head.priorityGap) || currentSlot(source, Date.now()) !== claim.slot) return null;
        return this.retryGap(source, now, head, claim.slot);
      });
      await this.collectClaim(source, now, recovery);
    }
    if (source === 'fsm') await this.collectClaim(source, now, this.claimFsmRecovery(now));
  }

  async collectClaim(source, now, claim) {
    if (!claim) return;
    const { slot, token, late } = claim;
    let snapshot, national;
    let failure;
    try {
      const data = await this.sources[source](slot, late, claim.attempt);
      snapshot = normalize(source, data);
      if (source === 'warnings' && !late) national = data;
    } catch (error) {
      failure = error;
    }
    const checkedAt = Date.now();
    let warningCompletionChange = 0;
    let timedOut = false;
    this.storage.transactionSync(() => {
      const row = [...this.sql.exec('SELECT token, status FROM alert_slots WHERE source = ? AND slot = ?', source, slot)][0];
      if (row?.token !== token) return;
      const head = this.head(source);
      // If a retry fails after a partial snapshot, retain the actual observations.
      const errorCode = typeof failure?.code === 'string' ? failure.code : null;
      const failureStatus = !late && errorCode === 'RWIS_NOT_PUBLISHED' ? 'pending' : 'failed';
      const status = snapshot ? (snapshot.complete ? 'complete' : 'partial')
        : row.status === 'partial' ? 'partial' : failureStatus;
      const error = failure ? String(failure.message || '수집 오류').slice(0, 200) : null;
      this.sql.exec(`UPDATE alert_slots SET status = ?, checked_at = ?, data = COALESCE(?, data),
        error = ?, token = NULL, lease_until = NULL WHERE source = ? AND slot = ?`,
      status, checkedAt, snapshot ? JSON.stringify(snapshot) : null, error, source, slot);
      if (source === 'warnings') warningCompletionChange = Number(status === 'complete') - Number(row.status === 'complete');
      if (source === 'fsm') this.dashboardCache = null;
      const timing = snapshot?.timing ?? failure?.warningTiming ?? null;
      timedOut = timing?.timeout === true;
      this.history(source, slot, checkedAt, 'attempt', { status, error, errorCode, backfill: Boolean(late), snapshot,
        ...(source === 'warnings' ? { quick: !!claim.quick, timing } : {}) });
      if (claim.recovery) {
        head.recoveryFailures = snapshot?.complete ? 0 : Math.min(5, (head.recoveryFailures || 0) + 1);
        head.recoveryAfter = Math.max(head.recoveryAfter, failure?.retryAt || 0,
          now + (source === 'warnings' ? 2 : 2 ** head.recoveryFailures) * MINUTE);
      }
      if (!claim.recovery && Number.isFinite(failure?.retryAt)) head.retryAt = Math.max(head.retryAt || 0, failure.retryAt);
      const currentAttempt = !late && (head.lastAttemptedSlot == null || slot >= head.lastAttemptedSlot);
      if (source === 'warnings') {
        if (timing && (late || currentAttempt)) head[late ? 'backfillTiming' : 'currentTiming'] = timing;
        if (claim.recovery && Number.isFinite(failure?.retryAt)) {
          head.retryAt = Math.max(head.retryAt || 0, failure.retryAt);
        }
      }
      if (currentAttempt) {
        if (source === 'warnings' && snapshot?.complete) {
          if (head.priorityGap === slot) delete head.priorityGap;
          if (national) this.saveHead('warnings-last-good', { checkedAt, rows: national });
        }
        if (source === 'warnings' && !snapshot && head.lastAttemptedSlot === slot && head.status === 'failed') {
          head.priorityGap = slot;
        }
        const consecutiveFailures = head.consecutiveFailures || 0;
        Object.assign(head, {
          lastAttemptedSlot: slot, lastAttemptAt: checkedAt, status, error, errorCode,
          consecutiveFailures: snapshot ? 0 : consecutiveFailures + Number(failureStatus === 'failed')
        });
      }
      // A late VIR publication can be the newest actual reading, even if the next scheduled slot is still pending.
      const latestVir = source === 'vir' && snapshot?.complete && (head.lastReceivedSlot == null
        || slot > head.lastReceivedSlot || (slot === head.lastReceivedSlot && head.lastCompleteSlot !== slot));
      if (snapshot && (currentAttempt || latestVir)) {
        const result = reconcile(source, snapshot, head, slot, checkedAt);
        const previousActive = head.active;
        head.active = result.active;
        if (source !== 'warnings') updateIceEpisodes(head, previousActive, slot, checkedAt);
        head.lastReceivedAt = checkedAt;
        head.lastReceivedSlot = slot;
        if (source === 'vir') head.lastReceivedWasLate = late;
        if (snapshot.complete) {
          head.lastCompleteAt = checkedAt;
          head.lastCompleteSlot = slot;
        }
        for (const event of result.events) this.history(source, slot, checkedAt, event.kind, event);
      }
      if (late && snapshot?.complete) {
        if (head.lastRecoveredSlot == null || slot > head.lastRecoveredSlot) {
          Object.assign(head, { lastRecoveredSlot: slot, lastRecoveredAt: checkedAt });
        }
        this.history(source, slot, checkedAt, 'gap_recovered', { reason: 'exact_slot_backfill' });
      }
      if (source === 'fsm' && snapshot?.complete) {
        this.recordFsmTransition(slot, checkedAt, head);
        if (late) this.recordFsmTransition(slot + SCHEDULE.fsm.interval * MINUTE, checkedAt, head);
      }
      this.saveHead(source, head);
      if (snapshot && currentAttempt && (source === 'fsm' || source === 'frg') &&
          this.roadPush && this.roadPush.mode !== 'off') {
        this.roadPush.observe(checkedAt, this.dashboardHeads(checkedAt).zones);
      }
    });
    const window = this.warningWindow;
    if (warningCompletionChange && window && slot >= window.first && slot < window.expected) {
      window.count += warningCompletionChange;
    }
    return timedOut;
  }

  dashboardHeads(now) {
    const heads = Object.fromEntries(Object.keys(SCHEDULE).filter(source => source !== 'vir' || this.sources.vir)
      .map(source => [source, this.head(source)]));
    return alertDashboard(heads, now);
  }

  fsmDisplay(now) {
    const [record] = this.sql.exec(`SELECT slot, data FROM alert_slots WHERE source = 'fsm'
      AND slot BETWEEN ? AND ? AND status = 'complete' ORDER BY slot DESC LIMIT 1`, now - 25 * MINUTE, now);
    if (!record) return null;
    const { rows } = JSON.parse(record.data);
    const zones = {};
    for (const [zone] of ZONES) {
      const E = rows[`${zone}:E`];
      const S = rows[`${zone}:S`];
      if (!E?.complete || !S?.complete || grade(E.level) === null || grade(S.level) === null) return null;
      zones[zone] = { E: E.level, S: S.level, level: Math.max(E.level, S.level), source: 'FSM', slot: record.slot };
    }
    return { slot: record.slot, zones };
  }

  async collectWarningNotices(now) {
    if (!this.sources.officialWarnings) return;
    const minute = Math.floor(now / MINUTE);
    const claim = this.storage.transactionSync(() => {
      const previous = this.head(WARNING_NOTICE_SOURCE);
      if (previous.attemptMinute >= minute || previous.retryAt > now) return null;
      this.saveHead(WARNING_NOTICE_SOURCE, { ...previous, attemptMinute: minute, lastAttemptAt: now });
      return { from: now - NOTICE_WINDOW_MS };
    });
    if (!claim) return;
    // Give the live warning list a head start on shared collection ticks.
    const deadline = (minute + 1) * MINUTE;
    const ownsMinute = () => this.head(WARNING_NOTICE_SOURCE).attemptMinute === minute;
    if (this.sources.warnings && minute % 2 === 0 && Date.now() + 13000 < deadline) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      if (!ownsMinute()) return;
    }
    let events, failure;
    let quick = false, firstLogged = false;
    const read = async (timeoutMs = 10000) => {
      try {
        events = await this.sources.officialWarnings(claim.from, now, undefined, timeoutMs);
        failure = null;
      } catch (error) {
        failure = error;
      }
    };
    await read();
    const timing = failure?.warningTiming;
    const headerTimeout = timing?.timeout && timing.phase === 'headers';
    const retryDelay = headerTimeout ? 1000 : 2000;
    if ((timing?.timeout || timing?.status >= 500) && timing.status !== 429 &&
        !failure.retryAt && Date.now() + retryDelay + 11000 < deadline && ownsMinute()) {
      firstLogged = true;
      this.history('notices', minute * MINUTE, Date.now(), 'attempt', {
        status: 'failed', backfill: false, quick: false, timing, from: claim.from, until: now
      });
      await new Promise(resolve => setTimeout(resolve, retryDelay));
      if (!ownsMinute()) return;
      // A delayed timer must not consume the next scheduled minute.
      if (Date.now() + 10000 < deadline) {
        quick = true;
        await read();
        // After two header timeouts, use only spare time in this minute.
        // Keep the original range and log both failures before the last try.
        const retry = failure?.warningTiming;
        if (headerTimeout && retry?.timeout && retry.phase === 'headers' && retry.status !== 429 &&
            !failure.retryAt && ownsMinute()) {
          const budget = Math.min(4000, deadline - Date.now() - 500);
          if (budget >= 1500) {
            this.history('notices', minute * MINUTE, Date.now(), 'attempt', {
              status: 'failed', backfill: false, quick: true, timing: retry, from: claim.from, until: now
            });
            await read(budget);
          }
        }
      }
    }
    const receivedAt = Date.now();
    this.storage.transactionSync(() => {
      const head = this.head(WARNING_NOTICE_SOURCE);
      if (head.attemptMinute !== minute) return;
      if (quick || !firstLogged) this.history('notices', minute * MINUTE, receivedAt, 'attempt', {
        status: failure ? 'failed' : 'complete', backfill: false, quick, from: claim.from, until: now,
        timing: events?.warningTiming ?? failure?.warningTiming ?? null
      });
      if (failure) {
        this.saveHead(WARNING_NOTICE_SOURCE, { ...head, status: 'failed',
          currentTiming: failure.warningTiming ?? null,
          retryAt: failure.retryAt || null, error: String(failure.message || '특보 통보자료 수신 오류').slice(0, 160) });
        return;
      }
      this.storeWarningNotices(events, claim.from, now + 1, receivedAt, true);
      const previousEnd = head.coveredUntil ?? head.lastReceivedAt ?? now - NOTICE_HISTORY_MS;
      if (previousEnd < claim.from) {
        head.recoveryFrom = Math.min(head.recoveryFrom ?? previousEnd, previousEnd);
        head.recoveryUntil = Math.max(head.recoveryUntil ?? claim.from, claim.from);
      }
      this.sql.exec('DELETE FROM warning_notices WHERE announced_at < ?', receivedAt - NOTICE_HISTORY_MS);
      this.saveHead(WARNING_NOTICE_SOURCE, { ...head, status: 'complete', lastReceivedAt: receivedAt,
        coveredUntil: now, currentTiming: events.warningTiming ?? null, retryAt: null, error: null });
    });
    if (!failure) await this.recoverWarningNotices(now, minute);
  }

  storeWarningNotices(events, from, until, receivedAt, live) {
    const eligible = events.filter(event => event.announcedAt >= from && event.announcedAt < until);
    if (eligible.length) this.noticeCache = null;
    const fresh = [];
    for (const event of eligible) {
      const stored = this.sql.exec(`INSERT OR IGNORE INTO warning_notices (event_key, announced_at, received_at, data)
        VALUES (?, ?, ?, ?) RETURNING id`, event.key, event.announcedAt, receivedAt, JSON.stringify(event));
      if ([...stored].length && live && this.roadPush && !isReplacedWarningNotice(event, eligible)) {
        fresh.push(event);
      }
    }
    if (fresh.length) this.roadPush.observeWarnings(fresh, receivedAt);
  }

  async recoverWarningNotices(now, minute) {
    const claim = this.storage.transactionSync(() => {
      const head = this.head(WARNING_NOTICE_SOURCE);
      if (head.attemptMinute !== minute || head.recoveryAfter > now || !Number.isFinite(head.recoveryFrom)) return null;
      const end = head.recoveryUntil;
      const start = Math.max(head.recoveryFrom, now - NOTICE_HISTORY_MS);
      if (start >= end) {
        this.saveHead(WARNING_NOTICE_SOURCE, { ...head, recoveryFrom: null, recoveryUntil: null });
        return null;
      }
      this.saveHead(WARNING_NOTICE_SOURCE, { ...head, recoveryFrom: start, recoveryAfter: now + 5 * MINUTE });
      return { from: Math.max(start, end - NOTICE_WINDOW_MS), until: end };
    });
    if (!claim) return;
    let events;
    let failure;
    try {
      events = await this.sources.officialWarnings(claim.from, claim.until, true);
    } catch (error) {
      failure = error;
    }
    const receivedAt = Date.now();
    this.storage.transactionSync(() => {
      const head = this.head(WARNING_NOTICE_SOURCE);
      if (head.recoveryUntil !== claim.until || head.recoveryAfter !== now + 5 * MINUTE) return;
      head.backfillTiming = (events?.warningTiming ?? failure?.warningTiming) ?? null;
      this.history('notices', claim.from, receivedAt, 'attempt', {
        status: failure ? 'failed' : 'complete', backfill: true, from: claim.from, until: claim.until, timing: head.backfillTiming
      });
      if (failure) {
        if (failure.retryAt > receivedAt) head.retryAt = Math.max(head.retryAt || 0, failure.retryAt);
        this.saveHead(WARNING_NOTICE_SOURCE, head);
        return;
      }
      this.storeWarningNotices(events, claim.from, claim.until, receivedAt, false);
      head.recoveryUntil = claim.from > head.recoveryFrom ? claim.from : null;
      if (head.recoveryUntil === null) head.recoveryFrom = null;
      this.saveHead(WARNING_NOTICE_SOURCE, head);
    });
  }

  warningRecovery(now) {
    const warnings = this.head('warnings');
    const notices = this.head(WARNING_NOTICE_SOURCE);
    const [{ oldest }] = this.sql.exec(`SELECT MIN(slot) AS oldest FROM alert_slots INDEXED BY alert_slots_unfinished
      WHERE source = 'warnings' AND slot >= ? AND slot < ? AND status <> 'complete'`,
      now - NOTICE_HISTORY_MS, currentSlot('warnings', now));
    return {
      oldestUnresolvedSlot: oldest ?? null,
      oldestUnresolvedAgeMinutes: oldest == null ? null : Math.floor((now - oldest) / MINUTE),
      noticeGap: notices.recoveryFrom == null ? null : { from: notices.recoveryFrom, until: notices.recoveryUntil },
      current: warnings.currentTiming ?? null, backfill: warnings.backfillTiming ?? null,
      noticeCurrent: notices.currentTiming ?? null, noticeBackfill: notices.backfillTiming ?? null
    };
  }

  warningNoticeStatus() {
    const head = this.head(WARNING_NOTICE_SOURCE);
    return {
      status: head.status || 'pending', lastReceivedAt: head.lastReceivedAt ?? null,
      coveredUntil: head.coveredUntil ?? null,
      lastAttemptAt: head.lastAttemptAt ?? null, retryAt: head.retryAt ?? null, error: head.error ?? null
    };
  }

  endedHistory(now) {
    const existing = this.endedHistoryCache;
    if (existing && now >= existing.now && now < existing.until) return existing;
    const rows = [...this.sql.exec(`SELECT id, source, slot, recorded_at, data
      FROM alert_history INDEXED BY alert_history_ended
      WHERE recorded_at >= ? AND kind IN ('no_longer_listed', 'reduced') AND (kind = 'no_longer_listed'
        OR (kind = 'reduced' AND json_extract(data, '$.previous.level') >= 2 AND json_extract(data, '$.value.level') <= 1))
      ORDER BY id DESC LIMIT 100`, now - NOTICE_HISTORY_MS)].map(row => ({ ...row, data: JSON.parse(row.data) }));
    const until = rows.reduce((next, row) => Math.min(next, row.recorded_at + NOTICE_HISTORY_MS + 1), Infinity);
    return this.endedHistoryCache = { now, until, rows };
  }

  dashboardSnapshot(now) {
    const existing = this.dashboardCache;
    const pushRevision = this.roadPush?.baselineRevision;
    if (existing && now >= existing.now && now < existing.until && existing.pushRevision === pushRevision) {
      return existing.snapshot;
    }
    const [latest] = this.sql.exec('SELECT MAX(id) AS id FROM alert_history');
    const ended = this.endedHistory(now);
    const dashboard = this.dashboardHeads(now);
    this.roadPush?.attachEventIds(dashboard.zones);
    const fsmDisplay = this.fsmDisplay(now);
    const scheduler = this.head('scheduler').lastRunAt ?? null;
    const schedulerOverdue = !Number.isFinite(scheduler) || now - scheduler > 180000;
    const report = { ok: true, scheduler, schedulerOverdue, ...dashboard, ...(fsmDisplay ? { fsmDisplay } : {}), ended: ended.rows, cursor: latest.id ?? 0 };
    const until = Math.min(ended.until, nextMinuteChange(now), schedulerOverdue ? Infinity : scheduler + 180001);
    const snapshot = crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(report))).then(hash => {
      const version = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
      return { etag: `"${version}"`, body: { ...report, version } };
    });
    this.dashboardCache = { now, until, pushRevision, snapshot };
    return snapshot;
  }

  noticeSnapshot(now) {
    const existing = this.noticeCache;
    if (existing && now >= existing.now && now < existing.until) return existing.body;
    const rows = [...this.sql.exec(
      'SELECT id, announced_at, received_at, data FROM warning_notices WHERE announced_at >= ? ORDER BY id DESC LIMIT 200',
      now - NOTICE_HISTORY_MS
    )];
    const body = { ok: true, warningHealth: this.warningHealth(now), ...this.warningNoticeStatus(),
      cursor: rows[0]?.id || 0, events: rows.map(row => ({
        ...JSON.parse(row.data), id: row.id, receivedAt: row.received_at
      })) };
    const until = rows.reduce((next, row) => Math.min(next, row.announced_at + NOTICE_HISTORY_MS + 1),
      nextMinuteChange(now));
    this.noticeCache = { now, until, body };
    return body;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/tick') {
      const now = Date.now();
      const results = await Promise.allSettled([
        ...Object.keys(SCHEDULE).filter(source => typeof this.sources[source] === 'function').map(source => this.collect(source, now)),
        this.collectWarningNotices(now)
      ]);
      this.auditStoredFsm(now);
      await this.roadPush?.tick(Date.now());
      if (results.some(result => result.status === 'rejected')) throw new Error('재난경보 수집 저장 실패');
      this.sql.exec("INSERT INTO alert_heads VALUES ('scheduler', ?) ON CONFLICT(source) DO UPDATE SET data = excluded.data",
        JSON.stringify({ lastRunAt: Math.max(now, this.head('scheduler').lastRunAt || 0) }));
      return Response.json({ ok: true });
    }
    if (request.method !== 'GET') return new Response(null, { status: 405 });
    if (url.pathname === '/warning-last-good') {
      const { rows, checkedAt } = this.head('warnings-last-good');
      return Array.isArray(rows) ? Response.json({ rows, checkedAt }) : new Response(null, { status: 204 });
    }
    if (url.pathname === '/status') {
      const sources = Object.fromEntries(Object.keys(SCHEDULE).filter(source => typeof this.sources[source] === 'function').map(source => {
        const head = this.head(source);
        const expectedSlot = currentSlot(source, Date.now());
        const stale = head.lastCompleteSlot !== expectedSlot;
        return [source, { ...head, expectedSlot, stale, status: head.status || 'pending' }];
      }));
      const latest = [...this.sql.exec('SELECT MAX(id) AS id FROM alert_history')][0];
      const recentGaps = [...this.sql.exec(`SELECT source, slot, kind FROM alert_history INDEXED BY alert_history_gaps
        WHERE kind IN ('gap', 'gap_recovered') ORDER BY id DESC LIMIT 12`)];
      return Response.json({ ok: true, warningHealth: this.warningHealth(Date.now()), warningRecovery: this.warningRecovery(Date.now()), warningCoverage: 'current_list',
        warningNotices: this.warningNoticeStatus(),
        scheduler: this.head('scheduler').lastRunAt ?? null, sources, recentGaps, cursor: latest.id ?? 0 });
    }
    if (url.pathname === '/dashboard') {
      const { etag, body } = await this.dashboardSnapshot(Date.now());
      if (request.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
      return Response.json(body, { headers: { ETag: etag } });
    }
    if (url.pathname === '/warning-notices') {
      return Response.json(this.noticeSnapshot(Date.now()));
    }
    if (url.pathname === '/history') {
      const source = url.searchParams.get('source') || '';
      const after = Number(url.searchParams.get('after') || 0);
      const limit = Number(url.searchParams.get('limit') || 50);
      const from = Number(url.searchParams.get('from') || 0);
      const to = Number(url.searchParams.get('to') || Number.MAX_SAFE_INTEGER);
      const type = url.searchParams.get('type') || '';
      if ((source && source !== 'notices' && !Object.hasOwn(SCHEDULE, source)) || !Number.isSafeInteger(after) || after < 0
        || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from
        || !['', 'attempt', 'gap', 'event'].includes(type)
        || !Number.isInteger(limit) || limit < 1 || limit > 100) {
        return Response.json({ ok: false, code: 'INVALID_HISTORY_QUERY' }, { status: 400 });
      }
      const conditions = ['id > ?', 'slot BETWEEN ? AND ?'];
      const parameters = [after, from, to];
      if (source) {
        conditions.push('source = ?');
        parameters.push(source);
      }
      if (type === 'attempt') conditions.push("kind = 'attempt'");
      if (type === 'gap') conditions.push("kind IN ('gap', 'gap_recovered')");
      if (type === 'event') conditions.push("kind NOT IN ('attempt', 'gap', 'gap_recovered')");
      // For a short window starting at cursor zero, the source/id index can
      // walk weeks of unrelated rows. Sort only matching IDs in the covering
      // slot index, then fetch one page of payloads. Backfills can arrive out
      // of slot order, so both the page boundary and the response use id.
      const bySlot = after === 0 && from > 0 && to - from <= NOTICE_HISTORY_MS && type !== 'gap';
      if (bySlot && !source) {
        // The first column of the slot index must be constrained even on the combined feed.
        const channels = [...Object.keys(SCHEDULE), 'notices'];
        conditions.push(`source IN (${channels.map(() => '?').join(',')})`);
        parameters.push(...channels);
      }
      const where = conditions.join(' AND ');
      const gapIndex = type === 'gap' ? ' INDEXED BY alert_history_gaps' : '';
      const query = bySlot
        ? `SELECT * FROM alert_history WHERE id IN (
             SELECT id FROM alert_history INDEXED BY alert_history_source_slot
             WHERE ${where} ORDER BY id LIMIT ?
           ) ORDER BY id`
        : `SELECT * FROM alert_history${gapIndex} WHERE ${where} ORDER BY id LIMIT ?`;
      const result = this.sql.exec(query, ...parameters, limit + 1);
      const records = [...result];
      // Read the finished cursor, never re-run the query or log payloads.
      if (result.rowsRead >= 1000) console.warn({
        event: 'alert_history_rows_read', source: source || 'all', type: type || 'all',
        path: bySlot ? 'slot' : gapIndex ? 'gap' : 'cursor', rowsRead: result.rowsRead
      });
      const items = records.slice(0, limit).map(row => ({ ...row, data: JSON.parse(row.data) }));
      return Response.json({ ok: true, items, cursor: items.at(-1)?.id ?? after, hasMore: records.length > limit });
    }
    return new Response(null, { status: 404 });
  }
}


export const AWS_REFRESH_NAME = 'kma-aws-r15';
const AWS_REFRESH_MS = 120000;
const AWS_RETRY_MS = 30000;
const AWS_OBSERVATION_MAX_AGE_MS = 15 * 60000;
const AWS_LEASE_MS = 16000;
const AWS_WAIT_MS = 14000;
const dayInKst = now => new Date(now + 9 * 3600000).toISOString().slice(0, 10);

export function freshAwsSnapshot(payload, now = Date.now()) {
  if (!Array.isArray(payload?.regions)) return null;
  const day = dayInKst(now);
  const regions = payload.regions.map(row => {
    const age = now - Date.parse(row.obsTimeKst);
    if (row.obsTimeKst?.startsWith(day) && age >= 0 && age < AWS_OBSERVATION_MAX_AGE_MS) return row;
    return { ...row, obsTimeKst: null, obsTemp: null, obsDayRainMm: null, obsRainDetected: null, obsRain15mMm: null };
  });
  const fresh = { ...payload, regions };
  if (fresh.preservedRegionIds) {
    const observed = new Set(regions.filter(row => row.obsTimeKst).map(row => row.id));
    fresh.preservedRegionIds = fresh.preservedRegionIds.filter(id => observed.has(id));
  }
  return fresh;
}

const hasAwsData = payload => payload?.regions.some(row => row.obsTimeKst);
const noAwsData = { code: 'AWS_NO_RECENT_OBSERVATIONS', error: '기상청 AWS 최신 관측 없음' };

function promoteAwsRegions(current, previous, now) {
  if (!hasAwsData(current)) return null;
  const previousByRegion = new Map((previous?.regions || []).filter(row => row.obsTimeKst).map(row => [row.id, row]));
  const preservedRegionIds = [];
  let received = 0;
  const regions = current.regions.map(row => {
    const prior = previousByRegion.get(row.id);
    if (prior && prior.obsStnId === row.obsStnId && (!row.obsTimeKst || Date.parse(row.obsTimeKst) < Date.parse(prior.obsTimeKst))) {
      preservedRegionIds.push(row.id);
      return prior;
    }
    if (row.obsTimeKst) received++;
    return row;
  });
  return received ? {
    ...current, regions, refreshedAt: new Date(now).toISOString(),
    ...(preservedRegionIds.length ? { preservedRegionIds } : {})
  } : null;
}

function awsResponse(payload, status = 200, ttl = 0) {
  return Response.json(payload, { status, headers: {
    'Cache-Control': ttl > 0 ? `public, max-age=0, s-maxage=${ttl}` : 'no-store'
  } });
}

export class AwsRefresh {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS aws_refresh (id INTEGER PRIMARY KEY, state TEXT NOT NULL)');
  }

  read() {
    const [row] = this.sql.exec('SELECT state FROM aws_refresh WHERE id = 1');
    return row ? JSON.parse(row.state) : {};
  }

  save(state) {
    this.sql.exec('INSERT INTO aws_refresh VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET state = excluded.state',
      JSON.stringify(state));
  }

  claim(now) {
    return this.storage.transactionSync(() => {
      const head = this.read();
      const day = dayInKst(now);
      if (head.leaseUntil > now || head.retryAt > now || (head.day === day && head.nextRefreshAt > now)) return { head };
      const token = crypto.randomUUID();
      this.save({ ...head, token, day, leaseUntil: now + AWS_LEASE_MS });
      return { token };
    });
  }

  async refresh(token, startedAt) {
    let data;
    let error;
    let retryAt = null;
    try {
      data = await fetchAwsRegions(getServiceKey(this.env), {
        force: true, now: startedAt, getCached: () => null, setCached: () => {}
      });
    } catch (failure) {
      error = {
        code: failure.code || 'AWS_UNAVAILABLE',
        error: failure.code ? failure.message : 'AWS 관측을 수신할 수 없습니다.',
        upstreamStatus: failure.upstreamStatus ?? null
      };
      if (failure.upstreamStatus === 429) {
        retryAt = Math.max(startedAt + AWS_REFRESH_MS, Number.isFinite(failure.retryAt) ? failure.retryAt : 0);
      }
    }
    const now = Date.now();
    this.storage.transactionSync(() => {
      const head = this.read();
      if (head.token !== token) return;
      const current = freshAwsSnapshot(data, now);
      const previous = freshAwsSnapshot(head.snapshot, now);
      const promoted = promoteAwsRegions(current, previous, now);
      const sourceError = promoted ? null : error || (hasAwsData(current)
        ? { code: 'AWS_OLDER_OBSERVATIONS', error: '기상청 AWS에서 직전보다 오래된 관측 수신' } : noAwsData);
      this.save({
        day: head.day,
        snapshot: promoted || previous,
        empty: !error && !hasAwsData(current) ? current : null,
        sourceError,
        retryAt,
        nextRefreshAt: promoted ? startedAt + AWS_REFRESH_MS : now + AWS_RETRY_MS
      });
    });
  }

  respond(head, now, refreshing = false) {
    const snapshot = freshAwsSnapshot(head.snapshot, now);
    if (hasAwsData(snapshot)) {
      if (refreshing || head.sourceError) {
        return awsResponse({ ...snapshot, servedFromLastGood: true,
          ...(refreshing ? { refreshing } : { sourceError: head.sourceError }) });
      }
      const midnight = Date.parse(`${dayInKst(now)}T00:00:00+09:00`) + 24 * 3600000;
      const expires = Math.min(head.nextRefreshAt, midnight, ...snapshot.regions.filter(row => row.obsTimeKst)
        .map(row => Date.parse(row.obsTimeKst) + AWS_OBSERVATION_MAX_AGE_MS));
      const ttl = Math.min(90, Math.floor((expires - now) / 1000));
      return awsResponse(snapshot, 200, ttl);
    }
    if (head.empty?.regions) return awsResponse(head.empty);
    return awsResponse({ ok: false, ...(head.sourceError || noAwsData) }, 502);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.pathname !== '/snapshot') return new Response(null, { status: 404 });
    if (!getServiceKey(this.env)) return awsResponse({ ok: false, code: 'KEY_MISSING' }, 503);
    const waitForRefresh = url.searchParams.get('wait') === '1';
    const deadline = Date.now() + AWS_WAIT_MS;
    let interval = 100;
    while (true) {
      const now = Date.now();
      const { token, head } = this.claim(now);
      if (token) {
        const task = this.refresh(token, now);
        this.ctx.waitUntil(task);
        await task;
        return this.respond(this.read(), Date.now());
      }
      if (!(head.leaseUntil > now)) return this.respond(head, now);
      if (!waitForRefresh && hasAwsData(freshAwsSnapshot(head.snapshot, now))) return this.respond(head, now, true);
      if (now >= deadline) return awsResponse({ ok: false, code: 'AWS_REFRESH_PENDING', error: 'AWS 공통 갱신 중' }, 503);
      // Each waiting request owns its timer. A different request can finish or take over the durable lease.
      await new Promise(resolve => setTimeout(resolve, Math.min(interval, deadline - now)));
      interval = Math.min(750, interval * 2);
    }
  }
}

/**
 * 비온다? × 날씨봇 — Cloudflare Workers 무료 티어(24시간 무슬립·일 10만 요청) API 프록시
 * - 비밀 인증키(KMA_SERVICE_KEY 등)는 Cloudflare Workers Secrets(환경변수)에만 보관합니다.
 * - GitHub Pages(poeticecho.github.io) 프론트엔드에서 CORS로 직접 호출해 5분 실시간 갱신을 수행합니다.
 */
/**
 * /rwis 프리픽스 — 광주대구선 RWIS·CCTV 대시보드 API (cloudflare/rwis-worker.js)
 *   /rwis              → rwis-worker 의 /
 *   /rwis/api/status   → rwis-worker 의 /api/status  (기존 bionda /api/* 와 충돌 없음)
 *
 * /api/rwis 도 같은 대상으로 위임합니다. (회사 PC 방화벽이 *.workers.dev 를 막는 환경에서
 * 이미 Service Binding 으로 연결된 Pages 게이트웨이 bionda.pages.dev/api/* 를 통과시키기 위함)
 *   /api/rwis              → /api/rwis
 *   /api/rwis/info         → /
 *   /api/rwis/api/status   → /api/status
 *   /api/rwis/api/cctv     → /api/cctv   (Pages functions 의 `/api/cctv` 정확 일치에도 걸리지 않음)
 */
const RWIS_PREFIXES = ['/api/rwis', '/rwis'];

function matchRwisPrefix(pathname) {
  return RWIS_PREFIXES.find(p => pathname === p || pathname.startsWith(`${p}/`)) || null;
}

function rewriteRwisRequest(request, url, prefix) {
  const suffix = url.pathname.slice(prefix.length);
  const stripped = prefix === '/api/rwis' && /^\/*$/.test(suffix) ? '/api/rwis'
    : suffix === '/info' ? '/' : suffix || '/';
  const target = new URL(url.toString());
  target.pathname = stripped.startsWith('/') ? stripped : `/${stripped}`;
  return new Request(target.toString(), request);
}

const SHARED_CACHE = new Map();
const INFLIGHT = new Map();
const REQUESTS = new Map();
const WORKER_HOURLY_LAST_GOOD_URL = 'https://bionda-edge-cache.internal/__worker_hourly_v3/last-good/r15';
const AWS_LAST_GOOD_PATH = '/__worker_aws/last-good/r15';
let workerHourlyRevalidateUntil = 0;

function shortTerm12FreshCacheKey(nowMs = Date.now()) {
  const sBase = baseShort(nowMs);
  const uBase = baseUltra(nowMs);
  const curHour = timePart(kst(nowMs)).slice(0, 2);
  const vSlot = computeLatestVsrt10MinTmfc(nowMs).tmfc;
  return `short12|${datePart(sBase)}|${timePart(sBase)}|${timePart(uBase)}|v${vSlot}|h${curHour}`;
}

function getCached(key) {
  const item = SHARED_CACHE.get(key);
  return item && item.expires > Date.now() ? item.value : null;
}

function setCached(key, value, ms) {
  if (SHARED_CACHE.size > 400) {
    for (const [k, v] of SHARED_CACHE) if (v.expires <= Date.now()) SHARED_CACHE.delete(k);
    if (SHARED_CACHE.size > 400) SHARED_CACHE.delete(SHARED_CACHE.keys().next().value);
  }
  SHARED_CACHE.set(key, { value, expires: Date.now() + ms });
}

/**
 * Cloudflare Workers(workerd, compatibility_date >= 2025)에서는 종료된 요청(Ended Request)이 만든
 * Promise를 다른 요청에서 await 하면 "This promise was created by a request that has since ended,
 * so it can never settle" 예외와 함께 해당 isolate가 영구 502 교착에 빠집니다.
 * 따라서 요청 간 캐싱은 순수 결과값(SHARED_CACHE) 및 Edge Cache(caches.default)만 사용하고,
 * 미결 Promise 인스턴스는 절대 요청 간에 공유하지 않습니다.
 */
function withInFlight(_key, loader) {
  return Promise.resolve().then(loader);
}

function allow(ip) {
  const now = Date.now();
  const hit = REQUESTS.get(ip) || { t: now, n: 0 };
  if (now - hit.t > 60000) { hit.n = 0; hit.t = now; }
  hit.n++;
  REQUESTS.set(ip, hit);
  if (REQUESTS.size > 5000) REQUESTS.clear();
  return hit.n <= 240;
}

export function buildCorsHeaders(request, env = {}) {
  const headers = new Headers();
  const allowList = String(env.CORS_ORIGINS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const reqOrigin = request.headers.get('Origin');
  if (!allowList.length) {
    headers.set('Access-Control-Allow-Origin', '*');
  } else if (reqOrigin && allowList.includes(reqOrigin)) {
    headers.set('Access-Control-Allow-Origin', reqOrigin);
    headers.set('Vary', 'Origin');
  }
  headers.set('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Content-Type, If-None-Match');
  headers.set('Access-Control-Max-Age', '600');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer-when-downgrade');
  return headers;
}

function jsonResponse(request, env, status, payload, extraHeaders = {}) {
  const headers = buildCorsHeaders(request, env);
  headers.set('Content-Type', 'application/json; charset=utf-8');
  headers.set('Cache-Control', 'no-store');
  for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
  return new Response(request.method === 'HEAD' ? null : JSON.stringify(payload), { status, headers });
}

function edgeCacheRequest(urlObj, stripT = false) {
  const u = new URL('https://bionda-edge-cache.internal' + urlObj.pathname + urlObj.search);
  if (u.pathname === '/api/road-obs-history') u.pathname += '-coverage-v2';
  if (stripT) u.searchParams.delete('t');
  if (u.pathname === '/api/short-term-12' && (!u.search || u.searchParams.get('roster') === '13')) {
    // The default route and roster=15 serve the same set of regions.
    u.searchParams.set('roster', '15');
  }
  if ((urlObj.pathname === '/api/overview-bundle' || urlObj.pathname === '/api/warnings') && u.searchParams.has('places')) {
    const rawPlaces = u.searchParams.get('places') || '';
    const canon = canonicalOverviewPlacesKey(parseOverviewPlacesParam(rawPlaces));
    if (canon) u.searchParams.set('places', canon);
  }
  return new Request(u.toString(), { method: 'GET' });
}

async function matchEdgeCache(request, env, cacheKeyReq) {
  try {
    const cache = globalThis.caches?.default;
    if (!cache) return null;
    const hit = await cache.match(cacheKeyReq);
    if (!hit) return null;
    const headers = new Headers(hit.headers);
    const cors = buildCorsHeaders(request, env);
    cors.forEach((v, k) => headers.set(k, v));
    return new Response(request.method === 'HEAD' ? null : hit.body, { status: hit.status, headers });
  } catch {
    return null;
  }
}

function putEdgeCache(ctx, cacheKeyReq, response) {
  try {
    const cache = globalThis.caches?.default;
    if (!cache || response.status !== 200) return;
    const promise = cache.put(cacheKeyReq, response.clone());
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(promise.catch(() => {}));
    }
  } catch {}
}

async function fetchWithTimeout(url, options = {}, ms = 10000) {
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(ms)
    : undefined;
  return fetch(url, signal ? { ...options, signal } : options);
}

async function fetchKmaFromBase(baseUrl, resource, grid, base, rawKey, timeout = 7500) {
  const u = new URL(baseUrl + resource);
  const cleanKey = deEncodedKey(rawKey);
  u.searchParams.set('serviceKey', cleanKey);
  if (baseUrl.includes('apihub.kma.go.kr')) {
    u.searchParams.set('authKey', cleanKey);
  }
  u.searchParams.set('numOfRows', resource === 'getVilageFcst' ? '1000' : '800');
  u.searchParams.set('pageNo', '1');
  u.searchParams.set('dataType', 'JSON');
  u.searchParams.set('base_date', datePart(base));
  u.searchParams.set('base_time', timePart(base));
  u.searchParams.set('nx', String(grid.nx));
  u.searchParams.set('ny', String(grid.ny));
  const r = await fetchWithTimeout(u.toString(), { headers: { Accept: 'application/json' } }, timeout);
  if (!r.ok) {
    const err = new Error(`기상청 응답 오류 HTTP ${r.status}`);
    err.status = r.status;
    throw err;
  }
  return parseKmaForecastJson(await r.text());
}

async function fetchKma(env, resource, grid, base, timeout = 5000, bypassCache = false) {
  const apiKey = getServiceKey(env);
  if (!apiKey) throw new Error('KMA_SERVICE_KEY 미설정');
  const cacheKey = `kma|${resource}|${grid.nx}|${grid.ny}|${datePart(base)}|${timePart(base)}`;
  const staleKey = `kma-stale|${resource}|${grid.nx}|${grid.ny}`;
  const hit = !bypassCache ? getCached(cacheKey) : null;
  if (hit) return hit;

  return withInFlight(bypassCache ? `${cacheKey}|bypass` : cacheKey, async () => {
    const isApiHubKey = /^[A-Za-z0-9_-]{20,26}$/.test(apiKey.trim()) && !apiKey.includes('dummy');
    const skipDataGoKr = isApiHubKey && Boolean(getCached('skip-host|data.go.kr'));
    const bases = isApiHubKey
      ? (skipDataGoKr ? [APIHUB_FCST_BASE] : [APIHUB_FCST_BASE, DATA_GO_KR_BASE])
      : [DATA_GO_KR_BASE, APIHUB_FCST_BASE];

    let lastErr;
    for (let i = 0; i < bases.length; i++) {
      const baseUrl = bases[i];
      if (isApiHubKey && baseUrl.includes('data.go.kr') && getCached('skip-host|data.go.kr')) {
        continue;
      }
      const attemptTimeout = i > 0 ? Math.min(timeout, 3500) : timeout;
      try {
        const items = await fetchKmaFromBase(baseUrl, resource, grid, base, apiKey, attemptTimeout);
        const ttlMs = resource === 'getVilageFcst' ? 45 * 60000 : 5 * 60000;
        const staleTtlMs = resource === 'getVilageFcst' ? 6 * 3600000 : 90 * 60000;
        setCached(cacheKey, items, ttlMs);
        // 단조 증가(Monotonic) Stale 보호: 과거 발표회차 폴백 조회가 이미 보관된 최신 발표회차를 덮어쓰지 못하도록 차단
        const nextIso = isoKst(base);
        const prevStale = getCached(staleKey);
        if (!prevStale?.base || Date.parse(nextIso) >= Date.parse(prevStale.base)) {
          setCached(staleKey, { items, base: nextIso }, staleTtlMs);
        }
        return items;
      } catch (e) {
        lastErr = e;
        const hostTag = baseUrl.includes('apihub') ? 'apihub' : 'data.go.kr';
        if (isApiHubKey && hostTag === 'data.go.kr' && (e?.status === 401 || e?.status === 403 || /HTTP 40[13]/.test(errMessage(e)))) {
          setCached('skip-host|data.go.kr', true, 60 * 60000);
        }
        console.warn('[fetchKma]', resource, hostTag, grid.nx, grid.ny, errMessage(e));
      }
    }
    throw lastErr;
  });
}

async function fetchWithFallback(env, resource, grid, base, prevMinutes, bypassCache = false) {
  try {
    return { items: await fetchKma(env, resource, grid, base, 5000, bypassCache), base: isoKst(base) };
  } catch (error) {
    const previous = new Date(base.getTime() - prevMinutes * 60000);
    // 이미 직전 정상 수신본(stale)의 발표시각이 previous보다 최신(예: 17:00 보유 중 일시 타임아웃 시 14:00 역행 방지)이면 stale 우선 반환!
    const staleFirst = getCached(`kma-stale|${resource}|${grid.nx}|${grid.ny}`);
    if (staleFirst?.items?.length && staleFirst.base && Date.parse(staleFirst.base) > Date.parse(isoKst(previous))) {
      return {
        items: staleFirst.items,
        base: staleFirst.base,
        notice: '기상청 일시 지연으로 직전 수신 최신회차 유지',
        stale: true
      };
    }
    try {
      return {
        items: await fetchKma(env, resource, grid, previous, 5000, bypassCache),
        base: isoKst(previous),
        notice: '최신 발표분을 가져오지 못해 직전 발표분 사용'
      };
    } catch {
      const stale = getCached(`kma-stale|${resource}|${grid.nx}|${grid.ny}`);
      if (stale?.items?.length) {
        return {
          items: stale.items,
          base: stale.base,
          notice: '기상청 일시 지연으로 직전 수신 자료 사용',
          stale: true
        };
      }
      throw error;
    }
  }
}

async function forecast(env, lat, lon, bypassCache = false) {
  const grid = latlonToGrid(lat, lon);
  if (grid.nx < 1 || grid.nx > 149 || grid.ny < 1 || grid.ny > 253) {
    throw new Error('기상청 예보격자 범위를 벗어난 좌표입니다.');
  }
  const now = Date.now();
  const requests = await Promise.allSettled([
    fetchWithFallback(env, 'getUltraSrtFcst', grid, baseUltra(now), 60, bypassCache),
    fetchWithFallback(env, 'getVilageFcst', grid, baseShort(now), 180, bypassCache),
    fetchWithFallback(env, 'getUltraSrtNcst', grid, baseObservation(now), 60, bypassCache)
  ]);
  return buildForecastResult(grid, now, requests);
}

async function fetchShortTerm12(env, optionsOrForce = false, ctx = null) {
  const apiKey = getServiceKey(env);
  if (!apiKey) throw new Error('KMA_SERVICE_KEY 미설정');
  const opts = typeof optionsOrForce === 'object' && optionsOrForce !== null
    ? optionsOrForce
    : { force: Boolean(optionsOrForce) };
  const force = Boolean(opts.force);
  const refreshShort = opts.refreshShort !== undefined ? Boolean(opts.refreshShort) : force;
  const refreshUltra = opts.refreshUltra !== undefined ? Boolean(opts.refreshUltra) : force;
  const bypassTop = force || refreshShort || refreshUltra;

  const now = Date.now();
  const sBase = baseShort(now);
  const uBase = baseUltra(now);
  const curHour = timePart(kst(now)).slice(0, 2);
  const cacheKey = shortTerm12FreshCacheKey(now);
  const hit = !bypassTop ? getCached(cacheKey) : null;
  if (hit && (!opts.revalidate || (getForecastFreshness(hit, now).status === 'fresh'
      && !hit.sources?.servedFromLastGood))) return hit;

  return withInFlight(bypassTop ? `${cacheKey}|force` : cacheKey, async () => {
    let resolvedUBase = null;
    let probePromise = null;
    const fetchUltraSmart = async (grid) => {
      if (!resolvedUBase) {
        if (!probePromise) {
          probePromise = fetchWithFallback(env, 'getUltraSrtFcst', grid, uBase, 60, refreshUltra)
            .then(res => {
              resolvedUBase = res.base === isoKst(uBase) ? uBase : new Date(uBase.getTime() - 60 * 60000);
              return { firstKey: `${grid.nx},${grid.ny}`, res };
            })
            .catch(err => {
              probePromise = null;
              throw err;
            });
        }
        const probed = await probePromise;
        if (probed.firstKey === `${grid.nx},${grid.ny}`) return probed.res;
      }
      const activeBase = resolvedUBase || uBase;
      return { items: await fetchKma(env, 'getUltraSrtFcst', grid, activeBase, 6000, refreshUltra), base: isoKst(activeBase) };
    };

    const nuriPayload = await collectWeatherNuriShortTerm12({ now });
    let payload = nuriPayload || await collectShortTerm12({
      now,
      fetchShort: (grid) => fetchWithFallback(env, 'getVilageFcst', grid, sBase, 180, refreshShort),
      fetchUltra: fetchUltraSmart
    });
    if (!nuriPayload) {
      payload.sources = { ...payload.sources, provider: 'kma-api' };
    }
    const verifiedKey = `short12-last-verified|h${curHour}`;
    const lastVerified = getCached('short12-global-last-good') || getCached(verifiedKey);

    const completeRegions = (payload.regions || []).filter(r => Array.isArray(r.hours) && r.hours.length > 0).length;
    // 기상청 날씨누리(short-term.do)와 동일한 10분 간격 초단기예보(nph-dfs_vsrt_grd)로 +1h~+6h 정합화
    // - typ02(:30 1회/시간) 대비 최신 10분 슬롯(:40/:50/:00/:10/:20)이 발표된 경우 일반/강제 조회 모두 자동 반영
    if (!nuriPayload && completeRegions >= 15) {
      try {
        const overlaid = await tryFetchVsrt10MinOverlay(env, payload, now, {
          forceOverlay: Boolean(opts.hard),
          ctx
        });
        if (overlaid?.payload) {
          payload = overlaid.payload;
        }
      } catch {}
    }

    if (lastVerified && isOlderForecastEdition(payload, lastVerified)) {
      payload = alignShortTermSnapshotToNow(lastVerified, now) || payload;
    }
    payload = withForecastFreshness(payload, now);
    const isMixed = Boolean(payload.sources?.mixedGeneration);
    if (canPromoteForecastSnapshot(payload, lastVerified)) {
      setCached(verifiedKey, payload, 3 * 3600000);
      setCached('short12-global-last-good', payload, 12 * 3600000);
    }
    const pendingShort = !payload.sources?.shortBase || Date.parse(payload.sources.shortBase) < Date.parse(isoKst(sBase));
    const pendingUltra = !nuriPayload && (!resolvedUBase || resolvedUBase.getTime() < uBase.getTime());
    const ttlMs = (completeRegions < 15 || isMixed) ? 20000 : ((pendingShort || pendingUltra || payload.sources?.freshness?.stale) ? 45000 : 5 * 60000);
    setCached(cacheKey, payload, ttlMs);
    return payload;
  });
}

async function readWorkerHardMeta() {
  const mem = getCached('short12-hard-meta');
  if (mem?.lastHardSuccessAt && mem?.payload?.ok) return mem;
  try {
    const edgeCache = globalThis.caches?.default;
    if (!edgeCache) return null;
    const hit = await edgeCache.match(new Request(SHORT_TERM_HARD_META_URL));
    if (!hit) return null;
    const parsed = await hit.json();
    if (parsed?.lastHardSuccessAt && parsed?.payload?.ok) {
      setCached('short12-hard-meta', parsed, 12 * 3600000);
      return parsed;
    }
  } catch {}
  return null;
}

function storeWorkerHardMeta(ctx, meta) {
  if (!meta?.lastHardSuccessAt || !meta?.payload?.ok) return;
  setCached('short12-hard-meta', meta, 12 * 3600000);
  putEdgeCache(ctx, new Request(SHORT_TERM_HARD_META_URL), new Response(JSON.stringify(meta), {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=43200, s-maxage=43200'
    }
  }));
}

/**
 * 기상청 API허브 10분 간격 초단기 격자(nph-dfs_vsrt_grd) +1h~+6h 정합화 (일반 조회·강제 갱신 공용)
 * - KMA CGI 동시연결 제한 회피를 위해 순차 1연결로 호출하며, 발행된 불변 (tmfc, tmef, var) 12격자 값은
 *   메모리(SHARED_CACHE) + Edge Cache(caches.default)에 15분 캐싱해 중복 호출과 지연을 차단
 * - 실패·지연·결측 시 null 반환 → 상위 호출부가 typ02 최신 조회본을 무손실 유지
 */
async function tryFetchVsrt10MinOverlay(env, basePayload, nowMs = Date.now(), { forceOverlay = false, ctx = null } = {}) {
  const rawKey = getServiceKey(env) || getRoadKey(env);
  if (!rawKey) return null;
  const key = deEncodedKey(rawKey);
  const isApiHubKey = !rawKey.includes('%') && key.length <= 40;
  if (!isApiHubKey) return null;

  const uniquePts = [];
  const seen = new Set();
  for (const r of SHORT_TERM_12_REGIONS) {
    const gk = `${r.grid.nx},${r.grid.ny}`;
    if (!seen.has(gk)) {
      seen.add(gk);
      uniquePts.push(r.grid);
    }
  }

  const edgeCache = globalThis.caches?.default || null;
  const fetchVsrtVar = async (useTmfc, tmef, v) => {
    const memKey = `vsrt10m|${useTmfc}|${tmef}|${v}`;
    const memHit = getCached(memKey);
    if (memHit instanceof Map) return { map: memHit, fileMissing: false };

    const edgeReq = new Request(`https://bionda-edge-cache.internal/__vsrt10m/${useTmfc}/${tmef}/${v}`);
    if (edgeCache) {
      try {
        const edgeHit = await edgeCache.match(edgeReq);
        if (edgeHit) {
          const obj = await edgeHit.json();
          if (obj && typeof obj === 'object') {
            const restored = new Map(Object.entries(obj).map(([k, val]) => [k, Number(val)]));
            if (restored.size > 0) {
              setCached(memKey, restored, 15 * 60000);
              return { map: restored, fileMissing: false };
            }
          }
        }
      } catch {}
    }

    const u = new URL('https://apihub.kma.go.kr/api/typ01/cgi-bin/url/nph-dfs_vsrt_grd');
    u.searchParams.set('tmfc', useTmfc);
    u.searchParams.set('tmef', tmef);
    u.searchParams.set('vars', v);
    u.searchParams.set('disp', '0');
    u.searchParams.set('authKey', key);
    const r = await fetchWithTimeout(u.toString(), {}, 2200);
    if (!r.ok) return { map: null, fileMissing: false };
    const text = await r.text();
    if (!text || text.length > 1500000) return { map: null, fileMissing: false };
    if (/dfs_file_read\s+error/i.test(text.slice(0, 120))) {
      return { map: null, fileMissing: true };
    }
    const map = parseVsrtGridValuesAtPoints(text, uniquePts);
    if (map && map.size > 0) {
      setCached(memKey, map, 15 * 60000);
      if (edgeCache) {
        putEdgeCache(ctx, edgeReq, new Response(JSON.stringify(Object.fromEntries(map)), {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=900, s-maxage=900'
          }
        }));
      }
    }
    return { map, fileMissing: false };
  };

  return reconcileShortTerm12WithVsrt10Min({
    payload: basePayload,
    nowMs,
    fetchVsrtVar,
    forceOverlay,
    maxCalls: 14,
    timeBudgetMs: 4500
  });
}

async function fetchRoadStations(env, line = getRoadLineCode(env), bypassCache = false, ctx = null) {
  const key = getRoadKey(env);
  if (!key) throw new Error('KMA_ROAD_KEY 또는 KMA_SERVICE_KEY 미설정');
  const cacheKey = `road-obs|${line}`;
  const staleKey = `road-obs-last-good|${line}`;
  const edgeLastGoodReq = new Request(`https://bionda-edge-cache.internal/__last_good/road-obs/${encodeURIComponent(line)}`);
  const edgeRoadObsReq = edgeCacheRequest(new URL(`https://bionda-edge-cache.internal/api/road-obs?line=${encodeURIComponent(line)}`), false);
  const hit = !bypassCache ? getCached(cacheKey) : null;
  if (hit) return hit;

  return withInFlight(bypassCache ? `${cacheKey}|bypass` : cacheKey, async () => {
    const now = Date.now();
    // 1분 단위 KMA 도로기상관측 실시간 동기화 (1분 전부터 순차 탐색해 rwis.kma.go.kr와 1~2분 내 정합성 유지)
    let prior = getCached(staleKey);
    if (!prior && globalThis.caches?.default) {
      try { prior = await (await globalThis.caches.default.match(edgeLastGoodReq))?.json(); } catch {}
    }
    const isBranch = String(line) === '14';
    const deadline = now + 9000; // leave room for the 10s browser and 11s diagnostics deadlines
    let partial;
    const heldBatch = (data, extra = {}) => ({
      ...data, ...extra, stale: true, stations: data.stations.map(row => ({ ...row, held: true }))
    });
    const fallback = () => {
      const previous = getCached(staleKey) || prior;
      if (!previous) return null;
      if (isBranch) {
        const report = summarizeRoadFetchFailure(previous, '조회 지연');
        if (!report.servedFromLastGood || report.missingRoadStationIds.length) return null;
      }
      return heldBatch(previous, { servedFromLastGood: true,
        ...(partial ? { missingBatchTm: partial.tm1 } : {}) });
    };
    for (const off of [1, 2, 3, 5, 8]) {
      if (deadline - Date.now() < 500) break;
      try {
        const d = kst(now - off * 60000);
        const tm1 = datePart(d) + timePart(d);
        const u = new URL('https://apihub.kma.go.kr/api/typ01/url/road_stn_obs.php');
        u.searchParams.set('mode', '2');
        u.searchParams.set('tm1', tm1);
        u.searchParams.set('var', String(line));
        u.searchParams.set('disp', '1');
        u.searchParams.set('help', '2');
        u.searchParams.set('authKey', deEncodedKey(key));
        const read = async () => {
          const remaining = deadline - Date.now();
          if (remaining < 500) return [];
          const r = await fetchWithTimeout(u.toString(), {}, Math.min(remaining, 6500));
          if ([401, 403, 429].includes(r.status) || (!r.ok && r.headers?.has('Retry-After'))) return null;
          if (!r.ok) return [];
          return parseRoadStations(new TextDecoder('euc-kr').decode(await r.arrayBuffer()));
        };
        const batch = stations => ({ ok: true, line: String(line), tm1, updatedAt: new Date().toISOString(), stations });
        let parsed = await read();
        if (parsed === null) break;
        if (!parsed.length && (!isBranch || off !== 1)) continue;
        // A partially published minute can contain national rows but no branch TR1.
        // Retry this exact minute once before considering any older observation.
        let incoming = batch(parsed);
        if (isBranch && !summarizeRoadObservations(incoming).branchStationsActive) {
          const retry = !partial && deadline - Date.now() > 1000;
          partial ??= incoming;
          if (retry) {
            await new Promise(resolve => setTimeout(resolve, 350));
            parsed = await read();
            if (parsed === null) break;
            incoming = batch(parsed);
          }
          if (!summarizeRoadObservations(incoming).branchStationsActive) {
            const saved = fallback();
            if (saved) return saved;
            continue;
          }
        }
        const result = mergeRoadReadings(getCached(staleKey) || prior, incoming);
        if (result.stale) return heldBatch(result, { servedFromLastGood: true });
        const coverage = isBranch ? summarizeRoadObservations(result) : null;
        if (!isBranch && !parsed.some(row => row.roadTemp != null || row.temp != null)) continue;
        // Preserve real individual gaps, especially 14208. Never promote a partial
        // or old batch to the complete cache or mark an earlier minute as live.
        if (partial && tm1 < partial.tm1) return heldBatch(result, { missingBatchTm: partial.tm1 });
        if (coverage && coverage.status !== 'healthy') {
          const incomplete = { ...result, partial: true };
          setCached(cacheKey, incomplete, 8000);
          return incomplete;
        }
        setCached(cacheKey, result, 45000);
        setCached(staleKey, result, 15 * 60000);
        if (globalThis.caches?.default) {
          const body = JSON.stringify(result);
          for (const [req, ttl] of [[edgeLastGoodReq, 900], [edgeRoadObsReq, 45]]) {
            putEdgeCache(ctx, req, new Response(body, { headers: {
              'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': `public, max-age=${ttl}`
            } }));
          }
        }
        return result;
      } catch (e) {
        console.warn('[fetchRoadStations] err off=' + off, errMessage(e));
        if (partial) break;
      }
    }
    const saved = fallback();
    if (saved) return saved;
    if (partial?.stations.length) {
      const missing = { ...partial, partial: true };
      setCached(cacheKey, missing, 5000);
      return missing;
    }
    throw new Error('도로기상관측 자료를 가져오지 못했습니다.');
  });
}

async function fetchRoadStationsAtSlot(env, line, slot, bypassCache = false, ctx = null, { exactTime = false, edgeSlots = true } = {}) {
  const key = getRoadKey(env);
  if (!key) return null;
  if (!exactTime && slot.isLatest && !bypassCache) {
    const liveHit = getCached(`road-obs|${line}`);
    if (liveHit?.stations?.length) return liveHit.stations;
  }
  const slotCacheKey = `${exactTime ? "road-history-slot" : "road-slot"}|${line}|${slot.tm1}`;
  const edgeSlotReq = edgeSlots && slot.immutable
    ? new Request(`https://bionda-edge-cache.internal/${exactTime ? "__road_history_slot" : "__road_slot"}/${encodeURIComponent(line)}/${encodeURIComponent(slot.tm1)}`)
    : null;
  if (!bypassCache) {
    const hit = getCached(slotCacheKey);
    if (hit) return hit;
    if (edgeSlotReq) {
      try {
        const edgeHit = await globalThis.caches?.default?.match(edgeSlotReq);
        if (edgeHit) {
          const parsedEdge = await edgeHit.json();
          if (Array.isArray(parsedEdge) && parsedEdge.length) {
            setCached(slotCacheKey, parsedEdge, 6 * 3600000);
            return parsedEdge;
          }
        }
      } catch {}
    }
  }
  try {
    const u = new URL('https://apihub.kma.go.kr/api/typ01/url/road_stn_obs.php');
    u.searchParams.set('mode', '2');
    u.searchParams.set('tm1', slot.tm1);
    u.searchParams.set('var', String(line));
    u.searchParams.set('disp', '1');
    u.searchParams.set('help', '2');
    u.searchParams.set('authKey', deEncodedKey(key));
    const timeout = exactTime ? (bypassCache ? 12500 : 8000) : 4200;
    const r = await fetch(u, { signal: AbortSignal.timeout(timeout) });
    if (exactTime && r.status === 429) return { throttled: true };
    if (!r.ok) return null;
    const bytes = new Uint8Array(await r.arrayBuffer());
    const text = new TextDecoder('euc-kr').decode(bytes);
    const rows = parseRoadStations(text);
    const parsed = exactTime ? rows.filter(row => row.tm === slot.tm1) : rows;
    if (parsed.length && parsed.some(s => s.temp !== null || s.roadTemp !== null)) {
      setCached(slotCacheKey, parsed, slot.immutable ? 6 * 3600000 : 90000);
      if (edgeSlotReq) {
        putEdgeCache(ctx, edgeSlotReq, new Response(JSON.stringify(parsed), {
          status: 200,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=21600, s-maxage=21600' }
        }));
      }
      return parsed;
    }
  } catch (error) {
    if (exactTime) throw error;
  }
  return null;
}

async function fetchRoadStationsTrend(env, line = getRoadLineCode(env), hours = 6, force = false, ctx = null) {
  const key = getRoadKey(env);
  if (!key) throw new Error('KMA_ROAD_KEY 또는 KMA_SERVICE_KEY 미설정');
  const safeHours = Math.max(1, Math.min(12, Math.round(Number(hours) || 6)));
  const cacheKey = `road-obs-trend|${line}|${safeHours}`;
  const staleKey = `road-obs-trend-last-good|${line}|${safeHours}`;
  const hit = !force ? getCached(cacheKey) : null;
  if (hit) return hit;

  return withInFlight(force ? `${cacheKey}|force` : cacheKey, async () => {
    const nowMs = Date.now();
    const slots = buildRoadTrendSlots(nowMs, { hours: safeHours, stepMin: 30 });
    const slotResults = [];
    // Cloudflare Workers 동시 외부연결(6) 제한을 안전하게 지키기 위해 4개씩 분할 조회
    for (let i = 0; i < slots.length; i += 4) {
      const chunk = slots.slice(i, i + 4);
      const settled = await Promise.allSettled(
        chunk.map(async slot => ({
          slot,
          stations: await fetchRoadStationsAtSlot(env, line, slot, force && slot.isLatest, ctx)
        }))
      );
      for (const item of settled) {
        if (item.status === 'fulfilled' && item.value?.stations?.length) {
          slotResults.push(item.value);
        }
      }
    }
    const payload = assembleRoadTrendPayload({ line, hours: safeHours, stepMin: 30, slotResults, nowMs });
    if (payload.times.length > 0) {
      setCached(cacheKey, payload, 5 * 60000);
      setCached(staleKey, payload, 60 * 60000);
      return payload;
    }
    const stale = getCached(staleKey);
    if (stale) return stale;
    throw new Error('도로기상관측 6시간 추세 자료를 가져오지 못했습니다.');
  });
}

/**
 * STEP 5: 제설근무 매칭·CSV 추출용 도로기상관측 과거 구간 청크 조회 (수동 실행 전용 · 1회 최대 37슬롯)
 */
async function fetchRoadStationsHistoryChunk(env, { line = getRoadLineCode(env), endMs = Date.now(), hours = 12, stepMin = 30, force = false, slotsParam = null } = {}, ctx = null) {
  const key = getRoadKey(env);
  if (!key) throw new Error('KMA_ROAD_KEY 또는 KMA_SERVICE_KEY 미설정');
  const nowMs = Date.now();
  const slots = buildRoadHistoryWindowSlots({ endMs, hours, stepMin, nowMs, slotsParam });
  if (!slots) return null;
  // A cold slot may use cache.match, fetch and cache.put. The free plan shares a
  // 50-subrequest budget with the response cache, so large legacy windows use
  // the memory and whole-response caches.
  const edgeSlots = slots.length <= 15;
  const { slotResults, throttled, timedOutSlots } = await readRoadHistorySlots(slots, slot => {
    const bypass = force && (slotsParam !== null || !slot.immutable);
    return fetchRoadStationsAtSlot(env, line, slot, bypass, ctx, { exactTime: true, edgeSlots });
  });
  const result = assembleRoadHistoryChunk({ line, hours, stepMin, slotResults, requestedSlots: slots, nowMs });
  return { ...result, timedOutSlots, throttled };
}

const BRANCH_STN_ID_SET = new Set(['14206', '14409', '14207', '14208', '14209', '14103', '14410']);

function parseAnyTimeMs(val) {
  if (!val) return NaN;
  const s = String(val).trim();
  if (/^\d{12}$/.test(s)) {
    return Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(8, 10)}:${s.slice(10, 12)}:00+09:00`);
  }
  return Date.parse(s);
}

function withDeadline(promise, timeoutMs, label = '응답 시간 초과') {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} (${Math.round(timeoutMs / 1000)}초 초과)`)), timeoutMs);
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function readEdgeCachedJson(pathWithQuery) {
  try {
    const cache = globalThis.caches?.default;
    if (!cache) return null;
    const keyReq = edgeCacheRequest(new URL('https://bionda.pages.dev' + pathWithQuery), false);
    const hit = await cache.match(keyReq);
    if (!hit || !hit.ok) return null;
    return await hit.json();
  } catch {
    return null;
  }
}

/**
 * 도로관측, 012 위험정보, 15개소 단기예보와 특보의 실시간 요약
 */
async function buildLiveBriefingPayload(env, { force = false } = {}, ctx = null) {
  const nowMs = Date.now();
  const roadLine = getRoadLineCode(env);
  const [roadObsRes, roadRiskRes, short12Res, wrnRes] = await Promise.allSettled([
    getRoadKey(env)
      ? withDeadline(
          (!force ? readEdgeCachedJson(`/api/road-obs?line=${encodeURIComponent(roadLine)}`) : Promise.resolve(null))
            .then(hit => hit || fetchRoadStations(env, roadLine, force, ctx)),
          6500,
          '도로관측 조회 지연'
        )
      : Promise.resolve(null),
    getRoadKey(env)
      ? withDeadline(
          (!force ? readEdgeCachedJson('/api/road-risk?roadNum=012') : Promise.resolve(null))
            .then(hit => hit || fetchRoadRisk(env, '012', force)),
          7500,
          '012선 위험정보 조회 지연'
        )
      : Promise.resolve(null),
    getServiceKey(env)
      ? withDeadline(
          (!force ? readEdgeCachedJson('/api/short-term-12?roster=15') : Promise.resolve(null))
            .then(hit => getForecastFreshness(hit).status === 'fresh' ? hit : fetchShortTerm12(env, { force, refreshShort: force, refreshUltra: force })),
          11500,
          '15개소 단기예보 조회 지연'
        )
      : Promise.resolve(null),
    getServiceKey(env)
      ? withDeadline(fetchWrnNowList(env, force), 11000, '특보 조회 지연')
      : Promise.resolve([])
  ]);

  const roadObs = roadObsRes.status === 'fulfilled' ? roadObsRes.value : null;
  const roadRisk = roadRiskRes.status === 'fulfilled' ? roadRiskRes.value : null;
  const short12 = short12Res.status === 'fulfilled' ? short12Res.value : null;
  const wrnAll = wrnRes.status === 'fulfilled' && Array.isArray(wrnRes.value) ? wrnRes.value : [];

  const stations = (roadObs?.stations || [])
    .filter(s => BRANCH_STN_ID_SET.has(String(s?.stnId)))
    .sort((a, b) => (a.milepostKm || 0) - (b.milepostKm || 0))
    .map(s => ({
      stnId: String(s.stnId),
      name: s.name,
      km: s.milepostKm,
      tempC: s.temp,
      roadTempC: s.roadTemp,
      humidityPct: s.humidity,
      surfaceState: s.surfaceState || '건조'
    }));

  const activeWarnings = [];
  for (const p of CORRIDOR_WATCHED_PLACES) {
    const matched = sortWarnings(wrnAll.filter(w => warningMatchesPlace(w, p.name, p.lat, p.lon, new Map())));
    if (matched.length) {
      activeWarnings.push({ place: p.name, titles: matched.map(m => m.title) });
    }
  }

  const branch = roadRisk?.branchSummary || null;
  return {
    ok: true,
    schema: 'bionda-briefing-v2',
    mode: 'live-edge-cached',
    generatedAt: new Date(nowMs).toISOString(),
    generatedKst: isoKst(kst(nowMs)),
    corridor: '고속국도 제12호선 광주대구선 (고령지사 관할 함양IC 95.0k ~ 옥포JC 176.0k)',
    branchRoadRisk: branch ? {
      rangeLabel: branch.rangeLabel,
      maxIce: branch.maxIce,
      iceLabel: branch.iceLabel,
      iceCounts: branch.iceCounts,
      missingIceCount: branch.missingIceCount,
      frgTmKst: roadRisk?.sources?.frgTmKst || roadRisk?.tmKst || null,
      fogTmKst: roadRisk?.sources?.fogTmKst || null
    } : null,
    roadObsTm1: roadObs?.tm1 || null,
    corridorStations: stations,
    forecastSources: short12?.sources || null,
    windowKPIs: short12?.windowKPIs || null,
    activeWarnings
  };
}

/**
 * STEP 4: 전 데이터 파이프라인 신선도·불변식·시차 통합 진단 엔드포인트 (/api/data-health)
 * - 모바일·콜드 PoP에서도 단일 Worker 6소켓 경합으로 타임아웃되지 않도록 Edge Cache 우선 재사용 + 파이프라인별 개별 데드라인 적용
 */
async function serveAwsObservations(request, env, ctx, requestUrl) {
  const key = getServiceKey(env);
  if (!key) return jsonResponse(request, env, 503, { ok: false, code: 'KEY_MISSING' });
  const bypassAwsEdge = requestUrl.searchParams.get('force') === '1'
    || requestUrl.searchParams.get('refresh') === '1'
    || requestUrl.searchParams.get('hard') === '1';
  const awsCachePath = '/api/short-term-12?view=aws&roster=15';
  const awsCacheReq = new Request(`https://bionda-edge-cache.internal${awsCachePath}${env.AWS_REFRESH ? '&shared=1' : ''}`);
  if (!bypassAwsEdge) {
    const awsEdgeHit = await matchEdgeCache(request, env, awsCacheReq);
    if (awsEdgeHit) return awsEdgeHit;
  }
  if (env.AWS_REFRESH) {
    return serveSharedAwsObservations(request, env, ctx, awsCacheReq, bypassAwsEdge);
  }
  let data;
  let sourceError;
  try {
    data = await withInFlight('aws-observations', () => fetchAwsRegions(key, {
      getCached, setCached, force: bypassAwsEdge
    }));
  } catch (error) {
    sourceError = {
      code: error.code || 'AWS_UNAVAILABLE',
      error: error.code ? error.message : 'AWS 관측을 수신할 수 없습니다.',
      upstreamStatus: error.upstreamStatus ?? null
    };
  }
  if (data?.regions.some(row => row.obsTimeKst)) {
    const res = jsonResponse(request, env, 200, data, { 'Cache-Control': 'public, max-age=0, s-maxage=90' });
    if (request.method !== 'HEAD') putEdgeCache(ctx, awsCacheReq, res);
    const previousKey = new Request('https://bionda-edge-cache.internal' + AWS_LAST_GOOD_PATH);
    putEdgeCache(ctx, previousKey, Response.json(data, { headers: { 'Cache-Control': 'public, max-age=900' } }));
    return res;
  }
  const noStore = { 'Cache-Control': 'no-store' };
  if (!bypassAwsEdge) {
    const previous = freshAwsSnapshot(await readEdgeCachedJson(AWS_LAST_GOOD_PATH));
    if (previous?.regions.some(row => row.obsTimeKst)) {
      return jsonResponse(request, env, 200, {
        ...previous, servedFromLastGood: true,
        sourceError: sourceError || { code: 'AWS_NO_RECENT_OBSERVATIONS', error: '기상청 AWS 최신 관측 없음' }
      }, noStore);
    }
  }
  return sourceError
    ? jsonResponse(request, env, 502, { ok: false, ...sourceError }, noStore)
    : jsonResponse(request, env, 200, data, noStore);
}

// Isolate-local throttle plus an edge result shared only during coordinator outages.
// Never share a pending fetch promise across Worker requests.
async function emergencyAwsSnapshot(env, ctx) {
  const path = '/__worker_aws/emergency/r15';
  const hit = await readEdgeCachedJson(path);
  const cached = getCached(path) || hit;
  if (cached?.retryAt > Date.now()) return freshAwsSnapshot(cached.data);
  const retryAt = Date.now() + 120000;
  setCached(path, { retryAt }, 120000);
  let data = null;
  let until = retryAt;
  try {
    const latest = freshAwsSnapshot(await fetchAwsRegions(getServiceKey(env), {
      getCached, setCached, force: true
    }));
    if (latest?.regions.some(row => Number.isFinite(row.obsTemp))) data = latest;
  } catch (error) {
    if (Number.isFinite(error.retryAt)) until = Math.max(until, error.retryAt);
  }
  const entry = { data, retryAt: until };
  const ttl = Math.max(1, until - Date.now());
  setCached(path, entry, ttl);
  putEdgeCache(ctx, new Request('https://bionda-edge-cache.internal' + path),
    Response.json(entry, { headers: { 'Cache-Control': 'public, s-maxage=' + Math.ceil(ttl / 1000) } }));
  return freshAwsSnapshot(data);
}

async function serveSharedAwsObservations(request, env, ctx, awsCacheReq, waitForRefresh) {
  let status = 503;
  let payload = { ok: false, code: 'AWS_REFRESH_UNAVAILABLE', error: 'AWS 공통 갱신 상태 확인 지연' };
  try {
    const coordinator = env.AWS_REFRESH.getByName(AWS_REFRESH_NAME);
    const upstream = await coordinator.fetch(`https://aws.internal/snapshot${waitForRefresh ? '?wait=1' : ''}`);
    const data = await upstream.json();
    if (upstream.ok && data?.kind === 'aws-observations' && Array.isArray(data.regions)) {
      const cacheControl = upstream.headers.get('Cache-Control') || 'no-store';
      const response = jsonResponse(request, env, 200, data, { 'Cache-Control': cacheControl });
      if (!data.servedFromLastGood && /s-maxage=[1-9]/.test(cacheControl)) {
        if (request.method !== 'HEAD') putEdgeCache(ctx, awsCacheReq, response);
        const previousKey = new Request('https://bionda-edge-cache.internal' + AWS_LAST_GOOD_PATH);
        putEdgeCache(ctx, previousKey, Response.json(data, { headers: { 'Cache-Control': 'public, max-age=900' } }));
      }
      return response;
    }
    if (!upstream.ok && data?.code) {
      status = upstream.status;
      payload = data;
    }
  } catch {
    // A coordinator failure must not send every client back to KMA.
  }
  const previous = freshAwsSnapshot(await readEdgeCachedJson(AWS_LAST_GOOD_PATH));
  if (previous?.regions.some(row => row.obsTimeKst)) {
    const { code, error, upstreamStatus } = payload;
    return jsonResponse(request, env, 200, {
      ...previous, servedFromLastGood: true, sourceError: { code, error, upstreamStatus }
    });
  }
  if (env.AWS_EMERGENCY_READS === '1' && request.method === 'GET' && !waitForRefresh &&
      payload.code === 'AWS_REFRESH_UNAVAILABLE' && status === 503) {
    const fallback = await emergencyAwsSnapshot(env, ctx);
    if (fallback?.regions.some(row => Number.isFinite(row.obsTemp))) {
      return jsonResponse(request, env, 200, {
        ...fallback, emergencyRead: true,
        sourceError: { code: payload.code, error: '공통 갱신 지연 · 기상청 직접 조회' }
      });
    }
  }
  return jsonResponse(request, env, status, payload);
}

async function buildDataHealthPayload(env, request, { force = false } = {}, ctx = null) {
  const nowMs = Date.now();
  const roadLine = getRoadLineCode(env);

  const collector = alertCollectionStub(env);
  const [roadObsRes, roadRiskRes, rwisRes, short12Res, wrnRes, awsRes, collectorRes] = await Promise.allSettled([
    getRoadKey(env)
      ? withDeadline(
          (!force ? readEdgeCachedJson(`/api/road-obs?line=${encodeURIComponent(roadLine)}`) : Promise.resolve(null))
            .then(hit => hit || fetchRoadStations(env, roadLine, force, ctx)),
          11000,
          '도로관측 조회 지연'
        )
      : Promise.reject(new Error('ROAD_KEY_MISSING')),
    getRoadKey(env)
      ? withDeadline(
          (!force ? readEdgeCachedJson('/api/road-risk?roadNum=012') : Promise.resolve(null))
            .then(hit => hit || fetchRoadRisk(env, '012', force)),
          7500,
          '012선 위험정보 조회 지연'
        )
      : Promise.reject(new Error('ROAD_KEY_MISSING')),
    withDeadline(
      handleRwisFetch(new Request(`https://bionda.pages.dev/api/rwis${force ? '?refresh=1' : ''}`), env, ctx).then(r => r.json()),
      8000,
      'RWIS 조회 지연'
    ),
    getServiceKey(env)
      ? withDeadline(
          (!force
            ? readEdgeCachedJson('/api/short-term-12?roster=15')
            : Promise.resolve(null)
          ).then(hit => getForecastFreshness(hit, nowMs).status === 'fresh' ? hit
            : fetchShortTerm12(env, { force, refreshShort: false, refreshUltra: force })),
          11500,
          '15개소 단기예보 조회 지연'
        )
      : Promise.reject(new Error('SERVICE_KEY_MISSING')),
    getServiceKey(env)
      ? withDeadline(fetchWrnNowList(env, force), 11000, '특보 조회 지연')
      : Promise.reject(new Error('SERVICE_KEY_MISSING')),
    serveAwsObservations(request, env, ctx, new URL(request.url)).then(response => response.json()),
    collector ? withDeadline(collector.fetch('https://collector.internal/status').then(response => response.json()),
      4000, '예약 수집 상태 조회 지연') : null
  ]);

  const ageMinOf = raw => {
    const ms = parseAnyTimeMs(raw);
    return Number.isFinite(ms) ? Math.max(0, Math.round((nowMs - ms) / 60000)) : null;
  };

  // 1) 도로기상관측 (1분 주기)
  let roadObsPipe;
  if (roadObsRes.status === 'fulfilled') {
    roadObsPipe = summarizeRoadObservations(roadObsRes.value, nowMs);
  } else {
    let previous = getCached(`road-obs-last-good|${roadLine}`);
    if (!previous) {
      try {
        const key = new Request(`https://bionda-edge-cache.internal/__last_good/road-obs/${encodeURIComponent(roadLine)}`);
        previous = await (await globalThis.caches?.default?.match(key))?.json();
      } catch {}
    }
    roadObsPipe = summarizeRoadFetchFailure(previous, errMessage(roadObsRes.reason || '도로관측 미수신'));
  }

  // 2) 012선 도로살얼음 위험정보 ZIP (5분 주기)
  let roadRiskPipe;
  if (roadRiskRes.status === 'fulfilled' && roadRiskRes.value?.ok) {
    const rr = roadRiskRes.value;
    const br = rr.branchSummary || {};
    const frgTm = rr.sources?.frgTmKst || rr.tmKst || null;
    const fogTm = rr.sources?.fogTmKst || null;
    const frgMs = parseAnyTimeMs(frgTm);
    const fogMs = parseAnyTimeMs(fogTm);
    const fogLagMin = (Number.isFinite(frgMs) && Number.isFinite(fogMs)) ? Math.round((frgMs - fogMs) / 60000) : 0;
    const ageMin = ageMinOf(frgTm);
    const sumCnt = Array.isArray(br.iceCounts) ? br.iceCounts.reduce((a, b) => a + b, 0) : 0;
    const invariantOk = br.total1km === (sumCnt + (br.missingIceCount || 0));
    const status = (rr.stale || !invariantOk || (ageMin !== null && ageMin > 20)) ? 'degraded' : 'healthy';
    roadRiskPipe = {
      status,
      frgTmKst: frgTm,
      fogTmKst: fogTm,
      fogLagMinutes: fogLagMin,
      ageMinutes: ageMin,
      branchRange: br.rangeLabel || '함양IC(95.0k)~옥포JC(176.0k)',
      branchMaxFog: br.maxFog ?? null,
      approachFogLevel: rr.approachFogLevel ?? null,
      branchMaxIce: br.maxIce,
      branchIceLabel: br.iceLabel,
      total1km: br.total1km ?? 0,
      missingIceCount: br.missingIceCount ?? 0,
      invariantOk,
      stale: Boolean(rr.stale)
    };
  } else {
    roadRiskPipe = { status: 'critical', error: errMessage(roadRiskRes.reason || '012선 위험정보 미수신') };
  }

  // 3) 기상청 RWIS 실시간 (FR/VR)
  const rwisPipe = rwisRes.status === 'fulfilled'
    ? summarizeRwisHealth(rwisRes.value, nowMs)
    : { status: 'degraded', error: errMessage(rwisRes.reason || 'RWIS 지연') };

  // 4) 15개소 단기·초단기예보
  let short13Pipe;
  if (short12Res.status === 'fulfilled' && short12Res.value?.ok) {
    const s12 = short12Res.value;
    const complete = (s12.regions || []).filter(r => Array.isArray(r.hours) && r.hours.length > 0).length;
    const mixed = Boolean(s12.sources?.mixedGeneration);
    const isFb = Boolean(s12.sources?.isFallback);
    const freshness = getForecastFreshness(s12, nowMs);
    const status = freshness.status === 'fresh' && !freshness.servedFromLastGood ? 'healthy' : 'degraded';
    short13Pipe = {
      status,
      provider: s12.sources?.provider || null,
      shortBase: s12.sources?.shortBase || null,
      ultraBase: s12.sources?.ultraBase || null,
      shortAgeMinutes: ageMinOf(s12.sources?.shortBase),
      ultraAgeMinutes: ageMinOf(s12.sources?.ultraBase),
      freshness,
      completeRegions: complete,
      expectedRegions: 15,
      mixedGeneration: mixed,
      isFallback: isFb,
      snapshotId: s12.snapshotId || s12.sources?.snapshotId || null
    };
  } else {
    short13Pipe = { status: 'critical', error: errMessage(short12Res.reason || '15개소 단기예보 미수신') };
  }

  // 5) 기상특보
  let warningsPipe;
  if (wrnRes.status === 'fulfilled' && Array.isArray(wrnRes.value)) {
    const list = wrnRes.value;
    warningsPipe = {
      status: list._stale ? 'degraded' : 'healthy',
      confirmed: !list._stale,
      fromCollector: Boolean(list._fromCollector),
      checkedAt: list._checkedAt ?? null,
      nationalActiveCount: list.length,
      stale: Boolean(list._stale)
    };
  } else {
    warningsPipe = { status: 'degraded', error: errMessage(wrnRes.reason || '특보 조회 지연') };
  }

  const aws = summarizeAwsHealth(awsRes);
  const alertCollector = collector ? summarizeAlertCollector(collectorRes.value, nowMs) : null;
  warningsPipe = separateWarningProbe(warningsPipe, alertCollector, Date.now());
  const pipelines = { aws, roadObs: roadObsPipe, roadRisk012: roadRiskPipe, rwis: rwisPipe,
    shortTerm13: short13Pipe, warnings: warningsPipe, ...(alertCollector ? { alertCollector } : {}) };
  return {
    ok: true,
    checkedAt: new Date(nowMs).toISOString(),
    checkedKst: isoKst(kst(nowMs)),
    ...summarizeServiceHealth(pipelines),
    runtime: {
      platform: 'cloudflare-workers',
      forecastConfigured: Boolean(getServiceKey(env)),
      roadConfigured: Boolean(getRoadKey(env)),
      radarConfigured: Boolean(getRadarKey(env)),
      cctvConfigured: isCctvConfigured(env)
    },
    pipelines
  };
}

async function fetchRoadRiskFiles(key, roadNum, tmUtc, filter = /_(1KM)_(FRG|FOG)_/i) {
  const u = new URL('https://apihub.kma.go.kr/api/typ04/url/road_file_down.php');
  u.searchParams.set('tm', tmUtc);
  u.searchParams.set('roadNum', roadNum);
  u.searchParams.set('authKey', deEncodedKey(key));
  const r = await fetchWithTimeout(u.toString(), {}, 5500);
  if (!r.ok) throw upstreamAlertError(r, '기상청 012 노선 위험 ZIP');
  const bytes = new Uint8Array(await r.arrayBuffer());
  if (bytes.length < 22 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error('기상청 012 노선 위험 ZIP 미수신');
  return extractZipTextEntries(bytes, name => filter.test(name));
}

function upstreamAlertError(response, label) {
  const error = new Error(`${label} HTTP ${response.status}`);
  if (response.status === 429) {
    const retry = response.headers?.get('Retry-After') || '';
    const seconds = /^\d+$/.test(retry) ? Number(retry) : NaN;
    error.retryAt = Number.isFinite(seconds) ? Date.now() + seconds * 1000 : Date.parse(retry);
    if (!Number.isFinite(error.retryAt)) error.retryAt = Date.now() + 5 * 60000;
  }
  return error;
}

async function fetchFrgCollectionSlot(env, slot) {
  const key = getRoadKey(env);
  if (!key) throw new Error('기상청 도로 인증키 미설정');
  const { tmUtc, tmKst } = utcFiveMinSlot(slot);
  const files = await fetchRoadRiskFiles(key, '012', tmUtc, /_1KM_FRG_/i);
  const exact = Object.entries(files).find(([file]) => parseZipEntryTimestamp(file)?.tmUtc === tmUtc);
  const frgRows = exact ? parseRoadRiskCsv(exact[1]) : [];
  if (!frgRows.length) throw new Error('기상청 012 FRG 대상 회차 미수신');
  return buildRoadRiskPayload({ roadNum: '012', tmUtc, tmKst, frgRows }).stationRisks;
}

async function fetchRoadRisk(env, roadNum = '012', bypassCache = false) {
  const key = getRoadKey(env);
  if (!key) throw new Error('KMA_ROAD_KEY 또는 KMA_SERVICE_KEY 미설정');
  const cleanNum = String(roadNum || '012').replace(/\D/g, '').padStart(3, '0').slice(-3);
  const cacheKey = `road-risk|${cleanNum}`;
  const staleKey = `road-risk-last-good|${cleanNum}`;
  const hit = !bypassCache ? getCached(cacheKey) : null;
  if (hit) return hit;

  return withInFlight(bypassCache ? `${cacheKey}|bypass` : cacheKey, async () => {
    const now = Date.now();
    // KMA APIHub 도로살얼음 위험정보는 5분 주기로 생산되므로 3분 전부터 5분 슬롯을 탐색하고 4분 캐시로 최신성 유지
    const offsetsMinutes = [3, 5, 10, 15, 20];
    for (const off of offsetsMinutes) {
      try {
        const { tmUtc, tmKst } = utcFiveMinSlot(now - off * 60000);
        const files = await fetchRoadRiskFiles(key, cleanNum, tmUtc);
        const frgEntry = Object.entries(files).find(([k]) => /_FRG_/i.test(k));
        const fogEntry = Object.entries(files).find(([k]) => /_FOG_/i.test(k));
        if (!frgEntry && !fogEntry) continue;
        const frgRows = frgEntry ? parseRoadRiskCsv(frgEntry[1]) : [];
        const fogRows = fogEntry ? parseRoadRiskCsv(fogEntry[1]) : [];
        if (!frgRows.length && !fogRows.length) continue;
        const frgMeta = frgEntry ? parseZipEntryTimestamp(frgEntry[0]) : null;
        const fogMeta = fogEntry ? parseZipEntryTimestamp(fogEntry[0]) : null;
        const payload = buildRoadRiskPayload({
          roadNum: cleanNum,
          tmUtc,
          tmKst,
          frgTmUtc: frgMeta?.tmUtc || null,
          frgTmKst: frgMeta?.tmKst || null,
          fogTmUtc: fogMeta?.tmUtc || null,
          fogTmKst: fogMeta?.tmKst || null,
          frgRows,
          fogRows
        });
        // Keep the map view with the same ZIP cache entry without changing the existing JSON shape.
        Object.defineProperty(payload, 'mapLinks', { value: frgMeta && frgRows.length ? {
          tmKst: frgMeta.tmKst,
          updatedAt: payload.updatedAt,
          links: frgRows.map(row => [row.lat, row.lon, row.level])
        } : null });
        setCached(cacheKey, payload, 4 * 60000);
        setCached(staleKey, payload, 25 * 60000);
        return payload;
      } catch (e) {
        console.warn('[fetchRoadRisk] err off=' + off, errMessage(e));
      }
    }
    const stale = getCached(staleKey);
    if (stale) return { ...stale, stale: true, isFallback: true };
    throw new Error('도로 위험기상정보(FRG/FOG) ZIP 자료를 가져오지 못했습니다.');
  });
}

async function getObservationForPlace(env, lat, lon, bypassCache = false) {
  const cacheKey = `obs|${lat.toFixed(3)}|${lon.toFixed(3)}`;
  const hit = !bypassCache ? getCached(cacheKey) : null;
  if (hit) return hit;

  let roadMatch = null;
  try {
    const roadData = await fetchRoadStations(env, getRoadLineCode(env), bypassCache);
    const m = matchRoadStation(lat, lon, roadData.stations);
    if (m && m.distanceKm <= 28) roadMatch = roadData.stale ? { ...m, held: true } : m;
  } catch {}

  let kmaNcst = null;
  const needsNcstFallback = !roadMatch || roadMatch.temp === null || roadMatch.humidity === null;
  try {
    const grid = latlonToGrid(lat, lon);
    const ncstBase = baseObservation(Date.now());
    const cachedNcstItems = !bypassCache ? getCached(`kma|getUltraSrtNcst|${grid.nx}|${grid.ny}|${datePart(ncstBase)}|${timePart(ncstBase)}`) : null;
    const res = cachedNcstItems
      ? { items: cachedNcstItems, base: isoKst(ncstBase) }
      : needsNcstFallback
        ? await fetchWithFallback(env, 'getUltraSrtNcst', grid, ncstBase, 60, bypassCache)
        : null;
    kmaNcst = parseNcstValues(res, grid);
  } catch {}

  const out = mergeObservationResult(roadMatch, kmaNcst);
  if (!roadMatch?.held) setCached(cacheKey, out, 90000);
  return out;
}

async function fetchOverviewBundle(env, { placesParam = '', line = getRoadLineCode(env), roadNum = '012', force = false, hard = false } = {}, ctx = null) {
  const places = parseOverviewPlacesParam(placesParam);
  if (!places.length) throw new Error('조회할 유효한 국내 좌표가 없습니다.');
  const now = Date.now();
  const sBase = baseShort(now);
  const uBase = baseUltra(now);
  const oBase = baseObservation(now);
  const bypassBundle = Boolean(force || hard);
  const bypassHeavy = Boolean(hard);
  const bundleKey = `bundle|${line}|${roadNum}|${canonicalOverviewPlacesKey(places)}|${timePart(uBase)}|${timePart(sBase)}`;
  const hit = !bypassBundle ? getCached(bundleKey) : null;
  if (hit) return hit;

  return withInFlight(bypassHeavy ? `${bundleKey}|hard` : bypassBundle ? `${bundleKey}|force` : bundleKey, async () => {
    const uniqueGrids = new Map();
    for (const p of places) {
      const gk = `${p.grid.nx},${p.grid.ny}`;
      if (!uniqueGrids.has(gk)) uniqueGrids.set(gk, p.grid);
    }
    const gridEntries = [...uniqueGrids.entries()];

    // 1) 도로관측 · 012위험 · 특보 · 첫 번째 격자(ultra probe) 병렬 시작 후 나머지 격자는 2개씩 분할 (Cloudflare 6연결 한도 내 타임아웃 방지)
    const roadPromise = getRoadKey(env) ? fetchRoadStations(env, line, bypassBundle, ctx).catch(() => null) : Promise.resolve(null);
    const riskPromise = getRoadKey(env) ? fetchRoadRisk(env, roadNum, bypassHeavy).catch(() => null) : Promise.resolve(null);
    const wrnPromise = fetchWrnNowList(env, bypassBundle).catch(() => null);

    const gridResults = new Map();
    let forecastPromise = Promise.resolve();
    if (getServiceKey(env) && gridEntries.length) {
      let resolvedUBase = null;
      let ultraProbePromise = null;
      const fetchBundleUltra = async (grid) => {
        if (!resolvedUBase) {
          if (!ultraProbePromise) {
            ultraProbePromise = fetchWithFallback(env, 'getUltraSrtFcst', grid, uBase, 60, bypassBundle)
              .then(res => {
                resolvedUBase = res.notice ? new Date(uBase.getTime() - 60 * 60000) : uBase;
                return { firstKey: `${grid.nx},${grid.ny}`, res };
              })
              .catch(err => {
                ultraProbePromise = null;
                throw err;
              });
          }
          const probed = await ultraProbePromise;
          if (probed.firstKey === `${grid.nx},${grid.ny}`) return probed.res;
        }
        const activeBase = resolvedUBase || uBase;
        return { items: await fetchKma(env, 'getUltraSrtFcst', grid, activeBase, 6000, bypassBundle), base: isoKst(activeBase) };
      };

      const roadMatchGate = roadPromise.then(roadData => {
        const placeRoadMatches = new Map();
        const gridNeedsNcst = new Set();
        for (const p of places) {
          const gk = `${p.grid.nx},${p.grid.ny}`;
          const rm = roadData?.stations?.length ? matchRoadStation(p.lat, p.lon, roadData.stations) : null;
          const validRm = rm && rm.distanceKm <= 28 ? rm : null;
          placeRoadMatches.set(p.key, validRm);
          if (!validRm || validRm.temp === null || validRm.humidity === null) {
            gridNeedsNcst.add(gk);
          }
        }
        return { roadData, placeRoadMatches, gridNeedsNcst };
      });

      const runGrid = async ([gk, grid]) => {
        const ncstPromise = roadMatchGate.then(({ gridNeedsNcst }) =>
          gridNeedsNcst.has(gk) ? fetchWithFallback(env, 'getUltraSrtNcst', grid, oBase, 60, bypassBundle) : null
        );
        const requests = await Promise.allSettled([
          fetchBundleUltra(grid),
          fetchWithFallback(env, 'getVilageFcst', grid, sBase, 180, bypassHeavy),
          ncstPromise
        ]);
        gridResults.set(gk, requests);
      };

      forecastPromise = (async () => {
        await runGrid(gridEntries[0]);
        const rest = gridEntries.slice(1);
        for (let idx = 0; idx < rest.length; idx += 2) {
          await Promise.allSettled(rest.slice(idx, idx + 2).map(runGrid));
        }
      })();
    }

    const [roadData, roadRisk, warningResult] = await Promise.all([roadPromise, riskPromise, wrnPromise, forecastPromise]);
    const allWarnings = warningResult || [];
    const hasSubZones = allWarnings.some(w => w.regUpKo && w.regKo !== w.regUpKo);
    const capPolyMap = hasSubZones ? await getCapPolygonMap(bypassHeavy) : new Map();

    const placeRoadMatches = new Map();
    for (const p of places) {
      const rm = roadData?.stations?.length ? matchRoadStation(p.lat, p.lon, roadData.stations) : null;
      placeRoadMatches.set(p.key, rm && rm.distanceKm <= 28 ? rm : null);
    }

    const items = {};
    for (const p of places) {
      const gk = `${p.grid.nx},${p.grid.ny}`;
      const reqs = gridResults.get(gk);
      const rm = placeRoadMatches.get(p.key) || null;
      const ncstSettled = reqs?.[2]?.status === 'fulfilled' && reqs[2].value ? reqs[2] : null;
      const kmaNcst = ncstSettled ? parseNcstValues(ncstSettled.value, p.grid) : null;
      const observation = (rm || kmaNcst) ? mergeObservationResult(rm, kmaNcst) : null;
      if (rm && roadData?.stale) observation.held = true;

      let fcst = null;
      if (reqs && (reqs[0].status === 'fulfilled' || reqs[1].status === 'fulfilled')) {
        try {
          fcst = buildForecastResult(p.grid, now, [
            reqs[0],
            reqs[1],
            ncstSettled || { status: 'rejected', reason: new Error('road obs matched') }
          ]);
        } catch {}
      }

      const matchedWrn = sortWarnings(allWarnings.filter(w => warningMatchesPlace(w, p.name, p.lat, p.lon, capPolyMap)));
      items[p.key] = {
        name: p.name,
        observation,
        forecast: fcst,
        warningsConfirmed: Boolean(getServiceKey(env)) && warningResult !== null && !allWarnings._stale,
        warnings: matchedWrn
      };
    }

    const payload = {
      ok: true,
      mode: 'overview-bundle',
      updatedAt: new Date(now).toISOString(),
      roadLine: String(line),
      roadObsTm: roadData?.tm1 || null,
      roadObsStale: Boolean(roadData?.stale || roadData?.partial),
      roadStations: roadData?.stations || [],
      roadRisk,
      items
    };
    if (!payload.roadObsStale) setCached(bundleKey, payload, roadData?.stations?.length ? 45000 : 15000);
    return payload;
  });
}

async function readWarningRows(url, channel, parse, timeoutMs = 10000) {
  const start = performance.now();
  const timing = { channel, timeoutMs, status: null, headersMs: null, bodyMs: null, phase: 'headers' };
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await fetch(url.toString(), { signal });
    timing.headersMs = Math.round(performance.now() - start);
    timing.status = response.status;
    timing.phase = 'http';
    if (!response.ok) throw upstreamAlertError(response, channel);
    timing.phase = 'body';
    const bytes = await response.arrayBuffer();
    timing.bodyMs = Math.max(0, Math.round(performance.now() - start) - timing.headersMs);
    timing.phase = 'parse';
    timing.remainingMs = Math.max(0, timeoutMs - timing.headersMs - timing.bodyMs);
    const rows = await parse(new TextDecoder('euc-kr').decode(bytes), signal, timing);
    timing.phase = 'complete';
    Object.defineProperty(rows, 'warningTiming', { value: timing });
    return rows;
  } catch (error) {
    timing.timeout = ['AbortError', 'TimeoutError'].includes(error.name);
    Object.defineProperty(error, 'warningTiming', { value: timing });
    throw error;
  } finally {
    timing.totalMs = Math.round(performance.now() - start);
    if (timing.timeout && timing.phase === 'headers') timing.headersMs = timing.totalMs;
  }
}

async function fetchWarningCollectionSnapshot(env, historicalSlot, timeoutMs) {
  const key = getServiceKey(env);
  if (!key) throw new Error('기상청 특보 인증키 미설정');
  const u = new URL('https://apihub.kma.go.kr/api/typ01/url/wrn_now_data.php');
  u.searchParams.set('fe', 'f');
  const tm = historicalSlot == null ? '' : datePart(kst(historicalSlot)) + timePart(kst(historicalSlot));
  u.searchParams.set('tm', tm);
  u.searchParams.set('disp', '0');
  u.searchParams.set('help', '2');
  u.searchParams.set('authKey', deEncodedKey(key));
  const parsed = await readWarningRows(u, tm ? 'warnings-backfill' : 'warnings-current', async (text, signal, timing) => {
    const rows = await readWrnNowSnapshot(text, historicalSlot, u, signal,
      response => upstreamAlertError(response, timing.channel + '-confirm'), timing);
    if (tm && rows.some(row => row.tmFc > tm)) throw new Error('대상 회차 이후의 특보 발표 수신');
    return rows;
  }, timeoutMs);
  Object.defineProperty(parsed, '_checkedAt', { value: new Date().toISOString() });
  return parsed;
}

async function fetchWrnNowList(env, bypassCache = false) {
  const key = getServiceKey(env);
  if (!key) return [];
  const cacheKey = 'kma-wrn-now';
  const staleKey = 'kma-wrn-now-last-good';
  const hit = !bypassCache ? getCached(cacheKey) : null;
  if (hit) return hit;
  return withInFlight(bypassCache ? `${cacheKey}|bypass` : cacheKey, async () => {
    try {
      const parsed = await fetchWarningCollectionSnapshot(env);
      setCached(cacheKey, parsed, 90000);
      setCached(staleKey, parsed, 20 * 60000);
      return parsed;
    } catch (e) {
      console.warn('[fetchWrnNowList]', errMessage(e));
      // The Durable Object holds only the most recent validated nationwide
      // list, never a historical recovery or the narrower dashboard subset.
      const local = getCached(staleKey);
      let previous = local && { checkedAt: Date.parse(local._checkedAt), rows: local };
      const collector = alertCollectionStub(env);
      if (collector) {
        try {
          const saved = await withDeadline(collector.fetch('https://collector.internal/warning-last-good')
            .then(res => res.status === 200 ? res.json() : null), 750);
          if (Array.isArray(saved?.rows) && Number.isFinite(saved.checkedAt) &&
              saved.checkedAt <= Date.now() && (!previous || saved.checkedAt > previous.checkedAt)) previous = { ...saved, fromCollector: true };
        } catch { /* A storage outage must not suppress the local fallback. */ }
      }
      const remaining = previous ? previous.checkedAt + 20 * 60000 - Date.now() : 0;
      if (!(remaining > 0 && remaining <= 20 * 60000)) throw e;
      const out = [...previous.rows];
      Object.defineProperties(out, { _stale: { value: true },
        _fromCollector: { value: previous.fromCollector === true },
        _checkedAt: { value: new Date(previous.checkedAt).toISOString() } });
      setCached(cacheKey, out, Math.min(45000, remaining));
      return out;
    }
  });
}

async function fetchCapXml(file = '', bypassCache = false) {
  const cleanFile = String(file || '').trim();
  if (cleanFile && !/^KR\.W\d+_\d{12}_[A-Z]{2,6}_\d+_(EN|KR)\.xml$/.test(cleanFile)) {
    throw new Error('유효하지 않은 CAP XML 파일명입니다.');
  }
  const cacheKey = `cap|${cleanFile || 'rss'}`;
  const hit = !bypassCache ? getCached(cacheKey) : null;
  if (hit) return hit;
  return withInFlight((bypassCache && !cleanFile) ? `${cacheKey}|bypass` : cacheKey, async () => {
    const targetUrl = cleanFile
      ? `https://www.weather.go.kr/w/repositary/xml/wrn/xml/${cleanFile}`
      : 'https://www.weather.go.kr/w/rss/cap/warning.do';
    const r = await fetchWithTimeout(targetUrl, { headers: { 'User-Agent': 'Mozilla/5.0' } }, 10000);
    if (!r.ok) throw new Error(`기상청 CAP 응답 오류 HTTP ${r.status}`);
    const xml = await r.text();
    setCached(cacheKey, xml, cleanFile ? 30 * 60000 : 60000);
    return xml;
  });
}

async function getCapPolygonMap(bypassCache = false) {
  const cached = !bypassCache ? getCached('kma-cap-polygons') : null;
  if (cached) return cached;
  const polyMap = new Map();
  try {
    const rssXml = await fetchCapXml('', bypassCache);
    const links = extractCapLinksFromRss(rssXml, 8);
    const docs = await Promise.allSettled(links.map(f => fetchCapXml(f, false)));
    for (const res of docs) {
      if (res.status === 'fulfilled') populateCapPolygons(res.value, polyMap);
    }
  } catch {}
  setCached('kma-cap-polygons', polyMap, 120000);
  return polyMap;
}

async function radarImage(env, bypassCache = false) {
  const radarKey = getRadarKey(env);
  if (!radarKey) throw new Error('KMA_RADAR_KEY 미설정');
  const cacheKey = 'radar-visual';
  const cache = !bypassCache ? getCached(cacheKey) : null;
  if (cache) return cache;
  return withInFlight(bypassCache ? `${cacheKey}|bypass` : cacheKey, async () => {
    const u = new URL('https://apihub.kma.go.kr/api/typ03/cgi/rdr/nph-rdr_cmp1_img');
    const p = { cmp: 'HSR', qcd: 'HSLP', obs: 'ECHD', color: 'C4', aws: '0', map: 'HR', grid: '2', legend: '1', size: '800', itv: '5', zoom_level: '0', zoom_x: '0000000', zoom_y: '0000000', gov: '', authKey: deEncodedKey(radarKey) };
    for (const [k, v] of Object.entries(p)) u.searchParams.set(k, v);
    const r = await fetchWithTimeout(u.toString(), {}, 12000);
    if (!r.ok) throw new Error(`레이더 서버 오류 HTTP ${r.status}`);
    const bytes = new Uint8Array(await r.arrayBuffer());
    const type = detectRadarImageType(bytes);
    const out = { bytes, type };
    setCached(cacheKey, out, 4 * 60000);
    return out;
  });
}

export function __resetWorkerCaches() {
  SHARED_CACHE.clear();
  INFLIGHT.clear();
  REQUESTS.clear();
  workerHourlyRevalidateUntil = 0;
}

async function fetchOfficialWarningNotices(env, from, until, backfill = false, timeoutMs) {
  const key = getServiceKey(env);
  if (!key) throw new Error('기상청 특보 인증키 미설정');
  const u = new URL('https://apihub.kma.go.kr/api/typ01/url/wrn_met_data.php');
  const stamp = ms => datePart(kst(ms)) + timePart(kst(ms));
  u.search = new URLSearchParams({ stn: '0', tmfc1: stamp(from), tmfc2: stamp(until),
    disp: '0', help: '2', authKey: deEncodedKey(key) });
  return readWarningRows(u, backfill ? 'notices-backfill' : 'notices-current', parseWarningNotices, timeoutMs);
}

function collectionSources(env) {
  const rwisSlot = (fetchSlot, slot, late) => fetchSlot(env,
    new Date(slot + 9 * 3600000).toISOString().slice(0, 16).replace(/\D/g, ''),
    { checkPublication: !late });
  return {
    // Keep the public request deadline at 10s. Cron has room for a slower
    // first response, one quick retry and (after live success) one gap.
    warnings: (slot, late, attempt) => fetchWarningCollectionSnapshot(env, late ? slot : undefined,
      late ? 15000 : attempt === 1 ? 25000 : 10000),
    officialWarnings: (from, until, backfill, timeoutMs) => fetchOfficialWarningNotices(env, from, until, backfill, timeoutMs),
    fsm: (slot, late) => rwisSlot(fetchFsmCollectionSlot, slot, late),
    vir: (slot, late) => rwisSlot(fetchVirCollectionSlot, slot, late),
    frg: slot => fetchFrgCollectionSlot(env, slot)
  };
}

export class WeatherAlertCollection extends AlertCollection {
  constructor(ctx, env) {
    super(ctx, collectionSources(env));
    this.pushEnvironment = env;
  }

  async pushWeather(now, ids, includePrecipitation) {
    const dashboard = this.dashboardHeads(now);
    const warnings = dashboard.sources.warnings.status === 'complete' && !dashboard.sources.warnings.stale
      ? dashboard.warnings : null;
    if (!ids.length) return { warnings };
    const line = getRoadLineCode(this.pushEnvironment);
    const cached = getCached('road-obs|' + line) || await readEdgeCachedJson('/api/road-obs?line=' + encodeURIComponent(line));
    const fresh = data => data && !data.stale && data.stations?.some(row => now - Date.parse(row.time) <= 600000);
    const road = fresh(cached) ? cached : await withDeadline(fetchRoadStations(this.pushEnvironment, line), 3500).catch(() => null);
    const stations = fresh(road) ? road.stations : [];
    let precipitation = null;
    const station = stations.find(row => ids.includes(String(row.stnId)) && Number.isFinite(row.lat) && Number.isFinite(row.lon));
    if (includePrecipitation && station) {
      const grid = latlonToGrid(station.lat, station.lon);
      const key = 'push-precip|' + grid.nx + '|' + grid.ny;
      precipitation = await withDeadline(withInFlight(key, async () => {
        const hit = getCached(key);
        if (hit) return hit;
        const obs = parseNcstValues(await fetchWithFallback(this.pushEnvironment, 'getUltraSrtNcst', grid, baseObservation(now), 60), grid);
        if (obs) setCached(key, obs, 60000);
        return obs;
      }), 2200).catch(() => null);
    }
    return { warnings, stations, precipitation };
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === '/tick' || pathname.startsWith('/push/') ||
        (pathname === '/dashboard' && this.pushEnvironment.ROAD_WEB_PUSH === 'live')) {
      this.roadPush ??= new RoadPushStore(this.storage, this.pushEnvironment, now => this.dashboardHeads(now).zones,
        undefined, (now, ids, precipitation) => this.pushWeather(now, ids, precipitation));
    }
    if (pathname === '/push/ops') {
      const token = this.pushEnvironment.ROAD_WEB_PUSH_ADMIN_TOKEN;
      if (request.method !== 'GET' || !token || request.headers.get('Authorization') !== `Bearer ${token}`) {
        return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
      }
      return Response.json(this.roadPush.status(Date.now()), { headers: { 'Cache-Control': 'no-store' } });
    }
    if (pathname.startsWith('/push/')) return this.roadPush.route(request, request.headers.get('CF-Connecting-IP') || 'unknown');
    return super.fetch(request);
  }
}

function alertCollectionStub(env) {
  return env.WEATHER_ALERT_COLLECTION?.getByName(WEATHER_ALERT_COLLECTION_NAME);
}

export default {
  async scheduled(_controller, env) {
    const collector = alertCollectionStub(env);
    if (!collector) throw new Error('재난경보 수집 저장소 미설정');
    const response = await collector.fetch('https://collector.internal/tick', {
      method: 'POST'
    });
    if (!response.ok) throw new Error(`재난경보 수집 실행 실패 HTTP ${response.status}`);
  },

  async fetch(request, env = {}, ctx = null) {
    const requestUrl = new URL(request.url);
    const pathname = requestUrl.pathname;
    if (pathname.startsWith(CARTO_TILE_PATH)) return serveCartoTile(request, env, ctx);
    if (pathname.startsWith('/api/push/')) {
      const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
      const origin = request.headers.get('Origin');
      if (env.ROAD_WEB_PUSH_ORIGIN && requestUrl.origin !== env.ROAD_WEB_PUSH_ORIGIN) {
        return Response.json({ ok: false, code: 'ORIGIN_MISMATCH' }, { status: 403, headers });
      }
      if ((origin && origin !== requestUrl.origin) || request.headers.get('Sec-Fetch-Site') === 'cross-site'
          || (request.method !== 'GET' && origin !== requestUrl.origin)) {
        return Response.json({ ok: false, code: 'ORIGIN_MISMATCH' }, { status: 403, headers });
      }
      const collector = alertCollectionStub(env);
      if (!collector) return Response.json({ ok: false, code: 'PUSH_UNAVAILABLE' }, { status: 503, headers });
      try {
        const internal = new URL('https://collector.internal');
        internal.pathname = pathname.slice(4);
        internal.search = requestUrl.search;
        return await collector.fetch(new Request(internal, request));
      } catch {
        return Response.json({ ok: false, code: 'PUSH_UNAVAILABLE' }, { status: 503, headers });
      }
    }
    const alertDashboard = pathname === '/api/alert-collection/dashboard';
    if ((alertDashboard || ['/api/alert-collection', '/api/alert-collection/history', '/api/alert-collection/warning-notices'].includes(pathname)) && request.method !== 'OPTIONS') {
      if (request.method !== 'GET') return jsonResponse(request, env, 405, { ok: false }, { Allow: 'GET' });
      if (alertDashboard && env.ALERT_COLLECTION_READS !== '1') {
        const headers = buildCorsHeaders(request, env);
        headers.set('Cache-Control', 'no-store');
        return new Response(null, { status: 204, headers });
      }
      const collector = alertCollectionStub(env);
      if (!collector) return jsonResponse(request, env, 503, { ok: false, code: 'COLLECTION_UNAVAILABLE' });
      const view = pathname === '/api/alert-collection' ? 'status' : pathname.split('/').at(-1);
      try {
        const response = await collector.fetch(`https://collector.internal/${view}${requestUrl.search}`, {
          headers: { 'If-None-Match': request.headers.get('If-None-Match') || '' }
        });
        const headers = buildCorsHeaders(request, env);
        headers.set('Cache-Control', 'no-store');
        if (response.headers.get('ETag')) headers.set('ETag', response.headers.get('ETag'));
        if (response.status !== 304) headers.set('Content-Type', 'application/json; charset=utf-8');
        return new Response(response.body, { status: response.status, headers });
      } catch {
        return jsonResponse(request, env, 503, { ok: false, code: 'COLLECTION_UNAVAILABLE' }, { 'Cache-Control': 'no-store' });
      }
    }

    // 광주대구선 RWIS·CCTV 대시보드는 /rwis, /api/rwis 아래로 위임합니다. (프리픽스 제거 후 전달)
    const rwisPrefix = matchRwisPrefix(pathname);
    if (rwisPrefix) {
      return handleRwisFetch(rewriteRwisRequest(request, requestUrl, rwisPrefix), env, ctx);
    }

    if (request.method === 'OPTIONS') {
      if (pathname.startsWith('/api/') || pathname === '/') {
        return new Response(null, { status: 204, headers: buildCorsHeaders(request, env) });
      }
      return jsonResponse(request, env, 405, { error: '허용되지 않는 요청' });
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonResponse(request, env, 405, { error: '허용되지 않는 요청' });
    }

    const roadLine = getRoadLineCode(env);

    if (pathname === '/' || pathname === '/api/health') {
      return jsonResponse(request, env, 200, {
        status: 'ok',
        runtime: 'cloudflare-workers',
        forecastConfigured: !!getServiceKey(env),
        radarConfigured: !!getRadarKey(env),
        roadConfigured: !!getRoadKey(env),
        cctvConfigured: isCctvConfigured(env),
        roadLine
      });
    }

    if (!pathname.startsWith('/api/')) {
      return jsonResponse(request, env, 404, { error: 'API를 찾지 못했습니다.' });
    }

    const clientIp = request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || 'unknown';
    if (!allow(clientIp)) {
      return jsonResponse(request, env, 429, { error: '요청이 너무 많습니다. 잠시 후 다시 이용해 주세요.' });
    }

    if (pathname === '/api/cctv') {
      const refresh =
        requestUrl.searchParams.get('refresh') === '1' ||
        requestUrl.searchParams.get('refresh') === 'true' ||
        requestUrl.searchParams.get('hard') === '1';
      const cctvCacheKey = 'its-cctv-corridor';
      const cctvLastGoodKey = 'its-cctv-corridor-last-good';
      const cctvEdgeReq = edgeCacheRequest(new URL(requestUrl.origin + '/api/cctv'), false);
      const cctvLastGoodEdgeReq = new Request('https://bionda-edge-cache.internal/__last_good/cctv');
      const edgeCache = globalThis.caches?.default || null;

      const renew = (timeoutMs) => withInFlight(cctvCacheKey, async () => {
        const payload = await buildCctvPayload(env, fetch, timeoutMs);
        if (!payload.cctvs?.length) {
          throw Object.assign(new Error('ITS CCTV 목록이 비어 있습니다.'), { code: 'UPSTREAM_EMPTY' });
        }
        setCached(cctvCacheKey, payload, CCTV_CACHE_TTL_SECONDS * 1000);
        setCached(cctvLastGoodKey, payload, CCTV_STALE_MAX_SECONDS * 1000);
        if (edgeCache) {
          const bodyStr = JSON.stringify(payload);
          putEdgeCache(ctx, cctvEdgeReq, new Response(bodyStr, {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': `public, max-age=${CCTV_CACHE_TTL_SECONDS}`
            }
          }));
          putEdgeCache(ctx, cctvLastGoodEdgeReq, new Response(bodyStr, {
            status: 200,
            headers: {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': `public, max-age=${CCTV_STALE_MAX_SECONDS}`
            }
          }));
        }
        return payload;
      });

      if (!refresh) {
        let cached = getCached(cctvCacheKey);
        if (!cached && edgeCache) {
          try { cached = await (await edgeCache.match(cctvEdgeReq))?.json(); } catch {}
        }
        const age = Math.floor((Date.now() - Date.parse(cached?.fetchedAt)) / 1000);
        const left = CCTV_CACHE_TTL_SECONDS - age;
        if (cached?.ok && age >= 0 && left > 0) {
          setCached(cctvCacheKey, cached, left * 1000);
          setCached(cctvLastGoodKey, cached, (CCTV_STALE_MAX_SECONDS - age) * 1000);
          // The dashboard checks every five minutes. Renew on the last poll before expiry.
          if (left <= 300 && ctx?.waitUntil && !getCached('cctv-renew-after')) {
            setCached('cctv-renew-after', true, 60000);
            ctx.waitUntil(renew().catch(() => {}));
          }
          return jsonResponse(request, env, 200, { ...cached, cache: 'HIT' }, {
            'X-Cache': 'HIT', 'Cache-Control': `public, max-age=${left}`
          });
        }
      }

      let payload;
      try {
        payload = await renew();
      } catch (err) {
        const code = (err && err.code) || 'UNKNOWN_ERROR';
        const status = code === 'ITS_API_KEY_MISSING' ? 500 : 502;
        if (code !== 'ITS_API_KEY_MISSING') {
          // Another isolate can have a newer directory. An expired memory
          // entry must never hide an eligible edge entry or extend a token.
          const candidates = [getCached(cctvLastGoodKey)];
          if (edgeCache) {
            for (const key of [cctvLastGoodEdgeReq, cctvEdgeReq]) {
              try { candidates.push(await (await edgeCache.match(key))?.json()); } catch {}
            }
          }
          const stalePayload = candidates.filter(data => {
            const ageMs = Date.now() - Date.parse(data?.fetchedAt);
            return data?.ok && data.cctvs?.some(c => c?.url) && ageMs >= 0 && ageMs < CCTV_STALE_MAX_SECONDS * 1000;
          }).sort((a, b) => Date.parse(b.fetchedAt) - Date.parse(a.fetchedAt))[0];
          if (stalePayload) {
            return jsonResponse(request, env, 200, { ...stalePayload, cache: 'STALE' }, {
              'X-Cache': 'STALE',
              'Cache-Control': 'no-store'
            });
          }
        }
        // 만료된 영상 주소를 재사용하지 않고, 직접 ITS 조회가 시간 초과된 경우에만 한 번 더 시도한다.
        if (!refresh && code === 'UPSTREAM_TIMEOUT' && !String(env.CCTV_SOURCE_URL || '').trim()
            && !getCached('cctv-retry-after')) {
          setCached('cctv-retry-after', true, 60000);
          try {
            const recovered = await renew(4000);
            return jsonResponse(request, env, 200, { ...recovered, cache: 'MISS' }, {
              'X-Cache': 'MISS', 'X-CCTV-Retry': '1', 'Cache-Control': `public, max-age=${CCTV_CACHE_TTL_SECONDS}`
            });
          } catch { /* 원래 시간 초과를 반환해 Pages의 동일 원천 재요청을 막는다. */ }
        }
        return jsonResponse(
          request,
          env,
          status,
          {
            ok: false,
            error: code,
            message: (err && err.message) || '알 수 없는 오류',
            detail: (err && err.detail) || null,
            hint:
              code === 'ITS_API_KEY_MISSING'
                ? 'Worker 시크릿 ITS_API_KEY를 설정한 뒤 다시 호출하세요. (wrangler secret put ITS_API_KEY)'
                : 'Cloudflare Workers에서 openapi.its.go.kr:9443 연결이 막히는 경우가 있습니다. 그때는 NAS나 GitHub Actions에서 같은 JSON을 주기적으로 받아 KV/R2/정적 호스팅에 올리고, Worker 환경변수 CCTV_SOURCE_URL 에 그 주소를 지정하세요. (README_cctv.md 참고)',
            at: new Date().toISOString()
          },
          { 'X-Cache': 'BYPASS' }
        );
      }

      const mode = refresh ? 'REFRESH' : 'MISS';
      return jsonResponse(request, env, 200, { ...payload, cache: mode }, {
        'X-Cache': mode,
        'Cache-Control': `public, max-age=${CCTV_CACHE_TTL_SECONDS}`
      });
    }

    if (pathname === '/api/short-term-12' && requestUrl.searchParams.get('view') === 'aws') {
      return serveAwsObservations(request, env, ctx, requestUrl);
    }

    // Check Edge Cache API (normalized radar key unless force / hard / refresh / refreshShort / refreshUltra / revalidate)
    const isForced = requestUrl.searchParams.get('force') === '1' || requestUrl.searchParams.get('refresh') === '1';
    const isHard = requestUrl.searchParams.get('hard') === '1';
    const isRevalidate = requestUrl.searchParams.get('revalidate') === '1';
    const bypassNow = isForced || isHard;
    const bypassEdge = bypassNow || isRevalidate || requestUrl.searchParams.get('refreshShort') === '1' || requestUrl.searchParams.get('refreshUltra') === '1';
    const cacheKeyReq = edgeCacheRequest(requestUrl, pathname === '/api/radar');
    if (!bypassEdge) {
      const edgeHit = await matchEdgeCache(request, env, cacheKeyReq);
      if (edgeHit && pathname === '/api/road-obs' && request.method === 'GET') {
        const line = requestUrl.searchParams.get('line') || roadLine;
        const cached = await edgeHit.clone().json().catch(() => null);
        if (cached?.stations) {
          const best = mergeRoadReadings(getCached('road-obs-last-good|' + line), cached);
          return jsonResponse(request, env, 200, best, { 'Cache-Control': 'no-store' });
        }
      }
      if (edgeHit && (pathname !== '/api/short-term-12' || request.method === 'HEAD')) return edgeHit;
      if (edgeHit) {
        try {
          const cached = withForecastFreshness(await edgeHit.json());
          if (cached.sources?.freshness?.status === 'fresh' && !cached.sources.freshness.servedFromLastGood) {
            return jsonResponse(request, env, edgeHit.status, cached, {
              'Cache-Control': edgeHit.headers.get('Cache-Control') || 'no-store',
              'X-Bionda-Cache': 'HIT-FRESH'
            });
          }
        } catch { /* Re-fetch when the cached body is invalid. */ }
      }
    }

    if (pathname === '/api/forecast') {
      const lat = Number(requestUrl.searchParams.get('lat'));
      const lon = Number(requestUrl.searchParams.get('lon'));
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < 32 || lat > 39.5 || lon < 124 || lon > 132) {
        return jsonResponse(request, env, 400, { error: '유효한 국내 위도·경도를 입력해 주세요.' });
      }
      if (!getServiceKey(env)) {
        return jsonResponse(request, env, 503, { code: 'KEY_MISSING', error: '운영자가 기상청 예보 API 키를 등록하지 않았습니다.' });
      }
      try {
        const value = await forecast(env, lat, lon, bypassNow);
        const res = jsonResponse(request, env, 200, value, {
          'Cache-Control': bypassNow ? 'no-store' : 'public, max-age=60, s-maxage=300, stale-while-revalidate=600'
        });
        if (!bypassNow) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/overview-bundle') {
      if (!getServiceKey(env) && !getRoadKey(env)) {
        return jsonResponse(request, env, 503, { code: 'KEY_MISSING', error: '운영자가 기상청 API 키를 등록하지 않았습니다.' });
      }
      try {
        const line = requestUrl.searchParams.get('line') || roadLine;
        const roadNum = requestUrl.searchParams.get('roadNum') || '012';
        const placesParam = requestUrl.searchParams.get('places') || '';
        const value = await fetchOverviewBundle(env, { placesParam, line, roadNum, force: bypassNow, hard: isHard }, ctx);
        const noCacheBundle = bypassNow || value.roadObsStale || !value.roadStations?.length;
        const res = jsonResponse(request, env, 200, value, {
          'Cache-Control': noCacheBundle ? 'no-store' : 'public, max-age=30, s-maxage=45'
        });
        if (!noCacheBundle) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/short-term-12') {
      if (!getServiceKey(env)) {
        return jsonResponse(request, env, 503, { code: 'KEY_MISSING', error: '운영자가 기상청 예보 API 키를 등록하지 않았습니다.' });
      }
      const ua = request.headers.get('user-agent') || '';
      const isArchivalBot = /Bionda-(Night-Weather|Briefing)/i.test(ua);
      const lastGoodEdgeReq = new Request(WORKER_HOURLY_LAST_GOOD_URL);
      const computeAndCacheFreshShort12 = async ({ force = false, refreshShort = false, refreshUltra = false, hard = false } = {}) => {
        const fetched = await fetchShortTerm12(env, { force, refreshShort, refreshUltra, hard, revalidate: isRevalidate }, ctx);
        const nowMs = Date.now();
        const value = withForecastFreshness(fetched, nowMs);
        const kstNow = kst(nowMs);
        const kstMin = kstNow.getUTCMinutes();
        const kstSec = kstNow.getUTCSeconds();
        const secsToHour = Math.max(5, Math.ceil((3600000 - (nowMs % 3600000)) / 1000));
        // 35분(HH:35:00) 및 매 10분 초단기 격자 개방 경계(:05, :15, :25, :35, :45, :55)에 맞춰 Edge/Browser 캐시 상한 제한
        const minsPast35 = kstMin < 35 ? (35 - kstMin) * 60 : 3600;
        const mod10 = kstMin % 10;
        const minsToNextVsrt = mod10 < 5 ? (5 - mod10) : (15 - mod10);
        const secsToNextVsrt = Math.max(30, minsToNextVsrt * 60 - kstSec);
        const expectedShortIso = isoKst(baseShort(nowMs));
        const expectedUltraIso = isoKst(baseUltra(nowMs));
        const pendingShortRelease = !value?.sources?.shortBase || Date.parse(value.sources.shortBase) < Date.parse(expectedShortIso);
        const pendingUltraRelease = value?.sources?.provider !== 'weather.go.kr'
          && (!value?.sources?.ultraBase || Date.parse(value.sources.ultraBase) < Date.parse(expectedUltraIso));
        const completeRegions = (value?.regions || []).filter(r => Array.isArray(r.hours) && r.hours.length > 0).length;
        const isMixed = Boolean(value?.sources?.mixedGeneration);
        const capSec = (pendingShortRelease || pendingUltraRelease || isMixed || value.sources?.freshness?.stale) ? 45 : 300;
        const maxAge = Math.min(isMixed ? 30 : 180, secsToHour, minsPast35, secsToNextVsrt, capSec);
        const sMaxAge = Math.min(300, secsToHour, minsPast35, secsToNextVsrt, capSec);
        if (canPromoteForecastSnapshot(value)) {
          let previous;
          try { previous = await (await globalThis.caches?.default?.match(lastGoodEdgeReq))?.json(); } catch {}
          if (canPromoteForecastSnapshot(value, previous)) putEdgeCache(ctx, lastGoodEdgeReq, new Response(JSON.stringify(value), {
            status: 200,
            headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=43200, s-maxage=43200' }
          }));
        }
        return { value, maxAge, sMaxAge, completeRegions, isMixed };
      };

      // 강제 업데이트(hard=1) 10분 쿨타임 게이트: Edge Cache 전용 메타 키 확인 -> 10분 이내면 KMA 재호출 없이 즉시 반환
      if (isHard) {
        const nowMs = Date.now();
        const hardMeta = await readWorkerHardMeta();
        const cd = evaluateHardRefreshCooldown(hardMeta, nowMs, SHORT_TERM_HARD_COOLDOWN_SEC);
        if (cd.active && hardMeta?.payload) {
          const aligned = alignShortTermSnapshotToNow(hardMeta.payload, nowMs, { maxAgeMs: 12 * 3600000 }) || hardMeta.payload;
          return jsonResponse(request, env, 200, attachHardRefreshMeta(aligned, cd), {
            'Cache-Control': 'no-store',
            'X-Bionda-Cache': 'HARD-COOLDOWN'
          });
        }

        try {
          const refreshed = await withInFlight('short12|hard-refresh', async () => {
            const { value, maxAge, sMaxAge, completeRegions, isMixed } = await computeAndCacheFreshShort12({
              force: true,
              refreshShort: true,
              refreshUltra: true,
              hard: true
            });
            const finalValue = value;
            const vsrt10mBase = finalValue?.sources?.vsrt10mBase || null;
            const hardSource = finalValue.sources?.provider === 'weather.go.kr'
              ? 'weather.go.kr' : (vsrt10mBase ? 'typ01-vsrt-10m+typ02' : 'typ02-force');
            const lastHardSuccessAt = new Date().toISOString();
            if (canPromoteForecastSnapshot(finalValue, hardMeta?.payload)) {
              storeWorkerHardMeta(ctx, {
                lastHardSuccessAt,
                source: hardSource,
                vsrt10mBase,
                payload: finalValue
              });
              if (!isMixed) {
                const freshEdgeKey = edgeCacheRequest(new URL('https://bionda-edge-cache.internal/api/short-term-12?roster=15'), false);
                putEdgeCache(ctx, freshEdgeKey, jsonResponse(request, env, 200, finalValue, {
                  'Cache-Control': `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=60`
                }));
              }
            }
            return attachHardRefreshMeta(finalValue, {
              active: false,
              cooldownSec: SHORT_TERM_HARD_COOLDOWN_SEC,
              cooldownRemainingSec: SHORT_TERM_HARD_COOLDOWN_SEC,
              lastHardSuccessAt,
              source: hardSource,
              vsrt10mBase
            });
          });
          return jsonResponse(request, env, 200, refreshed, {
            'Cache-Control': 'no-store',
            'X-Bionda-Cache': 'HARD-REFRESHED'
          });
        } catch (e) {
          let fallbackSnap = hardMeta?.payload || getCached('short12-global-last-good');
          if (!fallbackSnap) {
            try {
              const edgeSnap = await globalThis.caches?.default?.match(lastGoodEdgeReq);
              if (edgeSnap) fallbackSnap = await edgeSnap.json();
            } catch {}
          }
          if (fallbackSnap) {
            const aligned = alignShortTermSnapshotToNow(fallbackSnap, Date.now(), { maxAgeMs: 12 * 3600000 }) || fallbackSnap;
            return jsonResponse(request, env, 200, attachHardRefreshMeta(aligned, {
              active: false,
              cooldownSec: SHORT_TERM_HARD_COOLDOWN_SEC,
              cooldownRemainingSec: 0,
              lastHardSuccessAt: hardMeta?.lastHardSuccessAt || null,
              source: 'fallback-last-good',
              failedFallback: true
            }), {
              'Cache-Control': 'no-store',
              'X-Bionda-Cache': 'HARD-FALLBACK-LAST-GOOD'
            });
          }
          return jsonResponse(request, env, 502, { error: errMessage(e) });
        }
      }

      // Fresh 캐시 미적중 시: 직전 성공 공유 스냅샷(Last-Good)을 즉시 반환(<50ms)하고 백그라운드에서 KMA 최신화
      const freshMem = !bypassEdge && getCached(shortTerm12FreshCacheKey(Date.now()));
      const hasFreshMem = Boolean(freshMem && getForecastFreshness(freshMem).status === 'fresh' && !freshMem.sources?.servedFromLastGood);
      if (!bypassEdge && !hasFreshMem && !isArchivalBot) {
        let lastGood = getCached('short12-global-last-good');
        if (!lastGood) {
          try {
            const edgeSnap = await globalThis.caches?.default?.match(lastGoodEdgeReq);
            if (edgeSnap) {
              lastGood = await edgeSnap.json();
              if (lastGood?.ok) setCached('short12-global-last-good', lastGood, 12 * 3600000);
            }
          } catch {}
        }
        const nowMs = Date.now();
        const aligned = lastGood ? alignShortTermSnapshotToNow(lastGood, nowMs, { maxAgeMs: 12 * 3600000 }) : null;
        if (aligned) {
          if (ctx && typeof ctx.waitUntil === 'function' && nowMs >= workerHourlyRevalidateUntil) {
            workerHourlyRevalidateUntil = nowMs + 25000;
            const freshEdgeKey = edgeCacheRequest(new URL('https://bionda-edge-cache.internal/api/short-term-12?roster=15'), false);
            ctx.waitUntil((async () => {
              try {
                const { value, maxAge, sMaxAge, completeRegions, isMixed } = await computeAndCacheFreshShort12({ force: false });
                if (completeRegions >= 15 && !isMixed && value.sources?.freshness?.status === 'fresh' && canPromoteForecastSnapshot(value, lastGood)) {
                  putEdgeCache(null, freshEdgeKey, jsonResponse(request, env, 200, value, {
                    'Cache-Control': `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=60`
                  }));
                }
              } catch { /* Keep the retry interval when the source is still delayed. */ }
            })());
          }
          return jsonResponse(request, env, 200, aligned, {
            'Cache-Control': 'no-store',
            'X-Bionda-Cache': 'HIT-LAST-GOOD-SWR'
          });
        }
      }

      try {
        const rsParam = requestUrl.searchParams.get('refreshShort');
        const ruParam = requestUrl.searchParams.get('refreshUltra');
        const refreshShort = isHard ? true : (rsParam !== null ? rsParam === '1' : isForced);
        const refreshUltra = isHard ? true : (ruParam !== null ? ruParam === '1' : isForced);
        const { value, maxAge, sMaxAge, completeRegions, isMixed } = await computeAndCacheFreshShort12({
          force: bypassNow,
          refreshShort,
          refreshUltra,
          hard: isHard
        });
        const bypassAllCache = bypassNow || refreshShort || refreshUltra || completeRegions < 15
          || value.sources?.freshness?.status !== 'fresh' || value.sources?.servedFromLastGood;
        const freshCacheReq = isRevalidate
          ? edgeCacheRequest(new URL('https://bionda-edge-cache.internal/api/short-term-12?roster=15'), false)
          : cacheKeyReq;
        const res = jsonResponse(request, env, 200, value, {
          'Cache-Control': bypassAllCache ? 'no-store' : `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=60`,
          'X-Bionda-Cache': isRevalidate ? 'REVALIDATED' : (bypassAllCache ? 'BYPASS' : 'MISS-SEED')
        });
        if (!bypassAllCache) putEdgeCache(ctx, freshCacheReq, res);
        return res;
      } catch (e) {
        if (!bypassNow) {
          const fallbackSnap = getCached('short12-global-last-good');
          const aligned = fallbackSnap ? alignShortTermSnapshotToNow(fallbackSnap, Date.now(), { maxAgeMs: 12 * 3600000 }) : null;
          if (aligned) {
            return jsonResponse(request, env, 200, aligned, {
              'Cache-Control': 'no-store',
              'X-Bionda-Cache': 'FALLBACK-LAST-GOOD'
            });
          }
        }
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/road-obs') {
      if (!getRoadKey(env)) {
        return jsonResponse(request, env, 503, { code: 'ROAD_KEY_MISSING', error: '도로기상관측 API 키가 설정되지 않았습니다.' });
      }
      const line = requestUrl.searchParams.get('line') || roadLine;
      try {
        const value = await fetchRoadStations(env, line, bypassNow, ctx);
        const skipCache = bypassNow || Boolean(value?.stale || value?.partial);
        const res = jsonResponse(request, env, 200, value, {
          'Cache-Control': skipCache ? 'no-store' : 'public, max-age=30, s-maxage=45'
        });
        if (!skipCache) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/road-obs-trend') {
      if (!getRoadKey(env)) {
        return jsonResponse(request, env, 503, { code: 'ROAD_KEY_MISSING', error: '도로기상관측 API 키가 설정되지 않았습니다.' });
      }
      const line = requestUrl.searchParams.get('line') || roadLine;
      const hours = Number(requestUrl.searchParams.get('hours')) || 6;
      try {
        const value = await fetchRoadStationsTrend(env, line, hours, bypassNow, ctx);
        const res = jsonResponse(request, env, 200, value, {
          'Cache-Control': bypassNow ? 'no-store' : 'public, max-age=300, s-maxage=600, stale-while-revalidate=300'
        });
        if (!bypassNow) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/road-obs-history') {
      if (!getRoadKey(env)) {
        return jsonResponse(request, env, 503, { code: 'ROAD_KEY_MISSING', error: '도로기상관측 API 키가 설정되지 않았습니다.' });
      }
      const line = requestUrl.searchParams.get('line') || roadLine;
      const hours = Number(requestUrl.searchParams.get('hours')) || 12;
      const stepMin = Number(requestUrl.searchParams.get('stepMin')) || 30;
      const endMsRaw = requestUrl.searchParams.get('endMs');
      const endMs = endMsRaw !== null ? Number(endMsRaw) : Date.now();
      try {
        const value = await fetchRoadStationsHistoryChunk(env, { line, endMs, hours, stepMin, force: bypassNow, slotsParam: requestUrl.searchParams.get('slots') }, ctx);
        if (!value) return jsonResponse(request, env, 400, { code: 'ROAD_HISTORY_SLOTS_INVALID', error: '조회 시각을 확인해 주세요.' });
        const cacheable = !bypassNow && value.complete;
        const res = jsonResponse(request, env, 200, value, {
          'Cache-Control': cacheable ? 'public, max-age=120, s-maxage=300' : 'no-store'
        });
        if (cacheable) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/briefing') {
      try {
        const value = await buildLiveBriefingPayload(env, { force: bypassNow }, ctx);
        const res = jsonResponse(request, env, 200, value, {
          'Cache-Control': bypassNow ? 'no-store' : 'public, max-age=300, s-maxage=1800, stale-while-revalidate=600'
        });
        if (!bypassNow) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/data-health') {
      try {
        const value = await buildDataHealthPayload(env, request, { force: bypassNow }, ctx);
        const cacheHealth = !bypassNow && value.pipelines.roadObs.status === 'healthy' && !value.pipelines.warnings.stale;
        const res = jsonResponse(request, env, 200, value, {
          'Cache-Control': cacheHealth ? 'public, max-age=30, s-maxage=45' : 'no-store'
        });
        if (cacheHealth) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/road-risk' || pathname === '/api/rwis-map-risk') {
      if (!getRoadKey(env)) {
        return jsonResponse(request, env, 503, { code: 'ROAD_KEY_MISSING', error: '도로 위험기상정보 API 키가 설정되지 않았습니다.' });
      }
      const linksView = pathname === '/api/rwis-map-risk';
      const roadNum = requestUrl.searchParams.get('roadNum') || '012';
      if (linksView && roadNum !== '012') return jsonResponse(request, env, 400, { error: '지도 ZIP 지원 노선: 012' });
      try {
        const value = await fetchRoadRisk(env, roadNum, bypassNow);
        if (linksView) {
          const data = value.mapLinks;
          const headers = { 'Cache-Control': data ? 'public, max-age=45, s-maxage=60' : 'no-store' };
          const payload = data ? { ok: true, ...data } : { ok: false, code: 'FRG_UNAVAILABLE' };
          const status = data ? 200 : 503;
          const response = jsonResponse(request, env, status, payload, headers);
          if (data && !bypassNow) putEdgeCache(ctx, cacheKeyReq, response);
          return response;
        }
        const latRaw = requestUrl.searchParams.get('lat');
        const lonRaw = requestUrl.searchParams.get('lon');
        let out = value;
        if (latRaw !== null && lonRaw !== null) {
          const lat = Number(latRaw), lon = Number(lonRaw);
          if (Number.isFinite(lat) && Number.isFinite(lon)) {
            out = { ...value, customPlaceRisk: matchStationRiskForCoord(lat, lon, value.stationRisks, null, null, 6) };
          }
        }
        const skipRiskCache = bypassNow || Boolean(out?.stale);
        const res = jsonResponse(request, env, 200, out, {
          'Cache-Control': skipRiskCache ? 'no-store' : 'public, max-age=120, s-maxage=210'
        });
        if (!skipRiskCache) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/observation') {
      const lat = Number(requestUrl.searchParams.get('lat'));
      const lon = Number(requestUrl.searchParams.get('lon'));
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < 32 || lat > 39.5 || lon < 124 || lon > 132) {
        return jsonResponse(request, env, 400, { error: '유효한 국내 위도·경도를 입력해 주세요.' });
      }
      try {
        const precipView = requestUrl.searchParams.get('view') === 'precipitation';
        const grid = precipView ? latlonToGrid(lat, lon) : null;
        const obs = grid
          ? parseNcstValues(await fetchWithFallback(env, 'getUltraSrtNcst', grid, baseObservation(Date.now()), 60), grid)
          : await getObservationForPlace(env, lat, lon, bypassNow);
        const res = jsonResponse(request, env, 200, obs, {
          'Cache-Control': bypassNow ? 'no-store' : 'public, max-age=60, s-maxage=90'
        });
        if (!bypassNow) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/kma-cap') {
      const file = requestUrl.searchParams.get('file') || '';
      try {
        const xml = await fetchCapXml(file, bypassNow && !file);
        const headers = buildCorsHeaders(request, env);
        headers.set('Content-Type', 'application/xml; charset=utf-8');
        headers.set('Cache-Control', bypassNow ? 'no-store' : (file ? 'public, max-age=1800, s-maxage=1800' : 'public, max-age=60, s-maxage=60'));
        const res = new Response(request.method === 'HEAD' ? null : xml, { status: 200, headers });
        if (!bypassNow) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/warnings') {
      const placesParam = (requestUrl.searchParams.get('places') || '').trim();
      const name = (requestUrl.searchParams.get('name') || '').trim();
      const latRaw = requestUrl.searchParams.get('lat');
      const lonRaw = requestUrl.searchParams.get('lon');
      const lat = latRaw !== null ? Number(latRaw) : NaN;
      const lon = lonRaw !== null ? Number(lonRaw) : NaN;
      try {
        const parsedPlaces = placesParam ? parseOverviewPlacesParam(placesParam) : null;
        if (placesParam && (!parsedPlaces || !parsedPlaces.length)) {
          return jsonResponse(request, env, 400, { error: '조회할 유효한 국내 좌표가 없습니다.' });
        }
        const all = await fetchWrnNowList(env, bypassNow);
        const isStale = Boolean(all._stale);
        const hasSubZones = all.some(w => w.regUpKo && w.regKo !== w.regUpKo);
        const capPolyMap = (parsedPlaces || name) && hasSubZones ? await getCapPolygonMap(isHard) : new Map();
        const cacheCtrl = bypassNow || !all._checkedAt || isStale ? 'no-store' : 'public, max-age=55, s-maxage=90';

        if (parsedPlaces) {
          const items = {};
          for (const p of parsedPlaces) {
            items[p.key] = {
              name: p.name,
              warnings: sortWarnings(all.filter(w => warningMatchesPlace(w, p.name, p.lat, p.lon, capPolyMap)))
            };
          }
          const res = jsonResponse(
            request,
            env,
            200,
            { ok: true, mode: 'batch', warningsConfirmed: Boolean(all._checkedAt) && !isStale, updatedAt: all._checkedAt || null, stale: isStale, fromCollector: Boolean(all._fromCollector), items, totalNational: all.length },
            { 'Cache-Control': cacheCtrl }
          );
          if (all._checkedAt && !isStale && !bypassNow) putEdgeCache(ctx, cacheKeyReq, res);
          return res;
        }

        const matched = name
          ? all.filter(w => warningMatchesPlace(w, name, lat, lon, capPolyMap))
          : all;
        const res = jsonResponse(
          request,
          env,
          200,
          { ok: true, warningsConfirmed: Boolean(all._checkedAt) && !isStale, updatedAt: all._checkedAt || null, stale: isStale, fromCollector: Boolean(all._fromCollector), warnings: sortWarnings(matched), totalNational: all.length },
          { 'Cache-Control': cacheCtrl }
        );
        if (all._checkedAt && !isStale && !bypassNow) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/open-meteo') {
      const endpoint = requestUrl.searchParams.get('endpoint') === 'ensemble' ? 'ensemble' : 'forecast';
      const upstream = new URL(endpoint === 'ensemble' ? 'https://ensemble-api.open-meteo.com/v1/ensemble' : 'https://api.open-meteo.com/v1/forecast');
      for (const [k, v] of requestUrl.searchParams.entries()) {
        if (k !== 'endpoint' && k !== 'force' && k !== 'hard' && k !== 'refresh' && k !== 't') {
          upstream.searchParams.set(k, v);
        }
      }
      const cacheKey = `om|${upstream.toString()}`;
      const maxAge = endpoint === 'ensemble' ? 1800 : 180;
      const ttlMs = endpoint === 'ensemble' ? 30 * 60000 : 4 * 60000;
      const hit = !bypassNow ? getCached(cacheKey) : null;
      if (hit) {
        return jsonResponse(request, env, 200, hit, { 'Cache-Control': `public, max-age=${maxAge}, s-maxage=${maxAge}` });
      }
      try {
        const data = await withInFlight(bypassNow ? `${cacheKey}|bypass` : cacheKey, async () => {
          const r = await fetchWithTimeout(upstream.toString(), {}, 12000);
          if (r.status === 429) {
            const err = new Error('Open-Meteo 요청 한도 초과(429)');
            err.status = 429;
            throw err;
          }
          if (!r.ok) throw new Error(`Open-Meteo HTTP ${r.status}`);
          const parsed = await r.json();
          setCached(cacheKey, parsed, ttlMs);
          return parsed;
        });
        const res = jsonResponse(request, env, 200, data, {
          'Cache-Control': bypassNow ? 'no-store' : `public, max-age=${maxAge}, s-maxage=${maxAge}`
        });
        if (!bypassNow) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, e?.status === 429 ? 429 : 502, { error: errMessage(e) });
      }
    }

    if (pathname === '/api/search') {
      const q = (requestUrl.searchParams.get('name') || '').trim();
      if (!q) return jsonResponse(request, env, 200, { results: [] });
      const cacheKey = `search|${q}`;
      const hit = getCached(cacheKey);
      if (hit) return jsonResponse(request, env, 200, hit, { 'Cache-Control': 'public, max-age=1800, s-maxage=1800' });
      try {
        const u = new URL('https://geocoding-api.open-meteo.com/v1/search');
        u.searchParams.set('name', q);
        u.searchParams.set('count', '12');
        u.searchParams.set('language', 'ko');
        u.searchParams.set('format', 'json');
        const r = await fetchWithTimeout(u.toString(), {}, 7000);
        const data = r.ok ? await r.json() : { results: [] };
        setCached(cacheKey, data, 30 * 60000);
        const res = jsonResponse(request, env, 200, data, { 'Cache-Control': 'public, max-age=1800, s-maxage=1800' });
        putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch {
        return jsonResponse(request, env, 200, { results: [] });
      }
    }

    if (pathname === '/api/radar') {
      if (!getRadarKey(env)) {
        return jsonResponse(request, env, 503, { code: 'RADAR_KEY_MISSING', error: '레이더 API 키가 설정되지 않았습니다.' });
      }
      const radarForce = bypassNow || requestUrl.searchParams.has('t') && isHard;
      try {
        const x = await radarImage(env, radarForce);
        const headers = buildCorsHeaders(request, env);
        headers.set('Content-Type', x.type);
        headers.set('Cache-Control', radarForce ? 'no-store' : 'public, max-age=240, s-maxage=240');
        const res = new Response(request.method === 'HEAD' ? null : x.bytes, { status: 200, headers });
        if (!radarForce) putEdgeCache(ctx, cacheKeyReq, res);
        return res;
      } catch (e) {
        return jsonResponse(request, env, 502, { error: errMessage(e) });
      }
    }

    return jsonResponse(request, env, 404, { error: 'API를 찾지 못했습니다.' });
  }
};
