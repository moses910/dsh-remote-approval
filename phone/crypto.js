/**
 * T6 phone crypto: pure WebCrypto (`crypto.subtle`) helpers that are
 * byte-compatible with the Node host (`src/seal.js`, `src/decision.js`).
 *
 * No DOM and no imports: this module runs unchanged in the phone browser and in
 * the Node cross-implementation test. Every value on the wire is standard
 * base64 (the host's `Buffer.toString('base64')`); topics use unpadded base64url.
 */

/** HKDF info string: domain-separates the question key (mirrors src/seal.js). */
const QUESTION_KEY_INFO = 'remote-approval-question-v1';
/** Wire format version and kind (mirror src/seal.js). */
const SEAL_VERSION = 1;
const SEAL_KIND = 'question';
/** AES-256-GCM dimensions: 32-byte key, 12-byte IV, 16-byte auth tag. */
const KEY_BITS = 256;
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** GCM auth tag length in bits (the host always uses the full 128-bit tag). */
const TAG_BITS = 128;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * @param {Uint8Array} bytes
 * @returns {string} standard, padded base64 (identical to Node's `'base64'`)
 */
function bytesToBase64(bytes) {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

/**
 * @param {string} value
 * @returns {Uint8Array}
 */
function base64ToBytes(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * Unpadded base64url, exactly like Node's `digest('base64url')`.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function bytesToBase64url(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * @param {Uint8Array} bytes
 * @returns {string} lowercase hex, exactly like Node's `digest('hex')`
 */
function bytesToHex(bytes) {
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}

/**
 * Canonical base64 validation matched to the host: correct alphabet, correct
 * padding length, and round-trips to itself (so non-canonical padding bits are
 * rejected). `atob()` alone is too lenient.
 * @param {unknown} value
 * @returns {value is string}
 */
function isCanonicalBase64(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value.length % 4 !== 0) return false;
  if (!BASE64_RE.test(value)) return false;
  try {
    return bytesToBase64(base64ToBytes(value)) === value;
  } catch {
    return false;
  }
}

/**
 * The ntfy topic shared with the Node host (T5's `topicFor` formula):
 * `'dsh-ra-' + kind + '-' + base64url(sha256('remote-approval-topic|' + kind + '|' + key)).slice(0, 22)`.
 *
 * Deterministic and secret-derived: unguessable without the pairing key, and
 * safe in an ntfy URL (`[A-Za-z0-9_-]`).
 *
 * @param {'q' | 'd' | 'p' | 's'} kind `'q'` for question push, `'d'` for decision
 *   replies, `'p'` for the host's wake ping (read by the ntfy app, not by this page),
 *   `'s'` for this page's push subscription
 * @param {string} key the shared pairing key
 * @returns {Promise<string>}
 */
export async function topicFor(kind, key) {
  if (kind !== 'q' && kind !== 'd' && kind !== 'p' && kind !== 's') {
    throw new TypeError("topicFor(kind, key): kind must be 'q', 'd', 'p' or 's'");
  }
  if (typeof key !== 'string' || key.length === 0) {
    throw new TypeError('topicFor(kind, key): key must be a non-empty string');
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', textEncoder.encode(`remote-approval-topic|${kind}|${key}`)));
  return `dsh-ra-${kind}-${bytesToBase64url(digest).slice(0, 22)}`;
}

/**
 * Derive the per-device AES-256 question key with HKDF-SHA256 (empty salt, fixed
 * info), byte-identical to `src/seal.js`'s `deriveQuestionKey`.
 *
 * @param {string} sharedKey the out-of-band pairing key
 * @returns {Promise<CryptoKey>} non-extractable AES-GCM decryption key
 */
export async function deriveQuestionKey(sharedKey) {
  if (typeof sharedKey !== 'string' || sharedKey.length === 0) {
    throw new TypeError('deriveQuestionKey(sharedKey): sharedKey must be a non-empty string');
  }
  const ikm = await crypto.subtle.importKey('raw', textEncoder.encode(sharedKey), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      // Empty salt is exactly the host's `Buffer.alloc(0)` (both are the
      // RFC 5869 "zero HashLen bytes" case for HKDF-Extract).
      salt: new Uint8Array(0),
      info: textEncoder.encode(QUESTION_KEY_INFO),
    },
    ikm,
    { name: 'AES-GCM', length: KEY_BITS },
    false,
    ['decrypt'],
  );
}

/**
 * Open a wire sealed by the Node host (`src/seal.js`) into the question object.
 *
 * Throws on a wrong key, tampered ciphertext, or a malformed wire, mirroring
 * `src/seal.js`'s `openQuestion`. `v`, `kind` and `sentAt` are authenticated as
 * AAD, so a relay cannot rewrite the visible metadata.
 *
 * @param {string} sharedKey the device's out-of-band pairing key
 * @param {unknown} wire the sealed wire published over the carrier
 * @returns {Promise<{ requestId: string, toolName?: string, reason?: string, expiresAt?: number }>}
 */
export async function openQuestion(sharedKey, wire) {
  if (!wire || typeof wire !== 'object' || Array.isArray(wire)) {
    throw new TypeError('openQuestion(sharedKey, wire): wire must be an object');
  }
  const { v, kind, sentAt, iv, tag, data } = /** @type {Record<string, unknown>} */ (wire);

  if (v !== SEAL_VERSION) {
    throw new TypeError(`openQuestion(): unsupported wire version ${String(v)}`);
  }
  if (kind !== SEAL_KIND) {
    throw new TypeError(`openQuestion(): unexpected wire kind ${String(kind)}`);
  }
  if (typeof sentAt !== 'number' || !Number.isFinite(sentAt)) {
    throw new TypeError('openQuestion(): sentAt must be a finite number');
  }
  if (!isCanonicalBase64(iv) || !isCanonicalBase64(tag) || !isCanonicalBase64(data)) {
    throw new TypeError('openQuestion(): iv, tag and data must be canonical base64 strings');
  }

  const ivBytes = base64ToBytes(iv);
  const tagBytes = base64ToBytes(tag);
  if (ivBytes.length !== IV_BYTES) {
    throw new TypeError(`openQuestion(): iv must decode to ${IV_BYTES} bytes`);
  }
  if (tagBytes.length !== TAG_BYTES) {
    throw new TypeError(`openQuestion(): tag must decode to ${TAG_BYTES} bytes`);
  }

  const dataBytes = base64ToBytes(data);
  // WebCrypto expects ciphertext || authTag as one buffer.
  const sealed = new Uint8Array(dataBytes.length + tagBytes.length);
  sealed.set(dataBytes, 0);
  sealed.set(tagBytes, dataBytes.length);

  const key = await deriveQuestionKey(sharedKey);
  const plaintext = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: ivBytes,
      additionalData: textEncoder.encode(`${v}|${kind}|${sentAt}`),
      tagLength: TAG_BITS,
    },
    key,
    sealed,
  );

  const question = JSON.parse(textDecoder.decode(plaintext));
  if (
    !question ||
    typeof question !== 'object' ||
    Array.isArray(question) ||
    typeof question.requestId !== 'string' ||
    question.requestId.length === 0
  ) {
    throw new TypeError('openQuestion(): decrypted payload is not a question');
  }
  if (question.toolName !== undefined && typeof question.toolName !== 'string') {
    throw new TypeError('openQuestion(): decrypted toolName must be a string when present');
  }
  if (question.reason !== undefined && typeof question.reason !== 'string') {
    throw new TypeError('openQuestion(): decrypted reason must be a string when present');
  }
  if (question.expiresAt !== undefined && (typeof question.expiresAt !== 'number' || !Number.isFinite(question.expiresAt))) {
    throw new TypeError('openQuestion(): decrypted expiresAt must be a finite number when present');
  }
  return question;
}

