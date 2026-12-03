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
    const partial = Array.isArray(payload?.regions) && payload.regions.filter(region => region?.hours?.length).length < 13;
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
      (next.regions || []).filter(region => region.hours?.length).length >= 13 &&
      !isOlderForecastEdition(next, previous));
  }

  const api = { getForecastFreshness, withForecastFreshness, isOlderForecastEdition, canPromoteForecastSnapshot };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.biondaForecastFreshness = api;
})();
