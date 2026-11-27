/**
 * T5: the real carrier — ntfy behind the same carrier contract as
 * `InMemoryCarrier`.
 *
 * A pair of paired parties share a pairing key out of band. Each direction gets
 * its own unguessable ntfy topic derived from that key:
 *
 *   topicFor('q', key)  host -> phone: sealed question wires
 *   topicFor('d', key)  phone -> host: signed decision envelopes
 *   topicFor('p', key)  host -> phone: a contentless "something needs you" ping
 *
 * The ping topic exists because the PWA cannot run in the background: the ntfy
 * mobile app subscribes to `p` instead, and shows a real OS notification whose
 * tap opens the approver. It carries no tool name, no justification and no
 * request id — only the fact that a decision is waiting.
 *
 * The carrier never inspects a payload: on the wire it sees only a JSON string
 * (a sealed question or a signed decision envelope) and a hashed topic name.
 * The transport is injectable, so the whole thing runs offline in tests, while
 * `createHttpTransport()` is the real ntfy.sh adapter (POST + NDJSON stream).
 *
 * Imports: `node:crypto` and the global `fetch` only.
 */

import { createHash } from 'node:crypto';

/** The ntfy server used when `createHttpTransport()` gets no `baseUrl`. */
export const DEFAULT_NTFY_BASE_URL = 'https://ntfy.sh';
/** Prefix of every derived ntfy topic (namespaced in the shared ntfy server). */
const TOPIC_PREFIX = 'dsh-ra-';
/** How many base64url characters of the SHA-256 digest a topic keeps. */
const TOPIC_DIGEST_LENGTH = 22;
/** Domain separation for the topic hash; the phone (T6) must use the same. */
const TOPIC_DOMAIN = 'remote-approval-topic';
/** Initial delay before re-opening a dropped NDJSON stream (doubles per attempt). */
const RECONNECT_INITIAL_MS = 50;
/** Upper bound for the NDJSON stream reconnect backoff. */
const RECONNECT_MAX_MS = 5_000;
/** Default ntfy notification title for a wake ping (shown by the ntfy app). */
export const DEFAULT_PING_TITLE = 'DSH approval requested';
/** Default ntfy notification body for a wake ping. Carries no operation detail. */
export const DEFAULT_PING_BODY = 'A sandbox escalation is waiting for your decision. Open the approver to review it.';
/** Default ntfy priority for a wake ping: noticeable, not an emergency alarm. */
const DEFAULT_PING_PRIORITY = 'high';
/** Default ntfy tag for a wake ping (renders as a warning glyph in the app). */
const DEFAULT_PING_TAGS = ['warning'];

/**
 * Derive the ntfy topic for one direction of one pairing.
 *
 * ```
 * topicFor(kind, key) =
 *   'dsh-ra-' + kind + '-' +
 *   base64url(sha256('remote-approval-topic|' + kind + '|' + key)).slice(0, 22)
 * ```
 *
 * Deterministic and secret-derived: without the pairing key a topic cannot be
 * guessed, and the key itself never appears in the topic. The output uses only
 * the ntfy-safe `[A-Za-z0-9_-]` charset.
 *
 * @param {'q' | 'd' | 'p'} kind `'q'` = question (host -> phone), `'d'` = decision
 *   (phone -> host), `'p'` = wake ping (host -> phone, read by the ntfy app)
 * @param {string} key the out-of-band pairing key shared with the device
 * @returns {string} an ntfy topic name
 */
export function topicFor(kind, key) {
  if (kind !== 'q' && kind !== 'd' && kind !== 'p') {
    throw new TypeError("topicFor(kind, key): kind must be 'q', 'd' or 'p'");
  }
  if (typeof key !== 'string' || key.length === 0) {
    throw new TypeError('topicFor(kind, key): key must be a non-empty string');
  }
  const digest = createHash('sha256')
    .update(`${TOPIC_DOMAIN}|${kind}|${key}`, 'utf8')
    .digest('base64url');
  return `${TOPIC_PREFIX}${kind}-${digest.slice(0, TOPIC_DIGEST_LENGTH)}`;
}

