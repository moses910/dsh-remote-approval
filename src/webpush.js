/**
 * Web Push: VAPID (RFC 8292) + `aes128gcm` payload encryption (RFC 8291).
 *
 * Why this exists: the PWA cannot raise a notification from a service worker it never
 * registered a push handler for, and a locked phone cannot run the page at all. The ntfy
 * ping wakes the owner through a second app; this is what lets the approver itself put a
 * notification on the lock screen.
 *
 * No dependency and no network in this module: `node:crypto` implements P-256 ECDH,
 * HKDF-SHA256, AES-128-GCM and ES256, which is everything both RFCs need. The
 * encryption is verified byte-for-byte against RFC 8291's published test vector in
 * `test/webpush.test.js`, which is the only honest way to know the wire format is right
 * -?a self-consistent encrypt/decrypt pair would pass while being incompatible with
 * every real browser.
 *
 * Base64url without padding everywhere, matching the Subscription API's `keys`.
 */

import { createCipheriv, createECDH, createHmac, createPrivateKey, randomBytes, sign } from 'node:crypto';

/** The HKDF info prefix for the subscription's key material (RFC 8291 -3.3). */
const KEY_INFO_PREFIX = Buffer.from('WebPush: info\0', 'utf8');
/** Content coding info strings (RFC 8188 -2.2 / RFC 8291 -3.4). */
const CEK_INFO = Buffer.from('Content-Encoding: aes128gcm\0', 'utf8');
const NONCE_INFO = Buffer.from('Content-Encoding: nonce\0', 'utf8');
/** The single-record delimiter that marks the end of the plaintext (RFC 8188 -2). */
const RECORD_DELIMITER = 0x02;
/** Push services are only required to accept 4096 octets; the header claims that. */
const RECORD_SIZE = 4096;
/** A P-256 uncompressed point: 0x04 || X (32) || Y (32). */
export const PUBLIC_KEY_BYTES = 65;
/** The authentication secret length mandated by RFC 8291 -3.2. */
export const AUTH_SECRET_BYTES = 16;

/** @param {Buffer} value */
const base64url = (value) => value.toString('base64url');

/**
 * @param {string} value
 * @param {string} label
 * @returns {Buffer}
 */
