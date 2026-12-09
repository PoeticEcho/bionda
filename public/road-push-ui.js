import { bindTestHint, selectedDuration, setDurationPicker, mountPermissionGuide, offerInstalledAlertSetup, permissionHelpNeeded, permissionMessage } from './notification-permission-ui.js';
import { RWIS_SECTIONS, WEB_ALERT_CATEGORIES, warningNoticeTitle } from './rwis-scope.js';
import { startOfficialWarningNotices } from './official-warning-notices.js?v=warning-details';
import {
  browserAlertPermission, canReceiveRwisAlert, defaultAlertScope, loadRwisAlertBranches, readRwisAlertSettings,
  requestRwisAlertPermission, rwisAlertScope, saveRwisAlertSettings, startRwisIceWatch, testRwisAlertScope, watchRwisAlertSettings,
} from './rwis-browser-alerts.js';
import {
  readRoadWebPushHistory, refreshRoadWebPush, removeRoadWebPush, roadWebPushStatus, syncRoadWebPush,
  testRoadWebPush, watchRoadWebPush,
} from './rwis-web-push.js';

const button = document.getElementById('roadPushSettings');
const warningButton = document.getElementById('notify');
const sectionName = new Map(RWIS_SECTIONS.map(section => [section.suffix, section.name]));
const clock = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

const dialog = document.createElement('dialog');
dialog.className = 'road-push-dialog';
dialog.setAttribute('aria-labelledby', 'roadPushTitle');
dialog.innerHTML = `
  <header><h2 id="roadPushTitle">비온다 웹알림</h2><form method="dialog"><button class="hdr-btn" type="submit">닫기</button></form></header>
  <div class="push-summary" role="status">
    <strong id="pushState">알림 OFF</strong>
    <span id="pushScope">알림 대상 고령지사</span>
  </div>
  <p id="pushConnection"></p>

  <form id="roadPushForm">
    <div class="alert-pickers">
      <label for="pushBranch">알림 받을 지사·본부<select id="pushBranch" name="scope"><option value="goryeong">고령지사</option></select></label>
      <label for="pushDuration">수신 시간<select id="pushDuration" name="duration"></select></label>
    </div>
    <p id="pushScopeChange" hidden></p>
    <fieldset>
      <legend>받을 알림</legend>
      <div class="push-categories">
        ${WEB_ALERT_CATEGORIES.map(({ id, label }) => `<label><input type="checkbox" name="category" value="${id}"> ${label}</label>`).join('')}
      </div>
      <p id="pushWarningScope" hidden>재난 특보는 현재 고령지사 관할에서 제공됩니다.</p>
    </fieldset>
    <div class="push-actions">
      <button class="hdr-btn hdr-btn-accent" id="roadPushSave" type="submit">알림 켜기</button>
      <button class="hdr-btn" id="roadPushStop" type="button" hidden>알림 끄기</button>
      <button class="hdr-btn" id="roadPushTest" type="button">시험 알림</button>
      <button class="hdr-btn push-delete" id="roadPushDelete" type="button">구독 삭제</button>
    </div>
    <p id="pushResult" role="status" hidden></p>
    <p id="pushTestHint" role="status" hidden></p>
    <div class="alert-tools"><span id="pushPermissionGuide"></span><button id="pushHistoryPanel" class="alert-help-link" type="button" hidden>알림 이력</button></div>
  </form>
  <dialog id="pushHistoryDialog" class="alert-info-dialog" aria-label="이 기기 알림 이력">
    <header><strong>이 기기 알림 이력</strong><form method="dialog"><button>닫기</button></form></header>
    <ol id="pushHistory"></ol><div class="history-pages"><button id="prevHistory" type="button">이전</button><span id="historyPage"></span><button id="nextHistory" type="button">다음</button></div>
  </dialog>`;
const find = id => dialog.querySelector('#' + id);
const form = find('roadPushForm');
const picker = find('pushBranch');
const result = find('pushResult');
const historyPanel = find('pushHistoryPanel');
let branches = [];
let busy = false;
let testing = false;
let edited = false;
let categoriesEdited = false;
const guide = mountPermissionGuide(find('pushPermissionGuide'), () => { if (button) render(); });