/**
 * The JSON payload of a transport-delivered message.
 *
 * The carrier is transport-agnostic: the in-process/fake transport delivers the
 * raw JSON string it was published with, while `createHttpTransport` delivers an
 * ntfy event object (`{ event: 'message', message: '<payload>', ... }`). Both are
 * accepted here; malformed input yields `null` instead of throwing.
 *
 * @param {unknown} message
 * @returns {string | null}
 */
function payloadOf(message) {
  if (typeof message === 'string') return message;
  if (message && typeof message === 'object' && typeof (/** @type {any} */ (message).message) === 'string') {
    return /** @type {any} */ (message).message;
  }
  return null;
}

/**
 * Parse a carrier payload into an object. Garbage on a topic must never throw:
 * the phone and the host simply ignore messages they cannot read.
 *
 * @param {unknown} message
 * @returns {Record<string, unknown> | null}
 */
function parsePayload(message) {
  const raw = payloadOf(message);
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Create a carrier for one side of a pairing.
 *
 * Both sides expose the carrier contract methods they need; calling a method
 * that belongs to the other side throws (the two sides never share an instance
 * in production, and a mis-wired host is a programming error).
 *
 * **Host mode** (`registry` given): `publish`, `onDecision`, `start`, `stop`,
 * `subscriberCount`, `pendingCount`.
 * **Phone mode** (`identity` given): `subscribe`, `respond`.
 *
 * Phone mode takes the same `{ deviceId, key }` identity the host paired. Only
 * `key` derives a topic; `deviceId` is the contract's addressing shape (it is
 * validated by `subscribe()`/`respond()` and never appears on the wire), so a
 * phone that only persists the key can still answer through a carrier created
 * with any non-empty device id.
 *
 * @param {{
 *   transport: { publish: (topic: string, payload: string, options?: object) => unknown, subscribe: (topic: string, onMessage: (message: unknown) => void) => () => void },
 *   registry?: import('./pairing.js').DeviceRegistry,
 *   identity?: { deviceId?: string, key: string },
 *   ping?: false | { title?: string, body?: string, click?: string, priority?: string, tags?: string[] },
 * }} opts
 *   `ping` (host mode only) also publishes a contentless ntfy notification to
 *   `topicFor('p', key)` for every question, so the ntfy mobile app can wake the
 *   owner. `click` is the URL the notification opens — the approver page. Pass
 *   `false` to publish questions without a wake ping.
 */
