// Only editions actually received by this browser. Never infer a past forecast from a later one.
import { apiUrl } from './config.js';
const hour = 3600000;

export function forecastEdition(payload, at) {
  const start = Math.floor(at / hour) * hour;
  const sources = payload?.sources || {};
  const regions = [];
  for (const region of payload?.regions || []) {
    const hours = (region.hours || []).filter(h => {
      const t = Date.parse(h.time);
      return t >= start && t < start + 6 * hour;
    }).map(h => [h.time, h.type, h.pty, h.source]);
    if (hours.length) regions.push({
      name: region.name, short: region.sources?.short || sources.shortBase,
      ultra: region.sources?.ultra || sources.ultraBase, hours
    });
  }
  if (!regions.length) return null;
  const quality = sources.freshness?.stale || sources.servedFromLastGood || sources.isFallback
    ? '이전 자료' : sources.mixedGeneration ? '혼합 발표' : '';
  return { at, scope: apiUrl('/api/short-term-12'), data: {
    quality, vsrt: sources.vsrt10mBase, regions
  } };
}

function journal(mode, run) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('bionda-forecast-6h', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('editions', { keyPath: 'at' });
    open.onerror = open.onblocked = () => reject(new Error('예보 저장소 사용 불가'));
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('editions', mode);
      db.close();
      tx.onabort = () => reject(tx.error);
      const result = run(tx.objectStore('editions'));
      tx.oncomplete = () => resolve(result?.result);
    };
  });
}

export async function rememberForecast(payload, at = Date.now()) {
  try {
    const next = forecastEdition(payload, at);
    if (!next) return;
    await journal('readwrite', store => {
      store.delete(IDBKeyRange.upperBound(at - 72 * hour, true));
      const last = store.openCursor(null, 'prev');
      last.onsuccess = () => {
        const prev = last.result?.value;
        if (prev?.scope !== next.scope || JSON.stringify(prev.data) !== JSON.stringify(next.data)) {
          store.put(next);
        }
      };
    });
  } catch { /* Private browsing or a full disk must not interrupt live monitoring. */ }
}

export async function readForecasts(from, to) {
  const start = Math.max(from, Date.now() - 72 * hour);
  if (start > to) return [];
  const rows = await journal('readonly', store => store.getAll(IDBKeyRange.bound(start, to)));
  return rows.filter(row => row.scope === apiUrl('/api/short-term-12'));
}
