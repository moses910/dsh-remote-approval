import test from 'node:test';
import assert from 'node:assert/strict';

import { InMemoryCarrier, PairedPhone, InMemoryDelivery } from '../src/delivery.js';
import { DeviceRegistry } from '../src/pairing.js';
import { createEnvelope, signEnvelope } from '../src/decision.js';
import { sealQuestion, openQuestion } from '../src/seal.js';
import { DecisionRateLimiter } from '../src/rate-limiter.js';
import { AuditLogger } from '../src/audit-log.js';

const QUESTION = Object.freeze({
  requestId: 'req-a',
  toolName: 'fs.write',
  reason: 'escalate sandbox to danger-full-access: write the build output',
});

/** A carrier carrying one paired phone over a registry with one paired device. */
function setup({ behavior = 'approve' } = {}) {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const device = registry.pair();
  const detach = new PairedPhone(device).attach(carrier, { behavior });
  const delivery = new InMemoryDelivery({ carrier, registry });
  delivery.arm();
  return { registry, carrier, device, delivery, detach };
}

/** Records every question a device receives, without replying; opens each wire with the device key. */
function recordQuestions(carrier, deviceId, key) {
  const questions = [];
  const off = carrier.subscribe(deviceId, (wire) => questions.push(openQuestion(key, wire)));
  return { questions, off };
}

/** Records the raw carrier payloads, without opening them. */
function recordWires(carrier, deviceId) {
  const wires = [];
  const off = carrier.subscribe(deviceId, (wire) => wires.push(wire));
  return { wires, off };
}

// ---------------------------------------------------------------------------
// Phone attach/detach (T1 behavior preserved, now device-addressed)
// ---------------------------------------------------------------------------
test('PairedPhone.attach returns a detach that removes only its own subscription', () => {
  const { carrier, detach } = setup({ behavior: 'approve' });
  assert.equal(carrier.subscriberCount, 1);

  detach();
  assert.equal(carrier.subscriberCount, 0);

  detach();
  assert.equal(carrier.subscriberCount, 0, 'detach must be idempotent');
});

test('two PairedPhone attaches are independent', () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const first = registry.pair();
  const second = registry.pair();
  const detachFirst = new PairedPhone(first).attach(carrier, { behavior: 'approve' });
  const detachSecond = new PairedPhone(second).attach(carrier, { behavior: 'deny' });
  assert.equal(carrier.subscriberCount, 2);

  detachFirst();
  assert.equal(carrier.subscriberCount, 1, 'the first detach must not remove the second subscription');

  detachSecond();
  assert.equal(carrier.subscriberCount, 0);
});

test('a PairedPhone answers under its own deviceId with a signed envelope', () => {
  const device = { deviceId: 'phone-1', key: 'stand-in-key' };
  const subscription = { deviceId: null, handler: null };
  const responses = [];
  const carrier = {
    subscribe(deviceId, handler) {
      subscription.deviceId = deviceId;
      subscription.handler = handler;
      return () => {};
    },
    respond(deviceId, envelope) {
      responses.push({ deviceId, envelope });
    },
  };

  const phone = new PairedPhone(device);
  phone.attach(carrier, { behavior: 'deny' });
  assert.equal(subscription.deviceId, device.deviceId);

  subscription.handler(sealQuestion(device.key, { requestId: 'req-a', toolName: 'fs.write' }));

  assert.equal(responses.length, 1);
  assert.equal(responses[0].deviceId, device.deviceId);
  assert.equal(responses[0].envelope.requestId, 'req-a');
  assert.equal(responses[0].envelope.decision, 'deny');
  assert.equal(typeof responses[0].envelope.signature, 'string');
});

test("a PairedPhone with behavior 'ignore' never answers", () => {
  const device = { deviceId: 'phone-1', key: 'stand-in-key' };
  let handler = null;
  const responses = [];
  const carrier = {
    subscribe(_deviceId, subscribed) {
      handler = subscribed;
      return () => {};
    },
    respond(...args) {
      responses.push(args);
    },
  };

  new PairedPhone(device).attach(carrier, { behavior: 'ignore' });
  handler(sealQuestion(device.key, { requestId: 'req-a', toolName: 'fs.write' }));

  assert.equal(responses.length, 0, "'ignore' must leave the question unanswered");
});

