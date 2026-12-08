import test from 'node:test';
import assert from 'node:assert/strict';

import { InMemoryCarrier, PairedPhone, InMemoryDelivery } from '../src/delivery.js';
import { DeviceRegistry } from '../src/pairing.js';
import { createPhoneAnswerer } from '../src/answerer.js';
import { DEFAULT_TIMEOUT_MS } from '../src/constants.js';
import { createEnvelope, signEnvelope } from '../src/decision.js';
import { openQuestion } from '../src/seal.js';
import { withDeadline } from './helpers.js';

const TIMEOUT_MS = 40;
const TIMEOUT_MARGIN_MS = 10;
const ESCALATION_REASON = 'escalate sandbox to danger-full-access: write the build output';

const OUTCOMES = new Set(['allowed-once', 'rejected', 'cancelled', 'unavailable']);

const noNext = async () => {
  throw new Error('next() must not be called');
};

/**
 * A carrier carrying one paired phone whose device is in the registry.
 * @param {{ behavior?: 'approve' | 'deny' | 'ignore', timeoutMs?: number, arm?: boolean }} [opts]
 */
function setupPhone({ behavior = 'approve', timeoutMs = TIMEOUT_MS, arm = true } = {}) {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const device = registry.pair();
  const phone = new PairedPhone(device);
  phone.attach(carrier, { behavior });
  const delivery = new InMemoryDelivery({ carrier, registry });
  if (arm) delivery.arm();
  return { registry, carrier, device, phone, delivery, timeoutMs };
}

// ---------------------------------------------------------------------------
// Scenario 1: armed + paired phone approves -> 'allowed-once'
// ---------------------------------------------------------------------------
test('scenario 1: armed + paired phone approves -> allowed-once', async () => {
  const { carrier, device, delivery, timeoutMs } = setupPhone({ behavior: 'approve' });
  const questions = [];
  const off = carrier.subscribe(device.deviceId, (wire) => questions.push(openQuestion(device.key, wire)));

  const answerer = createPhoneAnswerer({ delivery, timeoutMs });
  const outcome = await answerer(
    Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }),
    noNext,
  );
  off();

  assert.equal(outcome, 'allowed-once');
  assert.equal(questions.length, 1);
  const question = questions[0];
  assert.equal(typeof question.requestId, 'string');
  assert.ok(question.requestId.length > 0, 'requestId must be a non-empty string');
  assert.equal(question.toolName, 'fs.write');
  assert.equal(question.reason, ESCALATION_REASON);
});

// ---------------------------------------------------------------------------
// Scenario 2: armed + paired phone denies -> 'rejected'
// ---------------------------------------------------------------------------
test('scenario 2: armed + paired phone denies -> rejected', async () => {
  const { carrier, device, delivery, timeoutMs } = setupPhone({ behavior: 'deny' });
  const questions = [];
  const off = carrier.subscribe(device.deviceId, (wire) => questions.push(openQuestion(device.key, wire)));

  const answerer = createPhoneAnswerer({ delivery, timeoutMs });
  const outcome = await answerer(
    Object.freeze({ toolName: 'fs.write', callId: 'call-42', reason: ESCALATION_REASON }),
    noNext,
  );
  off();

  assert.equal(outcome, 'rejected');
  assert.equal(questions.length, 1);
  assert.equal(questions[0].requestId, 'call-42');
});

// ---------------------------------------------------------------------------
// Scenario 3: disarmed -> next() is called and its value is returned
// ---------------------------------------------------------------------------
test('scenario 3: disarmed -> delegates to next()', async () => {
  const { carrier, device, delivery } = setupPhone({ behavior: 'approve', arm: false });
  const published = [];
  const off = carrier.subscribe(device.deviceId, (wire) => published.push(wire));

  const sentinel = 'deferred-to-local-ui';
  let nextCalls = 0;
  const answerer = createPhoneAnswerer({ delivery, timeoutMs: TIMEOUT_MS });
  const outcome = await answerer(
    Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }),
    async () => {
      nextCalls += 1;
      return sentinel;
    },
  );
  off();

  assert.equal(outcome, sentinel);
  assert.equal(nextCalls, 1);
  assert.equal(published.length, 0, 'a disarmed request must never reach the phone');
});

