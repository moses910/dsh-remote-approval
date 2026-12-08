/**
 * T4 in-memory delivery stand-ins: a device-addressed fake carrier (which only ever
 * sees sealed question wires), a paired phone that decrypts its wire and signs its
 * decisions, and a delivery backend that seals per device and verifies signed,
 * bound, single-use envelopes before granting. Uses only local imports (plus
 * node:crypto transitively via ./decision.js and ./seal.js).
 */

import { DEFAULT_TIMEOUT_MS } from './constants.js';
import { AcceptedDecisions } from './ledger.js';
import {
  DEFAULT_DECISION_TTL_MS,
  createEnvelope,
  signEnvelope,
  verifyEnvelope,
} from './decision.js';
import { openQuestion, sealQuestion } from './seal.js';

/**
 * A fake push carrier. Sealed question wires are addressed to device ids; only
 * subscribers registered under an addressed id receive them. Replies are decision
 * envelopes routed by their `requestId`: a late or foreign reply can never settle
 * another request's delivery. The carrier never inspects a payload.
 */
export class InMemoryCarrier {
  /** @type {Map<string, Set<(wire: import('./seal.js').SealedQuestion) => void>>} */
  #subscribers = new Map();
  /** @type {Map<string, (deviceId: string, envelope: object) => void>} */
  #pending = new Map();

  /**
   * @param {string} deviceId
   * @param {(wire: import('./seal.js').SealedQuestion) => void} handler
   * @returns {() => void} unsubscribe (idempotent; removes only this handler)
   */
  subscribe(deviceId, handler) {
    if (typeof deviceId !== 'string' || deviceId.length === 0) {
      throw new TypeError('InMemoryCarrier.subscribe(deviceId, handler): deviceId must be a non-empty string');
    }
    if (typeof handler !== 'function') {
      throw new TypeError('InMemoryCarrier.subscribe(deviceId, handler): handler must be a function');
    }

    let handlers = this.#subscribers.get(deviceId);
    if (!handlers) {
      handlers = new Set();
      this.#subscribers.set(deviceId, handlers);
    }
    handlers.add(handler);

    let subscribed = true;
    return () => {
      if (!subscribed) return;
      subscribed = false;
      const current = this.#subscribers.get(deviceId);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) this.#subscribers.delete(deviceId);
    };
  }

  /**
   * Deliver a sealed question wire to subscribers whose device id is in
   * `recipients`, synchronously. Devices outside `recipients` receive nothing.
   * @param {import('./seal.js').SealedQuestion} wire
   * @param {Iterable<string>} recipients
   */
  publish(wire, recipients) {
    if (recipients == null || typeof recipients[Symbol.iterator] !== 'function') {
      throw new TypeError('InMemoryCarrier.publish(wire, recipients): recipients must be iterable');
    }
    const addressed = new Set(recipients);
    for (const [deviceId, handlers] of [...this.#subscribers]) {
      if (!addressed.has(deviceId)) continue;
      for (const handler of [...handlers]) handler(wire);
    }
  }

  /**
   * @param {string} requestId
   * @param {(deviceId: string, envelope: object) => void} handler
   * @returns {() => void}
   */
  onDecision(requestId, handler) {
    if (typeof handler !== 'function') {
      throw new TypeError('InMemoryCarrier.onDecision(requestId, handler): handler must be a function');
    }
    this.#pending.set(requestId, handler);
    return () => {
      if (this.#pending.get(requestId) === handler) this.#pending.delete(requestId);
    };
  }

  /**
   * Answer one in-flight request with a signed decision envelope. The first
   * response per `requestId` wins; an unknown or settled `requestId` is ignored.
   * @param {string} deviceId
   * @param {{ requestId: string }} envelope
   */
  respond(deviceId, envelope) {
    if (!envelope || typeof envelope.requestId !== 'string') return;
    const handler = this.#pending.get(envelope.requestId);
    if (!handler) return;
    // Delete before invoking so a re-entrant or duplicate response is ignored too.
    this.#pending.delete(envelope.requestId);
    handler(deviceId, envelope);
  }

  /** @returns {number} number of current subscriptions across all devices */
  get subscriberCount() {
    let count = 0;
    for (const handlers of this.#subscribers.values()) count += handlers.size;
    return count;
  }

  /** @returns {number} number of requests still awaiting a decision */
  get pendingCount() {
    return this.#pending.size;
  }
}

/**
 * The trusted phone: it holds its paired identity, decrypts each sealed question
 * wire with its key, and signs the decision envelope with the decrypted
 * `requestId` before answering. An undecryptable wire (wrong key or tampering) is
 * ignored, so the delivery times out and fails closed. `attach` returns a detach
 * that removes only its own subscription and is idempotent.
 */
export class PairedPhone {
  #deviceId;
  #key;

  /**
   * @param {{ deviceId: string, key: string }} identity
   */
  constructor({ deviceId, key } = {}) {
    if (typeof deviceId !== 'string' || deviceId.length === 0) {
      throw new TypeError('PairedPhone requires a non-empty deviceId');
    }
    if (typeof key !== 'string' || key.length === 0) {
      throw new TypeError('PairedPhone requires a non-empty key');
    }
    this.#deviceId = deviceId;
    this.#key = key;
  }

  /** @returns {string} this phone's device id */
  get deviceId() {
    return this.#deviceId;
  }

  /**
   * @param {InMemoryCarrier} carrier
   * @param {{ behavior?: 'approve' | 'deny' | 'ignore' }} [opts]
   * @returns {() => void} detach
   */
  attach(carrier, { behavior = 'approve' } = {}) {
    if (!carrier || typeof carrier.subscribe !== 'function' || typeof carrier.respond !== 'function') {
      throw new TypeError('PairedPhone.attach(carrier): carrier must expose subscribe() and respond()');
    }
    if (!['approve', 'deny', 'ignore'].includes(behavior)) {
      throw new TypeError("PairedPhone.attach(): behavior must be 'approve', 'deny' or 'ignore'");
    }

    const unsubscribe = carrier.subscribe(this.#deviceId, (wire) => {
      if (behavior === 'ignore') return;
      let question;
      try {
        question = openQuestion(this.#key, wire);
      } catch {
        // Only the paired key can decrypt: a wrong key or tampered wire stays silent.
        return;
      }
      const envelope = signEnvelope(this.#key, createEnvelope({
        requestId: question.requestId,
        decision: behavior,
      }));
      carrier.respond(this.#deviceId, envelope);
    });

    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      unsubscribe();
    };
  }
}

/**
 * The delivery backend: arm/disarm state plus gated delivery over an in-memory
 * carrier. The plaintext question is sealed once per paired device with that
 * device's key before it reaches the carrier; a decision is accepted only when it
 * is a valid signature from a still-paired device, bound to this request, within
 * the TTL, and not already accepted (single-use). Sealing failure fails closed.
 * Optional rate limiting per device can be enforced before sealing/publishing.
 */
export class InMemoryDelivery {
  #carrier;
  #registry;
  #ledger;
  #ttlMs;
  #armed = false;
  #rateLimiter;
  #auditLogger;

