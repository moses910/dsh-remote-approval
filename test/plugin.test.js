import test from 'node:test';
import assert from 'node:assert/strict';

import { apply, inject, resolveDecisionTtlMs } from '../src/plugin.js';
import { InMemoryCarrier } from '../src/delivery.js';
import { withDeadline } from './helpers.js';

const ESCALATION_REASON = 'escalate sandbox to danger-full-access: build';
const PAIRING = Object.freeze({ deviceId: 'phone-1', key: 'stand-in-key-1' });
const PAIRING_WITH_NAME = Object.freeze({ deviceId: 'phone-1', key: 'stand-in-key-1', deviceName: 'Alice iPhone' });
const PAIRINGS_ARRAY = Object.freeze([
  { deviceId: 'phone-1', key: 'stand-in-key-1', deviceName: 'Alice iPhone' },
  { deviceId: 'phone-2', key: 'stand-in-key-2', deviceName: 'Bob iPad' },
]);

function fakeCtx({ services = {} } = {}) {
  const calls = [];
  let offCalls = 0;
  const ctx = {
    on(event, listener, options) {
      calls.push({ event, listener, options });
      return () => {
        offCalls += 1;
      };
    },
    get: (name) => services[name],
    // The production wiring acquires commands/systemPrompt through ctx.inject,
    // so the fake honours it (and runs the callback with the same services).
    inject(_deps, callback) {
      callback({ get: (name) => services[name] });
      return () => {};
    },
    fiber:
      services.entryId === undefined
        ? undefined
        : { entry: { options: { id: services.entryId } } },
  };
  return { ctx, calls, offCalls: () => offCalls };
}

/** A live volatile Config reference, as the Loader hands one to `apply`. */
function ref(initial) {
  return {
    value: initial,
    get() {
      return this.value;
    },
  };
}

/** Let the promise chain behind a fire-and-forget persist settle. */
async function tick() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

const escalation = () => Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON });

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
// Array pairing config (T1b): multiple pre-provisioned devices with deviceName
// ---------------------------------------------------------------------------
test('pairing as array registers multiple devices with deviceNames', async () => {
  const { ctx, calls } = fakeCtx();
  const control = apply(ctx, {
    enabled: true,
    armed: true,
    timeoutMs: 40,
    pairing: PAIRINGS_ARRAY,
    phoneBehavior: 'approve',
  });

  // Both devices should be paired
  assert.equal(control.isPaired('phone-1'), true);
  assert.equal(control.isPaired('phone-2'), true);
  assert.equal(control.pairedDevices().length, 2);

  // pairedDevicesWithNames should return rich objects
  const withNames = control.pairedDevicesWithNames();
  assert.equal(withNames.length, 2);
  assert.deepEqual(withNames.find(d => d.deviceId === 'phone-1')?.deviceName, 'Alice iPhone');
  assert.deepEqual(withNames.find(d => d.deviceId === 'phone-2')?.deviceName, 'Bob iPad');

  // First device grants
  const outcome = await calls[0].listener(
    Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }),
    async () => 'next-not-called',
  );
  assert.equal(outcome, 'allowed-once');
  control();
});

test('single pairing object still works (backward compat)', async () => {
  const { ctx, calls } = fakeCtx();
  const control = apply(ctx, {
    enabled: true,
    armed: true,
    timeoutMs: 40,
    pairing: PAIRING_WITH_NAME,
    phoneBehavior: 'approve',
  });

  assert.equal(control.isPaired('phone-1'), true);
  const withNames = control.pairedDevicesWithNames();
  assert.equal(withNames.length, 1);
  assert.deepEqual(withNames[0].deviceName, 'Alice iPhone');

  const outcome = await calls[0].listener(
    Object.freeze({ toolName: 'fs.write', reason: ESCALATION_REASON }),
    async () => 'next-not-called',
  );
  assert.equal(outcome, 'allowed-once');
  control();
});

