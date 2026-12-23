/**
 * Server-side KMA Live Data Verification & Sanitized Static Snapshot Builder
 * - Full mode (default): queries live KMA APIs for all 8 corridor presets + 15 hourly regions
 *   and writes sanitized public/api/short-term-12.json, public/api/snapshot.json & public/api/radar.png.
 * - Short-term only mode (`--short-term-only [--origin=https://bionda.pages.dev]`):
 *   refreshes ONLY public/api/short-term-12.json (15개 읍·면·동 ?roster=15 기준) right after
 *   each KMA 3-hour short-term forecast release (02, 05, 08, 11, 14, 17, 20, 23시 KST +20분).
 */
const fs = require('node:fs/promises');
const path = require('node:path');
const { SHORT_TERM_12_REGIONS, baseShort, isoKst, getForecastFreshness, canPromoteForecastSnapshot } = require('../lib/bionda-core');

const DEFAULT_PUBLIC_ORIGIN = 'https://bionda.pages.dev';
const SHORT_TERM_ENDPOINT_PATH = '/api/short-term-12?roster=15&force=1';
const SHORT_TERM_CACHED_PATH = '/api/short-term-12?roster=15';

const PRESETS = [
  ['대구 달성군남부', '현풍읍', 35.697, 128.447],
  ['함양중부', '지곡면', 35.566, 127.774],
  ['거창군남부', '남상면', 35.644, 127.910],
  ['합천군서북부', '야로면', 35.706, 128.168],
  ['고령군', '대가야읍', 35.728, 128.263],
  ['남원', '남원시청', 35.416, 127.390],
  ['함양', '함양읍', 35.520, 127.725],
  ['거창', '거창읍', 35.687, 127.910]
].map(([name, site, lat, lon]) => ({ name, site, lat, lon }));

function parseCliArgs(argv = process.argv.slice(2)) {
  const shortTermOnly = argv.includes('--short-term-only');
  const originArg = argv.find(a => a.startsWith('--origin='));
  const origin = originArg
    ? originArg.slice('--origin='.length).replace(/\/+$/, '')
    : String(process.env.BIONDA_SNAPSHOT_ORIGIN || '').trim().replace(/\/+$/, '');
  return { shortTermOnly, origin };
}