function decodeBase64url(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} must be a non-empty base64url string`);
  }
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new TypeError(`${label} must be unpadded base64url`);
  }
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.toString('base64url') !== value) {
    throw new TypeError(`${label} is not canonical base64url`);
  }
  return decoded;
}

/** @param {Buffer} key @param {Buffer} data */
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

/**
 * HKDF-Expand for a single block. Every length this module needs is <= 32 bytes, so one
 * HMAC iteration is complete and the counter is always 0x01.
 *
 * @param {Buffer} prk
 * @param {Buffer} info
 * @param {number} length
 * @returns {Buffer}
 */
function hkdfExpand(prk, info, length) {
  if (length > 32) throw new RangeError('hkdfExpand: single-block expansion supports at most 32 bytes');
  return hmac(prk, Buffer.concat([info, Buffer.from([0x01])])).subarray(0, length);
}

/**
 * Derive the content-encryption key and nonce for one subscription (RFC 8291 -3.4).
 *
 * @param {{ uaPublic: Buffer, authSecret: Buffer, asPrivate: Buffer, salt: Buffer }} input
 * @returns {{ cek: Buffer, nonce: Buffer, asPublic: Buffer }}
 */
function deriveContentKeys({ uaPublic, authSecret, asPrivate, salt }) {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(asPrivate);
  const asPublic = ecdh.getPublicKey();
  if (asPublic.length !== PUBLIC_KEY_BYTES) {
    throw new Error('derived application-server public key is not an uncompressed P-256 point');
  }

  const ecdhSecret = ecdh.computeSecret(uaPublic);
  // HKDF-Extract(salt = auth_secret, IKM = ecdh_secret), then Expand with the key info.
  const prkKey = hmac(authSecret, ecdhSecret);
  const ikm = hkdfExpand(prkKey, Buffer.concat([KEY_INFO_PREFIX, uaPublic, asPublic]), 32);
  // RFC 8188's derivation, over the now-combined input keying material.
  const prk = hmac(salt, ikm);
  return {
    cek: hkdfExpand(prk, CEK_INFO, 16),
    nonce: hkdfExpand(prk, NONCE_INFO, 12),
    asPublic,
  };
}

/**
 * Encrypt one push message body: header || ciphertext || tag.
 *
 * `asPrivate` and `salt` are injectable so the RFC test vector can be reproduced
 * exactly; production calls omit them and get a fresh ephemeral key and salt every time.
 *
 * @param {{
 *   uaPublic: Buffer,
 *   authSecret: Buffer,
 *   plaintext: Buffer | string,
 *   asPrivate?: Buffer,
 *   salt?: Buffer,
 * }} input
 * @returns {Buffer}
 */
export function encryptPayload({ uaPublic, authSecret, plaintext, asPrivate, salt }) {
  if (!Buffer.isBuffer(uaPublic) || uaPublic.length !== PUBLIC_KEY_BYTES || uaPublic[0] !== 0x04) {
    throw new TypeError(`encryptPayload: uaPublic must be a ${PUBLIC_KEY_BYTES}-byte uncompressed P-256 point`);
  }
  if (!Buffer.isBuffer(authSecret) || authSecret.length !== AUTH_SECRET_BYTES) {
    throw new TypeError(`encryptPayload: authSecret must be ${AUTH_SECRET_BYTES} bytes`);
  }

  let asPrivateKey = asPrivate;
  if (!asPrivateKey) {
    const generator = createECDH('prime256v1');
    generator.generateKeys();
    asPrivateKey = generator.getPrivateKey();
  }
  const messageSalt = salt ?? randomBytes(16);
  const { cek, nonce, asPublic } = deriveContentKeys({
    uaPublic,
    authSecret,
    asPrivate: asPrivateKey,
    salt: messageSalt,
  });

  // Header: salt (16) || rs (4, big-endian) || idlen (1) || keyid (asPublic, 65).
  const header = Buffer.alloc(16 + 4 + 1 + asPublic.length);
  messageSalt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);

  const body = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext;
  if (!Buffer.isBuffer(body)) throw new TypeError('encryptPayload: plaintext must be a string or Buffer');
  if (body.length + 1 + 16 > RECORD_SIZE) {
    throw new RangeError(`encryptPayload: ${body.length} bytes of plaintext exceeds a single push record`);
  }

  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  // No additional data. The header is not authenticated as AAD - RFC 8291's own test
  // vector only reproduces with an empty AAD. Tampering is still caught, because the
  // salt and the ephemeral public key are inputs to the HKDF derivation: rewrite either
  // and the receiver derives a different key and the tag check fails.
  const ciphertext = Buffer.concat([cipher.update(Buffer.concat([body, Buffer.from([RECORD_DELIMITER])])), cipher.final()]);
  return Buffer.concat([header, ciphertext, cipher.getAuthTag()]);
}

/**
 * A fresh VAPID key pair for this host.
 *
 * `publicKey` is the 65-byte uncompressed point the browser needs as
 * `applicationServerKey`; `privateKey` is the 32-byte scalar used to sign JWTs.
 *
 * @returns {{ publicKey: string, privateKey: string }}
 */
export function generateVapidKeys() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: base64url(ecdh.getPublicKey()),
    privateKey: base64url(ecdh.getPrivateKey()),
  };
}

/**
 * Turn the raw VAPID private key into a Node KeyObject for ES256 signing.
 *
 * @param {string} privateKey base64url 32-byte scalar
 * @returns {import('node:crypto').KeyObject}
 */
function vapidSigningKey(privateKey) {
  const scalar = decodeBase64url(privateKey, 'vapid.privateKey');
  if (scalar.length !== 32) throw new TypeError('vapid.privateKey must decode to 32 bytes');

  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(scalar);
  const publicKey = ecdh.getPublicKey();
  return createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: base64url(scalar),
      x: base64url(publicKey.subarray(1, 33)),
      y: base64url(publicKey.subarray(33, 65)),
    },
    format: 'jwk',
  });
}

/**
 * Build the `Authorization` header for a push POST (RFC 8292 -3).
 *
 * The audience is the push service's origin, not the full endpoint: a push service
 * rejects a token minted for anything else.
 *
 * @param {{
 *   endpoint: string,
 *   vapid: { publicKey: string, privateKey: string },
 *   subject?: string,
 *   expiresInSeconds?: number,
 *   now?: number,
 * }} input
 * @returns {string}
 */
export function vapidAuthorization({ endpoint, vapid, subject = 'mailto:dsh-remote-approval@localhost', expiresInSeconds = 12 * 60 * 60, now = Date.now() }) {
  if (typeof endpoint !== 'string' || !/^https:\/\//.test(endpoint)) {
    throw new TypeError('vapidAuthorization: endpoint must be an https URL');
  }
  if (!vapid || typeof vapid.publicKey !== 'string' || typeof vapid.privateKey !== 'string') {
    throw new TypeError('vapidAuthorization: vapid must be { publicKey, privateKey }');
  }
  if (!subject.startsWith('mailto:') && !/^https:\/\//.test(subject)) {
    throw new TypeError('vapidAuthorization: subject must be a mailto: or https: URI');
  }

  const header = base64url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' }), 'utf8'));
  const payload = base64url(
    Buffer.from(
      JSON.stringify({
        aud: new URL(endpoint).origin,
        exp: Math.floor(now / 1000) + expiresInSeconds,
        sub: subject,
      }),
      'utf8',
    ),
  );
  const signingInput = `${header}.${payload}`;
  // JWS ES256 wants raw r||s, not DER; ieee-p1363 is exactly that.
  const signature = sign('sha256', Buffer.from(signingInput, 'utf8'), {
    key: vapidSigningKey(vapid.privateKey),
    dsaEncoding: 'ieee-p1363',
  });
  return `vapid t=${signingInput}.${base64url(signature)}, k=${vapid.publicKey}`;
}

/**
 * Send one push message.
 *
 * A push service answers 201 when it accepted the message; 404/410 mean the
 * subscription is gone and the caller should drop it. Network failures resolve to a
 * result object rather than throwing, so a push can never take an approval path down
 * with it.
 *
 * @param {{
 *   subscription: { endpoint: string, keys: { p256dh: string, auth: string } },
 *   payload: string | Buffer,
 *   vapid: { publicKey: string, privateKey: string },
 *   subject?: string,
 *   ttlSeconds?: number,
 *   urgency?: 'very-low' | 'low' | 'normal' | 'high',
 *   now?: number,
 * }} input
 * @returns {Promise<{ ok: boolean, status: number | null, gone: boolean, error?: string }>}
 */
export async function sendPush({ subscription, payload, vapid, subject, ttlSeconds = 120, urgency = 'high', now }) {
  if (!subscription || typeof subscription.endpoint !== 'string' || !subscription.keys) {
    throw new TypeError('sendPush: subscription must be { endpoint, keys: { p256dh, auth } }');
  }
  const uaPublic = decodeBase64url(subscription.keys.p256dh, 'subscription.keys.p256dh');
  const authSecret = decodeBase64url(subscription.keys.auth, 'subscription.keys.auth');

  const body = encryptPayload({ uaPublic, authSecret, plaintext: payload });
  const authorization = vapidAuthorization({ endpoint: subscription.endpoint, vapid, subject, now });

  try {
    const response = await fetch(subscription.endpoint, {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: String(ttlSeconds),
        Urgency: urgency,
      },
      body,
    });
    const gone = response.status === 404 || response.status === 410;
    if (!response.ok && !gone) {
      const detail = await response.text().catch(() => '');
      return { ok: false, status: response.status, gone, error: detail.slice(0, 200) };
    }
    return { ok: response.ok, status: response.status, gone };
  } catch (error) {
    return { ok: false, status: null, gone: false, error: error?.message ?? String(error) };
  }
}

/**
 * The public key a browser needs, as a Uint8Array for `applicationServerKey`.
 * Exported for the page-side tests and for anything that has to hand the key to a client.
 *
 * @param {string} publicKey base64url 65-byte point
 * @returns {Buffer}
 */
export function applicationServerKey(publicKey) {
  const decoded = decodeBase64url(publicKey, 'vapid.publicKey');
  if (decoded.length !== PUBLIC_KEY_BYTES || decoded[0] !== 0x04) {
    throw new TypeError('applicationServerKey: not an uncompressed P-256 public key');
  }
  return decoded;
}