// ---------------------------------------------------------------------------
// Scenario 4: armed + phone ignores -> 'rejected' within the timeout (no hang)
// ---------------------------------------------------------------------------
test('scenario 4: armed + phone ignores -> rejected within the timeout without hanging', async () => {
  const { delivery } = setupPhone({ behavior: 'ignore', timeoutMs: TIMEOUT_MS });
  const answerer = createPhoneAnswerer({ delivery, timeoutMs: TIMEOUT_MS });

  const started = Date.now();
  const outcome = await withDeadline(
    answerer(Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }), noNext),
    1_000,
  );
  const elapsed = Date.now() - started;

  assert.equal(outcome, 'rejected');
  assert.ok(
    elapsed >= TIMEOUT_MS - TIMEOUT_MARGIN_MS,
    `must wait for the phone timeout before failing closed (waited ${elapsed}ms)`,
  );
  assert.ok(elapsed < 1_000, `must not hang on an unanswered question (waited ${elapsed}ms)`);
});

// ---------------------------------------------------------------------------
// Scenario 5: pre-aborted signal -> 'cancelled'
// ---------------------------------------------------------------------------
test('scenario 5: a pre-aborted request signal -> cancelled', async () => {
  const { carrier, device, delivery } = setupPhone({ behavior: 'approve' });
  const published = [];
  const off = carrier.subscribe(device.deviceId, (wire) => published.push(wire));

  const controller = new AbortController();
  controller.abort();

  const answerer = createPhoneAnswerer({ delivery, timeoutMs: TIMEOUT_MS });
  const outcome = await answerer(
    Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON, signal: controller.signal }),
    noNext,
  );
  off();

  assert.equal(outcome, 'cancelled');
  assert.equal(published.length, 0, 'an aborted request must not reach the phone');
});

// ---------------------------------------------------------------------------
// Scenario 6: armed + no paired device -> 'rejected' (fail closed, no waiting)
// ---------------------------------------------------------------------------
test('scenario 6: armed with no paired device -> rejected without waiting for the timeout', async () => {
  const registry = new DeviceRegistry(); // no device paired
  const carrier = new InMemoryCarrier();
  const delivery = new InMemoryDelivery({ carrier, registry });
  delivery.arm();

  // The real default timeout: if the delivery waited for it, the deadline below would trip.
  const answerer = createPhoneAnswerer({ delivery, timeoutMs: DEFAULT_TIMEOUT_MS });

  const started = Date.now();
  const outcome = await withDeadline(
    answerer(Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }), noNext),
    750,
  );
  const elapsed = Date.now() - started;

  assert.equal(outcome, 'rejected');
  assert.ok(elapsed < 750, `no paired device must fail closed promptly (waited ${elapsed}ms)`);
});

// ---------------------------------------------------------------------------
// Scenario 7: every returned value is inside the vocabulary (no rogue values),
// and the question/requestId contract holds.
// ---------------------------------------------------------------------------
test('scenario 7: every returned value is inside the vocabulary and the question contract holds', async () => {
  const decisions = ['approve', 'deny', 'timeout', 'unavailable', 'grant', '', 'APPROVE', undefined];
  const expected = new Map([
    ['approve', 'allowed-once'],
    ['deny', 'rejected'],
    ['timeout', 'rejected'],
    ['unavailable', 'rejected'],
  ]);

  for (const decision of decisions) {
    const fakeDelivery = {
      arm() {},
      disarm() {},
      isArmed: () => true,
      deliver: async () => decision,
    };
    const answerer = createPhoneAnswerer({ delivery: fakeDelivery, timeoutMs: TIMEOUT_MS });
    const outcome = await answerer(
      Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }),
      noNext,
    );

    assert.ok(
      OUTCOMES.has(outcome),
      `delivery decision ${String(decision)} mapped to rogue outcome ${String(outcome)}`,
    );
    if (expected.has(decision)) assert.equal(outcome, expected.get(decision));
  }

  // Question shape / deterministic unique requestId for requests without a callId.
  const questions = [];
  const recordingDelivery = {
    arm() {},
    disarm() {},
    isArmed: () => true,
    deliver: async (question) => {
      questions.push(question);
      return 'approve';
    },
  };
  const answerer = createPhoneAnswerer({ delivery: recordingDelivery, timeoutMs: TIMEOUT_MS });

  await answerer(Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }), noNext);
  await answerer(Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }), noNext);

  assert.equal(typeof questions[0].requestId, 'string');
  assert.ok(questions[0].requestId.length > 0);
  assert.notEqual(questions[0].requestId, questions[1].requestId, 'requestId must be unique per request');

  // displayReason is a locale object on real DSH events; it must never become the
  // string the phone renders. question.reason is the machine reason string.
  await answerer(
    Object.freeze({
      toolName: 'fs.write',
      callId: 'call-7',
      reason: 'escalate sandbox to danger-full-access: machine reason',
      displayReason: { en: 'human reason' },
    }),
    noNext,
  );
  const { expiresAt, ...questionWithoutDeadline } = questions[2];
  assert.deepEqual(questionWithoutDeadline, {
    requestId: 'call-7',
    toolName: 'fs.write',
    reason: 'escalate sandbox to danger-full-access: machine reason',
  });
  assert.equal(typeof expiresAt, 'number', 'the question carries the host deadline');
  assert.ok(
    expiresAt > Date.now() && expiresAt <= Date.now() + TIMEOUT_MS,
    'expiresAt must be the delivery deadline (now + timeoutMs), not a stale constant',
  );
  assert.equal(typeof questions[2].reason, 'string', 'question.reason must stay a string');
});

