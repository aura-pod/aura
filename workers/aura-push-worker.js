// Cloudflare Worker لـ Web Push مع تشفير RFC 8291 / VAPID (ES256)

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type'
};

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS_HEADERS }
  });
}

function base64UrlToBytes(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const b64 = (str + pad).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function bytesToBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function concatBytes(...arrays) {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

async function hmacSha256(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, dataBytes);
  return new Uint8Array(sig);
}

async function hkdf(saltBytes, ikmBytes, infoBytes, length) {
  const prk = await hmacSha256(saltBytes.length ? saltBytes : new Uint8Array(32), ikmBytes);
  const t1 = await hmacSha256(prk, concatBytes(infoBytes, new Uint8Array([1])));
  return t1.slice(0, length);
}

// تشفير رسالة Web Push وفق معيار aes128gcm
async function encryptPushPayload(payloadText, p256dhB64, authB64) {
  const encoder = new TextEncoder();
  const plaintext = encoder.encode(payloadText);

  const clientPubBytes = base64UrlToBytes(p256dhB64);
  const authSecret = base64UrlToBytes(authB64);

  const serverKeys = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );

  const serverPubRaw = new Uint8Array(
    await crypto.subtle.exportKey('raw', serverKeys.publicKey)
  );

  const clientPubKey = await crypto.subtle.importKey(
    'raw',
    clientPubBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'ECDH', public: clientPubKey },
      serverKeys.privateKey,
      256
    )
  );

  const salt = crypto.getRandomValues(new Uint8Array(16));

  const authInfo = concatBytes(
    encoder.encode('WebPush: info\0'),
    clientPubBytes,
    serverPubRaw
  );
  const ikm = await hkdf(authSecret, sharedSecret, authInfo, 32);

  const cek = await hkdf(salt, ikm, encoder.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode('Content-Encoding: nonce\0'), 12);

  // إضافة بايت فاصل 0x02 في نهاية النص لـ aes128gcm
  const paddedPlaintext = concatBytes(plaintext, new Uint8Array([2]));

  const aesKey = await crypto.subtle.importKey(
    'raw',
    cek,
    { name: 'AES-GCM' },
    false,
    ['encrypt']
  );

  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce },
      aesKey,
      paddedPlaintext
    )
  );

  // بناء ترويسة aes128gcm: salt(16) + rs(4) + idlen(1) + serverPubRaw(65) + ciphertext
  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096, false);
  const idlen = new Uint8Array([serverPubRaw.length]);

  return concatBytes(salt, rs, idlen, serverPubRaw, ciphertext);
}

// إنشاء ترويسة VAPID JWT (ES256)
async function buildVapidHeaders(endpointUrl, vapidPublicKey, vapidPrivateKey, subject) {
  const origin = new URL(endpointUrl).origin;
  const exp = Math.floor(Date.now() / 1000) + 12 * 3600;

  const headerB64 = bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payloadB64 = bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ aud: origin, exp, sub: subject })));
  const signingInput = `${headerB64}.${payloadB64}`;

  const pubBytes = base64UrlToBytes(vapidPublicKey);
  const x = bytesToBase64Url(pubBytes.slice(1, 33));
  const y = bytesToBase64Url(pubBytes.slice(33, 65));
  const d = bytesToBase64Url(base64UrlToBytes(vapidPrivateKey));

  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    { kty: 'EC', crv: 'P-256', x, y, d, ext: true },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );

  const sigBuffer = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    cryptoKey,
    new TextEncoder().encode(signingInput)
  );

  const jwt = `${signingInput}.${bytesToBase64Url(new Uint8Array(sigBuffer))}`;
  return {
    Authorization: `vapid t=${jwt}, k=${vapidPublicKey}`,
    'Content-Encoding': 'aes128gcm',
    TTL: '86400'
  };
}

