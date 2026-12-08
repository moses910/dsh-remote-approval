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

import { sendPush } from './webpush.js';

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
/** How often a pending request also polls the decision topic as a stream fallback. */
const DECISION_POLL_MS = 2_000;
/** How much retained decision history one poll reads. */
const DECISION_POLL_SINCE = '10m';
/** Default ntfy notification title for a wake ping (shown by the ntfy app). */
export const DEFAULT_PING_TITLE = 'DSH approval requested';
/** Default ntfy notification body for a wake ping. Carries no operation detail. */
export const DEFAULT_PING_BODY = 'A sandbox escalation is waiting for your decision. Open the approver to review it.';
/** Default ntfy priority for a wake ping: noticeable, not an emergency alarm. */
const DEFAULT_PING_PRIORITY = 'high';
/** Default ntfy tag for a wake ping (renders as a warning glyph in the app). */
const DEFAULT_PING_TAGS = ['warning'];
/** The DSH sandbox escalation preamble, stripped from notification bodies. */
const ESCALATION_PREFIX = /^escalate sandbox to [^:]+:\s*/;
/** How much of the agent's justification fits on a lock screen. */
const NOTIFICATION_REASON_MAX = 140;

/**
 * The one line a notification shows: which tool wants access, and why.
 *
 * The full `reason` is `escalate sandbox to danger-full-access: <justification>`, which
 * reads badly on a lock screen, so the preamble is dropped and the justification is
 * trimmed. Deliberately the same text the approver page renders, just shorter.
 *
 * @param {{ toolName?: string, reason?: string } | null | undefined} question
 * @returns {string}
 */
export function notificationBody(question) {
  const tool = typeof question?.toolName === 'string' && question.toolName.length > 0
    ? question.toolName
    : '(tool not named)';
  const reason = typeof question?.reason === 'string' ? question.reason.replace(ESCALATION_PREFIX, '').trim() : '';
  if (reason.length === 0) return tool;
  const trimmed = reason.length > NOTIFICATION_REASON_MAX ? `${reason.slice(0, NOTIFICATION_REASON_MAX - 1)}…` : reason;
  return `${tool} — ${trimmed}`;
}

/**
 * Build the Web Push notification payload object.
 * Exported for testing so the payload shape can be verified without encryption.
 *
 * @param {{ requestId?: string, toolName?: string, reason?: string }} question
 * @param {string | undefined} deviceName optional device display name
 * @param {string | undefined} clickUrl optional approver URL
 * @returns {{ title: string, body: string, requestId: string | undefined, url: string | undefined, deviceName: string | undefined }}
 */
export function notificationPayload(question, deviceName, clickUrl) {
  return {
    title: deviceName ? `DSH approval requested (${deviceName})` : DEFAULT_PING_TITLE,
    body: notificationBody(question),
    requestId: question?.requestId,
    url: clickUrl,
    deviceName,
  };
}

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
 * @param {'q' | 'd' | 'p' | 's'} kind `'q'` = question (host -> phone), `'d'` = decision
 *   (phone -> host), `'p'` = wake ping (host -> phone, read by the ntfy app), `'s'` =
 *   push subscription (phone -> host)
 * @param {string} key the out-of-band pairing key shared with the device
 * @returns {string} an ntfy topic name
 */
export function topicFor(kind, key) {
  if (kind !== 'q' && kind !== 'd' && kind !== 'p' && kind !== 's') {
    throw new TypeError("topicFor(kind, key): kind must be 'q', 'd', 'p' or 's'");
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
 *   push?: { vapid: { publicKey: string, privateKey: string }, subject?: string },
 *   auditLogger?: import('./audit-log.js').AuditLogger,
 * }} opts
 *   `ping` (host mode only) also publishes a contentless ntfy notification to
 *   `topicFor('p', key)` for every question, so the ntfy mobile app can wake the
 *   owner. `click` is the URL the notification opens — the approver page. Pass
 *   `false` to publish questions without a wake ping.
 *   `push` (host mode only) enables Web Push: the carrier listens on
 *   `topicFor('s', key)` for each device's subscription and `notify()` uses it, so
 *   the approver itself can notify a locked phone without a second app.
 *   `auditLogger` (optional) receives audit entries for wake pings and decisions.
 */