// ---------------------------------------------------------------------------
// Device-addressed publish
// ---------------------------------------------------------------------------
test('publish(wire, recipients) delivers only to subscribers in recipients', () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const addressee = registry.pair();
  const bystander = registry.pair();
  const addresseeWires = [];
  const bystanderWires = [];
  carrier.subscribe(addressee.deviceId, (wire) => addresseeWires.push(wire));
  carrier.subscribe(bystander.deviceId, (wire) => bystanderWires.push(wire));

  carrier.publish(sealQuestion(addressee.key, QUESTION), [addressee.deviceId]);

  assert.equal(addresseeWires.length, 1);
  assert.equal(bystanderWires.length, 0, 'a device outside recipients must get nothing');
  assert.deepEqual(openQuestion(addressee.key, addresseeWires[0]), QUESTION);
});

test('replies are correlated by requestId; a foreign reply is ignored', async () => {
  const { registry, carrier, device, delivery } = setup({ behavior: 'ignore' });

  const pending = delivery.deliver(QUESTION, { timeoutMs: 500 });

  carrier.respond(device.deviceId, signEnvelope(device.key, createEnvelope({ requestId: 'req-foreign', decision: 'approve' })));
  assert.equal(carrier.pendingCount, 1, 'a foreign reply must not settle req-a');

  carrier.respond(device.deviceId, signEnvelope(device.key, createEnvelope({ requestId: QUESTION.requestId, decision: 'approve' })));
  assert.equal(await pending, 'approve');
  assert.equal(carrier.pendingCount, 0);
});

test('the first response per request wins; a later decision is ignored', async () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const first = registry.pair();
  const second = registry.pair();
  new PairedPhone(first).attach(carrier, { behavior: 'approve' });
  new PairedPhone(second).attach(carrier, { behavior: 'deny' });
  const delivery = new InMemoryDelivery({ carrier, registry });
  delivery.arm();

  const decision = await delivery.deliver(QUESTION, { timeoutMs: 500 });

  assert.equal(decision, 'approve', 'the first response (device order) must win');
});

test('a reply after a timeout is ignored without throwing', async () => {
  const { carrier, device, delivery } = setup({ behavior: 'ignore' });

  const decision = await delivery.deliver(QUESTION, { timeoutMs: 10 });
  assert.equal(decision, 'timeout');
  assert.equal(carrier.pendingCount, 0);
  assert.doesNotThrow(() =>
    carrier.respond(device.deviceId, signEnvelope(device.key, createEnvelope({ requestId: QUESTION.requestId, decision: 'approve' }))),
  );
});

// ---------------------------------------------------------------------------
// Pairing gates delivery: paired grants, unpaired/revoked receive nothing
// ---------------------------------------------------------------------------
test('a paired device receives the sealed question and grants', async () => {
  const { registry, carrier, device, delivery } = setup({ behavior: 'approve' });
  const { questions } = recordQuestions(carrier, device.deviceId, device.key);

  const decision = await delivery.deliver(QUESTION, { timeoutMs: 500 });

  assert.equal(decision, 'approve');
  assert.equal(questions.length, 1, 'the paired device must receive the question');
  assert.equal(questions[0].requestId, QUESTION.requestId);
  assert.equal(questions[0].toolName, QUESTION.toolName);
  assert.equal(questions[0].reason, QUESTION.reason);
});

test('an unpaired subscriber receives nothing', async () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  registry.pair(); // device A is paired...
  const { questions } = recordQuestions(carrier, 'device-unpaired', 'any-key'); // ...subscriber B is not
  const delivery = new InMemoryDelivery({ carrier, registry });
  delivery.arm();

  const decision = await delivery.deliver(QUESTION, { timeoutMs: 10 });

  assert.equal(decision, 'timeout', 'a question addressed to A can never be answered by B');
  assert.equal(questions.length, 0, 'an unpaired subscriber must receive nothing');
});