test('pairing array with deviceName is passed to register control surface', async () => {
  const { ctx, calls } = fakeCtx();
  const control = apply(ctx, { enabled: true, armed: true, timeoutMs: 40 });

  // Register multiple via array - register() returns { deviceId, key } (deviceName stored internally)
  const identities = control.register({ deviceId: 'phone-a', key: 'k-a', deviceName: 'Device A' });
  assert.deepEqual(identities, { deviceId: 'phone-a', key: 'k-a' });

  // pairedDevicesWithNames includes the name
  const withNames = control.pairedDevicesWithNames();
  assert.ok(withNames.some(d => d.deviceId === 'phone-a' && d.deviceName === 'Device A'));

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
// Away mode: one live switch that routes escalations to the phone, persists
// through the settings service, and tells the model the owner has stepped away.
// ---------------------------------------------------------------------------
test('an away reference arms delivery and a volatile update disarms it live', async () => {
  const awayRef = ref(true);
  const untilRef = ref(0);
  const { ctx, calls } = fakeCtx();
  const control = apply(ctx, {
    enabled: true,
    away: awayRef,
    awayUntil: untilRef,
    timeoutMs: 40,
    pairing: PAIRING,
    phoneBehavior: 'approve',
  });

  const answerer = calls.find((call) => call.event === 'approval/request').listener;
  const volatile = calls.find((call) => call.event === 'loader/volatile-update');
  assert.ok(volatile, 'a live away reference must listen for committed config changes');

  assert.equal(await answerer(escalation(), async () => 'delegated'), 'allowed-once');

  awayRef.value = false;
  volatile.listener();
  assert.equal(control.away().on, false);
  assert.equal(await answerer(escalation(), async () => 'delegated'), 'delegated');
  control();
});

test('a written away:false wins over the legacy armed:true seed', async () => {
  const { ctx, calls } = fakeCtx();
  const control = apply(ctx, { enabled: true, armed: true, away: ref(false), timeoutMs: 40, pairing: PAIRING });

  const answerer = calls.find((call) => call.event === 'approval/request').listener;
  assert.equal(await answerer(escalation(), async () => 'delegated'), 'delegated');
  control();
});

test('schema-resolved empty optional objects mean "not configured", not a broken carrier', async () => {
  // A declared Config schema resolves an absent optional object to `{}`; the
  // plugin must read that as "no relay, no phone" rather than building an ntfy
  // carrier without an address or adopting an identity without a key.
  const { ctx, calls } = fakeCtx();
  const control = apply(ctx, { enabled: true, armed: true, timeoutMs: 30, pairing: {}, ntfy: {}, push: {} });

  const answerer = calls.find((call) => call.event === 'approval/request').listener;
  assert.equal(await answerer(escalation(), async () => 'delegated'), 'rejected');
  control();
});

test('an empty push object beside a configured relay means ping-only, not a load failure', () => {
  // The bug this guards: `push` absent resolves to `{}`, and the old check
  // treated any non-null push as configured, so `ntfy: { baseUrl }` alone threw.
  const { ctx } = fakeCtx();
  const control = apply(ctx, {
    enabled: true,
    ntfy: { baseUrl: 'https://ntfy.example.test/' },
    push: {},
    timeoutMs: 30,
  });
  control();
});

test('a relay object with a misspelled address is refused instead of silently going offline', () => {
  const { ctx } = fakeCtx();
  assert.throws(
    () => apply(ctx, { enabled: true, ntfy: { baseURL: 'https://ntfy.example.test/' }, timeoutMs: 30 }),
    /ntfy\.baseUrl/,
  );
});

test('a stale away deadline is persisted closed exactly once on load', async () => {
  const updates = [];
  const settings = {
    async update(ns, patch) {
      updates.push({ ns, patch });
    },
  };
  const { ctx } = fakeCtx({ services: { settings, entryId: 'dsh-remote-approval' } });
  const control = apply(ctx, {
    enabled: true,
    away: ref(true),
    awayUntil: ref(Date.now() - 1_000),
    timeoutMs: 30,
  });

  await tick();
  assert.deepEqual(updates, [
    { ns: 'dsh-remote-approval', patch: { away: false, awayUntil: 0 } },
  ]);
  assert.equal(control.away().on, false);
  control();
});

test('/away and /back register on the commands service and flip the persisted state', async (t) => {
  const registrations = [];
  const updates = [];
  const commands = {
    register(definition) {
      registrations.push(definition);
      return () => {
        const at = registrations.indexOf(definition);
        if (at >= 0) registrations.splice(at, 1);
      };
    },
  };
  const settings = {
    async update(ns, patch) {
      updates.push({ ns, patch });
    },
  };
  const { ctx } = fakeCtx({ services: { commands, settings, entryId: 'dsh-remote-approval' } });
  const control = apply(ctx, { enabled: true, timeoutMs: 30_000, pairing: PAIRING });
  t.after(() => control());

  assert.deepEqual(registrations.map((definition) => definition.name).sort(), ['away', 'back']);

  const away = registrations.find((definition) => definition.name === 'away');
  const awayResult = await away.handler({ rawInput: '30m' });
  assert.equal(awayResult.kind, 'success');
  assert.match(awayResult.text, /phone-1/, 'the success text names the target device');
  assert.match(awayResult.text, /30 s/, 'the success text states the fail-closed window');
  assert.equal(control.away().on, true);
  await tick();
  assert.equal(updates.at(-1).ns, 'dsh-remote-approval');
  assert.equal(updates.at(-1).patch.away, true);
  assert.ok(updates.at(-1).patch.awayUntil > Date.now());

  const back = registrations.find((definition) => definition.name === 'back');
  const backResult = await back.handler({ rawInput: '' });
  assert.equal(backResult.kind, 'success');
  assert.equal(control.away().on, false);
  await tick();
  assert.deepEqual(updates.at(-1).patch, { away: false, awayUntil: 0 });

  control();
  assert.deepEqual(registrations, [], 'dispose unregisters both commands');
});

test('an away prompt context is registered while away and disposed on return', async (t) => {
  const contexts = [];
  const systemPrompt = {
    context(definition) {
      const entry = { definition, disposed: false };
      contexts.push(entry);
      return () => {
        entry.disposed = true;
      };
    },
  };
  const awayRef = ref(true);
  const { ctx, calls } = fakeCtx({ services: { systemPrompt } });
  const control = apply(ctx, { enabled: true, away: awayRef, timeoutMs: 30_000 });
  t.after(() => control());

  assert.equal(contexts.length, 1);
  assert.match(contexts[0].definition.text(), /away from this computer/);
  assert.match(contexts[0].definition.text(), /30 s/);

  awayRef.value = false;
  calls.find((call) => call.event === 'loader/volatile-update').listener();
  assert.equal(contexts[0].disposed, true);
  control();
});

test('setAway and back are usable as a runtime control surface', async (t) => {
  const updates = [];
  const settings = {
    async update(ns, patch) {
      updates.push(patch);
    },
  };
  const { ctx } = fakeCtx({ services: { settings, entryId: 'dsh-remote-approval' } });
  const control = apply(ctx, { enabled: true, timeoutMs: 30_000 });
  t.after(() => control());

  const armed = await control.setAway(Date.now() + 60_000);
  assert.equal(armed.on, true);
  assert.equal(armed.persisted, true);
  assert.equal(updates.at(-1).away, true);

  const back = await control.back();
  assert.equal(back.on, false);
  assert.deepEqual(updates.at(-1), { away: false, awayUntil: 0 });
  control();
});

test('the away context registers from the plugin context even when inject never fires', async () => {
  // The bug this guards: registering the prompt from an injected child scope
  // left the agent prompt without the away line after a restart.
  const contexts = [];
  const systemPrompt = {
    context(definition) {
      const entry = { definition, disposed: false };
      contexts.push(entry);
      return () => {
        entry.disposed = true;
      };
    },
  };
  const awayRef = ref(true);
  const { ctx } = fakeCtx({ services: { systemPrompt } });
  ctx.inject = () => () => {};

  const control = apply(ctx, { enabled: true, away: awayRef, timeoutMs: 30_000 });
  assert.equal(contexts.length, 1);
  assert.match(contexts[0].definition.text(), /away from this computer/);
  control();
});

test('a volatile update after dispose cannot re-arm a torn-down plugin', async () => {
  // The bug this guards: the volatile listener outlived dispose(), so a late
  // settings commit re-armed delivery and registered a prompt context after the
  // approval answerer was gone.
  const updates = [];
  const settings = {
    async update(ns, patch) {
      updates.push(patch);
    },
  };
  const awayRef = ref(false);
  const { ctx, calls } = fakeCtx({ services: { settings, entryId: 'dsh-remote-approval' } });
  const control = apply(ctx, { enabled: true, away: awayRef, timeoutMs: 30_000 });
  const volatile = calls.find((call) => call.event === 'loader/volatile-update');

  control();
  awayRef.value = true;
  volatile.listener();

  assert.equal(control.away().on, false, 'a disposed plugin must not re-arm');
  await tick();
  assert.deepEqual(updates, [], 'a disposed plugin must not persist');
});

test('/back reports a runtime-only setting when the settings write is refused', async (t) => {
  const registrations = [];
  const commands = {
    register(definition) {
      registrations.push(definition);
      return () => {};
    },
  };
  const settings = {
    async update() {
      throw new Error('read-only document');
    },
  };
  const awayRef = ref(true);
  const { ctx } = fakeCtx({ services: { commands, settings, entryId: 'dsh-remote-approval' } });
  const control = apply(ctx, { enabled: true, away: awayRef, timeoutMs: 30_000 });
  t.after(() => control());

  const back = registrations.find((definition) => definition.name === 'back');
  const result = await back.handler({ rawInput: '' });
  assert.equal(result.kind, 'success');
  assert.match(result.text, /runtime-only/);
  assert.equal(control.away().on, false);
  control();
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