  /**
   * @param {{
   *   carrier: InMemoryCarrier,
   *   registry: import('./pairing.js').DeviceRegistry,
   *   ledger?: import('./ledger.js').AcceptedDecisions,
   *   ttlMs?: number,
   *   rateLimiter?: { check: (deviceId: string) => boolean },
   *   auditLogger?: import('./audit-log.js').AuditLogger,
   * }} opts
   */
  constructor({
    carrier,
    registry,
    ledger = new AcceptedDecisions(),
    ttlMs = DEFAULT_DECISION_TTL_MS,
    rateLimiter = null,
    auditLogger,
  } = {}) {
    if (!carrier || typeof carrier.publish !== 'function' || typeof carrier.onDecision !== 'function') {
      throw new TypeError('InMemoryDelivery requires an InMemoryCarrier-compatible carrier');
    }
    if (!registry || typeof registry.pairedDevices !== 'function' || typeof registry.isPaired !== 'function') {
      throw new TypeError('InMemoryDelivery requires a DeviceRegistry-compatible registry');
    }
    if (rateLimiter !== null && typeof rateLimiter.checkAndRecord !== 'function') {
      throw new TypeError('InMemoryDelivery rateLimiter must expose checkAndRecord(deviceId) -> boolean');
    }
    this.#carrier = carrier;
    this.#registry = registry;
    this.#ledger = ledger;
    this.#ttlMs = ttlMs;
    this.#rateLimiter = rateLimiter;
    this.#auditLogger = auditLogger;
  }

  arm() {
    this.#armed = true;
  }

  disarm() {
    this.#armed = false;
  }

  /** @returns {boolean} */
  isArmed() {
    return this.#armed;
  }

  /**
   * @param {import('./types.js').Question} question
   * @param {{ timeoutMs?: number, ttlMs?: number, signal?: AbortSignal }} [opts]
   * @returns {Promise<import('./types.js').DeliveryDecision>}
   */
  deliver(question, { timeoutMs = DEFAULT_TIMEOUT_MS, ttlMs = this.#ttlMs, signal } = {}) {
    // No paired device: nothing may receive the question, so fail closed at once.
    let recipients = this.#registry.pairedDevices();
    if (recipients.length === 0) {
      if (this.#auditLogger) {
        this.#auditLogger.log({
          timestamp: new Date().toISOString(),
          requestId: question.requestId,
          toolName: question.toolName,
          decision: 'unavailable',
          deviceId: '',
          deviceName: undefined,
          outcome: 'unavailable',
        }).catch(() => {});
      }
      return Promise.resolve('unavailable');
    }

