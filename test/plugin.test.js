import test from 'node:test';
import assert from 'node:assert/strict';

import { apply, inject, resolveDecisionTtlMs } from '../src/plugin.js';
import { InMemoryCarrier } from '../src/delivery.js';
import { withDeadline } from './helpers.js';

const ESCALATION_REASON = 'escalate sandbox to danger-full-access: build';
const PAIRING = Object.freeze({ deviceId: 'phone-1', key: 'stand-in-key-1' });

function fakeCtx() {
  const calls = [];
  let offCalls = 0;
  const ctx = {
    on(event, listener, options) {
      calls.push({ event, listener, options });
      return () => {
        offCalls += 1;
      };
    },
  };
  return { ctx, calls, offCalls: () => offCalls };
}

/**
 * A carrier injected into the plugin: the in-memory behavior, plus the lifecycle
 * hooks an injected real carrier (ntfy) exposes. Records start/stop so the plugin
 * wiring can be asserted offline.
 */
class FakeCarrier {
  #inner = new InMemoryCarrier();
  starts = 0;
  stops = 0;

  subscribe(deviceId, handler) {
    return this.#inner.subscribe(deviceId, handler);
  }

  publish(wire, recipients) {
    return this.#inner.publish(wire, recipients);
  }

  onDecision(requestId, handler) {
    return this.#inner.onDecision(requestId, handler);
  }

  respond(deviceId, envelope) {
    return this.#inner.respond(deviceId, envelope);
  }

  start() {
    this.starts += 1;
  }

  stop() {
    this.stops += 1;
  }

  get subscriberCount() {
    return this.#inner.subscriberCount;
  }

  get pendingCount() {
    return this.#inner.pendingCount;
  }
}

// ---------------------------------------------------------------------------
// A pre-paired device grants an armed escalation; the answerer is prepended.
// ---------------------------------------------------------------------------
test('apply registers on approval/request with prepend and a pre-paired device grants an armed escalation', async () => {
  const { ctx, calls } = fakeCtx();
  const dispose = apply(ctx, {
    enabled: true,
    armed: true,
    timeoutMs: 40,
    pairing: PAIRING,
    phoneBehavior: 'approve',
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].event, 'approval/request');
  assert.equal(calls[0].options?.prepend, true, 'the phone answerer must be prepended');

  const outcome = await calls[0].listener(
    Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }),
    async () => 'next-not-called',
  );
  assert.equal(outcome, 'allowed-once');
  dispose();
});

test('the configured phone behaviour defaults to approve', async () => {
  const { ctx, calls } = fakeCtx();
  const dispose = apply(ctx, {
    enabled: true,
    armed: true,
    timeoutMs: 40,
    pairing: PAIRING,
  });

  const outcome = await calls[0].listener(
    Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }),
    async () => 'next-not-called',
  );
  assert.equal(outcome, 'allowed-once');
  dispose();
});

test('a deny behaviour rejects an armed escalation', async () => {
  const { ctx, calls } = fakeCtx();
  const dispose = apply(ctx, {
    enabled: true,
    armed: true,
    timeoutMs: 40,
    pairing: PAIRING,
    phoneBehavior: 'deny',
  });

  const outcome = await calls[0].listener(
    Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }),
    async () => 'next-not-called',
  );
  assert.equal(outcome, 'rejected');
  dispose();
});

// ---------------------------------------------------------------------------
// Carrier wiring: config.carrier is injected, started after pairing, stopped on
// dispose; config.ntfy selects the real carrier (created but never contacted here).
// ---------------------------------------------------------------------------
test('an injected carrier is used for delivery, started after pairing and stopped on dispose', async () => {
  const { ctx, calls } = fakeCtx();
  const carrier = new FakeCarrier();
  const control = apply(ctx, {
    enabled: true,
    armed: true,
    timeoutMs: 40,
    pairing: PAIRING,
    carrier,
  });

  assert.equal(carrier.starts, 1, 'the plugin must start the carrier once the device is paired');
  assert.equal(carrier.subscriberCount, 1, 'the paired scripted phone subscribed through the injected carrier');

  const outcome = await calls[0].listener(
    Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }),
    async () => 'next-not-called',
  );
  assert.equal(outcome, 'allowed-once', 'delivery must route through the injected carrier');

  control();
  control();
  assert.equal(carrier.stops, 1, 'dispose must stop the injected carrier exactly once');
  control();
});