function sanitizeShortTermSnapshot(raw, secrets = []) {
  if (!raw || raw.ok !== true || !Array.isArray(raw.regions)) {
    throw new Error('단기예보 스냅샷 응답 형식이 올바르지 않습니다.');
  }
  const ids = new Set(raw.regions.map(r => r?.id));
  const missing = SHORT_TERM_12_REGIONS.filter(r => !ids.has(r.id)).map(r => r.id);
  const completeRegions = raw.regions.filter(r => Array.isArray(r?.hours) && r.hours.length >= 6).length;
  if (missing.length || raw.regions.length !== SHORT_TERM_12_REGIONS.length || completeRegions !== raw.regions.length) {
    throw new Error(`15개소 단기예보 스냅샷 불완전 (regions=${raw.regions.length}, complete=${completeRegions}, missing=${missing.join(',')})`);
  }

  const cleanSources = { ...(raw.sources || {}) };
  delete cleanSources.servedFromLastGood;
  delete cleanSources.revalidating;
  delete cleanSources.hardCooldownActive;
  delete cleanSources.cooldownRemainingSec;
  delete cleanSources.lastHardSuccessAt;
  delete cleanSources.hardSource;

  const clean = { ...raw, sources: cleanSources };
  delete clean.hardCooldown;

  const jsonStr = JSON.stringify(clean, null, 2);
  for (const s of secrets.filter(Boolean)) {
    if (jsonStr.includes(s)) {
      throw new Error('보안 오류: short-term-12 스냅샷에 API 키가 포함되어 있습니다!');
    }
  }
  if (/(?:authKey|serviceKey)=[^&\s"']+/i.test(jsonStr)) {
    throw new Error('보안 오류: short-term-12 스냅샷에 인증 쿼리 문자열이 포함되어 있습니다!');
  }
  return { clean, jsonStr, completeRegions };
}

async function fetchJsonWithRetry(url, { retries = 3, timeoutMs = 35000, headers = {} } = {}) {
  let lastErr = null;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'Bionda-Briefing-Snapshot/1.0',
          ...headers
        },
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} (${url})`);
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        const waitMs = 2000 * attempt;
        console.warn(`[재시도 ${attempt}/${retries}] ${err.message} — ${waitMs}ms 후 재시도`);
        await new Promise(r => setTimeout(r, waitMs));
      }
    }
  }
  throw lastErr || new Error(`요청 실패: ${url}`);
}

// Recovery runs only fill a missing short-term edition, never chase ultra updates.
function hasShortEdition(previous, now = Date.now()) {
  const freshness = getForecastFreshness(previous, now);
  if (!canPromoteForecastSnapshot(previous, null) ||
      freshness.products.short.state !== 'current' ||
      freshness.servedFromLastGood) return false;
  const ids = new Set(previous.regions.filter(r => r.hours?.length >= 6).map(r => r.id));
  return SHORT_TERM_12_REGIONS.every(r => ids.has(r.id));
}

function snapshotDecision(raw, previous, now = Date.now()) {
  // Evaluate before sanitizing transient cache flags out of the file.
  const freshness = getForecastFreshness(raw, now);
  if (freshness.status !== 'fresh' || freshness.servedFromLastGood ||
      !canPromoteForecastSnapshot(raw, previous)) return 'reject';
  const unchanged = previous && ['shortBase', 'ultraBase', 'vsrt10mBase'].every(key =>
    (previous.sources?.[key] ?? null) === (raw.sources?.[key] ?? null));
  return unchanged && hasShortEdition(previous, now) ? 'unchanged' : 'save';
}

async function main(argv = process.argv.slice(2)) {
  const { shortTermOnly, origin } = parseCliArgs(argv);
  const outDir = path.join(__dirname, '..', 'public', 'api');
  await fs.mkdir(outDir, { recursive: true });

  const secrets = [
    process.env.KMA_SERVICE_KEY || '',
    process.env.KMA_FORECAST_KEY || '',
    process.env.KMA_ROAD_KEY || '',
    process.env.KMA_RADAR_KEY || ''
  ];

  // 경량 3시간 주기 모드: public/api/short-term-12.json(15개소 ?roster=15)만 신속 갱신
  if (shortTermOnly) {
    const outPath = path.join(outDir, 'short-term-12.json');
    const previous = await fs.readFile(outPath, 'utf8').then(JSON.parse).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (process.env.SNAPSHOT_RECOVERY === 'true' && hasShortEdition(previous)) {
      console.log('[스냅샷 유지] 현재 단기 발표 회차 저장 완료 · 보완 조회 생략');
      return;
    }
    let serverRef = null;
    let base = origin;
    if (!base) {
      if (process.env.KMA_SERVICE_KEY || process.env.KMA_FORECAST_KEY) {
        const { server } = require('../server');
        serverRef = server;
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        base = `http://127.0.0.1:${server.address().port}`;
      } else {
        base = DEFAULT_PUBLIC_ORIGIN;
      }
    }
    try {
      const forcedUrl = `${base}${SHORT_TERM_ENDPOINT_PATH}`;
      const cachedUrl = `${base}${SHORT_TERM_CACHED_PATH}`;
      const expectedShortMs = Date.parse(isoKst(baseShort(Date.now())));
      let short12 = null;

      // 원격 Pages/Worker에서 가져올 때는 먼저 Edge 공유본을 확인해 이미 최신 발표회차면 KMA 과호출 방지
      if (/^https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(base)) {
        try {
          const edgeSnap = await fetchJsonWithRetry(cachedUrl, {
            retries: 1,
            timeoutMs: 15000,
            headers: { 'User-Agent': 'Bionda-Snapshot-Check/1.0' }
          });
          const edgeShortMs = Date.parse(edgeSnap?.sources?.shortBase || '');
          const edgeComplete = (edgeSnap?.regions || []).filter(r => Array.isArray(r?.hours) && r.hours.length >= 6).length;
          if (edgeComplete >= 15) {
            short12 = edgeSnap;
            if (Number.isFinite(edgeShortMs) && edgeShortMs >= expectedShortMs && snapshotDecision(edgeSnap, previous) !== 'reject') {
              console.log(`[스냅샷 적중] Edge 최신 발표회차(${edgeSnap.sources.shortBase}) 즉시 확보`);
            } else {
              console.log(`[스냅샷 갱신] 최신 회차 확보 시도: ${forcedUrl}`);
              try {
                short12 = await fetchJsonWithRetry(forcedUrl, { retries: 1, timeoutMs: 28000 });
              } catch (forceErr) {
                console.warn(`[스냅샷 보완] 강제 조회 지연(${forceErr.message}) → 백그라운드 SWR 재확인`);
                await new Promise(r => setTimeout(r, 5000));
                try {
                  const recheck = await fetchJsonWithRetry(cachedUrl, {
                    retries: 1,
                    timeoutMs: 15000,
                    headers: { 'User-Agent': 'Bionda-Snapshot-Check/1.0' }
                  });
                  if ((recheck?.regions || []).filter(r => r?.hours?.length >= 6).length >= 15) {
                    short12 = recheck;
                  }
                } catch {}
              }
            }
          }
        } catch (edgeErr) {
          console.warn(`[스냅샷 조회] Edge 확인 실패(${edgeErr.message}) → 강제 조회 시도`);
        }
      }

      if (!short12) {
        console.log(`[스냅샷 갱신] 15개소 단기예보 조회: ${forcedUrl}`);
        short12 = await fetchJsonWithRetry(forcedUrl, { retries: 2, timeoutMs: 30000 });
      }
      const { clean, jsonStr, completeRegions } = sanitizeShortTermSnapshot(short12, secrets);
      const decision = snapshotDecision(short12, previous);
      if (decision === 'unchanged') {
        console.log('[스냅샷 유지] 동일 회차');
        return;
      }
      if (decision === 'reject') {
        const { products, status, servedFromLastGood } = getForecastFreshness(short12);
        const detail = Object.entries(products).map(([k, v]) => k + '=' + v.state).join(', ');
        throw new Error(`[스냅샷 유지] 최신 완전 회차 미확보 (${status}, ${detail}, 직전본=${servedFromLastGood})`);
      }
      await fs.writeFile(outPath, jsonStr + '\n', 'utf8');
      const k12 = clean.windowKPIs?.h12 || {};
      console.log(
        `[검증완료] public/api/short-term-12.json 갱신 완료 (${completeRegions}/15곳, ` +
        `shortBase=${clean.sources?.shortBase || '—'}, ultraBase=${clean.sources?.ultraBase || '—'}, ` +
        `12h 강수=${k12.wetRegions ?? 0}곳, 영하=${k12.freezingRegions ?? 0}곳, 겹침=${k12.overlapRegions ?? 0}곳)`
      );
    } finally {
      if (serverRef) {
        try { serverRef.close(); } catch {}
      }
    }
    return;
  }

  // 전체 정적 스냅샷 모드 (snapshot.json + short-term-12.json + radar.png)
  const { server } = require('../server');
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    const [roadRes, roadRiskRes, short12Res] = await Promise.all([
      fetch(`${base}/api/road-obs?line=14`),
      fetch(`${base}/api/road-risk?roadNum=012`),
      fetch(`${base}${SHORT_TERM_ENDPOINT_PATH}`)
    ]);
    const roadData = roadRes.ok ? await roadRes.json() : { stations: [] };
    const roadRisk = roadRiskRes.ok ? await roadRiskRes.json() : null;
    const short12 = short12Res.ok ? await short12Res.json() : null;
    if (roadRisk?.ok) {
      console.log(`[검증완료] 고속국도 012호선 도로위험기상(FRG/FOG) ${roadRisk.tmKst?.slice(11, 16) || roadRisk.tmUtc} 기준 · 최고 살얼음=${roadRisk.corridorSummary?.iceLabel}(${roadRisk.corridorSummary?.maxIce}단계)`);
    }
    if (short12?.ok) {
      const { clean, jsonStr, completeRegions } = sanitizeShortTermSnapshot(short12, secrets);
      await fs.writeFile(path.join(outDir, 'short-term-12.json'), jsonStr + '\n', 'utf8');
      const k12 = clean.windowKPIs?.h12 || {};
      console.log(`[검증완료] 1시간 단기예보 저장 완료 (${completeRegions}/15곳, 12h 강수=${k12.wetRegions ?? 0}곳, 영하=${k12.freezingRegions ?? 0}곳, 겹침=${k12.overlapRegions ?? 0}곳)`);
    }

    const observations = {};
    const forecasts = {};
    const warnings = {};

    for (const p of PRESETS) {
      const key = `${p.lat.toFixed(3)},${p.lon.toFixed(3)}`;
      const [obsRes, fcstRes, wrnRes] = await Promise.all([
        fetch(`${base}/api/observation?lat=${p.lat}&lon=${p.lon}`),
        fetch(`${base}/api/forecast?lat=${p.lat}&lon=${p.lon}`),
        fetch(`${base}/api/warnings?name=${encodeURIComponent(p.name)}&lat=${p.lat}&lon=${p.lon}`)
      ]);
      if (obsRes.ok) observations[key] = await obsRes.json();
      if (fcstRes.ok) forecasts[key] = await fcstRes.json();
      if (wrnRes.ok) warnings[key] = await wrnRes.json();
      const o = observations[key];
      const f = forecasts[key];
      console.log(
        `[검증완료] ${p.name}(${p.site}) | 도로관측: ${o?.name} 기온=${o?.temp}°C, 노면=${o?.roadTemp}°C(${o?.surfaceState}) | 예보격자(${f?.grid?.nx},${f?.grid?.ny}) 12h강수시작=${f?.analysis?.start?.time?.slice(11, 16) || '없음'}, 종료=${f?.analysis?.end?.time?.slice(11, 16) || '없음'}`
      );
    }

    const radarRes = await fetch(`${base}/api/radar`);
    if (radarRes.ok) {
      const buf = Buffer.from(await radarRes.arrayBuffer());
      await fs.writeFile(path.join(outDir, 'radar.png'), buf);
      console.log(`[검증완료] 기상청 공식 전국 HSR 레이더 이미지 저장 완료 (${buf.length} bytes)`);
    }

    const snapshot = {
      generatedAt: new Date().toISOString(),
      roadLine: '14',
      roadStations: roadData.stations || [],
      roadRisk,
      observations,
      forecasts,
      warnings
    };

    const jsonStr = JSON.stringify(snapshot, null, 2);
    for (const s of secrets.filter(Boolean)) {
      if (jsonStr.includes(s)) {
        throw new Error('보안 오류: 스냅샷에 API 키가 포함되어 있습니다!');
      }
    }

    await fs.writeFile(path.join(outDir, 'snapshot.json'), jsonStr, 'utf8');
    console.log(`[스냅샷 생성 완료] public/api/snapshot.json (${jsonStr.length} bytes, 키 노출 0건)`);
  } finally {
    try { server.close(); } catch {}
  }
}

module.exports = {
  SHORT_TERM_ENDPOINT_PATH,
  parseCliArgs,
  hasShortEdition,
  snapshotDecision,
  sanitizeShortTermSnapshot
};

if (require.main === module) {
  main().catch(e => {
    console.error(e);
    process.exit(1);
  });
}