    // Apply rate limiting: check and record for each recipient, skip those that are rate-limited.
    if (this.#rateLimiter) {
      const allowed = recipients.filter((deviceId) => this.#rateLimiter.checkAndRecord(deviceId));
      // If all recipients are rate-limited, fail closed immediately.
      if (allowed.length === 0) {
        if (this.#auditLogger) {
          this.#auditLogger.log({
            timestamp: new Date().toISOString(),
            requestId: question.requestId,
            toolName: question.toolName,
            decision: 'unavailable',
            deviceId: '',
            deviceName: undefined,
            outcome: 'unavailable',
          }).catch(() => {});
        }
        return Promise.resolve('unavailable');
      }
      recipients = allowed;
    }

    // A replay of an already-accepted request id must never be granted twice.
    if (this.#ledger.has(question.requestId)) {
      if (this.#auditLogger) {
        this.#auditLogger.log({
          timestamp: new Date().toISOString(),
          requestId: question.requestId,
          toolName: question.toolName,
          decision: 'unavailable',
          deviceId: '',
          deviceName: undefined,
          outcome: 'unavailable',
        }).catch(() => {});
      }
      return Promise.resolve('unavailable');
    }

    // Seal the question for each allowed paired device with that device's own key,
    // so the carrier only ever carries an opaque blob. A sealing failure fails closed.
    let sealedByDevice;
    try {
      sealedByDevice = recipients.map((deviceId) => ({
        deviceId,
        wire: sealQuestion(this.#registry.keyOf(deviceId), question),
      }));
    } catch {
      if (this.#auditLogger) {
        this.#auditLogger.log({
          timestamp: new Date().toISOString(),
          requestId: question.requestId,
          toolName: question.toolName,
          decision: 'unavailable',
          deviceId: '',
          deviceName: undefined,
          outcome: 'unavailable',
        }).catch(() => {});
      }
      return Promise.resolve('unavailable');
    }

    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      let decisionDeviceId = null;

      const finish = (decision, deviceId = decisionDeviceId) => {
        if (settled) return;
        settled = true;
        offDecision();
        signal?.removeEventListener?.('abort', onAbort);
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        // Audit log the decision outcome
        if (this.#auditLogger) {
          const deviceName = deviceId ? this.#registry.deviceNameOf(deviceId) : undefined;
          this.#auditLogger.log({
            timestamp: new Date().toISOString(),
            requestId: question.requestId,
            toolName: question.toolName,
            decision,
            deviceId: deviceId ?? '',
            deviceName,
            outcome: decision === 'approve' ? 'allowed-once'
              : decision === 'deny' ? 'rejected'
              : decision === 'timeout' ? 'cancelled'
              : 'unavailable',
          }).catch(() => {}); // Fire-and-forget: audit logging must never block delivery
        }
        resolve(decision);
      };

      // A valid decision must be a signed envelope from a still-paired device,
      // bound to this exact request, inside its TTL, and not already accepted.
      const onDecision = (deviceId, envelope) => {
        if (!this.#registry.isPaired(deviceId)) return;
        if (!envelope || envelope.requestId !== question.requestId) return;
        const key = this.#registry.keyOf(deviceId);
        if (!key) return;
        const verified = verifyEnvelope(key, envelope, { now: Date.now(), ttlMs });
        if (!verified.ok) return;
        if (!this.#ledger.accept(question.requestId)) return;
        // Record the decision for rate limiting
        if (this.#rateLimiter && typeof this.#rateLimiter.record === 'function') {
          this.#rateLimiter.record(deviceId);
        }
        decisionDeviceId = deviceId;
        finish(envelope.decision, deviceId);
      };

      // An abort is not a decision: fail the delivery closed and release the timer.
      const onAbort = () => finish('unavailable');

      const offDecision = this.#carrier.onDecision(question.requestId, onDecision);

      if (signal) {
        if (signal.aborted) {
          finish('unavailable');
          return;
        }
        signal.addEventListener?.('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => finish('timeout'), timeoutMs);
      try {
        // Each device gets its own sealed wire; the carrier never sees plaintext.
        for (const { deviceId, wire } of sealedByDevice) {
          this.#carrier.publish(wire, [deviceId]);
          // The alert plane is deliberately fire-and-forget: a failed ping or push
          // must never turn a deliverable question into a carrier error, because the
          // owner can still answer from an open approver.
          Promise.resolve()
            .then(() => this.#carrier.notify?.(deviceId, question))
            .catch(() => {});
        }
      } catch {
        // A throwing carrier/subscriber must fail closed without leaking the timer.
        finish('unavailable');
      }
    });
  }
}