/**
 * Sign a decision envelope with hex HMAC-SHA256, byte-identical to the host's
 * `src/decision.js` `signEnvelope`: the exact bytes signed are
 * `JSON.stringify({ requestId, decision, nonce, issuedAt })` in that fixed order.
 *
 * The host verifies the result before granting; this is what makes the tap a
 * deliberate, request-bound, single-use approval.
 *
 * @param {string} sharedKey the device's out-of-band pairing key
 * @param {{ requestId: string, decision: 'approve' | 'deny', nonce?: string, issuedAt?: number }} envelope
 * @returns {Promise<{ requestId: string, decision: 'approve' | 'deny', nonce: string, issuedAt: number, signature: string }>}
 */
export async function signEnvelope(sharedKey, envelope) {
  if (typeof sharedKey !== 'string' || sharedKey.length === 0) {
    throw new TypeError('signEnvelope(sharedKey, envelope): sharedKey must be a non-empty string');
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new TypeError('signEnvelope(sharedKey, envelope): envelope must be an object');
  }
  const {
    requestId,
    decision,
    nonce = crypto.randomUUID(),
    issuedAt = Date.now(),
  } = /** @type {Record<string, unknown>} */ (envelope);

  if (typeof requestId !== 'string' || requestId.length === 0) {
    throw new TypeError('signEnvelope(): requestId must be a non-empty string');
  }
  if (decision !== 'approve' && decision !== 'deny') {
    throw new TypeError("signEnvelope(): decision must be 'approve' or 'deny'");
  }
  if (typeof nonce !== 'string' || nonce.length === 0) {
    throw new TypeError('signEnvelope(): nonce must be a non-empty string');
  }
  if (typeof issuedAt !== 'number' || !Number.isFinite(issuedAt)) {
    throw new TypeError('signEnvelope(): issuedAt must be a finite number');
  }

  const canonical = JSON.stringify({ requestId, decision, nonce, issuedAt });
  const hmacKey = await crypto.subtle.importKey(
    'raw',
    textEncoder.encode(sharedKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, textEncoder.encode(canonical)));

  return { requestId, decision, nonce, issuedAt, signature: bytesToHex(signature) };
}
