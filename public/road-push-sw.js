/* This worker only handles notifications. Weather HTTP requests retain their existing caching policy. */
const pushLabels = ['안전', '관심', '주의', '위험'];

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));

function safePushPayload(message) {
  if (message?.v !== 1 || !/^[a-zA-Z0-9_-]{1,90}$/.test(message.id || '') ||
      typeof message.title !== 'string' || message.title.length > 65 ||
      typeof message.body !== 'string' || message.body.length > 512) return null;
  if (message.branch === true && ['raised', 'test'].includes(message.kind)) {
    if (!Number.isSafeInteger(message.expiresAt) || message.expiresAt <= Date.now()) return null;
    if (message.section != null && !/^(160|170|180|190|200|210|220|230)$/.test(message.section)) return null;
    return { ...message, path: './rwis-map#goryeong' + (message.section ? '/0120CZ' + message.section : '') };
  }
  if (message.kind === 'test') return { ...message, path: './rwis.html' };
  if (!Number.isSafeInteger(message.at) || !Number.isSafeInteger(message.expiresAt) ||
      message.at > Date.now() || message.expiresAt <= Date.now()) return null;
  if (message.kind === 'warning') return { ...message, path: './diagnostics.html#officialWarningNotices' };
  if (!['raised', 'reduced', 'cleared'].includes(message.kind) || !/^(160|170|180|190|200|210|220|230)$/.test(message.section) ||
      !Number.isInteger(message.from) || !Number.isInteger(message.level) || !pushLabels[message.from] || !pushLabels[message.level]) return null;
  if (message.kind === 'raised' && (message.level < 2 || message.level <= message.from)) return null;
  if (message.kind === 'reduced' && (message.from !== 3 || message.level !== 2)) return null;
  if (message.kind === 'cleared' && (message.from < 2 || message.level >= 2)) return null;
  return { ...message, path: './rwis.html?' + new URLSearchParams({
    section: message.section, direction: 'both', event: message.id,
    from: String(message.from), to: String(message.level), at: String(message.at)
  }) };
}

self.addEventListener('push', event => {
  event.waitUntil((async () => {
    let message;
    try { message = safePushPayload(event.data?.json()); } catch {}
    if (!message) return;
    await self.registration.showNotification(message.title, {
      body: message.body, tag: 'bionda-' + message.id, renotify: false,
      icon: './apple-touch-icon.png', timestamp: message.at || Date.now(), data: { path: message.path }
    });
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const scope = new URL(self.registration.scope);
    const dashboard = new URL('./rwis.html', scope);
    let path = new URL(event.notification.data?.path || './rwis.html', scope);
    const warnings = new URL('./diagnostics.html#officialWarningNotices', scope);
    const previousWarnings = new URL('./index.html#officialWarningNotices', scope);
    if (path.href === previousWarnings.href) path = warnings;
    const branchMap = new URL('./rwis-map', scope);
    const isBranchMap = path.origin === branchMap.origin && path.pathname === branchMap.pathname &&
      /^#[a-z0-9-]{1,48}(?:\/[A-Za-z0-9_-]{1,48}(?:,[A-Za-z0-9_-]{1,48})*)?$/.test(path.hash) && !path.search;
    if (!isBranchMap && path.href !== warnings.href &&
        (path.origin !== dashboard.origin || path.pathname !== dashboard.pathname)) return;
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = open.find(client => client.url === path.href);
    if (existing) await existing.focus();
    else await self.clients.openWindow(path.href);
  })());
});
