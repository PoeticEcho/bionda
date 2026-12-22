import { fetchCctvDirectory, watchCameraProgress } from './cctv-request.js';
import { apiUrl } from './config.js';
import { ROUTE12_PLACE_KM } from './route12.js';
import { cameraDirectory, cameraId, catalogCameraEntry, findCameraEntry, updateCameraNavigation } from './cctv-order.js';

export function mountCctv(root, query, title) {
  const request = new AbortController();
  const previousTitle = title.textContent;
  const status = document.createElement('p');
  status.setAttribute('role', 'status');
  const picker = document.createElement('details');
  picker.className = 'camera-picker';
  const summary = document.createElement('summary');
  const name = document.createElement('strong');
  const mileage = document.createElement('span');
  mileage.className = 'camera-mileage';
  summary.append(name, mileage);
  const list = document.createElement('div');
  list.className = 'camera-list';
  list.setAttribute('role', 'group');
  list.setAttribute('aria-label', 'CCTV 목록');
  picker.append(summary, list);
  const video = document.createElement('video');
  video.controls = video.muted = video.playsInline = video.autoplay = true;
  const link = document.createElement('a');
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = '새 창에서 보기 ↗';
  const previousButton = document.createElement('button');
  const nextButton = document.createElement('button');
  for (const [button, label] of [[previousButton, '◀ 이전'], [nextButton, '다음 ▶']]) {
    button.type = 'button';
    button.className = 'cctv-step';
    button.disabled = true;
    button.append(label, document.createElement('small'));
  }
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.textContent = '↻ 새로고침';
  title.textContent = '광주대구선 CCTV';
  const actions = document.createElement('div');
  actions.className = 'cctv-tools';
  actions.append(previousButton, nextButton, link, retry);
  const source = document.createElement('small');
  source.className = 'camera-source';
  const notice = document.createElement('p');
  notice.textContent = 'ITS 제공 영상은 실제 상황보다 늦게 표시될 수 있습니다. 실시간 확인은 업무망이나 모바일교통상황실 앱을 이용하세요.';
  root.replaceChildren(status, picker, source, video, actions, notice);
  let hls;
  let entries = [];
  let selected = null;
  const requestedId = query.get('id');
  let listNotice = '';
  let retriedId = null;
  function recoverPlayback(entry) {
    if (!entry || selected !== entry || request.signal.aborted || retry.disabled) return;
    const id = cameraId(entry.camera);
    if (retriedId === id) {
      status.textContent = '영상 연결 실패 · 새로고침으로 다시 연결해 주세요.';
      return;
    }
    retriedId = id;
    void load(true);
  }

  let unwatch;
  function stop() {
    unwatch?.();
    unwatch = null;
    hls?.destroy();
    hls = null;
    video.pause();
    video.removeAttribute('src');
    video.load();
  }

  function play(entry) {
    if (selected && cameraId(selected.camera) !== cameraId(entry.camera)) retriedId = null;
    stop();
    selected = entry;
    const camera = entry.camera;
    if (root.id === 'standaloneCctv') document.title = `${entry.displayName} · ${entry.position} | 광주대구선 CCTV`;
    source.textContent = entry.source;
    name.textContent = entry.displayName;
    mileage.textContent = entry.position;
    const label = entry.displayName + ' · ' + entry.position;
    summary.setAttribute('aria-label', label + ' · CCTV 전체 목록');
    for (const [index, row] of Array.from(list.children).entries()) {
      row.setAttribute('aria-pressed', String(entries[index] === selected));
    }
    picker.hidden = link.hidden = false;
    video.hidden = !camera.url;
    updateCameraNavigation(previousButton, nextButton, entries, selected, play);
    const url = new URL('cctv.html', location.href);
    url.searchParams.set('id', cameraId(camera));
    if (entry.record) url.searchParams.set('fallback', entry.record.id);
    link.href = url.href;
    status.textContent = camera.url ? listNotice : '영상 미수신 · 새로고침으로 다시 연결해 주세요.';
    if (!camera.url) return;
    video.setAttribute('aria-label', label + ' 영상');
    unwatch = watchCameraProgress(video, () => recoverPlayback(entry));
    if (/hls|m3u8/i.test(camera.format + ' ' + camera.url) && !video.canPlayType('application/vnd.apple.mpegurl') && window.Hls?.isSupported()) {
      hls = new window.Hls();
      hls.on(window.Hls.Events.ERROR, (_, data) => {
        if (data.fatal) recoverPlayback(entry);
      });
      hls.loadSource(camera.url);
      hls.attachMedia(video);
    } else {
      video.src = camera.url;
    }
  }

  async function load(refresh) {
    const requestedCamera = catalogCameraEntry(requestedId) || catalogCameraEntry(query.get('fallback'));
    picker.open = false;
    retry.disabled = true;
    if (!selected) picker.hidden = video.hidden = link.hidden = true;
    status.textContent = 'CCTV 목록을 불러오는 중…';
    try {
      const endpoint = apiUrl('/api/cctv');
      const response = await fetchCctvDirectory(endpoint + (refresh ? '?refresh=1' : ''), {
        signal: request.signal,
        cache: refresh ? 'no-store' : 'default',
        onRetry: selected ? undefined : () => { status.textContent = 'CCTV 목록 응답이 늦어 다시 연결하고 있습니다…'; },
      });
      if (!response.ok) {
        throw new Error(response.status >= 500
          ? 'CCTV 목록 제공처에 연결할 수 없습니다. 잠시 후 새로고침해 주세요.'
          : 'CCTV 목록 조회 실패 (HTTP ' + response.status + ')');
      }
      const payload = await response.json();
      if (request.signal.aborted) return;
      const nextEntries = cameraDirectory(payload);
      if (nextEntries.length && !video.canPlayType('application/vnd.apple.mpegurl')) await import('./vendor/hls.min.js');
      if (request.signal.aborted) return;
      const current = selected;
      let initial;
      if (current) {
        initial = findCameraEntry(nextEntries, cameraId(current.camera)) || findCameraEntry(nextEntries, current.record?.id)
          || { ...current, camera: { ...current.camera, url: '' } };
      } else if (requestedId) {
        initial = findCameraEntry(nextEntries, requestedId)
          || findCameraEntry(nextEntries, requestedCamera?.record.id) || requestedCamera;
        if (!initial) throw new Error('요청한 CCTV를 찾을 수 없습니다.');
      } else if (query.has('site')) {
        const site = payload.sites?.find(s => s.id === query.get('site'));
        if (!site) throw new Error('요청한 지점을 찾을 수 없습니다.');
        const available = new Set(nextEntries.map(e => cameraId(e.camera)));
        const nearestCamera = [site.nearest, ...(site.aux || [])].flatMap(e => e?.items || []).find(c => available.has(cameraId(c)));
        if (nearestCamera) initial = findCameraEntry(nextEntries, cameraId(nearestCamera));
        if (!initial) initial = nextEntries.find(e => e.record?.name === site.nearest?.label);
        if (!initial && nextEntries.length) {
          const siteKm = site.group === 'observatory' ? parseFloat(site.sub) : ROUTE12_PLACE_KM[site.name];
          if (Number.isFinite(siteKm)) {
            initial = nextEntries.reduce((best, e) => Math.abs(e.km - siteKm) < Math.abs(best.km - siteKm) ? e : best);
          }
        }
      } else if (query.has('lat') && query.has('lon')) {
        const lat = Number(query.get('lat')), lon = Number(query.get('lon'));
        const distance = c => (c.y - lat) ** 2 + ((c.x - lon) * Math.cos(lat * Math.PI / 180)) ** 2;
        initial = nextEntries.filter(({ camera }) => Number.isFinite(camera.y) && Number.isFinite(camera.x))
          .sort((a, b) => distance(a.camera) - distance(b.camera))[0];
      }
      if (!initial && !nextEntries.length) throw new Error('연결된 CCTV가 없습니다.');
      entries = nextEntries;
      listNotice = payload.cache === 'STALE'
        ? '목록 갱신이 지연되어 ' + new Date(payload.fetchedAt).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Seoul' }) + '에 받은 목록을 표시합니다.'
        : '';
      list.replaceChildren(...entries.map(entry => {
        const row = document.createElement('button');
        row.type = 'button';
        const mark = document.createElement('small');
        mark.className = 'camera-mileage';
        mark.textContent = entry.position;
        row.title = entry.source;
        row.append(document.createTextNode(entry.displayName), mark);
        row.onclick = () => {
          picker.open = false;
          if (entry !== selected) play(entry);
          summary.focus({ preventScroll: true });
        };
        return row;
      }));
      play(initial || entries[0]);
    } catch (err) {
      if (!request.signal.aborted) {
        if (!selected && requestedCamera) play(requestedCamera);
        listNotice = selected?.camera.url ? '목록을 갱신하지 못해 현재 선택과 영상을 유지합니다.' : '';
        status.textContent = selected && !selected.camera.url ? `영상 미수신 · ${err.message}` : (listNotice || err.message);
      }
    } finally {
      retry.disabled = false;
    }
  }
  video.onerror = () => { if (video.error) recoverPlayback(selected); };
  picker.ontoggle = () => {
    if (!picker.open) return;
    const row = list.children[entries.indexOf(selected)];
    if (row) {
      list.scrollTop = row.offsetTop - (list.clientHeight - row.offsetHeight) / 2;
      row.focus({ preventScroll: true });
    }
  };
  picker.onkeydown = event => {
    if (!picker.open) return;
    if (event.key === 'Escape') {
      picker.open = false;
      summary.focus();
    } else if (event.target.matches('button')) {
      const next = { ArrowDown: event.target.nextElementSibling, ArrowUp: event.target.previousElementSibling,
        Home: list.firstElementChild, End: list.lastElementChild }[event.key];
      if (next) { event.preventDefault(); next.focus(); }
    }
  };
  retry.onclick = () => { retriedId = null; load(true); };
  load(false);
  return () => { request.abort(); stop(); root.replaceChildren(); title.textContent = previousTitle; };
}

const standalone = document.querySelector('#standaloneCctv');
if (standalone) mountCctv(standalone, new URLSearchParams(location.search), document.querySelector('#cameraPageTitle'));