test("an unpaired device's decision is ignored", async () => {
  const { carrier, device, delivery } = setup({ behavior: 'ignore' });
  const intruderId = 'device-intruder'; // never paired

  const pending = delivery.deliver(QUESTION, { timeoutMs: 30 });
  carrier.respond(intruderId, signEnvelope('intruder-key', createEnvelope({ requestId: QUESTION.requestId, decision: 'approve' })));

  assert.equal(await pending, 'timeout', 'an unpaired device must not settle the question');
});

test('revocation is effective immediately on the next request', async () => {
  const { registry, carrier, device, delivery } = setup({ behavior: 'approve' });
  assert.equal(await delivery.deliver(QUESTION, { timeoutMs: 500 }), 'approve');

  registry.revoke(device.deviceId);
  const { questions } = recordQuestions(carrier, device.deviceId, device.key);
  const started = Date.now();
  const decision = await delivery.deliver(
    { ...QUESTION, requestId: 'req-after-revoke' },
    { timeoutMs: 500 },
  );
  const elapsed = Date.now() - started;

  assert.equal(decision, 'unavailable', 'no paired device left, so fail closed');
  assert.ok(elapsed < 500, `must fail closed promptly, not wait for the timeout (waited ${elapsed}ms)`);
  assert.equal(questions.length, 0, 'a revoked device must not be asked');
});

test('a decision from a device revoked mid-flight is ignored (timeout)', async () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const device = registry.pair();
  // The phone answers, but the owner revokes it at the same instant the question arrives.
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

  const started = Date.now();
  const decision = await delivery.deliver(QUESTION, { timeoutMs: 30 });
  const elapsed = Date.now() - started;
  off();

  assert.equal(decision, 'timeout', 'a revoked device decision must never settle a request');
  assert.ok(elapsed >= 20, `must wait for the timeout instead of accepting the revoked decision (waited ${elapsed}ms)`);
});

test('with no paired devices delivery fails closed immediately', async () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const delivery = new InMemoryDelivery({ carrier, registry });
  delivery.arm();

  const started = Date.now();
  const decision = await delivery.deliver(QUESTION, { timeoutMs: 1_000 });
  const elapsed = Date.now() - started;

  assert.equal(decision, 'unavailable');
  assert.ok(elapsed < 500, `must resolve without waiting for the timeout (waited ${elapsed}ms)`);
  assert.equal(carrier.pendingCount, 0, 'nothing was published, so nothing is pending');
});

// ---------------------------------------------------------------------------
// T4: the carrier wire carries no plaintext operation details
// ---------------------------------------------------------------------------
test('the carrier wire carries no plaintext operation details', async () => {
  const { registry, carrier, device, delivery } = setup({ behavior: 'approve' });
  const { wires } = recordWires(carrier, device.deviceId);

  await delivery.deliver(QUESTION, { timeoutMs: 500 });

  assert.equal(wires.length, 1);
  const wire = wires[0];
  const serialized = JSON.stringify(wire);
  for (const plaintext of [QUESTION.requestId, QUESTION.toolName, QUESTION.reason, device.key]) {
    assert.ok(!serialized.includes(plaintext), `the carrier wire must not expose ${plaintext}`);
  }
  assert.deepEqual(
    Object.keys(wire).sort(),
    ['data', 'iv', 'kind', 'sentAt', 'tag', 'v'],
    'the wire must expose metadata and ciphertext only',
  );
  assert.equal(wire.v, 1);
  assert.equal(wire.kind, 'question');
  assert.ok(registry.isPaired(device.deviceId));
});

// ---------------------------------------------------------------------------
// Abort (T1 behavior preserved): an aborted delivery releases the timer
// ---------------------------------------------------------------------------
test('aborting mid-flight settles the delivery closed and releases the pending handler', async () => {
  const { carrier, delivery } = setup({ behavior: 'ignore' });
  const controller = new AbortController();

  const pending = delivery.deliver(QUESTION, { timeoutMs: 1_000, signal: controller.signal });
  controller.abort();

  assert.equal(await pending, 'unavailable');
  assert.equal(carrier.pendingCount, 0, 'the pending decision handler must be released');
});