export function createNtfyCarrier({ transport, registry, identity, ping, push, auditLogger } = {}) {
  if (!transport || typeof transport.publish !== 'function' || typeof transport.subscribe !== 'function') {
    throw new TypeError('createNtfyCarrier({ transport }): transport must expose publish() and subscribe()');
  }
  if (ping !== undefined && ping !== false && (typeof ping !== 'object' || ping === null || Array.isArray(ping))) {
    throw new TypeError('createNtfyCarrier({ ping }): ping must be false or an object like { click }');
  }
  if (ping !== undefined && ping !== false && ping.click !== undefined && typeof ping.click !== 'string') {
    throw new TypeError('createNtfyCarrier({ ping }): ping.click must be a string when present');
  }
  if (push !== undefined && push !== false && (typeof push !== 'object' || push === null || Array.isArray(push))) {
    throw new TypeError('createNtfyCarrier({ push }): push must be an object like { vapid }');
  }
  if (push) {
    if (!push.vapid || typeof push.vapid.publicKey !== 'string' || typeof push.vapid.privateKey !== 'string') {
      throw new TypeError('createNtfyCarrier({ push }): push.vapid must be { publicKey, privateKey }');
    }
  }
  const host = registry != null;
  const phone = identity != null;
  if (!host && !phone) {
    throw new TypeError('createNtfyCarrier requires a registry (host mode) or an identity (phone mode)');
  }
  if (!host && ping !== undefined && ping !== false) {
    throw new TypeError('createNtfyCarrier({ ping }): ping is host mode only (pass a registry)');
  }
  if (!host && push) {
    throw new TypeError('createNtfyCarrier({ push }): push is host mode only (pass a registry)');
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
    if (typeof registry.keyOf !== 'function' || typeof registry.pairedDevices !== 'function' || typeof registry.deviceNameOf !== 'function') {
      throw new TypeError('createNtfyCarrier({ registry }): registry must expose keyOf(), pairedDevices() and deviceNameOf()');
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
  /** Push subscriptions by deviceId, published by each page on `topicFor('s')`. @type {Map<string, { endpoint: string, keys: { p256dh: string, auth: string } }>} */
  const pushSubscriptions = new Map();
  /** Bumped whenever a subscription is stored, so a late history read cannot overwrite a newer live one. @type {Map<string, number>} */
  const pushVersions = new Map();
  /** In-flight subscription reads per device, so notify() and start() share one. @type {Map<string, Promise<unknown>>} */
  const pushReads = new Map();
  /** Per-device subscription-topic listeners, keyed like the decision ones. @type {Map<string, { key: string, off: () => void }>} */
  const subscriptionTopics = new Map();
  /** Polling fallback while a decision is pending; a stale stream must not lose one. @type {ReturnType<typeof setInterval> | null} */
  let decisionPoll = null;
  let polling = false;

  /**
   * Host: hand one received envelope to the pending handler for its request.
   * Shared by the live stream and the polling fallback, so both paths verify and
   * settle through exactly the same code.
   * @param {string} deviceId
   * @param {unknown} message
   */
  function dispatchDecision(deviceId, message) {
    const envelope = parsePayload(message);
    if (!envelope || typeof envelope.requestId !== 'string') return;
    const handler = pending.get(envelope.requestId);
    if (!handler) return;
    
    // Audit log the decision before handing to the delivery layer
    if (auditLogger) {
      const deviceName = registry.deviceNameOf(deviceId);
      const decision = envelope.decision;
      auditLogger.log({
        timestamp: new Date().toISOString(),
        requestId: envelope.requestId,
        toolName: undefined, // Tool name not available in decision envelope
        decision: decision === 'approve' ? 'approve' : decision === 'deny' ? 'deny' : 'timeout',
        deviceId,
        deviceName,
        outcome: decision === 'approve' ? 'allowed-once'
          : decision === 'deny' ? 'rejected'
          : 'cancelled',
      }).catch(() => {}); // Fire-and-forget
    }
    
    handler(deviceId, /** @type {Record<string, unknown>} */ (envelope));
  }

  /**
   * Host: the alert stream is the fast path, but a long-lived connection can go
   * quiet without erroring. While any request is pending, also read the relay's
   * retained messages, so a decision already published still lands. Duplicates
   * are harmless: the ledger accepts a request id at most once.
   * @returns {Promise<void>}
   */
  async function pollDecisions() {
    if (polling || pending.size === 0) return;
    if (typeof transport.read !== 'function') return;
    polling = true;
    try {
      for (const deviceId of registry.pairedDevices()) {
        const key = registry.keyOf(deviceId);
        if (typeof key !== 'string' || key.length === 0) continue;
        const events = await transport.read(topicFor('d', key), { since: DECISION_POLL_SINCE });
        for (const event of events) dispatchDecision(deviceId, event);
      }
    } catch {
      // Best effort: the stream and the next poll remain.
    } finally {
      polling = false;
    }
  }

  /** Host: start the pending-decision poller once. */
  function ensureDecisionPolling() {
    if (decisionPoll !== null || typeof transport.read !== 'function') return;
    decisionPoll = setInterval(() => {
      void pollDecisions();
    }, DECISION_POLL_MS);
    // Never hold a process open for a poller that only lives alongside a request.
    decisionPoll.unref?.();
    // Catch an envelope already published before this request registered.
    void pollDecisions();
  }

  /** Host: stop the poller when nothing is waiting any more. */
  function stopDecisionPollingIfIdle() {
    if (pending.size > 0 || decisionPoll === null) return;
    clearInterval(decisionPoll);
    decisionPoll = null;
  }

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
      dispatchDecision(deviceId, message);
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
    if (decisionPoll !== null) {
      clearInterval(decisionPoll);
      decisionPoll = null;
    }
    for (const off of [...subscriptions]) off();
    for (const deviceId of [...decisionSubscriptions.keys()]) dropDecisionSubscription(deviceId);
    for (const deviceId of [...subscriptionTopics.keys()]) dropSubscriptionTopic(deviceId);
  }

  /**
   * Host: store a subscription publication for one device. Shared by the live
   * topic listener and the startup backfill, so both accept the same shape.
   * @param {string} deviceId
   * @param {unknown} message raw payload or ntfy `{ event, message }`
   * @returns {boolean} whether a valid subscription was stored
   */
  function adoptSubscription(deviceId, message) {
    const parsed = parsePayload(message);
    const subscription = parsed?.subscription;
    if (!subscription || typeof subscription !== 'object') return false;
    const candidate = /** @type {{ endpoint?: unknown, keys?: { p256dh?: unknown, auth?: unknown } }} */ (subscription);
    if (typeof candidate.endpoint !== 'string' || !candidate.keys) return false;
    if (typeof candidate.keys.p256dh !== 'string' || typeof candidate.keys.auth !== 'string') return false;
    pushSubscriptions.set(deviceId, {
      endpoint: candidate.endpoint,
      keys: { p256dh: candidate.keys.p256dh, auth: candidate.keys.auth },
    });
    pushVersions.set(deviceId, (pushVersions.get(deviceId) ?? 0) + 1);
    return true;
  }

  /**
   * Host: read the newest subscription retained on the device's subscription
   * topic. The live listener is the fast path, but the same relay stream that can
   * go quiet for decisions can go quiet here too, so a notification must never
   * depend on it alone. Concurrent callers share one read.
   * @param {string} deviceId
   * @param {string} key
   * @returns {Promise<{ endpoint: string, keys: { p256dh: string, auth: string } } | null>}
   */
  function readPushSubscription(deviceId, key) {
    const running = pushReads.get(deviceId);
    if (running) return /** @type {Promise<any>} */ (running);
    if (typeof transport.read !== 'function') return Promise.resolve(pushSubscriptions.get(deviceId) ?? null);

    const versionAtStart = pushVersions.get(deviceId) ?? 0;
    const read = Promise.resolve()
      .then(() => transport.read(topicFor('s', key), { since: '12h' }))
      .then((events) => {
        // A live publication after this read began is newer than any history.
        if ((pushVersions.get(deviceId) ?? 0) === versionAtStart) {
          for (let index = events.length - 1; index >= 0; index -= 1) {
            if (adoptSubscription(deviceId, events[index])) break;
          }
        }
        return pushSubscriptions.get(deviceId) ?? null;
      })
      .catch(() => pushSubscriptions.get(deviceId) ?? null)
      .finally(() => {
        pushReads.delete(deviceId);
      });
    pushReads.set(deviceId, read);
    return read;
  }

  /**
   * Host: listen on one device's push-subscription topic. The page republishes its
   * subscription on every load, so a reinstalled PWA or a fresh browser replaces the
   * stored endpoint rather than leaving a dead one behind. The relay also retains
   * recent publications, so the newest one is adopted at start: a host restart
   * otherwise forgets the endpoint and silently stops pushing until the owner opens
   * the app again.
   * @param {string} deviceId
   */
  function ensureSubscriptionTopic(deviceId) {
    if (!host || !push) return;
    const key = registry.keyOf(deviceId);
    if (typeof key !== 'string' || key.length === 0) {
      dropSubscriptionTopic(deviceId);
      return;
    }
    const current = subscriptionTopics.get(deviceId);
    if (current && current.key === key) return;
    if (current) dropSubscriptionTopic(deviceId);

    const subscriptionTopic = topicFor('s', key);
    const unsubscribe = transport.subscribe(subscriptionTopic, (message) => {
      adoptSubscription(deviceId, message);
    });
    // Adopt the newest retained publication: a restarted host starts with an
    // empty map, and the phone only republishes when its page loads.
    void readPushSubscription(deviceId, key);

    let active = true;
    const off = () => {
      if (!active) return;
      active = false;
      if (subscriptionTopics.get(deviceId)?.off === off) subscriptionTopics.delete(deviceId);
      try {
        unsubscribe();
      } catch {
        // Unsubscribing must never throw into a delivery path.
      }
    };
    subscriptionTopics.set(deviceId, { key, off });
  }

  /** Host: drop one device's push-subscription listener and forget its endpoint. @param {string} deviceId */
  function dropSubscriptionTopic(deviceId) {
    const current = subscriptionTopics.get(deviceId);
    if (current) current.off();
    pushSubscriptions.delete(deviceId);
  }

  /**
   * Host: tell the owner that a question is waiting — the alert plane, separate from
   * the sealed wire.
   *
   * Two carriers of the same news, because they reach different states of the phone:
   * the ntfy ping reaches a locked screen through the ntfy app, and Web Push reaches it
   * through the approver's own service worker. Each is optional; both are safe to fail.
   *
   * @param {string} deviceId
   * @param {{ requestId?: string, toolName?: string, reason?: string }} question
   * @returns {Promise<void>}
   */
  async function notify(deviceId, question) {
    if (!host) return;
    const key = registry.keyOf(deviceId);
    if (typeof key !== 'string' || key.length === 0) return;

    // Get device name for personalized notifications (backward compat: may be undefined)
    const deviceName = registry.deviceNameOf(deviceId);

    // The ping stays contentless on purpose: the ntfy app renders a notification from
    // the title and body alone, and nothing about the operation is in it.
    if (wake) {
      const pingTitle = deviceName
        ? `${wake.title} (${deviceName})`
        : wake.title;
      const pingBody = deviceName
        ? `A sandbox escalation is waiting for your decision on ${deviceName}. Open the approver to review it.`
        : wake.body;
      transport.publish(topicFor('p', key), pingBody, {
        title: pingTitle,
        click: wake.click,
        priority: wake.priority,
        tags: wake.tags,
      });

      // Audit log the wake ping
      if (auditLogger) {
        auditLogger.log({
          timestamp: new Date().toISOString(),
          requestId: question.requestId ?? '',
          toolName: question.toolName,
          decision: 'timeout', // Wake ping is a notification, not a decision
          deviceId,
          deviceName,
          outcome: 'cancelled', // Notification sent, awaiting decision
        }).catch(() => {}); // Fire-and-forget
      }
    }

    if (!push) return;
    let subscription = pushSubscriptions.get(deviceId);
    if (!subscription) {
      // The startup backfill may have run before the page published, or the live
      // stream may be quiet; read the retained endpoint now instead of skipping.
      subscription = await readPushSubscription(deviceId, key);
    }
    if (!subscription) return;

    const payload = JSON.stringify(notificationPayload(question, deviceName, wake?.click));
    const send = (target) =>
      sendPush({
        subscription: target,
        // Encrypted end to end to this device's push keys: the push service carries it
        // but cannot read it. What the lock screen shows is the owner's choice.
        payload,
        vapid: push.vapid,
        subject: push.subject,
      });

    let sent = await send(subscription);
    if (sent.gone) {
      // The browser dropped this endpoint (uninstalled, cleared, expired). Adopt a
      // newer retained one and retry once, rather than going silent until a restart.
      pushSubscriptions.delete(deviceId);
      const refreshed = await readPushSubscription(deviceId, key);
      if (refreshed && refreshed.endpoint !== subscription.endpoint) {
        subscription = refreshed;
        sent = await send(subscription);
      }
      if (sent.gone) pushSubscriptions.delete(deviceId);
    }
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
        dropSubscriptionTopic(deviceId);
        continue;
      }
      // Ensure before publishing: a synchronous carrier may answer within this
      // call stack, and that decision must not be lost.
      ensureDecisionSubscription(deviceId);
      ensureSubscriptionTopic(deviceId);
      transport.publish(topicFor('q', key), payload);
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
    ensureDecisionPolling();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (pending.get(requestId) === handler) pending.delete(requestId);
      stopDecisionPollingIfIdle();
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
    for (const deviceId of registry.pairedDevices()) ensureSubscriptionTopic(deviceId);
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
    notify,
    onDecision,
    start,
    stop,
    subscribe,
    respond,
    /** @returns {number} number of active topic subscriptions (both modes) */
    get subscriberCount() {
      return subscriptions.size + decisionSubscriptions.size + subscriptionTopics.size;
    },
    /** @returns {number} number of devices with a stored push subscription */
    get pushSubscriptionCount() {
      return pushSubscriptions.size;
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
     * Read recent messages from one topic without keeping a stream open. Used to
     * adopt the newest push subscription at start, when the page published it
     * before this host process existed.
     * @param {string} topic
     * @param {{ since?: string }} [options] ntfy duration (default `12h`)
     * @returns {Promise<Array<{ event: string, topic?: string, message?: string }>>}
     */
    async read(topic, { since = '12h' } = {}) {
      if (typeof topic !== 'string' || topic.length === 0) {
        throw new TypeError('createHttpTransport().read(topic): topic must be a non-empty string');
      }
      if (typeof since !== 'string' || since.length === 0) {
        throw new TypeError('createHttpTransport().read(topic, { since }): since must be a non-empty string');
      }
      try {
        const response = await fetch(`${base}/${topic}/json?poll=1&since=${encodeURIComponent(since)}`);
        if (!response || !response.ok) return [];
        const text = await response.text();
        /** @type {Array<{ event: string, topic?: string, message?: string }>} */
        const events = [];
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed.length === 0) continue;
          try {
            const event = JSON.parse(trimmed);
            if (event && typeof event === 'object' && event.event === 'message') events.push(event);
          } catch {
            // Malformed history line: skip, never throw.
          }
        }
        return events;
      } catch {
        return [];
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