function render({ fill = false } = {}) {
  const saved = readRwisAlertSettings();
  const scope = rwisAlertScope(saved.scopeId, branches);
  const name = scope?.name || saved.scopeName || '저장된 지사·본부';
  const permission = browserAlertPermission();
  const enabled = canReceiveRwisAlert(saved.scopeId);
  const push = roadWebPushStatus();
  if (fill) {
    picker.value = button.dataset.defaultScope || saved.scopeId;
    if (!picker.value) picker.value = defaultAlertScope.id;
    setDurationPicker(form.elements.duration, saved.duration);
  }
  if (!categoriesEdited) {
    for (const input of form.querySelectorAll('[name="category"]')) input.checked = saved.categories.includes(input.value);
  }
  button.querySelector('.web-alert-state').textContent = enabled ? 'ON' : 'OFF';
  button.classList.toggle('is-active', enabled);
  button.title = '알림 대상 ' + name;
  if (warningButton) {
    const warningEnabled = canReceiveRwisAlert(defaultAlertScope.id, 'warning');
    warningButton.textContent = warningEnabled ? '🔔 특보 알림 ON' : '🔕 특보 알림 OFF';
    warningButton.classList.toggle('on', warningEnabled);
  }
  find('pushState').textContent = enabled ? '알림 ON' : '알림 OFF';
  find('pushState').dataset.active = String(enabled);
  find('pushScope').textContent = '알림 대상 ' + name;
  find('pushConnection').textContent = permission !== 'granted' ? permissionMessage(permission)
    : enabled && push.active ? '화면을 닫아도 알림을 받습니다.'
    : enabled ? '비온다를 열어 둔 동안 알림을 받습니다. ' + push.description
    : '받을 알림을 선택하고 알림을 켜세요.';
  const target = rwisAlertScope(picker.value, branches);
  const scopeChange = find('pushScopeChange');
  scopeChange.hidden = !target || target.id === saved.scopeId;
  scopeChange.textContent = target ? '저장할 대상 ' + target.name : '';
  find('pushWarningScope').hidden = !form.querySelector('[value="warning"]').checked || target?.id === defaultAlertScope.id;
  if (push.endsAt && enabled) find('pushConnection').textContent += ' · ' + clock.format(push.endsAt) + ' 종료';
  historyPanel.hidden = !push.stored;
  guide.render(permission);
  find('roadPushSave').textContent = permissionHelpNeeded(permission) ? '권한 설정 방법 보기'
    : permission === 'default' ? '권한 허용하고 알림 켜기' : saved.enabled ? '설정 저장' : '알림 켜기';
  find('roadPushSave').disabled = busy || (!target && !permissionHelpNeeded(permission));
  find('roadPushStop').hidden = !saved.enabled;
  find('roadPushStop').disabled = busy;
  find('roadPushTest').disabled = (busy && !testing) || !enabled;
  find('roadPushDelete').disabled = busy || (!saved.configured && !push.stored);
  for (const input of form.querySelectorAll('input, select')) input.disabled = busy;
  const briefing = form.querySelector('[value="briefing"]');
  briefing.disabled = busy || target?.id !== defaultAlertScope.id;
  if (target && target.id !== defaultAlertScope.id) briefing.checked = false;
}

async function action(operation) {
  if (busy) return;
  busy = true;
  if (!testing) find('pushTestHint').hidden = true;
  result.hidden = true;
  render();
  try {
    const message = await operation();
    result.hidden = !message;
    result.textContent = message || '';
  } catch (error) {
    result.hidden = false;
    result.textContent = error.message === 'RATE_LIMITED' ? '시험 알림은 1분에 한 번 보낼 수 있습니다.'
      : '알림 요청을 완료하지 못했습니다. 연결과 브라우저 권한을 확인해 주세요.';
  } finally {
    busy = false;
    render();
  }
}

form.addEventListener('change', event => {
  edited = true;
  if (event.target.name === 'category') categoriesEdited = true;
  render();
});
form.addEventListener('submit', event => {
  event.preventDefault();
  if (permissionHelpNeeded(browserAlertPermission())) return guide.show();
  const target = rwisAlertScope(picker.value, branches);
  if (!target) return;
  const data = new FormData(form);
  const categories = data.getAll('category');
  if (!categories.length) {
    result.hidden = false;
    result.textContent = '받을 알림을 한 가지 이상 선택해 주세요.';
    return;
  }
  if (target.id !== defaultAlertScope.id && !categories.includes('ice')) {
    result.hidden = false;
    result.textContent = '이 관할에서는 도로살얼음 알림을 선택해 주세요.';
    return;
  }
  const duration = selectedDuration(form.elements.duration);
  void action(async () => {
    const permission = await requestRwisAlertPermission();
    if (permission !== 'granted') return permission === 'default'
      ? '권한 요청이 완료되지 않았습니다. 원할 때 다시 눌러 주세요.' : permissionMessage(permission);
    if (!saveRwisAlertSettings(target, true, null, { categories, duration })) return;
    edited = categoriesEdited = false;
    await syncRoadWebPush();
    render({ fill: true });
    if (roadWebPushStatus().failed) return '화면 알림 설정을 저장했습니다. ' + roadWebPushStatus().description;
    return browserAlertPermission() === 'granted' ? '알림 설정을 저장했습니다.' : '기기 알림 권한을 허용해 주세요.';
  });
});

find('roadPushStop').addEventListener('click', () => action(async () => {
  const current = readRwisAlertSettings();
  saveRwisAlertSettings({ id: current.scopeId, name: current.scopeName || rwisAlertScope(current.scopeId, branches)?.name }, false);
  edited = categoriesEdited = false;
  await syncRoadWebPush();
  render({ fill: true });
  return roadWebPushStatus().failed ? '화면 알림을 껐습니다. ' + roadWebPushStatus().description : '알림을 껐습니다.';
}));

