/**
 * T4 sealed questions: the question body is end-to-end encrypted for one paired
 * phone using a key derived from that device's pairing key, so the carrier only
 * ever sees an opaque blob plus operation-independent metadata (`sentAt`).
 *
 * Primitive: AES-256-GCM with a per-device key derived via HKDF-SHA256. The
 * visible metadata is bound as AAD, so a relay cannot rewrite it. Node's built-in
 * `node:crypto` only; no external dependency.
 */

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

/** The wire format version. */
export const SEAL_VERSION = 1;
/** The wire `kind` for a sealed question. */
export const SEAL_KIND = 'question';
/** HKDF info string: domain-separates this key from any other use of the pairing key. */
export const QUESTION_KEY_INFO = 'remote-approval-question-v1';

/** AES-256-GCM: 32-byte key, 12-byte IV, 16-byte auth tag. */
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * The only question representation the carrier may see: format tags, a
 * timestamp, and base64 ciphertext material. The tags and `sentAt` are
 * authenticated as AAD.
 *
 * @typedef {object} SealedQuestion
 * @property {number} v Wire format version (1).
 * @property {string} kind Always `'question'`.
 * @property {number} sentAt Operation-independent timestamp (AAD-authenticated).
 * @property {string} iv Base64 12-byte AES-GCM IV.
 * @property {string} tag Base64 16-byte GCM auth tag.
 * @property {string} data Base64 ciphertext of the question JSON.
 */

/** Standard base64 (no URL-safe alphabet, canonical padding). */
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isCanonicalBase64(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (value.length % 4 !== 0) return false;
  if (!BASE64_RE.test(value)) return false;
  // Node's decoder is lenient; demand the canonical encoding of its own output.
  return Buffer.from(value, 'base64').toString('base64') === value;
}

/**
 * Derive the per-device 32-byte question key from the shared pairing key.
 * HKDF-SHA256 with an empty salt and the fixed question info string.
 *
 * @param {string} sharedKey the out-of-band pairing key provisioned to the device
 * @returns {Buffer} 32-byte AES-256 key
 */
export function deriveQuestionKey(sharedKey) {
  if (typeof sharedKey !== 'string' || sharedKey.length === 0) {
    throw new TypeError('deriveQuestionKey(sharedKey): sharedKey must be a non-empty string');
  }
  const key = hkdfSync('sha256', Buffer.from(sharedKey, 'utf8'), Buffer.alloc(0), QUESTION_KEY_INFO, KEY_BYTES);
  return Buffer.from(key);
}

/**
 * Bind the visible wire metadata to the ciphertext so a relay cannot rewrite it.
 * @param {{ v: number, kind: string, sentAt: number }} fields
 * @returns {Buffer}
 */
function aadFor({ v, kind, sentAt }) {
  return Buffer.from(`${v}|${kind}|${sentAt}`, 'utf8');
}

/**
 * Seal a question for one paired device.
 *
 * The wire exposes only the format tags plus `sentAt`; `iv`, `tag` and `data` are
 * base64 ciphertext material. No plaintext operation detail (nor the key) appears.
 *
 * `expiresAt` is the host's own deadline for this request, carried inside the
 * ciphertext: the phone can then say "expired" from the host's clock instead of
 * guessing from its own, and a custom `timeoutMs` stays honest end to end.
 *
 * @param {string} sharedKey the device's out-of-band pairing key
 * @param {{ requestId: string, toolName?: string, reason?: string, expiresAt?: number }} question
 * @returns {SealedQuestion}
 */
export function sealQuestion(sharedKey, question) {
  if (!question || typeof question !== 'object') {
    throw new TypeError('sealQuestion(sharedKey, question): question must be an object');
  }
  if (typeof question.requestId !== 'string' || question.requestId.length === 0) {
    throw new TypeError('sealQuestion(sharedKey, question): question.requestId must be a non-empty string');
  }
  if (question.toolName !== undefined && typeof question.toolName !== 'string') {
    throw new TypeError('sealQuestion(sharedKey, question): toolName must be a string when present');
  }
  if (question.reason !== undefined && typeof question.reason !== 'string') {
    throw new TypeError('sealQuestion(sharedKey, question): reason must be a string when present');
  }
  if (question.expiresAt !== undefined && (typeof question.expiresAt !== 'number' || !Number.isFinite(question.expiresAt))) {
    throw new TypeError('sealQuestion(sharedKey, question): expiresAt must be a finite number when present');
  }

  const v = SEAL_VERSION;
  const kind = SEAL_KIND;
  const sentAt = Date.now();
  const key = deriveQuestionKey(sharedKey);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aadFor({ v, kind, sentAt }));

  // The plaintext is exactly the operation details, in a fixed shape.
  const plaintext = JSON.stringify({
    requestId: question.requestId,
    toolName: question.toolName,
    reason: question.reason,
    expiresAt: question.expiresAt,
  });
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    v,
    kind,
    sentAt,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: data.toString('base64'),
  };
}

/**
 * Open a sealed question with the paired device's key.
 *
 * Throws on a wrong key or tampered ciphertext (AES-GCM auth failure) and on a
 * malformed wire (bad `v`/`kind`/`sentAt` or non-base64/dimensionally-wrong fields).
 *
 * @param {string} sharedKey the device's out-of-band pairing key
 * @param {unknown} wire
 * @returns {import('./types.js').Question}
 */
export function openQuestion(sharedKey, wire) {
  if (!wire || typeof wire !== 'object') {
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

  const ivBytes = Buffer.from(iv, 'base64');
  const tagBytes = Buffer.from(tag, 'base64');
  if (ivBytes.length !== IV_BYTES) {
    throw new TypeError(`openQuestion(): iv must decode to ${IV_BYTES} bytes`);
  }
  if (tagBytes.length !== TAG_BYTES) {
    throw new TypeError(`openQuestion(): tag must decode to ${TAG_BYTES} bytes`);
  }

  const key = deriveQuestionKey(sharedKey);
  const decipher = createDecipheriv('aes-256-gcm', key, ivBytes);
  decipher.setAAD(aadFor({ v, kind, sentAt }));
  decipher.setAuthTag(tagBytes);
  // `final()` throws unless the GCM auth tag verifies: wrong key or tamper.
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(data, 'base64')),
    decipher.final(),
  ]);

  const question = JSON.parse(plaintext.toString('utf8'));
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