test('revoking one of two paired devices leaves the other receiving', async () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const first = registry.pair();
  const second = registry.pair();
  new PairedPhone(first).attach(carrier, { behavior: 'approve' });
  new PairedPhone(second).attach(carrier, { behavior: 'approve' });
  const delivery = new InMemoryDelivery({ carrier, registry });
  delivery.arm();

  registry.revoke(first.deviceId);

  const decision = await delivery.deliver(QUESTION, { timeoutMs: 500 });
  assert.equal(decision, 'approve', 'the still-paired device must grant');
});

// ---------------------------------------------------------------------------
// T3: signed, bound, single-use decisions
// ---------------------------------------------------------------------------
test('a tampered decision envelope is ignored (timeout)', async () => {
  const { carrier, device, delivery } = setup({ behavior: 'ignore' });
  const pending = delivery.deliver(QUESTION, { timeoutMs: 40 });
  const envelope = signEnvelope(device.key, createEnvelope({ requestId: QUESTION.requestId, decision: 'approve' }));

  carrier.respond(device.deviceId, { ...envelope, decision: 'deny' });

  assert.equal(await pending, 'timeout', 'a tampered decision must not settle the request');
});

test('an envelope signed with the wrong key is ignored (timeout)', async () => {
  const { carrier, device, delivery } = setup({ behavior: 'ignore' });
  const pending = delivery.deliver(QUESTION, { timeoutMs: 40 });

  carrier.respond(device.deviceId, signEnvelope('not-the-key', createEnvelope({ requestId: QUESTION.requestId, decision: 'approve' })));

  assert.equal(await pending, 'timeout');
});

test('a stale envelope is ignored (timeout)', async () => {
  const { carrier, device, delivery } = setup({ behavior: 'ignore' });
  const pending = delivery.deliver(QUESTION, { timeoutMs: 40 });
  const envelope = signEnvelope(device.key, createEnvelope({
    requestId: QUESTION.requestId,
    decision: 'approve',
    issuedAt: Date.now() - 60_000,
  }));

  carrier.respond(device.deviceId, envelope);

  assert.equal(await pending, 'timeout');
});

test('an envelope bound to another request is ignored (timeout)', async () => {
  const { carrier, device, delivery } = setup({ behavior: 'ignore' });
  const pending = delivery.deliver(QUESTION, { timeoutMs: 40 });

  carrier.respond(device.deviceId, signEnvelope(device.key, createEnvelope({ requestId: 'req-other', decision: 'approve' })));

  assert.equal(await pending, 'timeout');
});

test('a replay of an accepted request id fails closed', async () => {
  const { delivery } = setup({ behavior: 'approve' });

  const first = await delivery.deliver(QUESTION, { timeoutMs: 500 });
  assert.equal(first, 'approve');

  const replay = await delivery.deliver(QUESTION, { timeoutMs: 500 });
  assert.equal(replay, 'unavailable', 'an accepted request id must not be granted twice');
});

// ---------------------------------------------------------------------------
// T4: only the paired key decrypts; the carrier never sees plaintext
// ---------------------------------------------------------------------------
test('a phone holding the wrong key cannot open the wire and stays silent (timeout)', async () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const identity = registry.register({ deviceId: 'phone-1', key: 'host-key' });
  // The phone process holds a different key for the same device id: its
  // decryption fails, it stays silent, and delivery fails closed on the timeout.
  new PairedPhone({ deviceId: identity.deviceId, key: 'wrong-key' }).attach(carrier, { behavior: 'approve' });
  const delivery = new InMemoryDelivery({ carrier, registry });
  delivery.arm();

  assert.equal(await delivery.deliver(QUESTION, { timeoutMs: 30 }), 'timeout');
});