// ---------------------------------------------------------------------------
// Scenario 8: armed but NOT a sandbox escalation -> next(), never the phone
// ---------------------------------------------------------------------------
test('scenario 8: armed + non-escalation defers to next() and never reaches the phone', async () => {
  const { carrier, device, delivery } = setupPhone({ behavior: 'approve' });
  const published = [];
  const off = carrier.subscribe(device.deviceId, (wire) => published.push(wire));

  const sentinel = 'deferred-to-local-ui';
  let nextCalls = 0;
  const answerer = createPhoneAnswerer({ delivery, timeoutMs: TIMEOUT_MS });
  const outcome = await answerer(
    Object.freeze({ toolName: 'plugin_manager', reason: 'install bundle in profile' }),
    async () => {
      nextCalls += 1;
      return sentinel;
    },
  );
  off();

  assert.equal(outcome, sentinel);
  assert.equal(nextCalls, 1);
  assert.equal(published.length, 0, 'a non-escalation approval must never reach the phone');
});

// ---------------------------------------------------------------------------
// Scenario 9: an abort that arrives DURING delivery -> 'cancelled', not 'rejected'
// ---------------------------------------------------------------------------
test('scenario 9: an abort during delivery -> cancelled, not rejected', async () => {
  const { delivery } = setupPhone({ behavior: 'ignore', timeoutMs: 1_000 });
  const controller = new AbortController();
  const answerer = createPhoneAnswerer({ delivery, timeoutMs: 1_000 });

  const pending = answerer(
    Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON, signal: controller.signal }),
    noNext,
  );
  setTimeout(() => controller.abort(), 10);
  const outcome = await withDeadline(pending, 1_000);

  assert.equal(outcome, 'cancelled');
});

// ---------------------------------------------------------------------------
// Scenario 10: revoke -> the next request is 'rejected' and the phone is not asked
// ---------------------------------------------------------------------------
test('scenario 10: after revoke the next request is rejected and the phone is not asked', async () => {
  const { registry, carrier, device, delivery } = setupPhone({ behavior: 'approve' });
  const answerer = createPhoneAnswerer({ delivery, timeoutMs: DEFAULT_TIMEOUT_MS });

  const first = await answerer(
    Object.freeze({ toolName: 'fs.write', callId: 'before-revoke', reason: ESCALATION_REASON }),
    noNext,
  );
  assert.equal(first, 'allowed-once');

  registry.revoke(device.deviceId);

  const asked = [];
  const off = carrier.subscribe(device.deviceId, (wire) => asked.push(wire));
  const started = Date.now();
  const outcome = await withDeadline(
    answerer(
      Object.freeze({ toolName: 'fs.write', callId: 'after-revoke', reason: ESCALATION_REASON }),
      noNext,
    ),
    750,
  );
  const elapsed = Date.now() - started;
  off();

  assert.equal(outcome, 'rejected');
  assert.ok(elapsed < 750, `revocation must take effect immediately (waited ${elapsed}ms)`);
  assert.equal(asked.length, 0, 'a revoked phone must not be asked');
  assert.equal(registry.size, 0);
});

// ---------------------------------------------------------------------------
// Scenario 11: revoke mid-flight -> the phone's approval is ignored -> 'rejected'
// ---------------------------------------------------------------------------
test('scenario 11: a decision from a device revoked mid-flight is rejected', async () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const device = registry.pair();
  // The phone approves, but the owner revokes it as the question arrives.
  const off = carrier.subscribe(device.deviceId, (wire) => {
    const question = openQuestion(device.key, wire);
    registry.revoke(device.deviceId);
    carrier.respond(
      device.deviceId,
      signEnvelope(device.key, createEnvelope({ requestId: question.requestId, decision: 'approve' })),
    );
  });
  const delivery = new InMemoryDelivery({ carrier, registry });
  delivery.arm();

  const answerer = createPhoneAnswerer({ delivery, timeoutMs: 30 });
  const outcome = await withDeadline(
    answerer(Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }), noNext),
    750,
  );
  off();

  assert.equal(outcome, 'rejected', 'a revoked device decision can never grant');
});