test('a runtime pair starts an injected carrier; a later dispose stops it', () => {
  const { ctx } = fakeCtx();
  const carrier = new FakeCarrier();
  const control = apply(ctx, { enabled: true, carrier });

  assert.equal(carrier.starts, 0, 'no pairing yet: nothing to start');
  const identity = control.pair();
  assert.equal(carrier.starts, 1, 'pairing at runtime must start the carrier');

  control.attachPhone(identity);
  control();
  assert.equal(carrier.stops, 1);
});

test('carrier wiring rejects a malformed injected carrier or a non-object config.ntfy', () => {
  const { ctx } = fakeCtx();
  assert.throws(() => apply(ctx, { enabled: true, carrier: {} }), /carrier/);
  assert.throws(() => apply(ctx, { enabled: true, ntfy: 'https://ntfy.sh' }), /ntfy/);
});

test('config.ntfy builds and starts the ntfy carrier after pairing (offline fetch stub)', async () => {
  const { ctx } = fakeCtx();
  const originalFetch = globalThis.fetch;
  const requests = [];
  let resolveFirst;
  const firstRequest = new Promise((resolve) => {
    resolveFirst = resolve;
  });
  globalThis.fetch = async (url, init) => {
    requests.push({ url, init });
    resolveFirst();
    // An empty stream ends immediately; dispose() below cancels the reconnect loop.
    return new Response('', { status: 200 });
  };
  try {
    const control = apply(ctx, {
      enabled: true,
      armed: true,
      pairing: PAIRING,
      ntfy: { baseUrl: 'https://ntfy.example.test/' },
    });

    await withDeadline(firstRequest, 1_000);
    assert.match(
      requests[0].url,
      /^https:\/\/ntfy\.example\.test\/dsh-ra-d-[A-Za-z0-9_-]{22}\/json$/,
      'pairing must start the ntfy carrier on the derived decision topic',
    );
    assert.ok(requests[0].init.signal, 'the decision stream must be abortable so dispose can stop it');

    control();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// Pairing gates delivery: without a paired device the armed request fails closed.
// ---------------------------------------------------------------------------
test('armed without a paired device fails closed (rejected) and does not hang', async () => {
  const { ctx, calls } = fakeCtx();
  const dispose = apply(ctx, { enabled: true, armed: true, timeoutMs: 30 });

  const started = Date.now();
  const outcome = await withDeadline(
    calls[0].listener(
      Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }),
      async () => 'next-not-called',
    ),
    750,
  );
  const elapsed = Date.now() - started;

  assert.equal(outcome, 'rejected');
  assert.ok(elapsed < 750, `an unpaired armed request must fail closed promptly (waited ${elapsed}ms)`);
  dispose();
});

// ---------------------------------------------------------------------------
// Runtime pairing control surface (T2 demo): pair -> attach -> grant; revoke -> reject.
// ---------------------------------------------------------------------------
test('runtime pairing: pair -> attachPhone -> armed grant; revoke -> next request rejected', async () => {
  const { ctx, calls } = fakeCtx();
  const control = apply(ctx, { enabled: true, armed: true, timeoutMs: 40 });

  const payload = control.pair();
  control.attachPhone(payload, 'approve');
  assert.equal(control.isPaired(payload.deviceId), true);

  const granted = await calls[0].listener(
    Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }),
    async () => 'next-not-called',
  );
  assert.equal(granted, 'allowed-once');

  control.revoke(payload.deviceId);
  assert.equal(control.isPaired(payload.deviceId), false);

  const afterRevoke = await calls[0].listener(
    Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }),
    async () => 'delegated',
  );
  assert.equal(afterRevoke, 'rejected');
  control();
});