export function createNtfyCarrier({ transport, registry, identity, ping } = {}) {
  if (!transport || typeof transport.publish !== 'function' || typeof transport.subscribe !== 'function') {
    throw new TypeError('createNtfyCarrier({ transport }): transport must expose publish() and subscribe()');
  }
  if (ping !== undefined && ping !== false && (typeof ping !== 'object' || ping === null || Array.isArray(ping))) {
    throw new TypeError('createNtfyCarrier({ ping }): ping must be false or an object like { click }');
  }
  if (ping !== undefined && ping !== false && ping.click !== undefined && typeof ping.click !== 'string') {
    throw new TypeError('createNtfyCarrier({ ping }): ping.click must be a string when present');
  }
  const host = registry != null;
  const phone = identity != null;
  if (!host && !phone) {
    throw new TypeError('createNtfyCarrier requires a registry (host mode) or an identity (phone mode)');
  }
  if (!host && ping !== undefined && ping !== false) {
    throw new TypeError('createNtfyCarrier({ ping }): ping is host mode only (pass a registry)');
  }
  const wake = host && ping !== undefined && ping !== false
    ? {
        title: ping?.title ?? DEFAULT_PING_TITLE,
        body: ping?.body ?? DEFAULT_PING_BODY,
        click: ping?.click,
        priority: ping?.priority ?? DEFAULT_PING_PRIORITY,
        tags: ping?.tags ?? DEFAULT_PING_TAGS,
      }
    : null;
  if (host) {
    if (typeof registry.keyOf !== 'function' || typeof registry.pairedDevices !== 'function') {
      throw new TypeError('createNtfyCarrier({ registry }): registry must expose keyOf() and pairedDevices()');
    }
  }
  if (phone) {
    if (typeof identity.key !== 'string' || identity.key.length === 0) {
      throw new TypeError('createNtfyCarrier({ identity }): identity.key must be a non-empty string');
    }
  }

  /** @type {Map<string, (deviceId: string, envelope: Record<string, unknown>) => void>} */
  const pending = new Map();
  /** Phone-mode topic subscriptions created by this carrier. @type {Set<() => void>} */
  const subscriptions = new Set();
  /**
   * Host-mode decision subscriptions, one per device, lazily ensured. Keyed by
   * deviceId; the stored key means a re-registered (re-keyed) device replaces its
   * old subscription instead of stacking a second one.
   * @type {Map<string, { key: string, off: () => void }>}
   */
  const decisionSubscriptions = new Map();

  /**
   * Track a transport unsubscribe so `stop()` and `subscriberCount` see it. The
   * returned function is idempotent and removes only its own subscription.
   * @param {() => void} unsubscribe
   * @returns {() => void}
   */
  function track(unsubscribe) {
    let active = true;
    const off = () => {
      if (!active) return;
      active = false;
      subscriptions.delete(off);
      try {
        unsubscribe();
      } catch {
        // Unsubscribing must never throw into a delivery path.
      }
    };
    subscriptions.add(off);
    return off;
  }

  /**
   * Host: subscribe to one device's decision topic, idempotently. `start()`
   * ensures every paired device, and `publish()`/`onDecision()` ensure lazily so
   * a device paired *after* `start()` is still heard: a synchronous carrier can
   * answer a question in the very call stack that published it, before any later
   * `start()` could run.
   * @param {string} deviceId
   */
  function ensureDecisionSubscription(deviceId) {
    if (!host) return;
    const key = registry.keyOf(deviceId);
    if (typeof key !== 'string' || key.length === 0) {
      dropDecisionSubscription(deviceId);
      return;
    }
    const current = decisionSubscriptions.get(deviceId);
    if (current && current.key === key) return;
    if (current) dropDecisionSubscription(deviceId);

    const unsubscribe = transport.subscribe(topicFor('d', key), (message) => {
      const envelope = parsePayload(message);
      if (!envelope || typeof envelope.requestId !== 'string') return;
      const handler = pending.get(envelope.requestId);
      if (!handler) return;
      handler(deviceId, /** @type {Record<string, unknown>} */ (envelope));
    });

    let active = true;
    const off = () => {
      if (!active) return;
      active = false;
      if (decisionSubscriptions.get(deviceId)?.off === off) decisionSubscriptions.delete(deviceId);
      try {
        unsubscribe();
      } catch {
        // Unsubscribing must never throw into a delivery path.
      }
    };
    decisionSubscriptions.set(deviceId, { key, off });
  }

  /**
   * Host: drop one device's decision subscription (revoked, re-keyed, or stopped).
   * @param {string} deviceId
   */
  function dropDecisionSubscription(deviceId) {
    const current = decisionSubscriptions.get(deviceId);
    if (current) current.off();
  }

  /** Host: ensure every currently paired device is subscribed and drop revoked ones. */
  function ensureAllDecisionSubscriptions() {
    if (!host) return;
    for (const deviceId of registry.pairedDevices()) ensureDecisionSubscription(deviceId);
    for (const deviceId of [...decisionSubscriptions.keys()]) {
      if (typeof registry.isPaired === 'function' && !registry.isPaired(deviceId)) {
        dropDecisionSubscription(deviceId);
      }
    }
  }

  /** Close every subscription this carrier opened (idempotent). */
  function stop() {
    for (const off of [...subscriptions]) off();
    for (const deviceId of [...decisionSubscriptions.keys()]) dropDecisionSubscription(deviceId);
  }

  /**
   * Host: publish one sealed question wire addressed to `recipients`.
   * The wire is serialized, never inspected; each device's topic is derived
   * from its own pairing key. A device whose key is gone (revoked between
   * listing and publishing) is skipped, so delivery fails closed.
   *
   * @param {unknown} wire
   * @param {Iterable<string>} recipients
   */
  function publish(wire, recipients) {
    if (!host) throw new TypeError('createNtfyCarrier: publish() is host mode only (pass a registry)');
    if (recipients == null || typeof (/** @type {any} */ (recipients)[Symbol.iterator]) !== 'function') {
      throw new TypeError('createNtfyCarrier.publish(wire, recipients): recipients must be iterable');
    }
    const payload = JSON.stringify(wire);
    for (const deviceId of recipients) {
      const key = registry.keyOf(deviceId);
      if (typeof key !== 'string' || key.length === 0) {
        dropDecisionSubscription(deviceId);
        continue;
      }
      // Ensure before publishing: a synchronous carrier may answer within this
      // call stack, and that decision must not be lost.
      ensureDecisionSubscription(deviceId);
      transport.publish(topicFor('q', key), payload);
      // The wake ping is deliberately separate from the question: the ntfy app
      // can render a notification without ever seeing (or being able to read)
      // the sealed payload. It carries no request id, no tool name and no reason.
      if (wake) {
        transport.publish(topicFor('p', key), wake.body, {
          title: wake.title,
          click: wake.click,
          priority: wake.priority,
          tags: wake.tags,
        });
      }
    }
  }

  /**
   * Host: register the handler for one in-flight request. The returned
   * unregister is idempotent and removes only this handler.
   *
   * @param {string} requestId
   * @param {(deviceId: string, envelope: Record<string, unknown>) => void} handler
   * @returns {() => void}
   */
  function onDecision(requestId, handler) {
    if (!host) throw new TypeError('createNtfyCarrier: onDecision() is host mode only (pass a registry)');
    if (typeof requestId !== 'string' || requestId.length === 0) {
      throw new TypeError('createNtfyCarrier.onDecision(requestId, handler): requestId must be a non-empty string');
    }
    if (typeof handler !== 'function') {
      throw new TypeError('createNtfyCarrier.onDecision(requestId, handler): handler must be a function');
    }
    pending.set(requestId, handler);
    // Also lazily ensure on decision registration: a device paired after start()
    // is covered even before the first publish reaches it.
    ensureAllDecisionSubscriptions();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (pending.get(requestId) === handler) pending.delete(requestId);
    };
  }

  /**
   * Host: subscribe to the decision topic of every currently paired device.
   * Envelopes are parsed, correlated by `requestId`, and handed to the pending
   * handler for that request together with the device id whose topic received
   * them. Re-calling `start()` replaces the previous set of subscriptions;
   * devices paired later are picked up lazily by `publish()`/`onDecision()`.
   *
   * @returns {() => void} stop function (idempotent)
   */
  function start() {
    if (!host) throw new TypeError('createNtfyCarrier: start() is host mode only (pass a registry)');
    stop();
    ensureAllDecisionSubscriptions();
    return stop;
  }

  /** @param {string} deviceId */
  function subscribe(deviceId, handler) {
    if (!phone) throw new TypeError('createNtfyCarrier: subscribe() is phone mode only (pass an identity)');
    if (typeof deviceId !== 'string' || deviceId.length === 0) {
      throw new TypeError('createNtfyCarrier.subscribe(deviceId, handler): deviceId must be a non-empty string');
    }
    if (typeof handler !== 'function') {
      throw new TypeError('createNtfyCarrier.subscribe(deviceId, handler): handler must be a function');
    }
    const unsubscribe = transport.subscribe(topicFor('q', identity.key), (message) => {
      const wire = parsePayload(message);
      if (wire) handler(wire);
    });
    return track(unsubscribe);
  }

  /** @param {string} deviceId @param {Record<string, unknown>} envelope */
  function respond(deviceId, envelope) {
    if (!phone) throw new TypeError('createNtfyCarrier: respond() is phone mode only (pass an identity)');
    if (typeof deviceId !== 'string' || deviceId.length === 0) {
      throw new TypeError('createNtfyCarrier.respond(deviceId, envelope): deviceId must be a non-empty string');
    }
    if (!envelope || typeof envelope !== 'object') {
      throw new TypeError('createNtfyCarrier.respond(deviceId, envelope): envelope must be an object');
    }
    transport.publish(topicFor('d', identity.key), JSON.stringify(envelope));
  }

  return {
    publish,
    onDecision,
    start,
    stop,
    subscribe,
    respond,
    /** @returns {number} number of active topic subscriptions (both modes) */
    get subscriberCount() {
      return subscriptions.size + decisionSubscriptions.size;
    },
    /** @returns {number} number of requests still awaiting a decision */
    get pendingCount() {
      return pending.size;
    },
  };
}