// ---------------------------------------------------------------------------
// Scenario 12: defaultIsEscalation - new approvalKind field recognized
// ---------------------------------------------------------------------------
test('scenario 12: defaultIsEscalation recognizes approvalKind === sandbox-escalation', async () => {
  const { carrier, device, delivery } = setupPhone({ behavior: 'approve' });
  const answerer = createPhoneAnswerer({ delivery, timeoutMs: TIMEOUT_MS });
  const published = [];

  const off = carrier.subscribe(device.deviceId, (wire) => published.push(wire));

  const outcome = await answerer(
    Object.freeze({ toolName: 'fs.write', approvalKind: 'sandbox-escalation' }),
    noNext,
  );
  off();

  assert.equal(outcome, 'allowed-once');
  assert.equal(published.length, 1, 'approvalKind sandbox-escalation must reach the phone');
});

// ---------------------------------------------------------------------------
// Scenario 13: defaultIsEscalation - backward compat reason prefix still works
// ---------------------------------------------------------------------------
test('scenario 13: defaultIsEscalation still recognizes ESCALATION_REASON_PREFIX', async () => {
  const { carrier, device, delivery } = setupPhone({ behavior: 'approve' });
  const answerer = createPhoneAnswerer({ delivery, timeoutMs: TIMEOUT_MS });
  const published = [];

  const off = carrier.subscribe(device.deviceId, (wire) => published.push(wire));

  const outcome = await answerer(
    Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }),
    noNext,
  );
  off();

  assert.equal(outcome, 'allowed-once');
  assert.equal(published.length, 1, 'reason prefix must still reach the phone');
});

// ---------------------------------------------------------------------------
// Scenario 14: defaultIsEscalation - non-escalation requests delegate to next()
// ---------------------------------------------------------------------------
test('scenario 14: non-escalation requests (no approvalKind, no reason prefix) delegate to next()', async () => {
  const { carrier, device, delivery } = setupPhone({ behavior: 'approve' });
  const published = [];
  const off = carrier.subscribe(device.deviceId, (wire) => published.push(wire));

  const sentinel = 'deferred-to-local-ui';
  let nextCalls = 0;
  const answerer = createPhoneAnswerer({ delivery, timeoutMs: TIMEOUT_MS });
  const outcome = await answerer(
    Object.freeze({ toolName: 'plugin_manager', reason: 'install bundle in profile' }),
    async () => {
      nextCalls += 1;
      return sentinel;
    },
  );
  off();

  assert.equal(outcome, sentinel);
  assert.equal(nextCalls, 1);
  assert.equal(published.length, 0, 'non-escalation must never reach the phone');
});

// ---------------------------------------------------------------------------
// Scenario 15: custom isEscalation predicate is respected
// ---------------------------------------------------------------------------
test('scenario 15: custom isEscalation predicate overrides default detection', async () => {
  const { carrier, device, delivery } = setupPhone({ behavior: 'approve' });
  const published = [];
  const off = carrier.subscribe(device.deviceId, (wire) => published.push(wire));

  // Custom predicate: only treat 'custom-tool' as escalation
  const customIsEscalation = (req) => req?.toolName === 'custom-tool';
  const answerer = createPhoneAnswerer({ delivery, timeoutMs: TIMEOUT_MS, isEscalation: customIsEscalation });

  // Should delegate (not an escalation per custom predicate)
  let nextCalls = 0;
  const outcome1 = await answerer(
    Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }),
    async () => {
      nextCalls += 1;
      return 'delegated';
    },
  );
  assert.equal(outcome1, 'delegated');
  assert.equal(nextCalls, 1);
  assert.equal(published.length, 0, 'custom predicate must gate the phone path');

  // Should route to phone (matches custom predicate)
  nextCalls = 0;
  const outcome2 = await answerer(
    Object.freeze({ toolName: 'custom-tool', reason: 'any reason' }),
    async () => {
      nextCalls += 1;
      return 'delegated';
    },
  );
  assert.equal(outcome2, 'allowed-once');
  assert.equal(nextCalls, 0);
  assert.equal(published.length, 1, 'custom predicate must allow matching tools');
});


