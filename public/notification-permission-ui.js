import { browserAlertPermission, readRwisAlertSettings } from './rwis-browser-alerts.js';

const installed = () => navigator.standalone === true ||
  ['standalone', 'fullscreen', 'minimal-ui'].some(mode => matchMedia('(display-mode: ' + mode + ')').matches);
const introKey = 'bionda:notification-permission:intro:v1';

export function offerInstalledAlertSetup(open) {
  const saved = readRwisAlertSettings();
  if (!installed() || (saved.configured && (!saved.enabled || browserAlertPermission() === 'granted'))) return;
  try {
    if (localStorage.getItem(introKey)) return;
    open();
    localStorage.setItem(introKey, 'shown');
  } catch { /* Manual setup remains available if storage is restricted. */ }
}

export function permissionHelpNeeded(permission) {
  return permission === 'denied' || permission === 'unsupported';
}

export function permissionMessage(permission) {
  if (permission === 'denied') return '이 사이트의 알림이 차단되어 있습니다. 권한 설정 방법을 확인해 주세요.';
  if (permission === 'unsupported') return '현재 화면에서는 브라우저 알림을 요청할 수 없습니다.';
  return '받을 항목을 선택하고 ‘권한 허용하고 알림 켜기’를 누른 뒤, 기기에서 ‘허용’을 선택하세요.';
}

function permissionSteps() {
  const android = /Android/i.test(navigator.userAgent);
  const samsung = /SamsungBrowser/i.test(navigator.userAgent);
  const ios = /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (!window.isSecureContext) return ['주소가 https://bionda.pages.dev인지 확인하고 보안 연결로 다시 여세요.'];
  if (ios && !installed()) return ['Safari에서 비온다를 열고 공유 → 홈 화면에 추가를 선택하세요.', '홈 화면의 비온다를 열어 알림을 켜세요.'];
  if (android) {
    const browser = samsung ? '삼성 인터넷' : '설치에 사용한 브라우저';
    const steps = [
      browser + '에서 bionda.pages.dev를 열고 주소 표시줄의 사이트 정보 → 권한 → 알림을 허용하세요.',
      '휴대폰 설정 → 알림 → 앱 알림에서 ' + browser + '의 알림을 켜세요. 비온다가 별도 앱으로 표시되면 비온다도 확인하세요.',
    ];
    if (samsung) steps.splice(1, 0, '사이트 정보에 알림 메뉴가 없으면 삼성 인터넷 메뉴(☰) → 설정 → 사이트 및 다운로드 → 알림에서 비온다를 확인하세요. 메뉴 이름은 버전에 따라 다를 수 있습니다.');
    if (browserAlertPermission() === 'unsupported') steps.unshift('앱 안에서 열린 화면이라면 삼성 인터넷 또는 Chrome에서 비온다 주소를 직접 여세요.');
    return steps;
  }
  if (ios) return ['기기 설정 → 알림 → 비온다에서 알림 허용을 켜세요.'];
  return ['주소 표시줄의 사이트 정보 → 사이트 권한에서 비온다의 알림을 허용하세요.', '기기의 알림 설정에서도 사용 중인 브라우저의 알림을 켜세요.'];
}

export function mountPermissionGuide(container, refresh) {
  const help = document.createElement('dialog');
  help.className = 'alert-info-dialog';
  help.setAttribute('aria-label', '알림 권한 설정 방법');
  help.innerHTML = '<header><strong>알림 권한 설정 방법</strong><form method="dialog"><button>닫기</button></form></header><ol></ol><button type="button">권한 다시 확인</button><p role="status"></p>';
  const link = document.createElement('button');
  link.type = 'button';
  link.className = 'alert-help-link';
  link.textContent = '권한 안내';
  container.append(link);
  document.body.append(help);
  const feedback = help.querySelector('p');
  function show() {
    help.querySelector('ol').replaceChildren(...permissionSteps().map(text =>
      Object.assign(document.createElement('li'), { textContent: text })));
    feedback.textContent = '';
    if (!help.open) help.showModal();
  }
  link.addEventListener('click', show);
  function render(permission) {
    link.hidden = permissionHelpNeeded(permission);
  }
  help.querySelector('button[type="button"]').addEventListener('click', () => {
    refresh();
    const permission = browserAlertPermission();
    feedback.textContent = permission === 'granted' ? '사이트 알림 권한이 허용되었습니다.'
      : permission === 'default' ? '권한을 요청할 수 있습니다. 알림 켜기를 눌러 주세요.' : permissionMessage(permission);
  });
  window.addEventListener('focus', refresh);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  navigator.permissions?.query({ name: 'notifications' }).then(status => status.addEventListener('change', refresh)).catch(() => {});
  return { render, show };
}

export function setDurationPicker(select, duration) {
  if (!select.options.length) {
    for (const hours of [null, 72, 24, 12]) {
      select.add(new Option(hours === null ? '계속' : hours + '시간', hours === null ? 'continuous' : String(hours)));
    }
  }
  const legacy = select.querySelector('[value="8"]');
  if (duration === 8 && !legacy) select.add(new Option('8시간 (기존)', '8'));
  if (duration !== 8) legacy?.remove();
  select.value = duration === null ? 'continuous' : String(duration);
}

export function selectedDuration(select) {
  return select.value === 'continuous' ? null : Number(select.value);
}

// Count taps even while the first test is still waiting for the push service.
export function bindTestHint(button, hint) {
  const key = 'bionda:alert-test-taps:v1';
  let taps = [];
  button.addEventListener('click', event => {
    const now = Date.now();
    try {
      const stored = JSON.parse(sessionStorage.getItem(key));
      if (Array.isArray(stored)) taps = stored;
    } catch {}
    taps = [...taps.filter(at => at <= now && now - at < 60000).slice(-2), now];
    try { sessionStorage.setItem(key, JSON.stringify(taps)); } catch {}
    hint.hidden = taps.length < 3;
    if (!hint.hidden) {
      hint.textContent = '알림이 오지 않나요? 사이트 차단 여부와 휴대폰의 알림 설정을 확인해 보세요.';
      event.stopImmediatePropagation();
    }
  }, true);
}
