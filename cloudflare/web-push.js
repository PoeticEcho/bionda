const pushEncoder = new TextEncoder();

function pushBytes(...parts) {
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
}

function pushDecode(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new TypeError('base64url');
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
}

function pushEncode(value) {
  return btoa(String.fromCharCode(...new Uint8Array(value))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function pushEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 2048) return null;
  try {
    const url = new URL(endpoint);
    const host = url.hostname;
    const official = host === 'fcm.googleapis.com' || host === 'updates.push.services.mozilla.com'
      || host === 'web.push.apple.com' || /^(?:[a-z0-9-]+\.)+notify\.windows\.com$/.test(host);
    return official && url.protocol === 'https:' && !url.port && !url.username && !url.password
      && !url.hash && url.pathname.length > 1 ? url : null;
  } catch {
    return null;
  }
}

export async function validatePushSubscription(value) {
  const endpoint = pushEndpoint(value?.endpoint);
  if (!endpoint) return null;
  try {
    const receiver = pushDecode(value.keys.p256dh);
    const auth = pushDecode(value.keys.auth);
    if (receiver.length !== 65 || receiver[0] !== 4 || auth.length !== 16) return null;
    await crypto.subtle.importKey('raw', receiver, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    return { endpoint: endpoint.href, keys: { p256dh: pushEncode(receiver), auth: pushEncode(auth) } };
  } catch {
    return null;
  }
}

async function pushHKDF(ikm, salt, info, bytes) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8));
}

// RFC 8291 single-record aes128gcm with RFC 8188 framing.
export async function encryptWebPush(subscription, payload) {
  const receiver = pushDecode(subscription.keys.p256dh);
  const auth = pushDecode(subscription.keys.auth);
  const data = pushEncoder.encode(JSON.stringify(payload));
  if (data.length > 3993) throw new RangeError('push payload');
  const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const sender = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const publicKey = await crypto.subtle.importKey('raw', receiver, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const secret = await crypto.subtle.deriveBits({ name: 'ECDH', public: publicKey }, pair.privateKey, 256);
  const ikm = await pushHKDF(secret, auth, pushBytes(pushEncoder.encode('WebPush: info\0'), receiver, sender), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const aes = await pushHKDF(ikm, salt, pushEncoder.encode('Content-Encoding: aes128gcm\0'), 16);
  const iv = await pushHKDF(ikm, salt, pushEncoder.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', aes, 'AES-GCM', false, ['encrypt']);
  const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, pushBytes(data, Uint8Array.of(2))));
  return pushBytes(salt, Uint8Array.of(0, 0, 16, 0, sender.length), sender, encrypted);
}

export async function loadVapid(env) {
  if (!env.WEB_PUSH_VAPID_PUBLIC || !env.WEB_PUSH_VAPID_PRIVATE_JWK ||
      !/^(mailto:[^\s@]+@[^\s@]+|https:\/\/[^\s]+)$/.test(env.WEB_PUSH_VAPID_SUBJECT || '')) return null;
  try {
    const jwk = JSON.parse(env.WEB_PUSH_VAPID_PRIVATE_JWK);
    const publicKey = pushEncode(pushBytes(Uint8Array.of(4), pushDecode(jwk.x), pushDecode(jwk.y)));
    if (publicKey !== env.WEB_PUSH_VAPID_PUBLIC || pushDecode(publicKey).length !== 65) return null;
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
    return { key, publicKey, subject: env.WEB_PUSH_VAPID_SUBJECT };
  } catch {
    return null;
  }
}

async function pushAuthorization(vapid, audience, now) {
  const header = pushEncode(pushEncoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claim = pushEncode(pushEncoder.encode(JSON.stringify({
    aud: audience, exp: Math.floor(now / 1000) + 3600, sub: vapid.subject
  })));
  const unsigned = `${header}.${claim}`;
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, vapid.key, pushEncoder.encode(unsigned));
  return `vapid t=${unsigned}.${pushEncode(signature)}, k=${vapid.publicKey}`;
}

export async function sendWebPush(vapid, subscription, payload, now, expiresAt, topic, canTransmit = () => true) {
  const endpoint = pushEndpoint(subscription.endpoint);
  if (!endpoint) return { state: 'permanent_failure', code: 'invalid_endpoint' };
  const [body, authorization] = await Promise.all([
    encryptWebPush(subscription, payload), pushAuthorization(vapid, endpoint.origin, now)
  ]);
  const ttl = Math.floor((expiresAt - Date.now()) / 1000);
  if (ttl < 1) return { state: 'expired', code: 'ttl' };
  if (!canTransmit()) return { state: 'cancelled', code: 'state_changed' };
  let status;
  let retryAfter;
  try {
    const response = await fetch(endpoint.href, {
      method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(5000), body,
      headers: { Authorization: authorization, 'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream', TTL: String(ttl), Topic: topic,
        Urgency: payload.level === 3 ? 'high' : 'normal' }
    });
    status = response.status;
    retryAfter = response.headers.get('Retry-After');
    await response.body?.cancel().catch(() => {});
  } catch {
    return { state: 'result_unknown', code: 'transport_unknown' };
  }
  if (status >= 200 && status < 300) return { state: 'accepted' };
  if (status === 404 || status === 410) return { state: 'permanent_failure', code: 'endpoint_gone' };
  if (status === 401 || status === 403) return { state: 'permanent_failure', code: 'push_auth' };
  if (status === 429 || status >= 500) {
    const retryAt = retryAfter && /^\d+$/.test(retryAfter) ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter || '');
    return { state: 'retry_wait', code: `http_${status}`, retryAt: Number.isFinite(retryAt) ? retryAt : null };
  }
  return { state: 'permanent_failure', code: `http_${status}` };
}
