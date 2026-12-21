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

// Retry short upstream interruptions only while opening a directory for the first time.
export async function fetchCctvDirectory(url, { signal, onRetry, cache } = {}) {
  const options = { signal, headers: { Accept: 'application/json' }, cache };
  let response = await fetch(url, options);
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
    response = await fetch(retryUrl, { ...options, cache: 'no-store' });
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
