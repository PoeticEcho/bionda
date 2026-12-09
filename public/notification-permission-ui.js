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
  if (permission === 'denied') return '이 사이트의 알림이 차단되어 있습니다. 아래 안내에 따라 권한을 변경해 주세요.';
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
  const details = document.createElement('details');
  details.innerHTML = '<summary>알림 권한 설정 방법</summary><ol></ol><button class="hdr-btn" type="button">권한 다시 확인</button><p role="status"></p>';
  const list = details.querySelector('ol');
  for (const text of [...permissionSteps(), '비온다로 돌아와 권한을 다시 확인한 뒤 알림을 켜세요.']) {
    list.append(Object.assign(document.createElement('li'), { textContent: text }));
  }
  details.className = 'permission-guide';
  container.append(details);
  const feedback = details.querySelector('p');
  let previous;
  function show() {
    details.open = true;
    details.querySelector('summary').focus();
  }
  function render(permission) {
    if (previous === permission) return;
    previous = permission;
    details.open = permissionHelpNeeded(permission);
    feedback.textContent = '';
  }
  details.querySelector('button').addEventListener('click', () => {
    refresh();
    const permission = browserAlertPermission();
    details.open = true;
    feedback.textContent = permission === 'granted' ? '사이트 알림 권한이 허용되었습니다.'
      : permission === 'default' ? '권한을 요청할 수 있습니다. 알림 켜기를 눌러 주세요.' : permissionMessage(permission);
  });
  window.addEventListener('focus', refresh);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  navigator.permissions?.query({ name: 'notifications' }).then(status => status.addEventListener('change', refresh)).catch(() => {});
  return { render, show };
}
