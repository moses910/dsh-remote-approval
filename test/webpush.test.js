/**
 * Web Push: VAPID and RFC 8291 payload encryption.
 *
 * The encryption test uses RFC 8291's own published vector — keys, salt, plaintext and
 * the exact 145-byte body from Section 5 and Appendix A. That is the only check that
 * means anything here: a module that encrypts and decrypts with itself proves nothing
 * about whether Chrome or Safari can read it. If these bytes match, the wire format is
 * right.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';

import {
  AUTH_SECRET_BYTES,
  PUBLIC_KEY_BYTES,
  applicationServerKey,
  encryptPayload,
  generateVapidKeys,
  sendPush,
  vapidAuthorization,
} from '../src/webpush.js';

// RFC 8291 §5 / Appendix A, whitespace from the printed form removed.
const RFC_UA_PUBLIC = 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4';
const RFC_AS_PRIVATE = 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw';
const RFC_AS_PUBLIC = 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8';
const RFC_SALT = 'DGv6ra1nlYgDCS1FRnbzlw';
const RFC_AUTH_SECRET = 'BTBZMqHH6r4Tts7J_aSIgg';
const RFC_PLAINTEXT = 'When I grow up, I want to be a watermelon';
const RFC_BODY =
  'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-'
  + 'fN';

const b64 = (/** @type {string} */ value) => Buffer.from(value, 'base64url');

test('encryptPayload reproduces the RFC 8291 test vector byte for byte', () => {
  const body = encryptPayload({
    uaPublic: b64(RFC_UA_PUBLIC),
    authSecret: b64(RFC_AUTH_SECRET),
    asPrivate: b64(RFC_AS_PRIVATE),
    salt: b64(RFC_SALT),
    plaintext: RFC_PLAINTEXT,
  });

  assert.equal(
    body.toString('base64url'),
    RFC_BODY,
    'the encrypted body must match RFC 8291 §5 exactly — anything else will not open in a browser',
  );
  // The RFC's own header field says Content-Length: 145, but its printed body decodes
  // to 144 bytes (86-octet header + 42-octet ciphertext + 16-octet tag). The body is
  // authoritative here; the mismatch is in the RFC's prose.
  assert.equal(body.length, 144, 'the vector body is 144 bytes');
  // Header is salt(16) + rs(4) + idlen(1) + keyid(65); the sender's public key is in it.
  assert.equal(body.subarray(16 + 4 + 1, 16 + 4 + 1 + PUBLIC_KEY_BYTES).toString('base64url'), RFC_AS_PUBLIC);
});

test('encryptPayload rejects a non-P-256 public key and an oversized message', () => {
  assert.throws(
    () => encryptPayload({ uaPublic: Buffer.alloc(64), authSecret: Buffer.alloc(16), plaintext: 'x' }),
    /uncompressed P-256 point/,
  );
  assert.throws(
    () => encryptPayload({ uaPublic: b64(RFC_UA_PUBLIC), authSecret: Buffer.alloc(15), plaintext: 'x' }),
    /authSecret must be 16 bytes/,
  );
  assert.throws(
    () => encryptPayload({ uaPublic: b64(RFC_UA_PUBLIC), authSecret: Buffer.alloc(AUTH_SECRET_BYTES), plaintext: 'x'.repeat(4096) }),
    /exceeds a single push record/,
  );
});

test('generateVapidKeys produces a usable P-256 pair', () => {
  const first = generateVapidKeys();
  const second = generateVapidKeys();

  assert.equal(applicationServerKey(first.publicKey).length, PUBLIC_KEY_BYTES);
  assert.equal(b64(first.privateKey).length, 32);
  assert.notEqual(first.publicKey, second.publicKey, 'every host gets its own key pair');
});

