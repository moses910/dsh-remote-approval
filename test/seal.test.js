import test from 'node:test';
import assert from 'node:assert/strict';

import {
  deriveQuestionKey,
  sealQuestion,
  openQuestion,
} from '../src/seal.js';

const QUESTION = Object.freeze({
  requestId: 'req-seal-1',
  toolName: 'fs.write',
  reason: 'escalate sandbox to danger-full-access: write the build output',
});

// ---------------------------------------------------------------------------
// T4: sealed questions — the carrier sees an opaque blob plus metadata only
// ---------------------------------------------------------------------------
test('deriveQuestionKey is deterministic and yields a 32-byte AES-256 key', () => {
  const first = deriveQuestionKey('shared-pairing-key-1');
  const second = deriveQuestionKey('shared-pairing-key-1');
  const other = deriveQuestionKey('shared-pairing-key-2');

  assert.ok(Buffer.isBuffer(first), 'the derived key must be a Buffer');
  assert.equal(first.length, 32, 'AES-256 needs a 32-byte key');
  assert.ok(first.equals(second), 'the derivation must be deterministic/stable');
  assert.ok(!first.equals(other), 'different pairing keys must derive different question keys');
});

test('sealQuestion -> openQuestion roundtrip recovers the exact question', () => {
  const sharedKey = 'shared-pairing-key-1';
  const wire = sealQuestion(sharedKey, QUESTION);

  assert.equal(wire.v, 1);
  assert.equal(wire.kind, 'question');
  assert.equal(typeof wire.sentAt, 'number');

  assert.deepEqual(openQuestion(sharedKey, wire), {
    requestId: QUESTION.requestId,
    toolName: QUESTION.toolName,
    reason: QUESTION.reason,
  });
});

test('the host deadline is sealed into the question and sealed out of the wire', () => {
  const sharedKey = 'shared-pairing-key-1';
  const expiresAt = Date.now() + 120_000;
  const wire = sealQuestion(sharedKey, { ...QUESTION, expiresAt });

  assert.deepEqual(openQuestion(sharedKey, wire), { ...QUESTION, expiresAt });
  assert.ok(
    !JSON.stringify(wire).includes(String(expiresAt)),
    'the deadline must not be readable by the relay',
  );

  // An absent deadline stays absent: a host that predates the field must not
  // produce a question with a null/NaN expiry on the phone.
  assert.equal('expiresAt' in openQuestion(sharedKey, sealQuestion(sharedKey, QUESTION)), false);

  assert.throws(
    () => sealQuestion(sharedKey, { ...QUESTION, expiresAt: 'in an hour' }),
    /expiresAt must be a finite number/,
  );
  assert.throws(() => sealQuestion(sharedKey, { ...QUESTION, expiresAt: Number.NaN }));
});

test('opening a sealed question with a different device key fails GCM authentication', () => {
  const wire = sealQuestion('shared-pairing-key-1', QUESTION);

  assert.throws(
    () => openQuestion('shared-pairing-key-2', wire),
    /unable to authenticate|Unsupported state/i,
    'a wrong key must surface the AES-GCM auth failure',
  );
  // The same wire still opens with the correct key: the failure was the key, not the wire.
  assert.equal(openQuestion('shared-pairing-key-1', wire).requestId, QUESTION.requestId);
});

test('tampering with the ciphertext or the auth tag throws', () => {
  const sharedKey = 'shared-pairing-key-1';
  const wire = sealQuestion(sharedKey, QUESTION);

  const flipFirstByte = (value) => {
    const bytes = Buffer.from(value, 'base64');
    bytes[0] ^= 0xff;
    return bytes.toString('base64');
  };

  assert.throws(() => openQuestion(sharedKey, { ...wire, data: flipFirstByte(wire.data) }));
  assert.throws(() => openQuestion(sharedKey, { ...wire, tag: flipFirstByte(wire.tag) }));

  // Swapping a valid-looking IV is tampering too.
  const otherIv = sealQuestion(sharedKey, QUESTION).iv;
  assert.throws(() => openQuestion(sharedKey, { ...wire, iv: otherIv }));
});

test('the wire carries no plaintext operation details or the pairing key', () => {
  const sharedKey = 'shared-pairing-key-1';
  const wire = sealQuestion(sharedKey, QUESTION);

  assert.deepEqual(
    Object.keys(wire).sort(),
    ['data', 'iv', 'kind', 'sentAt', 'tag', 'v'],
    'the wire exposes metadata and ciphertext fields only',
  );

  const serialized = JSON.stringify(wire);
  for (const plaintext of [QUESTION.requestId, QUESTION.toolName, QUESTION.reason, sharedKey]) {
    assert.ok(!serialized.includes(plaintext), `the wire must not expose ${plaintext}`);
  }
  for (const field of ['requestId', 'toolName', 'reason', 'key']) {
    assert.ok(!(field in wire), `the wire must not have a ${field} field`);
  }
});

test('openQuestion rejects a malformed wire instead of decrypting', () => {
  const sharedKey = 'shared-pairing-key-1';
  const wire = sealQuestion(sharedKey, QUESTION);

  assert.throws(() => openQuestion(sharedKey, null));
  assert.throws(() => openQuestion(sharedKey, { ...wire, v: 2 }));
  assert.throws(() => openQuestion(sharedKey, { ...wire, kind: 'decision' }));
  assert.throws(() => openQuestion(sharedKey, { ...wire, iv: 'not-base64!!' }));
  assert.throws(() => openQuestion(sharedKey, { ...wire, tag: 'not-base64!!' }));
  assert.throws(() => openQuestion(sharedKey, { ...wire, data: 42 }));
  assert.throws(() => openQuestion(sharedKey, { ...wire, data: '' }));
});
