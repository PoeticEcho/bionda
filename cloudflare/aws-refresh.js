import { fetchAwsRegions, getServiceKey } from '../lib/bionda-core.js';

export const AWS_REFRESH_NAME = 'kma-aws-r13';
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
