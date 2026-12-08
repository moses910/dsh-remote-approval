/**
 * T5: the ntfy carrier behind the same carrier contract as InMemoryCarrier.
 *
 * Everything here runs offline: the carrier talks to an in-process fake
 * transport (topic pub/sub), and the HTTP transport is exercised against a stub
 * global `fetch` (no sockets). The delivery/phone layers stay unchanged and only
 * ever see sealed question wires and signed decision envelopes.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, createHash, randomBytes } from 'node:crypto';

import { topicFor, createNtfyCarrier, createHttpTransport, DEFAULT_PING_BODY, DEFAULT_PING_TITLE, notificationBody, notificationPayload } from '../src/carrier-ntfy.js';
import { InMemoryCarrier, InMemoryDelivery, PairedPhone } from '../src/delivery.js';
import { DeviceRegistry } from '../src/pairing.js';
import { createEnvelope, signEnvelope, verifyEnvelope } from '../src/decision.js';
import { openQuestion, sealQuestion } from '../src/seal.js';
import { generateVapidKeys } from '../src/webpush.js';
import { withDeadline } from './helpers.js';

const KEY = 'device-key-AKz9-secret-do-not-leak';

const QUESTION = Object.freeze({
  requestId: 'req-ntfy-1',
  toolName: 'fs.write',
  reason: 'escalate sandbox to danger-full-access: write the build output',
});

/**
 * An offline, in-process stand-in for ntfy: topics are plain pub/sub channels and
 * payloads stay exactly as the transport received them (JSON strings). Delivery
 * is synchronous, so a full escalation settles without any timers.
 */
class FakeTransport {
  /** @type {Map<string, Set<(payload: string) => void>>} */
  #topics = new Map();
  /** Every payload the carrier handed the transport, in order. @type {{ topic: string, payload: string, options?: Record<string, unknown> }[]} */
  published = [];
  /** Retained messages per topic, as ntfy keeps them for a later poll. @type {Map<string, string[]>} */
  #history = new Map();
  /** Deliver ntfy's `{ event: 'message', message }` shape instead of the raw string. */
  eventShape;

  /** @param {{ eventShape?: boolean }} [opts] */
  constructor({ eventShape = false } = {}) {
    this.eventShape = eventShape;
  }