test('vapidAuthorization mints an ES256 JWT the push service can verify', () => {
  const vapid = generateVapidKeys();
  const endpoint = 'https://push.example.net/push/JzLQ3raZJfFBR0aqvOMsLrt54w4rJUsV';
  const now = 1_700_000_000_000;

  const header = vapidAuthorization({ endpoint, vapid, subject: 'mailto:owner@example.test', now });
  const match = header.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.ok(match, 'the header must be in RFC 8292 "vapid t=…, k=…" form');

  const [, jwt, key] = match;
  assert.equal(key, vapid.publicKey, 'the key parameter carries the raw public key');

  const [encodedHeader, encodedPayload, encodedSignature] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(encodedHeader, 'base64url').toString('utf8')), { typ: 'JWT', alg: 'ES256' });

  const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
  assert.equal(payload.aud, 'https://push.example.net', 'aud must be the push service origin, not the full endpoint');
  assert.equal(payload.sub, 'mailto:owner@example.test');
  assert.equal(payload.exp, Math.floor(now / 1000) + 12 * 60 * 60);

  // Verify with the public half only: that is what a push service does.
  const publicKeyBytes = applicationServerKey(vapid.publicKey);
  const publicKey = createPublicKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: publicKeyBytes.subarray(1, 33).toString('base64url'),
      y: publicKeyBytes.subarray(33, 65).toString('base64url'),
    },
    format: 'jwk',
  });
  const valid = verify(
    'sha256',
    Buffer.from(`${encodedHeader}.${encodedPayload}`, 'utf8'),
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(encodedSignature, 'base64url'),
  );
  assert.equal(valid, true, 'the JWT signature must verify against the advertised key');
});

test('vapidAuthorization rejects a non-https endpoint and a bad subject', () => {
  const vapid = generateVapidKeys();
  assert.throws(() => vapidAuthorization({ endpoint: 'http://push.example.net/x', vapid }), /endpoint must be an https URL/);
  assert.throws(
    () => vapidAuthorization({ endpoint: 'https://push.example.net/x', vapid, subject: 'owner@example.test' }),
    /subject must be a mailto: or https: URI/,
  );
});

test('sendPush reports what the push service said, and never throws on network failure', async () => {
  const vapid = generateVapidKeys();
  const subscription = {
    endpoint: 'https://push.example.net/push/abc',
    keys: { p256dh: RFC_UA_PUBLIC, auth: RFC_AUTH_SECRET },
  };
  const originalFetch = globalThis.fetch;
  /** @type {{ url: string, init: RequestInit }[]} */
  const calls = [];

  try {
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init });
      return new Response('', { status: 201 });
    };
    const accepted = await sendPush({ subscription, payload: 'approval requested', vapid });
    assert.deepEqual(accepted, { ok: true, status: 201, gone: false });
    assert.equal(calls[0].url, subscription.endpoint);
    const headers = /** @type {Record<string, string>} */ (calls[0].init.headers);
    assert.equal(headers['Content-Encoding'], 'aes128gcm');
    assert.equal(headers.Urgency, 'high');
    assert.equal(headers.TTL, '120');
    assert.match(String(headers.Authorization), /^vapid t=/);
    // The body is a push record, not the plaintext.
    const body = /** @type {Buffer} */ (calls[0].init.body);
    assert.ok(Buffer.isBuffer(body));
    assert.ok(!body.toString('utf8').includes('approval requested'), 'the payload must be encrypted');

    globalThis.fetch = async () => new Response('gone', { status: 410 });
    assert.deepEqual(await sendPush({ subscription, payload: 'x', vapid }), { ok: false, status: 410, gone: true });

    globalThis.fetch = async () => {
      throw new Error('offline');
    };
    const failed = await sendPush({ subscription, payload: 'x', vapid });
    assert.equal(failed.ok, false);
    assert.equal(failed.status, null);
    assert.match(String(failed.error), /offline/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('sendPush rejects a subscription without usable keys', async () => {
  const vapid = generateVapidKeys();
  await assert.rejects(
    () => sendPush({ subscription: { endpoint: 'https://push.example.net/x', keys: { p256dh: 'not base64!', auth: 'x' } }, payload: 'x', vapid }),
    /canonical base64url|base64url/,
  );
});
