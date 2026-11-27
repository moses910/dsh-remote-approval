/**
 * T3 decision envelopes: a grant is an authenticated, request-bound, single-use
 * decision. The paired phone signs the canonical fields with its shared key; the
 * host verifies with the same key before granting. Node's built-in crypto only.
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

/** How long a signed decision may be presented for. */
export const DEFAULT_DECISION_TTL_MS = 30_000;
/** How far into the future a decision's `issuedAt` may be (clock skew). */
export const DEFAULT_MAX_SKEW_MS = 5_000;

/**
 * The exact bytes that are signed and verified. Fixed key order; both sides must
 * use this function.
 * @param {{ requestId: string, decision: string, nonce: string, issuedAt: number }} fields
 * @returns {string}
 */
export function canonicalDecision({ requestId, decision, nonce, issuedAt }) {
  return JSON.stringify({ requestId, decision, nonce, issuedAt });
}

/**
 * @param {{ requestId: string, decision: 'approve' | 'deny', nonce?: string, issuedAt?: number }} fields
 * @returns {{ requestId: string, decision: 'approve' | 'deny', nonce: string, issuedAt: number }}
 */
export function createEnvelope({ requestId, decision, nonce = randomUUID(), issuedAt = Date.now() }) {
  return { requestId, decision, nonce, issuedAt };
}

/**
 * @param {string} key
 * @param {{ requestId: string, decision: 'approve' | 'deny', nonce: string, issuedAt: number }} envelope
 * @returns {{ requestId: string, decision: 'approve' | 'deny', nonce: string, issuedAt: number, signature: string }}
 */
export function signEnvelope(key, envelope) {
  if (typeof key !== 'string' || key.length === 0) {
    throw new TypeError('signEnvelope(key, envelope): key must be a non-empty string');
  }
  const signature = createHmac('sha256', key).update(canonicalDecision(envelope)).digest('hex');
  return { ...envelope, signature };
}

/**
 * @param {string} key
 * @param {unknown} envelope
 * @param {{ now?: number, ttlMs?: number, maxSkewMs?: number }} [opts]
 * @returns {{ ok: true } | { ok: false, reason: 'malformed' | 'vocabulary' | 'signature' | 'future' | 'ttl' }}
 */
export function verifyEnvelope(key, envelope, {
  now = Date.now(),
  ttlMs = DEFAULT_DECISION_TTL_MS,
  maxSkewMs = DEFAULT_MAX_SKEW_MS,
} = {}) {
  if (!envelope || typeof envelope !== 'object') return { ok: false, reason: 'malformed' };
  const { requestId, decision, nonce, issuedAt, signature } = envelope;

  if (typeof requestId !== 'string' || requestId.length === 0) return { ok: false, reason: 'malformed' };
  if (decision !== 'approve' && decision !== 'deny') return { ok: false, reason: 'vocabulary' };
  if (typeof nonce !== 'string' || nonce.length === 0) return { ok: false, reason: 'malformed' };
  if (typeof issuedAt !== 'number' || !Number.isFinite(issuedAt)) return { ok: false, reason: 'malformed' };
  if (typeof signature !== 'string' || signature.length === 0) return { ok: false, reason: 'malformed' };
  if (typeof key !== 'string' || key.length === 0) return { ok: false, reason: 'signature' };

  const expected = createHmac('sha256', key).update(canonicalDecision({ requestId, decision, nonce, issuedAt })).digest('hex');
  const expectedBytes = Buffer.from(expected, 'hex');
  const signatureBytes = Buffer.from(signature, 'hex');
  if (expectedBytes.length !== signatureBytes.length || !timingSafeEqual(expectedBytes, signatureBytes)) {
    return { ok: false, reason: 'signature' };
  }

  if (issuedAt - now > maxSkewMs) return { ok: false, reason: 'future' };
  if (now - issuedAt > ttlMs) return { ok: false, reason: 'ttl' };

  return { ok: true };
}