test('revokeAll from the control surface ends every pairing', async () => {
  const { ctx, calls } = fakeCtx();
  const control = apply(ctx, { enabled: true, armed: true, timeoutMs: 40 });
  const first = control.pair();
  const second = control.pair();
  control.attachPhone(first, 'approve');
  control.attachPhone(second, 'approve');
  assert.equal(control.pairedDevices().length, 2);

  control.revokeAll();
  assert.equal(control.pairedDevices().length, 0);

  const outcome = await calls[0].listener(
    Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }),
    async () => 'delegated',
  );
  assert.equal(outcome, 'rejected');
  control();
});

test('register() adopts an out-of-band identity and requires a key', () => {
  const { ctx } = fakeCtx();
  const control = apply(ctx, { enabled: true });

  assert.throws(() => control.register({ deviceId: 'phone-x' }), /key/);
  assert.throws(() => control.register({ deviceId: 'phone-x', key: '' }), /key/);

  const identity = control.register({ deviceId: 'phone-x', key: 'k-1' });
  assert.deepEqual(identity, { deviceId: 'phone-x', key: 'k-1' });
  assert.equal(control.isPaired('phone-x'), true);
  control();
});

// ---------------------------------------------------------------------------
// Disarmed or disabled wiring (T1 behavior preserved)
// ---------------------------------------------------------------------------
test('a disarmed plugin defers an escalation to next()', async () => {
  const { ctx, calls } = fakeCtx();
  const dispose = apply(ctx, {
    enabled: true,
    armed: false,
    pairing: PAIRING,
    phoneBehavior: 'approve',
  });

  const sentinel = 'deferred-to-local-ui';
  const outcome = await calls[0].listener(
    Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }),
    async () => sentinel,
  );
  assert.equal(outcome, sentinel);
  dispose();
});

test('dispose is idempotent and unregisters exactly once', () => {
  const { ctx, offCalls } = fakeCtx();
  const dispose = apply(ctx, { enabled: true, armed: false });
  dispose();
  dispose();
  assert.equal(offCalls(), 1);
});

test('dispose disarms the delivery, so a later request defers', async () => {
  const { ctx, calls, offCalls } = fakeCtx();
  const control = apply(ctx, { enabled: true, armed: true, pairing: PAIRING });
  control();
  control();
  assert.equal(offCalls(), 1);

  const outcome = await calls[0].listener(
    Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }),
    async () => 'delegated',
  );
  assert.equal(outcome, 'delegated', 'dispose must disarm the delivery');
});

test('a disabled plugin registers nothing', () => {
  const { ctx, calls } = fakeCtx();
  const dispose = apply(ctx, { enabled: false });
  assert.equal(calls.length, 0);
  dispose();
});

test('the plugin declares the approval service dependency', () => {
  assert.deepEqual(inject, ['approval']);
});

// ---------------------------------------------------------------------------
// Decision TTL: the phone must still be able to win a tap inside the window
// ---------------------------------------------------------------------------
test('resolveDecisionTtlMs covers the whole delivery window by default', () => {
  // The bug this guards: a 30 s decision TTL under a 60 s delivery timeout means
  // a tap at 40 s is signed, shown as "sent" on the phone, and then rejected by
  // the host as stale.
  assert.equal(resolveDecisionTtlMs({ timeoutMs: 60_000 }), 65_000);
  assert.equal(resolveDecisionTtlMs({ timeoutMs: 120_000 }), 125_000);
  assert.equal(resolveDecisionTtlMs(), 65_000, 'the default delivery timeout is still 60 s');
  assert.ok(resolveDecisionTtlMs({ timeoutMs: 60_000 }) > 60_000, 'the TTL must exceed the window it serves');

  // An explicit value wins, so an operator can still tighten it deliberately.
  assert.equal(resolveDecisionTtlMs({ timeoutMs: 60_000, ttlMs: 10_000 }), 10_000);
  assert.throws(() => resolveDecisionTtlMs({ ttlMs: 0 }), /ttlMs must be a positive number/);
  assert.throws(() => resolveDecisionTtlMs({ ttlMs: Number.NaN }));
});
