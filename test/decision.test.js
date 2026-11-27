import test from 'node:test';
import assert from 'node:assert/strict';

import {
  canonicalDecision,
  createEnvelope,
  signEnvelope,
  verifyEnvelope,
  DEFAULT_DECISION_TTL_MS,
  DEFAULT_MAX_SKEW_MS,
} from '../src/decision.js';

const KEY = 'stand-in-key';

test('canonicalDecision signs exactly the four fields in a fixed order', () => {
  const a = canonicalDecision({ requestId: 'r1', decision: 'approve', nonce: 'n1', issuedAt: 1 });
  const b = canonicalDecision({ requestId: 'r1', decision: 'approve', nonce: 'n1', issuedAt: 1 });

  assert.equal(a, b);
  assert.equal(a, '{"requestId":"r1","decision":"approve","nonce":"n1","issuedAt":1}');
});

test('signEnvelope + verifyEnvelope roundtrip', () => {
  const envelope = signEnvelope(KEY, createEnvelope({ requestId: 'r1', decision: 'approve', issuedAt: 1_000 }));
  assert.deepEqual(verifyEnvelope(KEY, envelope, { now: 1_000 }), { ok: true });
});

test('a tampered decision is rejected as a signature mismatch', () => {
  const envelope = signEnvelope(KEY, createEnvelope({ requestId: 'r1', decision: 'approve', issuedAt: 1_000 }));
  assert.equal(verifyEnvelope(KEY, { ...envelope, decision: 'deny' }, { now: 1_000 }).reason, 'signature');
});

test('a tampered issuedAt is rejected as a signature mismatch', () => {
  const envelope = signEnvelope(KEY, createEnvelope({ requestId: 'r1', decision: 'approve', issuedAt: 1_000 }));
  assert.equal(verifyEnvelope(KEY, { ...envelope, issuedAt: 1_001 }, { now: 1_000 }).reason, 'signature');
});

test('a wrong key is rejected as a signature mismatch', () => {
  const envelope = signEnvelope(KEY, createEnvelope({ requestId: 'r1', decision: 'approve', issuedAt: 1_000 }));
  assert.equal(verifyEnvelope('other-key', envelope, { now: 1_000 }).reason, 'signature');
});

test('a stale envelope is rejected as ttl', () => {
  const envelope = signEnvelope(KEY, createEnvelope({ requestId: 'r1', decision: 'approve', issuedAt: 0 }));
  assert.equal(verifyEnvelope(KEY, envelope, { now: DEFAULT_DECISION_TTL_MS + 1 }).reason, 'ttl');
});

test('a future envelope is rejected as future', () => {
  const envelope = signEnvelope(KEY, createEnvelope({
    requestId: 'r1',
    decision: 'approve',
    issuedAt: 1_000 + DEFAULT_MAX_SKEW_MS + 1,
  }));
  assert.equal(verifyEnvelope(KEY, envelope, { now: 1_000 }).reason, 'future');
});

test('bad vocabulary and malformed envelopes are rejected', () => {
  const base = signEnvelope(KEY, createEnvelope({ requestId: 'r1', decision: 'approve', issuedAt: 1_000 }));

  assert.equal(verifyEnvelope(KEY, { ...base, decision: 'grant' }, { now: 1_000 }).reason, 'vocabulary');
  assert.equal(verifyEnvelope(KEY, null, { now: 1_000 }).reason, 'malformed');
  assert.equal(verifyEnvelope(KEY, {}, { now: 1_000 }).reason, 'malformed');
  assert.equal(verifyEnvelope(KEY, { ...base, nonce: '' }, { now: 1_000 }).reason, 'malformed');
});
