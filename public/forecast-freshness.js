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
    const expectedUltra = Math.floor((now - 35 * minute) / (60 * minute)) * 60 * minute + 30 * minute;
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
    const stale = Object.values(products).some(({ state }) => state === 'behind' || state === 'missing');
    const partial = Array.isArray(payload?.regions) && payload.regions.filter(region => region?.hours?.length).length < 13;
    const status = sources.mixedGeneration ? 'mixed' : stale ? 'stale' : partial ? 'partial' : sources.isFallback ? 'fallback' : 'fresh';
    const generated = Date.parse(payload?.updatedAt || '');
    return { status, stale, partial, products, ageMinutes: Number.isFinite(generated) && generated <= now ? Math.floor((now - generated) / minute) : null };
  }

  function withForecastFreshness(payload, now = Date.now()) {
    if (!payload?.ok || !payload.sources || !Array.isArray(payload.regions)) return payload;
    const freshness = getForecastFreshness(payload, now);
    return { ...payload, sources: { ...payload.sources, status: freshness.status, freshness } };
  }

  function canPromoteForecastSnapshot(next, previous) {
    if (!next?.ok || next.sources?.mixedGeneration || next.sources?.isFallback
      || (next.regions || []).filter(region => region.hours?.length).length < 13) return false;
    return ['shortBase', 'ultraBase', 'vsrt10mBase'].every(key => {
      const before = Date.parse(previous?.sources?.[key] || '');
      const after = Date.parse(next.sources?.[key] || '');
      if (key === 'vsrt10mBase' && !Number.isFinite(before) && !Number.isFinite(after)) return true;
      return Number.isFinite(after) && (!Number.isFinite(before) || after >= before);
    });
  }

  const api = { getForecastFreshness, withForecastFreshness, canPromoteForecastSnapshot };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.biondaForecastFreshness = api;
})();
