// Use the ITS acquisition time, including after a page-cache restore.
// A browser receiving HIT or STALE must not restart the token lifetime.
export function cctvDirectoryAge(payload, now = Date.now()) {
  const elapsed = now - Date.parse(payload?.fetchedAt);
  const age = Number.isFinite(elapsed) ? Math.max(0, elapsed) : Infinity;
  return {
    refreshDue: !payload?.cctvs?.length || payload.cache === 'STALE' || age >= 10 * 60000 || elapsed < 0,
    stale: payload?.cache === 'STALE' || age >= 15 * 60000,
    expired: age >= 30 * 60000
  };
}

// Keep stream URLs in this tab only. The source timestamp, not the time
// this tab read the response, determines whether playback is still allowed.
let lastDirectory;
function usableList(payload) {
  return payload?.ok && Array.isArray(payload.cctvs) && payload.cctvs.some(c => c?.url)
    && Date.parse(payload.fetchedAt) <= Date.now() && !cctvDirectoryAge(payload).expired;
}

// Retry short upstream interruptions only while opening a directory for the first time.
export async function fetchCctvDirectory(url, { signal, onRetry, cache } = {}) {
  const options = { signal, headers: { Accept: 'application/json' }, cache };
  const endpoint = new URL(url, globalThis.location?.href);
  const key = endpoint.origin + endpoint.pathname;
  async function load(target) {
    let response;
    try {
      response = await fetch(target, options);
    } catch (error) {
      if (signal?.aborted || lastDirectory?.key !== key || !usableList(lastDirectory.data)) throw error;
      response = new Response(null, { status: 502 });
    }
    if (response.ok) {
      const data = await response.clone().json().catch(() => null);
      if (usableList(data) && (key !== lastDirectory?.key || !usableList(lastDirectory.data)
          || Date.parse(data.fetchedAt) >= Date.parse(lastDirectory.data.fetchedAt))) {
        lastDirectory = { key, data };
        return response;
      }
      if (!data?.fetchedAt && lastDirectory?.key !== key) return response;
    }
    if ((response.ok || [502, 503, 504].includes(response.status))
        && lastDirectory?.key === key && usableList(lastDirectory.data)) {
      return Response.json({ ...lastDirectory.data, cache: 'STALE' },
        { headers: { 'Cache-Control': 'no-store', 'X-Cache': 'STALE' } });
    }
    return response.ok ? Response.json({ error: 'CCTV_DIRECTORY_EXPIRED' }, { status: 502 }) : response;
  }
  let response = await load(url);
  const delays = [1500, 4000];
  for (const delay of delays) {
    if (!onRetry || ![502, 503, 504].includes(response.status)) break;
    onRetry();
    await new Promise((resolve, reject) => {
      const abort = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', abort);
        resolve();
      }, delay);
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    });
    // Let automatic retries reuse a recovered server cache even after a manual refresh.
    const retryUrl = new URL(url, location.href);
    retryUrl.searchParams.delete('refresh');
    options.cache = 'no-store';
    response = await load(retryUrl);
  }
  return response;
}

// Some streams stop advancing without a media error. A user pause, a finished
// clip or a background tab must never trigger another directory request.
export function watchCameraProgress(video, onStall) {
  let position = video.currentTime;
  let since = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    if (document.hidden || video.paused || video.ended || video.seeking || video.currentTime !== position) {
      position = video.currentTime;
      since = now;
    } else if (now - since >= 15000) {
      since = now;
      onStall();
    }
  }, 3000);
  const reset = () => { since = performance.now(); };
  document.addEventListener('visibilitychange', reset);
  video.addEventListener('play', reset);
  return () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', reset);
    video.removeEventListener('play', reset);
  };
}

// One directory renewal per selection. A demux error may outlive a token
// rotation, so allow one delayed retry. Never queue duplicate media/HLS errors.
export function cameraRecovery() {
  let attempts = 0;
  let timer;
  return {
    reset() {
      clearTimeout(timer);
      timer = undefined;
      attempts = 0;
    },
    schedule(code, reconnect) {
      if (timer !== undefined) return true;
      if (attempts >= (code === 4 ? 2 : 1)) return false;
      const delay = attempts++ ? 3000 : 0;
      timer = setTimeout(() => {
        timer = undefined;
        reconnect();
      }, delay);
      return true;
    }
  };
}

export function cameraStream(url, format = '', protocol = location.protocol) {
  const raw = String(url || '').trim();
  const src = protocol === 'https:' ? raw.replace(/^http:\/\/(cctvsec\.ktict\.co\.kr\/)/i, 'https://$1') : raw;
  // Some ITS manifests are served from extensionless, signed endpoints.
  const manifest = /hls|m3u8/i.test(format) || /\.m3u8(?:[?#]|$)/i.test(src);
  const direct = /mp4/i.test(format) || /\.mp4(?:[?#]|$)/i.test(src);
  const provider = /^https?:\/\/(?:[\w-]+\.)*(?:ktict\.co\.kr|hscdn\.com)\//i.test(src);
  return { src, hls: manifest || (!direct && provider) };
}
