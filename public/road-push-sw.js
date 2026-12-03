/* This worker only handles notifications. Weather HTTP requests retain their existing caching policy. */
const pushLabels = ['안전', '관심', '주의', '위험'];

function safePushPayload(message) {
  if (message?.v !== 1 || !/^[a-zA-Z0-9_-]{1,90}$/.test(message.id || '') ||
      typeof message.title !== 'string' || message.title.length > 65 ||
      typeof message.body !== 'string' || message.body.length > 160) return null;
  if (message.kind === 'test') return { ...message, path: './rwis.html' };
  if (!['raised', 'cleared'].includes(message.kind) || !/^(160|170|180|190|200|210|220|230)$/.test(message.section) ||
      !Number.isInteger(message.from) || !Number.isInteger(message.level) || !pushLabels[message.from] || !pushLabels[message.level] ||
      !Number.isSafeInteger(message.at) || !Number.isSafeInteger(message.expiresAt) || message.at > Date.now() ||
      message.expiresAt <= Date.now()) return null;
  if (message.kind === 'raised' && (message.level < 2 || message.level <= message.from)) return null;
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
    const path = new URL(event.notification.data?.path || './rwis.html', scope);
    if (path.origin !== dashboard.origin || path.pathname !== dashboard.pathname) return;
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const existing = open.find(client => client.url === path.href);
    if (existing) await existing.focus();
    else await self.clients.openWindow(path.href);
  })());
});