bindTestHint(find('roadPushTest'), find('pushTestHint'));
find('roadPushTest').addEventListener('click', async () => {
  if (busy) return;
  testing = true;
  try {
    await action(async () => {
      const current = readRwisAlertSettings();
      if (roadWebPushStatus().active) return testRoadWebPush();
      const target = rwisAlertScope(current.scopeId, branches);
      if (!target) throw new Error('UNKNOWN_SCOPE');
      return (await testRwisAlertScope(target)) + ' · 이 기기의 시험 알림을 확인해 주세요.';
    });
  } finally { testing = false; }
});

find('roadPushDelete').addEventListener('click', () => {
  if (!window.confirm('이 기기의 알림 구독과 설정을 삭제할까요?')) return;
  void action(async () => {
    await removeRoadWebPush();
    edited = categoriesEdited = false;
    render({ fill: true });
    return '이 기기의 알림 구독을 삭제했습니다.';
  });
});

let historyItems = [];
let historyPage = 0;
function drawHistory() {
  const pages = Math.max(1, Math.ceil(historyItems.length / 3));
  find('pushHistory').replaceChildren(...historyItems.slice(historyPage * 3, historyPage * 3 + 3));
  find('prevHistory').disabled = historyPage === 0;
  find('nextHistory').disabled = historyPage + 1 >= pages;
  find('historyPage').textContent = (historyPage + 1) + ' / ' + pages;
  find('historyPage').parentElement.hidden = pages === 1;
}
find('prevHistory').addEventListener('click', () => { historyPage--; drawHistory(); });
find('nextHistory').addEventListener('click', () => { historyPage++; drawHistory(); });
historyPanel.addEventListener('click', async () => {
  historyItems = [];
  historyPage = 0;
  drawHistory();
  find('pushHistory').textContent = '불러오는 중…';
  find('pushHistoryDialog').showModal();
  try {
    const events = await readRoadWebPushHistory();
    const states = { accepted: '푸시 서비스 접수', sending: '전송 중', pending: '전송 대기',
      retry_wait: '재시도 대기', cancelled: '취소', expired: '만료', result_unknown: '접수 확인 불가', permanent_failure: '전송 실패' };
    historyItems = events.map(item => {
      let label = '시험';
      if (item.kind === 'welcome') label = '고령지사 알림 시작';
      else if (item.kind === 'briefing') label = '고령지사 18시 브리핑';
      else if (item.kind === 'branch') label = '고령지사 살얼음 ' + (item.level === 3 ? '위험' : '주의');
      else if (item.kind === 'warning') label = `${[...new Set((item.notices || [item.notice]).map(n => n.region))].join(' · ')} ${warningNoticeTitle(item.notice, item.detectedAt)}`;
      else if (item.kind !== 'test') {
        const stage = item.kind === 'cleared' ? '해제' : item.kind === 'reduced' ? '주의로 완화' : item.level === 3 ? '위험' : '주의';
        label = `${sectionName.get(item.section)} ${stage}`;
      }
      return Object.assign(document.createElement('li'), {
        textContent: `${clock.format(item.detectedAt)} KST · ${label} · ${states[item.state] || item.state}`,
      });
    });
    drawHistory();
    if (!events.length) find('pushHistory').textContent = '전송 이력 없음';
  } catch { find('pushHistory').textContent = '전송 이력을 확인할 수 없습니다.'; }
});

async function open(firstLaunch = false) {
  find('roadPushTitle').textContent = firstLaunch === true ? '이 기기에서 알림을 받을까요?' : '비온다 웹알림';
  dialog.querySelector('header button').textContent = firstLaunch === true ? '나중에' : '닫기';
  edited = categoriesEdited = false;
  result.hidden = true;
  find('pushTestHint').hidden = true;
  if (!dialog.open) dialog.showModal();
  render({ fill: true });
  try {
    branches = await loadRwisAlertBranches();
    const priorSelection = picker.value;
    const groups = new Map();
    for (const branch of branches.filter(branch => branch.rwis_km > 0)) {
      const id = 'hq-' + branch.headquartersId;
      if (!groups.has(id)) {
        const group = document.createElement('optgroup');
        group.label = branch.headquarters;
        group.append(new Option(branch.headquarters + ' 전체', id));
        groups.set(id, group);
      }
      groups.get(id).append(new Option(branch.name, branch.id));
    }
    if (groups.size) picker.replaceChildren(...groups.values());
    if (edited) picker.value = priorSelection;
    render({ fill: !edited });
  } catch {}
  await refreshRoadWebPush();
  render({ fill: !edited });
}

if (button) {
  document.body.append(dialog);
  button.addEventListener('click', open);
  warningButton?.addEventListener('click', open);
  watchRwisAlertSettings(() => render({ fill: !edited && dialog.open }));
  watchRoadWebPush(() => render());
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void refreshRoadWebPush(); });
  setInterval(() => { if (!document.hidden && (dialog.open || roadWebPushStatus().stored)) void refreshRoadWebPush(); }, 60000);
  startRwisIceWatch();
  if (button.hasAttribute('data-official-warnings')) {
    startOfficialWarningNotices(null, { deviceAlerts: () => canReceiveRwisAlert(defaultAlertScope.id, 'warning') });
  }
  render();
  offerInstalledAlertSetup(() => open(true));
  if (!dialog.open) void refreshRoadWebPush();
}