async function sendSinglePush(subRecord, payloadObj, env) {
  const sub = subRecord.subscription;
  const encryptedBody = await encryptPushPayload(
    JSON.stringify(payloadObj),
    sub.keys.p256dh,
    sub.keys.auth
  );

  const headers = await buildVapidHeaders(
    sub.endpoint,
    env.VAPID_PUBLIC_KEY,
    env.VAPID_PRIVATE_KEY,
    env.VAPID_SUBJECT || 'mailto:admin@aura-pod.com'
  );

  const res = await fetch(sub.endpoint, {
    method: 'POST',
    headers,
    body: encryptedBody
  });

  // إذا انتهت صلاحية الاشتراك أو تم حذفه من الجهاز (404 أو 410) نحذفه من KV
  if (res.status === 404 || res.status === 410) {
    await env.PUSH_KV.delete(subRecord.key);
    return { ok: false, expired: true };
  }

  return { ok: res.ok, status: res.status };
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (request.method !== 'POST') {
      return jsonResponse({ error: 'Method not allowed' }, 405);
    }

    const url = new URL(request.url);
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: 'Invalid JSON body' }, 400);
    }

    // 1) حفظ أو تحديث اشتراك الزبون واهتماماته
    if (url.pathname.endsWith('/subscribe')) {
      const { subscription, interests, enabled } = body;
      if (!subscription || !subscription.endpoint || !subscription.keys?.p256dh || !subscription.keys?.auth) {
        return jsonResponse({ error: 'Invalid push subscription' }, 400);
      }

      const hashBuf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(subscription.endpoint));
      const hashHex = Array.from(new Uint8Array(hashBuf)).map(b => b.toString(16).padStart(2, '0')).join('');
      const kvKey = `sub:${hashHex}`;

      if (enabled === false) {
        await env.PUSH_KV.delete(kvKey);
        return jsonResponse({ ok: true, action: 'unsubscribed' });
      }

      await env.PUSH_KV.put(kvKey, JSON.stringify({
        key: kvKey,
        subscription,
        interests: Array.isArray(interests) ? interests : [],
        updatedAt: new Date().toISOString()
      }));

      return jsonResponse({ ok: true, action: 'saved' });
    }

    // 2) إرسال إشعار أو عدة إشعارات (محمي بكلمة السر)
    if (url.pathname.endsWith('/send')) {
      if (!body.secret || body.secret !== env.ADMIN_SECRET) {
        return jsonResponse({ error: 'Unauthorized: كلمة السر غير صحيحة' }, 401);
      }

      const notifications = Array.isArray(body.notifications) ? body.notifications : [body];
      const list = await env.PUSH_KV.list({ prefix: 'sub:' });

      const subscribers = [];
      for (const item of list.keys) {
        const raw = await env.PUSH_KV.get(item.name);
        if (raw) {
          try {
            subscribers.push(JSON.parse(raw));
          } catch {}
        }
      }

      let totalSent = 0;
      let totalFailed = 0;
      let totalCleaned = 0;

      for (const notif of notifications) {
        const targetInterest = notif.interest || 'ALL';
        const payloadObj = {
          title: notif.title || 'أورا للطباعة حسب الطلب',
          body: notif.body || 'تصميم جديد بانتظارك!',
          url: notif.url || '/index.html',
          tag: notif.tag || `aura-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
        };

        const matchedSubs = subscribers.filter(s => {
          if (targetInterest === 'ALL') return true;
          return Array.isArray(s.interests) && s.interests.includes(targetInterest);
        });

        for (const subRec of matchedSubs) {
          try {
            const res = await sendSinglePush(subRec, payloadObj, env);
            if (res.ok) totalSent++;
            else if (res.expired) totalCleaned++;
            else totalFailed++;
          } catch {
            totalFailed++;
          }
        }
      }

      return jsonResponse({
        ok: true,
        sent: totalSent,
        failed: totalFailed,
        cleanedExpired: totalCleaned
      });
    }

    return jsonResponse({ error: 'Not found' }, 404);
  }
};