/**
 * The real ntfy transport: plain HTTP(S) against an ntfy server.
 *
 * - `publish(topic, payload)` POSTs the payload to `baseUrl + '/' + topic`.
 * - `subscribe(topic, onMessage)` opens `baseUrl + '/' + topic + '/json'` and
 *   parses the NDJSON stream, calling `onMessage(event)` for every `message`
 *   event only. Malformed lines and keepalive/open events are skipped. A stream
 *   that ends (network drop, server restart, idle timeout) is re-opened with
 *   bounded exponential backoff (`RECONNECT_INITIAL_MS` doubling, capped at
 *   `RECONNECT_MAX_MS`) until the returned unsubscribe is called. Each attempt
 *   gets a fresh `AbortController`/reader, so the dead stream is dropped rather
 *   than retained; the first message received resets the backoff. The returned
 *   function cancels any pending reconnect and aborts the live stream.
 *
 * Network failures never throw out of a carrier path: a failed publish resolves
 * `false` and a broken/aborted stream is retried, then simply stays down while
 * unsubscribed. The delivery layer treats either as "no decision yet" and fails
 * closed on its timeout.
 *
 * @param {{ baseUrl?: string }} [opts]
 * @returns {{
 *   publish: (topic: string, payload: string) => Promise<boolean>,
 *   subscribe: (topic: string, onMessage: (event: { event: string, message?: string }) => void) => () => void,
 * }}
 */