test('each paired device receives its own sealed wire', async () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const first = registry.pair();
  const second = registry.pair();
  const firstWires = [];
  const secondWires = [];
  carrier.subscribe(first.deviceId, (wire) => firstWires.push(wire));
  carrier.subscribe(second.deviceId, (wire) => secondWires.push(wire));
  new PairedPhone(first).attach(carrier, { behavior: 'ignore' });
  new PairedPhone(second).attach(carrier, { behavior: 'ignore' });
  const delivery = new InMemoryDelivery({ carrier, registry });
  delivery.arm();

  assert.equal(await delivery.deliver(QUESTION, { timeoutMs: 20 }), 'timeout');

  assert.equal(firstWires.length, 1);
  assert.equal(secondWires.length, 1);
  assert.equal(openQuestion(first.key, firstWires[0]).requestId, QUESTION.requestId);
  assert.equal(openQuestion(second.key, secondWires[0]).requestId, QUESTION.requestId);
  assert.throws(
    () => openQuestion(first.key, secondWires[0]),
    'one device must not be able to open another device\'s wire',
  );
});

test('a sealing failure fails closed instead of publishing plaintext', async () => {
  const carrier = new InMemoryCarrier();
  const published = [];
  carrier.publish = (wire) => published.push(wire);
  // A paired device whose stored key cannot be resolved cannot be sealed for.
  const registry = {
    pairedDevices: () => ['phone-1'],
    isPaired: () => true,
    keyOf: () => undefined,
  };
  const delivery = new InMemoryDelivery({ carrier, registry });
  delivery.arm();

  assert.equal(await delivery.deliver(QUESTION, { timeoutMs: 30 }), 'unavailable');
  assert.equal(published.length, 0, 'nothing may reach the carrier when sealing fails');
  assert.equal(carrier.pendingCount, 0);
});

// ---------------------------------------------------------------------------
// T2b: rate limiting integration
// ---------------------------------------------------------------------------
test('rateLimiter.checkAndRecord is called for each recipient; rate-limited recipients are skipped', async () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const device1 = registry.pair();
  const device2 = registry.pair();
  // Both devices approve
  new PairedPhone(device1).attach(carrier, { behavior: 'approve' });
  new PairedPhone(device2).attach(carrier, { behavior: 'approve' });

  // max 2 decisions per minute per device
  const rateLimiter = new DecisionRateLimiter({ maxPerMinute: 2 });
  const delivery = new InMemoryDelivery({ carrier, registry, rateLimiter });
  delivery.arm();

  // First request: both devices get 1 decision recorded, first response wins
  assert.equal(await delivery.deliver({ ...QUESTION, requestId: 'req-1' }, { timeoutMs: 500 }), 'approve');

  // Second request: both devices get 2nd decision recorded
  assert.equal(await delivery.deliver({ ...QUESTION, requestId: 'req-2' }, { timeoutMs: 500 }), 'approve');

  // Third request: both devices are now rate-limited (2 decisions each)
  // Should fail closed immediately without waiting
  const started = Date.now();
  const decision = await delivery.deliver({ ...QUESTION, requestId: 'req-3' }, { timeoutMs: 500 });
  const elapsed = Date.now() - started;

  assert.equal(decision, 'unavailable', 'all recipients rate-limited -> fail closed');
  assert.ok(elapsed < 200, `must fail closed promptly without waiting for timeout (waited ${elapsed}ms)`);
});

test('when all recipients are rate-limited after one round, delivery fails closed', async () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const device1 = registry.pair();
  const device2 = registry.pair();
  const device3 = registry.pair();
  // All three devices approve
  new PairedPhone(device1).attach(carrier, { behavior: 'approve' });
  new PairedPhone(device2).attach(carrier, { behavior: 'approve' });
  new PairedPhone(device3).attach(carrier, { behavior: 'approve' });

  // max 1 decision per minute per device
  const rateLimiter = new DecisionRateLimiter({ maxPerMinute: 1 });
  const delivery = new InMemoryDelivery({ carrier, registry, rateLimiter });
  delivery.arm();

  // First request: all 3 get 1 decision recorded, first response wins
  assert.equal(await delivery.deliver({ ...QUESTION, requestId: 'req-1' }, { timeoutMs: 500 }), 'approve');

  // Second request: all 3 are rate-limited (1 decision each from req-1)
  // Should fail closed immediately
  const started = Date.now();
  const decision = await delivery.deliver({ ...QUESTION, requestId: 'req-2' }, { timeoutMs: 500 });
  const elapsed = Date.now() - started;

  assert.equal(decision, 'unavailable', 'all recipients rate-limited -> fail closed');
  assert.ok(elapsed < 200, `must fail closed promptly without waiting for timeout (waited ${elapsed}ms)`);
});