  subscribe(topic, onMessage) {
    let handlers = this.#topics.get(topic);
    if (!handlers) {
      handlers = new Set();
      this.#topics.set(topic, handlers);
    }
    handlers.add(onMessage);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const current = this.#topics.get(topic);
      if (!current) return;
      current.delete(onMessage);
      if (current.size === 0) this.#topics.delete(topic);
    };
  }

  publish(topic, payload, options) {
    // `options` carries ntfy notification headers; keep the recorded shape
    // identical to before when a publish has none (question/decision posts).
    this.published.push(options === undefined ? { topic, payload } : { topic, payload, options });
    const history = this.#history.get(topic);
    if (history) history.push(payload);
    else this.#history.set(topic, [payload]);
    const handlers = this.#topics.get(topic);
    if (!handlers) return;
    const delivered = this.eventShape ? { event: 'message', topic, message: payload } : payload;
    for (const handler of [...handlers]) handler(delivered);
  }

  /**
   * ntfy's poll view of one topic: retained messages, oldest first.
   * @param {string} topic
   * @returns {Promise<Array<{ event: string, topic: string, message: string }>>}
   */
  async read(topic) {
    return (this.#history.get(topic) ?? []).map((message) => ({ event: 'message', topic, message }));
  }

  /** @returns {number} total subscriptions across all topics */
  get subscriberCount() {
    let count = 0;
    for (const handlers of this.#topics.values()) count += handlers.size;
    return count;
  }
}

// ---------------------------------------------------------------------------
// Topic derivation (the phone and T6 must mirror this exactly)
// ---------------------------------------------------------------------------
test('topicFor is deterministic and matches the documented formula', () => {
  const expected = `dsh-ra-q-${
    createHash('sha256').update(`remote-approval-topic|q|${KEY}`).digest('base64url').slice(0, 22)
  }`;
  assert.equal(topicFor('q', KEY), expected);
  assert.equal(topicFor('q', KEY), topicFor('q', KEY), 'topic derivation must be deterministic');
});

test('topicFor is ntfy-safe and never leaks a window of the pairing key', () => {
  const topics = [topicFor('q', KEY), topicFor('d', KEY)];
  for (const topic of topics) assert.match(topic, /^[A-Za-z0-9_-]+$/, `topic ${topic} must be ntfy-safe`);

  // The topic is 31 characters and the key is longer, so `topic.includes(KEY)`
  // can never be true. Check every 12-character window of the key instead:
  // no run of key material may survive into the derived topic.
  for (let start = 0; start + 12 <= KEY.length; start += 1) {
    const window = KEY.slice(start, start + 12);
    for (const topic of topics) {
      assert.ok(!topic.includes(window), `topic ${topic} must not contain key window ${window}`);
    }
  }
});

test('topicFor is distinct per kind and per key', () => {
  assert.notEqual(topicFor('q', KEY), topicFor('d', KEY), 'question and decision topics must differ');
  assert.notEqual(topicFor('q', KEY), topicFor('q', `${KEY}-other`), 'different keys must derive different topics');
  assert.notEqual(topicFor('d', KEY), topicFor('d', `${KEY}-other`));
});

// ---------------------------------------------------------------------------
// Host mode: publish sealed wires, route incoming decision envelopes
// ---------------------------------------------------------------------------
test("host publish sends each recipient's wire to that device's question topic", () => {
  const registry = new DeviceRegistry();
  const device = registry.pair();
  const transport = new FakeTransport();
  const carrier = createNtfyCarrier({ transport, registry });
  const wire = Object.freeze({ v: 1, kind: 'question', sentAt: 1, iv: 'iv', tag: 'tag', data: 'data' });

  carrier.publish(wire, [device.deviceId]);

  assert.deepEqual(transport.published, [
    { topic: topicFor('q', device.key), payload: JSON.stringify(wire) },
  ]);
});

test('host publish fails closed for devices with no key and rejects a non-iterable recipient list', () => {
  const registry = new DeviceRegistry();
  const device = registry.pair();
  const transport = new FakeTransport();
  const carrier = createNtfyCarrier({ transport, registry });

  registry.revoke(device.deviceId);
  carrier.publish({ v: 1, kind: 'question' }, [device.deviceId]);
  assert.deepEqual(transport.published, [], 'a revoked device must not be addressed');

  assert.throws(() => carrier.publish({ v: 1, kind: 'question' }, null), TypeError);
});

test('host start() subscribes to every paired decision topic and routes envelopes by requestId', () => {
  const registry = new DeviceRegistry();
  const first = registry.pair();
  const second = registry.pair();
  const transport = new FakeTransport();
  const carrier = createNtfyCarrier({ transport, registry });

  const stop = carrier.start();
  assert.equal(carrier.subscriberCount, 2, 'one decision-topic subscription per paired device');
  carrier.start();
  assert.equal(carrier.subscriberCount, 2, 'start() must not stack duplicate subscriptions');

  const seen = [];
  const off = carrier.onDecision('req-a', (deviceId, envelope) => seen.push({ deviceId, envelope }));
  assert.equal(carrier.pendingCount, 1);

  const envelope = signEnvelope(first.key, createEnvelope({ requestId: 'req-a', decision: 'approve' }));
  transport.publish(topicFor('d', first.key), JSON.stringify(envelope));
  assert.equal(seen.length, 1, 'a decision envelope must settle its request');
  assert.equal(seen[0].deviceId, first.deviceId);
  assert.deepEqual(seen[0].envelope, envelope);

  // A foreign request id and garbage on the topic are ignored, not thrown.
  assert.doesNotThrow(() => {
    transport.publish(topicFor('d', second.key), JSON.stringify(
      signEnvelope(second.key, createEnvelope({ requestId: 'req-foreign', decision: 'deny' })),
    ));
    transport.publish(topicFor('d', second.key), '{not json');
  });
  assert.equal(seen.length, 1, 'only the registered request may settle');

  off();
  assert.equal(carrier.pendingCount, 0);
  stop();
  assert.equal(carrier.subscriberCount, 0, 'stop() must close every decision subscription');
  assert.equal(transport.subscriberCount, 0);
});

test('a device paired after start() still resolves approve (lazy decision subscription)', async () => {
  const registry = new DeviceRegistry();
  const transport = new FakeTransport();
  const hostCarrier = createNtfyCarrier({ transport, registry });

  const stop = hostCarrier.start();
  assert.equal(hostCarrier.subscriberCount, 0, 'nothing to subscribe before any device is paired');

  // The device arrives AFTER start(): no explicit re-start() happens from here on.
  const device = registry.pair();
  const phoneCarrier = createNtfyCarrier({ transport, identity: device });
  const attention = new PairedPhone(device).attach(phoneCarrier, { behavior: 'approve' });
  const delivery = new InMemoryDelivery({ carrier: hostCarrier, registry });
  delivery.arm();
  try {
    assert.equal(
      await delivery.deliver({ ...QUESTION, requestId: 'req-pair-after-start' }, { timeoutMs: 500 }),
      'approve',
      'publish()/onDecision() must lazily subscribe the newly paired device decision topic',
    );
    assert.equal(hostCarrier.subscriberCount, 1, 'exactly one lazily ensured decision subscription');
  } finally {
    attention();
    stop();
  }
  assert.equal(hostCarrier.subscriberCount, 0);
});

// ---------------------------------------------------------------------------
// Carrier independence: the unmodified delivery/phone layers over ntfy
// ---------------------------------------------------------------------------
/**
 * The same escalation flow as `test/delivery.test.js`, but the carrier is the
 * ntfy adapter over the fake in-process transport. The delivery and phone layers
 * are untouched: only the carrier implementation changes.
 */
function ntfySetup({ behavior = 'approve' } = {}) {
  const registry = new DeviceRegistry();
  const transport = new FakeTransport();
  const device = registry.pair();
  const hostCarrier = createNtfyCarrier({ transport, registry });
  const phoneCarrier = createNtfyCarrier({ transport, identity: device });
  const attention = new PairedPhone(device).attach(phoneCarrier, { behavior });
  const stop = hostCarrier.start();
  const delivery = new InMemoryDelivery({ carrier: hostCarrier, registry });
  delivery.arm();

  return {
    registry,
    transport,
    device,
    hostCarrier,
    phoneCarrier,
    delivery,
    teardown() {
      attention();
      stop();
    },
  };
}

/** The exact same flow over the in-memory carrier, for behavior parity. */
function memorySetup({ behavior = 'approve' } = {}) {
  const registry = new DeviceRegistry();
  const carrier = new InMemoryCarrier();
  const device = registry.pair();
  const attention = new PairedPhone(device).attach(carrier, { behavior });
  const delivery = new InMemoryDelivery({ carrier, registry });
  delivery.arm();
  return { registry, carrier, device, delivery, teardown: attention };
}

test('a full escalation over the ntfy carrier resolves approve', async () => {
  const { delivery, teardown } = ntfySetup({ behavior: 'approve' });
  try {
    assert.equal(await delivery.deliver(QUESTION, { timeoutMs: 500 }), 'approve');
  } finally {
    teardown();
  }
});

test('delivery behavior over ntfy matches InMemoryCarrier', async () => {
  const outcomes = async (setup) => {
    const results = [];
    for (const behavior of ['approve', 'deny', 'ignore']) {
      const { delivery, teardown } = setup({ behavior });
      try {
        results.push(await delivery.deliver(
          { ...QUESTION, requestId: `req-${behavior}` },
          { timeoutMs: 40 },
        ));
      } finally {
        teardown();
      }
    }
    return results;
  };

  const overNtfy = await outcomes(ntfySetup);
  const inMemory = await outcomes(memorySetup);

  assert.deepEqual(overNtfy, ['approve', 'deny', 'timeout'], 'the ntfy carrier must route both decisions and the ignore timeout');
  assert.deepEqual(overNtfy, inMemory, 'delivery behavior over ntfy must match InMemoryCarrier exactly');
});

test('the fake transport only ever carries a sealed wire and a signed envelope', async () => {
  const { transport, device, delivery, teardown } = ntfySetup({ behavior: 'approve' });
  try {
    assert.equal(await delivery.deliver(QUESTION, { timeoutMs: 500 }), 'approve');
  } finally {
    teardown();
  }

  const questionPayloads = transport.published.filter(({ topic }) => topic === topicFor('q', device.key));
  const decisionPayloads = transport.published.filter(({ topic }) => topic === topicFor('d', device.key));
  assert.equal(questionPayloads.length, 1, 'exactly one sealed question crossed the transport');
  assert.equal(decisionPayloads.length, 1, 'exactly one signed envelope crossed the transport');

  // The question wire is sealed: no plaintext operation detail or key on the wire.
  const wire = JSON.parse(questionPayloads[0].payload);
  const serialized = questionPayloads[0].payload;
  for (const plaintext of [QUESTION.requestId, QUESTION.toolName, QUESTION.reason, device.key]) {
    assert.ok(!serialized.includes(plaintext), `the ntfy payload must not expose ${plaintext}`);
  }
  assert.deepEqual(Object.keys(wire).sort(), ['data', 'iv', 'kind', 'sentAt', 'tag', 'v']);
  assert.deepEqual(openQuestion(device.key, wire), QUESTION, 'only the paired key opens the wire');

  // The decision envelope is signed by the phone and verifies with the device key.
  const envelope = JSON.parse(decisionPayloads[0].payload);
  assert.equal(envelope.requestId, QUESTION.requestId);
  assert.equal(envelope.decision, 'approve');
  assert.deepEqual(verifyEnvelope(device.key, envelope, { now: Date.now() }), { ok: true });
  assert.deepEqual(
    verifyEnvelope('not-the-device-key', envelope, { now: Date.now() }),
    { ok: false, reason: 'signature' },
    'only the paired device key may verify the envelope',
  );
});

test('phone mode subscribes to its question topic, parses wires and ignores noise', () => {
  const registry = new DeviceRegistry();
  const device = registry.pair();
  const transport = new FakeTransport();
  const phoneCarrier = createNtfyCarrier({ transport, identity: device });
  const wires = [];
  const unsubscribe = phoneCarrier.subscribe(device.deviceId, (wire) => wires.push(wire));

  transport.publish(topicFor('q', device.key), JSON.stringify({ v: 1, kind: 'question', sentAt: 2, iv: 'a', tag: 'b', data: 'c' }));
  transport.publish(topicFor('d', device.key), JSON.stringify({ requestId: 'req-foreign' }));
  transport.publish(topicFor('q', device.key), '{not json');
  transport.publish('dsh-ra-q-someone-else', JSON.stringify({ v: 1, kind: 'question' }));

  assert.deepEqual(wires, [{ v: 1, kind: 'question', sentAt: 2, iv: 'a', tag: 'b', data: 'c' }]);
  assert.equal(phoneCarrier.subscriberCount, 1);

  unsubscribe();
  unsubscribe();
  assert.equal(phoneCarrier.subscriberCount, 0, 'unsubscribe must be idempotent');
  assert.equal(transport.subscriberCount, 0);
});

test("the real ntfy event shape ({ event: 'message', message }) flows through host start() and phone subscribe()", () => {
  const registry = new DeviceRegistry();
  const device = registry.pair();
  const transport = new FakeTransport({ eventShape: true });
  const hostCarrier = createNtfyCarrier({ transport, registry });
  const phoneCarrier = createNtfyCarrier({ transport, identity: device });

  const wires = [];
  const unsubscribe = phoneCarrier.subscribe(device.deviceId, (wire) => wires.push(wire));
  const stop = hostCarrier.start();
  const seen = [];
  hostCarrier.onDecision('req-eventshape', (deviceId, envelope) => seen.push({ deviceId, envelope }));

  const wire = { v: 1, kind: 'question', sentAt: 3, iv: 'YWFh', tag: 'YmJi', data: 'Y2Nj' };
  hostCarrier.publish(wire, [device.deviceId]);
  assert.deepEqual(wires, [wire], 'phone subscribe() must unwrap ntfy\'s message field');

  const envelope = signEnvelope(device.key, createEnvelope({ requestId: 'req-eventshape', decision: 'approve' }));
  phoneCarrier.respond(device.deviceId, envelope);
  assert.equal(seen.length, 1, 'host start() must unwrap ntfy\'s message field too');
  assert.equal(seen[0].deviceId, device.deviceId);
  assert.deepEqual(seen[0].envelope, envelope);

  unsubscribe();
  stop();
  assert.equal(transport.subscriberCount, 0);
});

// ---------------------------------------------------------------------------
// The real ntfy HTTP transport (exercised offline against a stubbed fetch)
// ---------------------------------------------------------------------------
test('createHttpTransport publishes with a POST to baseUrl/topic', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response('', { status: 200 });
  };
  try {
    const transport = createHttpTransport({ baseUrl: 'https://ntfy.example.test/' });
    assert.equal(await transport.publish('dsh-ra-q-abc', '{"v":1}'), true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://ntfy.example.test/dsh-ra-q-abc', 'a trailing baseUrl slash must not double up');
    assert.equal(calls[0].init.method, 'POST');
    assert.equal(calls[0].init.body, '{"v":1}');

    await transport.publish('dsh-ra-d-abc', '{"requestId":"req-a"}');
    assert.equal(calls[1].url, 'https://ntfy.example.test/dsh-ra-d-abc');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('createHttpTransport defaults to ntfy.sh and reports a failed POST without throwing', async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(url);
    return new Response('rate limited', { status: 429 });
  };
  try {
    const transport = createHttpTransport();
    assert.equal(await transport.publish('topic', 'payload'), false, 'a non-2xx POST must resolve false, not throw');
    assert.equal(urls[0], 'https://ntfy.sh/topic');

    globalThis.fetch = async () => {
      throw new Error('offline');
    };
    assert.equal(await transport.publish('topic', 'payload'), false, 'a network failure must resolve false, not throw');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('createHttpTransport streams NDJSON and calls onMessage for message events only', async () => {
  const originalFetch = globalThis.fetch;
  let requested = null;
  globalThis.fetch = async (url, init) => {
    requested = { url, init };
    const ndjson = [
      JSON.stringify({ event: 'keepalive', topic: 'dsh-ra-d-x' }),
      JSON.stringify({ event: 'open', topic: 'dsh-ra-d-x' }),
      JSON.stringify({ event: 'message', topic: 'dsh-ra-d-x', message: '{"requestId":"req-a"}' }),
    ].join('\n') + '\n';
    return new Response(ndjson, { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
  };
  try {
    const transport = createHttpTransport({ baseUrl: 'https://ntfy.example.test' });
    const messages = [];
    let received;
    const gotOne = new Promise((resolve) => {
      received = resolve;
    });
    const unsubscribe = transport.subscribe('dsh-ra-d-x', (message) => {
      messages.push(message);
      received();
    });

    await gotOne;
    assert.equal(requested.url, 'https://ntfy.example.test/dsh-ra-d-x/json', 'subscribe must read the NDJSON stream');
    assert.ok(requested.init.signal, 'the stream must be opened with an AbortSignal');

    assert.equal(messages.length, 1, 'keepalive/open events must not reach the consumer');
    assert.equal(messages[0].event, 'message');
    assert.equal(messages[0].message, '{"requestId":"req-a"}');

    unsubscribe();
    unsubscribe();
    assert.equal(requested.init.signal.aborted, true, 'unsubscribe must abort the stream');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('createHttpTransport re-opens an ended NDJSON stream with bounded backoff until unsubscribed', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  const controllerUrls = [];
  globalThis.fetch = async (url) => {
    controllerUrls.push(url);
    calls += 1;
    if (calls === 1) {
      // The stream ends immediately (network drop / idle timeout): reconnect.
      return new Response('', { status: 200 });
    }
    const line = JSON.stringify({ event: 'message', topic: 'dsh-ra-d-x', message: '{"requestId":"req-backoff"}' });
    return new Response(`${line}\n`, { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
  };
  try {
    const transport = createHttpTransport({ baseUrl: 'https://ntfy.example.test' });
    /** @type {(() => void) | null} */
    let unsubscribe = null;
    try {
      let received;
      const gotReconnect = new Promise((resolve) => {
        received = resolve;
      });
      unsubscribe = transport.subscribe('dsh-ra-d-x', () => received());
      await withDeadline(gotReconnect, 2_000);

      assert.equal(calls, 2, 'the transport must re-open the stream after it ends');
      assert.deepEqual(controllerUrls, [
        'https://ntfy.example.test/dsh-ra-d-x/json',
        'https://ntfy.example.test/dsh-ra-d-x/json',
      ]);

      // After unsubscribe the retry loop must stop dead: no more fetches, no timers.
      unsubscribe();
      const callsAtUnsubscribe = calls;
      globalThis.fetch = async () => {
        calls += 1;
        return new Response('');
      };
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(calls, callsAtUnsubscribe, 'unsubscribe must cancel the reconnect loop');
    } finally {
      unsubscribe?.();
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// Wake ping: the ntfy app's OS notification, carrying no operation detail
// ---------------------------------------------------------------------------
test('a host publish with ping enabled posts a contentless notification to the ping topic', async () => {
  const registry = new DeviceRegistry();
  const device = registry.register({ deviceId: 'device-ping', key: KEY });
  const transport = new FakeTransport();
  const carrier = createNtfyCarrier({
    transport,
    registry,
    ping: { click: 'https://approver.example.test/phone/' },
  });

  carrier.publish(sealQuestion(KEY, QUESTION), [device.deviceId]);
  // The data plane and the alert plane are separate calls: publishing a sealed wire
  // must not notify on its own, or delivery would have no say in what is announced.
  assert.equal(
    transport.published.filter(({ topic }) => topic === topicFor('p', KEY)).length,
    0,
    'publish() alone must not notify',
  );

  await carrier.notify(device.deviceId, QUESTION);

  const questionPosts = transport.published.filter(({ topic }) => topic === topicFor('q', KEY));
  const pingPosts = transport.published.filter(({ topic }) => topic === topicFor('p', KEY));
  assert.equal(questionPosts.length, 1, 'the sealed question still goes to the question topic');
  assert.equal(pingPosts.length, 1, 'exactly one wake ping per notification');
  assert.equal(pingPosts[0].payload, DEFAULT_PING_BODY);
  assert.equal(pingPosts[0].options.title, DEFAULT_PING_TITLE);
  assert.equal(pingPosts[0].options.click, 'https://approver.example.test/phone/');
  assert.equal(pingPosts[0].options.priority, 'high');
  assert.deepEqual(pingPosts[0].options.tags, ['warning']);

  // The whole point: the notification is a doorbell, not a leak.
  const pingWire = JSON.stringify(pingPosts[0]);
  for (const secret of [QUESTION.toolName, 'danger-full-access', 'write the build output', KEY, QUESTION.requestId]) {
    assert.ok(!pingWire.includes(secret), `the wake ping must not carry ${secret}`);
  }
});

test('notify() includes deviceName in wake ping title and body when device has a name', async () => {
  const registry = new DeviceRegistry();
  const device = registry.register({ deviceId: 'device-named', key: KEY, deviceName: 'iPhone 15 Pro' });
  const transport = new FakeTransport();
  const carrier = createNtfyCarrier({
    transport,
    registry,
    ping: { click: 'https://approver.example.test/phone/' },
  });

  await carrier.notify(device.deviceId, QUESTION);

  const pingPosts = transport.published.filter(({ topic }) => topic === topicFor('p', KEY));
  assert.equal(pingPosts.length, 1, 'exactly one wake ping per notification');
  assert.equal(pingPosts[0].options.title, 'DSH approval requested (iPhone 15 Pro)', 'title includes deviceName');
  assert.equal(
    pingPosts[0].payload,
    'A sandbox escalation is waiting for your decision on iPhone 15 Pro. Open the approver to review it.',
    'body includes deviceName'
  );
});

test('notify() falls back to default title/body when device has no name (backward compat)', async () => {
  const registry = new DeviceRegistry();
  const device = registry.register({ deviceId: 'device-unnamed', key: KEY });
  const transport = new FakeTransport();
  const carrier = createNtfyCarrier({
    transport,
    registry,
    ping: { click: 'https://approver.example.test/phone/' },
  });

  await carrier.notify(device.deviceId, QUESTION);

  const pingPosts = transport.published.filter(({ topic }) => topic === topicFor('p', KEY));
  assert.equal(pingPosts.length, 1);
  assert.equal(pingPosts[0].options.title, DEFAULT_PING_TITLE, 'title falls back to default');
  assert.equal(pingPosts[0].payload, DEFAULT_PING_BODY, 'body falls back to default');
});

test('notificationPayload includes deviceName in title and deviceName field when provided', () => {
  const payload = notificationPayload(QUESTION, 'Pixel 8', 'https://approver.example.test/');
  assert.equal(payload.title, 'DSH approval requested (Pixel 8)');
  assert.equal(payload.deviceName, 'Pixel 8');
  assert.equal(payload.body, notificationBody(QUESTION));
  assert.equal(payload.requestId, QUESTION.requestId);
  assert.equal(payload.url, 'https://approver.example.test/');
});

test('notificationPayload falls back to default title and omits deviceName when not provided', () => {
  const payload = notificationPayload(QUESTION, undefined, 'https://approver.example.test/');
  assert.equal(payload.title, DEFAULT_PING_TITLE);
  assert.equal(payload.deviceName, undefined);
  assert.equal(payload.body, notificationBody(QUESTION));
  assert.equal(payload.requestId, QUESTION.requestId);
  assert.equal(payload.url, 'https://approver.example.test/');
});

test('notificationPayload handles missing question fields gracefully', () => {
  const payload = notificationPayload({}, 'Test Device', undefined);
  assert.equal(payload.title, 'DSH approval requested (Test Device)');
  assert.equal(payload.deviceName, 'Test Device');
  assert.equal(payload.body, '(tool not named)');
  assert.equal(payload.requestId, undefined);
  assert.equal(payload.url, undefined);
});

test('ping can be switched off, and phone mode refuses to own one', async () => {
  const registry = new DeviceRegistry();
  const device = registry.register({ deviceId: 'device-quiet', key: KEY });
  const transport = new FakeTransport();
  const carrier = createNtfyCarrier({ transport, registry, ping: false });

  carrier.publish(sealQuestion(KEY, QUESTION), [device.deviceId]);
  await carrier.notify(device.deviceId, QUESTION);
  assert.equal(
    transport.published.filter(({ topic }) => topic === topicFor('p', KEY)).length,
    0,
    'ping: false must publish no wake notification',
  );

  assert.throws(
    () => createNtfyCarrier({ transport, identity: { deviceId: 'x', key: KEY }, ping: {} }),
    /ping is host mode only/,
  );
  assert.throws(() => createNtfyCarrier({ transport, registry, ping: 'yes' }), /ping must be false or an object/);
  assert.throws(() => createNtfyCarrier({ transport, registry, ping: { click: 42 } }), /ping.click must be a string/);
});

test('createHttpTransport forwards ntfy notification headers, and none for a bare publish', async () => {
  const originalFetch = globalThis.fetch;
  /** @type {{ url: string, init: RequestInit }[]} */
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return new Response('', { status: 200 });
  };
  try {
    const transport = createHttpTransport({ baseUrl: 'https://ntfy.example.test' });
    await transport.publish('dsh-ra-p-x', DEFAULT_PING_BODY, {
      title: 'DSH approval requested',
      click: 'https://approver.example.test/',
      priority: 'high',
      tags: ['warning'],
    });
    assert.deepEqual(calls[0].init.headers, {
      Title: 'DSH approval requested',
      Click: 'https://approver.example.test/',
      Priority: 'high',
      Tags: 'warning',
    });

    await transport.publish('dsh-ra-q-x', '{"v":1}');
    assert.deepEqual(calls[1].init.headers, {}, 'a sealed question must not gain notification headers');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// Alert plane: Web Push to the approver's own service worker
// ---------------------------------------------------------------------------
test('notificationBody shows the tool and justification without the DSH preamble', () => {
  assert.equal(
    notificationBody({ toolName: 'fs.write', reason: 'escalate sandbox to danger-full-access: write the release artifact' }),
    'fs.write \u2014 write the release artifact',
  );
  assert.equal(notificationBody({ toolName: 'fs.write' }), 'fs.write');
  assert.equal(notificationBody({}), '(tool not named)');
  assert.equal(notificationBody(null), '(tool not named)');
  const long = notificationBody({ toolName: 'shell', reason: 'escalate sandbox to danger-full-access: ' + 'x'.repeat(400) });
  assert.ok(long.length <= 160, 'a lock-screen line must stay short');
  assert.ok(long.endsWith('\u2026'), 'an over-long justification is elided, not cut mid-word silently');
});

test('a stored subscription turns notify() into one encrypted push, and nothing else', async () => {
  const registry = new DeviceRegistry();
  const device = registry.register({ deviceId: 'device-push', key: KEY });
  const transport = new FakeTransport();
  const vapid = generateVapidKeys();
  const carrier = createNtfyCarrier({ transport, registry, ping: false, push: { vapid } });
  carrier.start();

  // Nothing published yet: notify must be a no-op, not an error.
  const originalFetch = globalThis.fetch;
  /** @type {{ url: string, init: RequestInit }[]} */
  const pushes = [];
  globalThis.fetch = async (url, init) => {
    pushes.push({ url, init });
    return new Response('', { status: 201 });
  };
  try {
    await carrier.notify(device.deviceId, QUESTION);
    assert.equal(pushes.length, 0, 'no subscription on file means no push');
    assert.equal(carrier.pushSubscriptionCount, 0);

    // The page publishes its subscription on topicFor('s').
    const receiver = createECDH('prime256v1');
    receiver.generateKeys();
    transport.publish(
      topicFor('s', KEY),
      JSON.stringify({
        deviceId: device.deviceId,
        subscription: {
          endpoint: 'https://push.example.test/push/abc',
          keys: { p256dh: receiver.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
        },
      }),
    );
    assert.equal(carrier.pushSubscriptionCount, 1, 'the subscription is stored against the device');

    await carrier.notify(device.deviceId, QUESTION);
    assert.equal(pushes.length, 1, 'exactly one push per notification');
    assert.equal(pushes[0].url, 'https://push.example.test/push/abc');
    const headers = /** @type {Record<string, string>} */ (pushes[0].init.headers);
    assert.equal(headers['Content-Encoding'], 'aes128gcm');
    assert.match(String(headers.Authorization), /^vapid t=/);

    // The push body is the encrypted record: the operation must not be readable in it.
    const body = /** @type {Buffer} */ (pushes[0].init.body);
    for (const secret of [QUESTION.toolName, 'danger-full-access', KEY]) {
      assert.ok(!body.toString('latin1').includes(secret), `the push must not expose ${secret}`);
    }
    assert.ok(body.length > 86, 'the record carries the 86-octet header plus ciphertext');

    // A push service that says the subscription is gone makes the carrier forget it.
    globalThis.fetch = async () => new Response('gone', { status: 410 });
    await carrier.notify(device.deviceId, QUESTION);
    assert.equal(carrier.pushSubscriptionCount, 0, 'a 410 drops the dead subscription');
  } finally {
    globalThis.fetch = originalFetch;
    carrier.stop();
  }
});

test('a decision already on the relay is accepted even when the stream stays silent', async () => {
  // The bug this guards: a long-lived NDJSON stream can stop delivering without
  // erroring, so a valid decision sat on the relay while the host timed out.
  const registry = new DeviceRegistry();
  const device = registry.register({ deviceId: 'device-poll', key: KEY });
  const transport = new FakeTransport();
  // Simulate the dead stream: subscription callbacks never fire, history still reads.
  transport.subscribe = () => () => {};

  const carrier = createNtfyCarrier({ transport, registry, pin: undefined, ping: false });
  const delivery = new InMemoryDelivery({ carrier, registry, ttlMs: 30_000 });
  delivery.arm();
  carrier.start();

  const requestId = 'poll-1';
  const envelope = signEnvelope(KEY, createEnvelope({ requestId, decision: 'approve' }));
  transport.publish(topicFor('d', KEY), JSON.stringify(envelope));

  const decision = await withDeadline(
    delivery.deliver({ requestId, toolName: 'fs.write', reason: 'poll fallback' }, { timeoutMs: 2_000 }),
    5_000,
  );
  assert.equal(decision, 'approve');
  assert.equal(device.deviceId, 'device-poll');
  carrier.stop();
});

test('notify reads a retained subscription when the live topic stayed silent', async () => {
  // The bug this guards: the host learns subscriptions only from the live topic
  // stream. If that stream is quiet (the same failure that lost decisions), a
  // question raised before the next page load produced no notification at all.
  const registry = new DeviceRegistry();
  const device = registry.register({ deviceId: 'device-late-sub', key: KEY });
  const transport = new FakeTransport();
  transport.subscribe = () => () => {};

  const carrier = createNtfyCarrier({ transport, registry, ping: false, push: { vapid: generateVapidKeys() } });
  const originalFetch = globalThis.fetch;
  const pushes = [];
  globalThis.fetch = async (url, init) => {
    pushes.push({ url, init });
    return new Response('', { status: 201 });
  };
  try {
    carrier.start();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(carrier.pushSubscriptionCount, 0, 'nothing retained yet');

    const receiver = createECDH('prime256v1');
    receiver.generateKeys();
    transport.publish(
      topicFor('s', KEY),
      JSON.stringify({
        subscription: {
          endpoint: 'https://push.example.test/late',
          keys: { p256dh: receiver.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
        },
      }),
    );
    assert.equal(carrier.pushSubscriptionCount, 0, 'the silent stream learns nothing');

    await carrier.notify(device.deviceId, QUESTION);
    assert.equal(pushes.length, 1, 'notify reads the retained endpoint instead of skipping');
    assert.equal(pushes[0].url, 'https://push.example.test/late');
  } finally {
    globalThis.fetch = originalFetch;
    carrier.stop();
  }
});

test('a dead endpoint is replaced from retained history and retried once', async () => {
  const registry = new DeviceRegistry();
  const device = registry.register({ deviceId: 'device-dead-sub', key: KEY });
  const transport = new FakeTransport();
  transport.subscribe = () => () => {};
  const receiver = createECDH('prime256v1');
  receiver.generateKeys();
  const keys = {
    p256dh: receiver.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  };

  // The dead endpoint is what the host starts with; the fresh one arrives later
  // while the live stream is silent, so only history can reveal it.
  transport.publish(topicFor('s', KEY), JSON.stringify({ subscription: { endpoint: 'https://push.example.test/dead', keys } }));

  const carrier = createNtfyCarrier({ transport, registry, ping: false, push: { vapid: generateVapidKeys() } });
  const originalFetch = globalThis.fetch;
  const pushes = [];
  globalThis.fetch = async (url, init) => {
    pushes.push({ url, init });
    return url === 'https://push.example.test/dead'
      ? new Response('gone', { status: 410 })
      : new Response('', { status: 201 });
  };
  try {
    carrier.start();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(carrier.pushSubscriptionCount, 1);

    transport.publish(topicFor('s', KEY), JSON.stringify({ subscription: { endpoint: 'https://push.example.test/fresh', keys } }));

    await carrier.notify(device.deviceId, QUESTION);
    assert.deepEqual(
      pushes.map((push) => push.url),
      ['https://push.example.test/dead', 'https://push.example.test/fresh'],
      'one retry against the newer retained endpoint',
    );
    assert.equal(carrier.pushSubscriptionCount, 1, 'the fresh endpoint is kept');
  } finally {
    globalThis.fetch = originalFetch;
    carrier.stop();
  }
});

test('a restarted host adopts the newest subscription already on the topic', async () => {
  // The bug this guards: a host reload starts with an empty push map, so a
  // request raised before the phone page reloads produces no notification at
  // all. The relay still holds the last publication; adopt it at start.
  const registry = new DeviceRegistry();
  const device = registry.register({ deviceId: 'device-backfill', key: KEY });
  const transport = new FakeTransport();
  const receiver = createECDH('prime256v1');
  receiver.generateKeys();
  const keys = {
    p256dh: receiver.getPublicKey().toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  };
  // Both were published while no host process existed.
  transport.publish(topicFor('s', KEY), JSON.stringify({ subscription: { endpoint: 'https://push.example.test/old', keys } }));
  transport.publish(topicFor('s', KEY), JSON.stringify({ subscription: { endpoint: 'https://push.example.test/new', keys } }));

  const carrier = createNtfyCarrier({ transport, registry, ping: false, push: { vapid: generateVapidKeys() } });
  const originalFetch = globalThis.fetch;
  const pushes = [];
  globalThis.fetch = async (url, init) => {
    pushes.push({ url, init });
    return new Response('', { status: 201 });
  };
  try {
    carrier.start();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(carrier.pushSubscriptionCount, 1, 'the retained publication is adopted at start');

    await carrier.notify(device.deviceId, QUESTION);
    assert.equal(pushes.at(-1)?.url, 'https://push.example.test/new', 'the newest subscription wins');
  } finally {
    globalThis.fetch = originalFetch;
    carrier.stop();
  }
});

test('a malformed subscription message is ignored rather than trusted', async () => {
  const registry = new DeviceRegistry();
  const device = registry.register({ deviceId: 'device-bad-sub', key: KEY });
  const transport = new FakeTransport();
  const carrier = createNtfyCarrier({ transport, registry, ping: false, push: { vapid: generateVapidKeys() } });
  carrier.start();

  transport.publish(topicFor('s', KEY), JSON.stringify({ subscription: { endpoint: 'https://push.example.test/x' } }));
  transport.publish(topicFor('s', KEY), 'not json at all');
  transport.publish(topicFor('s', KEY), JSON.stringify({ subscription: { endpoint: 'https://push.example.test/x', keys: { p256dh: 1 } } }));
  assert.equal(carrier.pushSubscriptionCount, 0, 'an incomplete subscription must not be stored');
  carrier.stop();
});

// ---------------------------------------------------------------------------
// T3b: audit log integration for ntfy carrier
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

test('createNtfyCarrier accepts auditLogger option', () => {
  const registry = new DeviceRegistry();
  const transport = new FakeTransport();
  const auditLogger = createMockAuditLogger();

  assert.doesNotThrow(() => createNtfyCarrier({ transport, registry, auditLogger }));
  assert.doesNotThrow(() => createNtfyCarrier({ transport, registry, auditLogger: null }));
  assert.doesNotThrow(() => createNtfyCarrier({ transport, registry }));
});

test('ntfy carrier logs audit entry on wake ping via notify()', async () => {
  const registry = new DeviceRegistry();
  const device = registry.register({ deviceId: 'device-ping', key: KEY });
  const transport = new FakeTransport();
  const auditLogger = createMockAuditLogger();
  const carrier = createNtfyCarrier({ transport, registry, ping: { click: 'https://approver.example.test/' }, auditLogger });

  await carrier.notify(device.deviceId, QUESTION);

  // Find the audit entry for the wake ping
  const pingEntries = auditLogger.entries.filter((e) => e.decision === 'timeout' && e.outcome === 'cancelled');
  assert.equal(pingEntries.length, 1);
  const entry = pingEntries[0];
  assert.equal(entry.requestId, QUESTION.requestId);
  assert.equal(entry.toolName, QUESTION.toolName);
  assert.equal(entry.deviceId, device.deviceId);
  assert.equal(entry.deviceName, undefined);
});

test('ntfy carrier logs audit entry with deviceName on wake ping', async () => {
  const registry = new DeviceRegistry();
  const device = registry.register({ deviceId: 'device-named', key: KEY, deviceName: 'iPhone 15 Pro' });
  const transport = new FakeTransport();
  const auditLogger = createMockAuditLogger();
  const carrier = createNtfyCarrier({ transport, registry, ping: { click: 'https://approver.example.test/' }, auditLogger });

  await carrier.notify(device.deviceId, QUESTION);

  const pingEntries = auditLogger.entries.filter((e) => e.decision === 'timeout' && e.outcome === 'cancelled');
  assert.equal(pingEntries.length, 1);
  const entry = pingEntries[0];
  assert.equal(entry.deviceName, 'iPhone 15 Pro');
});

test('ntfy carrier logs audit entry on decision via dispatchDecision', async () => {
  const registry = new DeviceRegistry();
  const device = registry.register({ deviceId: 'device-decision', key: KEY });
  const transport = new FakeTransport({ eventShape: true });
  const auditLogger = createMockAuditLogger();
  const carrier = createNtfyCarrier({ transport, registry, auditLogger });
  
  carrier.start();
  
  // Register a decision handler
  const seen = [];
  carrier.onDecision('req-decision', (deviceId, envelope) => seen.push({ deviceId, envelope }));
  
  // Simulate a decision arriving on the transport
  const envelope = signEnvelope(KEY, createEnvelope({ requestId: 'req-decision', decision: 'approve' }));
  transport.publish(topicFor('d', KEY), JSON.stringify(envelope));
  
  // Wait for the decision to be processed
  await new Promise((resolve) => setTimeout(resolve, 50));
  
  // Check audit log
  const decisionEntries = auditLogger.entries.filter((e) => e.decision === 'approve');
  assert.equal(decisionEntries.length, 1);
  const entry = decisionEntries[0];
  assert.equal(entry.requestId, 'req-decision');
  assert.equal(entry.decision, 'approve');
  assert.equal(entry.deviceId, device.deviceId);
  assert.equal(entry.outcome, 'allowed-once');
  
  carrier.stop();
});

test('ntfy carrier logs audit entry on deny decision', async () => {
  const registry = new DeviceRegistry();
  const device = registry.register({ deviceId: 'device-deny', key: KEY });
  const transport = new FakeTransport({ eventShape: true });
  const auditLogger = createMockAuditLogger();
  const carrier = createNtfyCarrier({ transport, registry, auditLogger });
  
  carrier.start();
  
  carrier.onDecision('req-deny', (deviceId, envelope) => {});
  
  const envelope = signEnvelope(KEY, createEnvelope({ requestId: 'req-deny', decision: 'deny' }));
  transport.publish(topicFor('d', KEY), JSON.stringify(envelope));
  
  await new Promise((resolve) => setTimeout(resolve, 50));
  
  const decisionEntries = auditLogger.entries.filter((e) => e.decision === 'deny');
  assert.equal(decisionEntries.length, 1);
  const entry = decisionEntries[0];
  assert.equal(entry.decision, 'deny');
  assert.equal(entry.outcome, 'rejected');
  
  carrier.stop();
});

test('ntfy carrier audit logging is fire-and-forget (never blocks)', async () => {
  const registry = new DeviceRegistry();
  const device = registry.register({ deviceId: 'device-async', key: KEY });
  const transport = new FakeTransport({ eventShape: true });
  
  // Audit logger that delays resolution
  let resolveLog;
  const auditLogger = {
    entries: [],
    log(entry) {
      this.entries.push(entry);
      return new Promise((resolve) => { resolveLog = resolve; });
    },
  };
  const carrier = createNtfyCarrier({ transport, registry, auditLogger });
  
  carrier.start();
  carrier.onDecision('req-async', (deviceId, envelope) => {});
  
  const envelope = signEnvelope(KEY, createEnvelope({ requestId: 'req-async', decision: 'approve' }));
  transport.publish(topicFor('d', KEY), JSON.stringify(envelope));
  
  await new Promise((resolve) => setTimeout(resolve, 50));
  
  // Decision should be processed even though audit log hasn't resolved
  assert.equal(auditLogger.entries.length, 1);
  
  resolveLog();
  await new Promise((resolve) => setTimeout(resolve, 10));
  
  carrier.stop();
});