export function createHttpTransport({ baseUrl = DEFAULT_NTFY_BASE_URL } = {}) {
  if (typeof baseUrl !== 'string' || baseUrl.length === 0) {
    throw new TypeError('createHttpTransport({ baseUrl }): baseUrl must be a non-empty string');
  }
  const base = baseUrl.replace(/\/+$/, '');
  if (base.length === 0) {
    throw new TypeError('createHttpTransport({ baseUrl }): baseUrl must not be only slashes');
  }

  return {
    /**
     * @param {string} topic
     * @param {string} payload
     * @param {{ title?: string, click?: string, priority?: string, tags?: string[] }} [options]
     *   ntfy notification headers. Only the wake ping uses them; a sealed
     *   question or a decision envelope is published as a bare body.
     * @returns {Promise<boolean>} whether the server accepted the POST
     */
    async publish(topic, payload, options = {}) {
      if (typeof topic !== 'string' || topic.length === 0) {
        throw new TypeError('createHttpTransport().publish(topic, payload): topic must be a non-empty string');
      }
      /** @type {Record<string, string>} */
      const headers = {};
      if (typeof options?.title === 'string' && options.title.length > 0) headers.Title = options.title;
      if (typeof options?.click === 'string' && options.click.length > 0) headers.Click = options.click;
      if (typeof options?.priority === 'string' && options.priority.length > 0) headers.Priority = options.priority;
      if (Array.isArray(options?.tags) && options.tags.length > 0) headers.Tags = options.tags.join(',');
      try {
        const response = await fetch(`${base}/${topic}`, { method: 'POST', body: payload, headers });
        return response.ok === true;
      } catch {
        return false;
      }
    },

    /**
     * @param {string} topic
     * @param {(event: { event: string, message?: string }) => void} onMessage
     * @returns {() => void} unsubscribe (idempotent; cancels reconnect and aborts the stream)
     */
    subscribe(topic, onMessage) {
      if (typeof topic !== 'string' || topic.length === 0) {
        throw new TypeError('createHttpTransport().subscribe(topic, onMessage): topic must be a non-empty string');
      }
      if (typeof onMessage !== 'function') {
        throw new TypeError('createHttpTransport().subscribe(topic, onMessage): onMessage must be a function');
      }

      let active = true;
      /** @type {AbortController | null} */
      let controller = null;
      /** @type {ReturnType<typeof setTimeout> | null} */
      let reconnectTimer = null;
      /** Consecutive failed/ended attempts; reset whenever a message arrives. */
      let attempt = 0;

      const handleLine = (line) => {
        const trimmed = line.trim();
        if (trimmed.length === 0) return;
        let event;
        try {
          event = JSON.parse(trimmed);
        } catch {
          return; // malformed NDJSON line: skip, never throw
        }
        if (!event || typeof event !== 'object' || event.event !== 'message') return;
        // A live stream proved the server reachable: next drop reconnects fast.
        attempt = 0;
        try {
          onMessage(event);
        } catch {
          // A failing consumer must not tear down the transport stream.
        }
      };

      /** One stream attempt; resolves when it ends. The reader is per-attempt. */
      async function runOnce() {
        controller = new AbortController();
        /** @type {ReadableStreamDefaultReader<Uint8Array> | null} */
        let reader = null;
        try {
          const response = await fetch(`${base}/${topic}/json`, { signal: controller.signal });
          // Fallback for a fetch implementation without a stream body: read it whole.
          if (!response || !response.body || typeof response.body.getReader !== 'function') {
            const text = typeof response?.text === 'function' ? await response.text() : '';
            for (const line of text.split(/\r?\n/)) handleLine(line);
            return;
          }
          reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          while (active) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let newline = buffer.indexOf('\n');
            while (newline !== -1) {
              handleLine(buffer.slice(0, newline));
              buffer = buffer.slice(newline + 1);
              newline = buffer.indexOf('\n');
            }
          }
          buffer += decoder.decode();
          if (active && buffer.trim().length > 0) handleLine(buffer);
        } catch {
          // Abort (unsubscribe) and network/stream failures just end the attempt.
        } finally {
          if (reader) {
            try {
              reader.releaseLock();
            } catch {
              // Already released/errored: nothing to clean up.
            }
          }
        }
      }

      /** Re-open the stream unless unsubscribed, with bounded exponential backoff. */
      function scheduleReconnect() {
        if (!active) return;
        const delay = Math.min(RECONNECT_INITIAL_MS * 2 ** attempt, RECONNECT_MAX_MS);
        attempt += 1;
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          void runLoop();
        }, delay);
      }

      async function runLoop() {
        await runOnce();
        scheduleReconnect();
      }

      void runLoop();

      return () => {
        if (!active) return;
        active = false;
        if (reconnectTimer !== null) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        try {
          controller?.abort();
        } catch {
          // AbortController.abort() never throws in practice; keep the path safe.
        }
      };
    },
  };
}