test('rateLimiter with maxPerMinute <= 0 allows unlimited decisions', async () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const device = registry.pair();
  new PairedPhone(device).attach(carrier, { behavior: 'approve' });

  // maxPerMinute = 0 means unlimited
  const rateLimiter = new DecisionRateLimiter({ maxPerMinute: 0 });
  const delivery = new InMemoryDelivery({ carrier, registry, rateLimiter });
  delivery.arm();

  // Many requests should all succeed
  for (let i = 0; i < 15; i++) {
    assert.equal(await delivery.deliver({ ...QUESTION, requestId: `req-${i}` }, { timeoutMs: 500 }), 'approve');
  }
});

test('rateLimiter is optional; delivery works without it', async () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const device = registry.pair();
  new PairedPhone(device).attach(carrier, { behavior: 'approve' });

  // No rateLimiter passed
  const delivery = new InMemoryDelivery({ carrier, registry });
  delivery.arm();

  assert.equal(await delivery.deliver(QUESTION, { timeoutMs: 500 }), 'approve');
});

test('InMemoryDelivery constructor validates rateLimiter.checkAndRecord is a function', () => {
  const carrier = new InMemoryCarrier();
  const registry = new DeviceRegistry();

  assert.throws(
    () => new InMemoryDelivery({ carrier, registry, rateLimiter: { checkAndRecord: 'not-a-function' } }),
    /rateLimiter must expose checkAndRecord\(deviceId\) -> boolean/,
  );

  // null is explicitly allowed
  assert.doesNotThrow(() => new InMemoryDelivery({ carrier, registry, rateLimiter: null }));

  // Should not throw with valid rateLimiter
  const validLimiter = { checkAndRecord: (deviceId) => true };
  assert.doesNotThrow(() => new InMemoryDelivery({ carrier, registry, rateLimiter: validLimiter }));
});

// ---------------------------------------------------------------------------
// T3b: audit log integration
// ---------------------------------------------------------------------------

/** Creates a mock audit logger that collects entries in an array. */
function createMockAuditLogger() {
  const entries = [];
  return {
    entries,
    log(entry) {
      entries.push(entry);
      return Promise.resolve();
    },
  };
}

test('InMemoryDelivery logs audit entry on approve decision', async () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const device = registry.pair();
  new PairedPhone(device).attach(carrier, { behavior: 'approve' });
  
  const auditLogger = createMockAuditLogger();
  const delivery = new InMemoryDelivery({ carrier, registry, auditLogger });
  delivery.arm();

  await delivery.deliver(QUESTION, { timeoutMs: 500 });

  assert.equal(auditLogger.entries.length, 1);
  const entry = auditLogger.entries[0];
  assert.equal(entry.requestId, QUESTION.requestId);
  assert.equal(entry.toolName, QUESTION.toolName);
  assert.equal(entry.decision, 'approve');
  assert.equal(entry.deviceId, device.deviceId);
  assert.equal(entry.deviceName, undefined); // No device name set
  assert.equal(entry.outcome, 'allowed-once');
  assert.ok(entry.timestamp);
});

test('InMemoryDelivery logs audit entry on deny decision', async () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const device = registry.pair();
  new PairedPhone(device).attach(carrier, { behavior: 'deny' });
  
  const auditLogger = createMockAuditLogger();
  const delivery = new InMemoryDelivery({ carrier, registry, auditLogger });
  delivery.arm();

  await delivery.deliver(QUESTION, { timeoutMs: 500 });

  assert.equal(auditLogger.entries.length, 1);
  const entry = auditLogger.entries[0];
  assert.equal(entry.decision, 'deny');
  assert.equal(entry.outcome, 'rejected');
});

test('InMemoryDelivery logs audit entry on timeout', async () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const device = registry.pair();
  new PairedPhone(device).attach(carrier, { behavior: 'ignore' });
  
  const auditLogger = createMockAuditLogger();
  const delivery = new InMemoryDelivery({ carrier, registry, auditLogger });
  delivery.arm();

  await delivery.deliver(QUESTION, { timeoutMs: 30 });

  assert.equal(auditLogger.entries.length, 1);
  const entry = auditLogger.entries[0];
  assert.equal(entry.decision, 'timeout');
  assert.equal(entry.outcome, 'cancelled');
});

test('InMemoryDelivery logs audit entry on unavailable (no paired devices)', async () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  
  const auditLogger = createMockAuditLogger();
  const delivery = new InMemoryDelivery({ carrier, registry, auditLogger });
  delivery.arm();

  await delivery.deliver(QUESTION, { timeoutMs: 500 });

  assert.equal(auditLogger.entries.length, 1);
  const entry = auditLogger.entries[0];
  assert.equal(entry.decision, 'unavailable');
  assert.equal(entry.outcome, 'unavailable');
  assert.equal(entry.deviceId, '');
});

test('InMemoryDelivery logs audit entry on unavailable (replay)', async () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const device = registry.pair();
  new PairedPhone(device).attach(carrier, { behavior: 'approve' });
  
  const auditLogger = createMockAuditLogger();
  const delivery = new InMemoryDelivery({ carrier, registry, auditLogger });
  delivery.arm();

  // First delivery - approve
  await delivery.deliver(QUESTION, { timeoutMs: 500 });
  assert.equal(auditLogger.entries.length, 1);
  
  // Replay - should be unavailable
  await delivery.deliver(QUESTION, { timeoutMs: 500 });
  assert.equal(auditLogger.entries.length, 2);
  const entry = auditLogger.entries[1];
  assert.equal(entry.decision, 'unavailable');
  assert.equal(entry.outcome, 'unavailable');
});

test('InMemoryDelivery logs audit entry with deviceName when set', async () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const device = registry.register({ deviceId: 'named-device', key: 'test-key', deviceName: 'iPhone 15' });
  new PairedPhone(device).attach(carrier, { behavior: 'approve' });
  
  const auditLogger = createMockAuditLogger();
  const delivery = new InMemoryDelivery({ carrier, registry, auditLogger });
  delivery.arm();

  await delivery.deliver(QUESTION, { timeoutMs: 500 });

  assert.equal(auditLogger.entries.length, 1);
  const entry = auditLogger.entries[0];
  assert.equal(entry.deviceName, 'iPhone 15');
});

test('InMemoryDelivery audit logging is fire-and-forget (never blocks delivery)', async () => {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const device = registry.pair();
  new PairedPhone(device).attach(carrier, { behavior: 'approve' });
  
  // Audit logger that delays resolution
  let resolveLog;
  const auditLogger = {
    entries: [],
    log(entry) {
      this.entries.push(entry);
      return new Promise((resolve) => { resolveLog = resolve; });
    },
  };
  const delivery = new InMemoryDelivery({ carrier, registry, auditLogger });
  delivery.arm();

  const decisionPromise = delivery.deliver(QUESTION, { timeoutMs: 500 });
  
  // Delivery should complete even though audit log hasn't resolved
  const decision = await decisionPromise;
  assert.equal(decision, 'approve');
  
  // Now resolve the audit log
  resolveLog();
  await new Promise((r) => setTimeout(r, 10));
  
  assert.equal(auditLogger.entries.length, 1);
});

test('InMemoryDelivery constructor accepts auditLogger option', () => {
  const carrier = new InMemoryCarrier();
  const registry = new DeviceRegistry();
  const auditLogger = createMockAuditLogger();

  assert.doesNotThrow(() => new InMemoryDelivery({ carrier, registry, auditLogger }));
  assert.doesNotThrow(() => new InMemoryDelivery({ carrier, registry, auditLogger: null }));
  assert.doesNotThrow(() => new InMemoryDelivery({ carrier, registry }));
});
