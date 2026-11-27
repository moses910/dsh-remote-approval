/**
 * DSH host plugin entry for the remote-approval build (T1–T6).
 *
 * `apply` builds the device registry, the carrier (in-memory by default, the real
 * ntfy carrier when `config.ntfy` is set, or `config.carrier` when injected) and
 * the delivery backend, adopts a pre-provisioned out-of-band identity when
 * configured, registers the phone answerer on the DSH `approval/request`
 * waterfall, and returns the disposer augmented with the runtime pairing control
 * surface (`pair` / `attachPhone` / `revoke` / `revokeAll`). Wire-up only: routing
 * lives in ./answerer.js, delivery in ./delivery.js, pairing state in
 * ./pairing.js, the network carrier in ./carrier-ntfy.js.
 */
import { DEFAULT_TIMEOUT_MS } from './constants.js';
import { InMemoryCarrier, InMemoryDelivery, PairedPhone } from './delivery.js';
import { DeviceRegistry } from './pairing.js';
import { AcceptedDecisions } from './ledger.js';
import { DEFAULT_MAX_SKEW_MS } from './decision.js';
import { createPhoneAnswerer } from './answerer.js';
import { createHttpTransport, createNtfyCarrier } from './carrier-ntfy.js';

export const inject = ['approval'];

/**
 * Pick the carrier for one plugin instance: the injected one when supplied
 * (tests or a custom transport), the real ntfy carrier over HTTP when
 * `config.ntfy` is set, and the offline `InMemoryCarrier` otherwise.
 *
 * @param {import('./types.js').CarrierContract | null} injectedCarrier
 * @param {{ baseUrl?: string } | null} ntfy
 * @param {import('./pairing.js').DeviceRegistry} registry
 * @param {{ ping?: boolean, approvalUrl?: string | null, push?: { publicKey: string, privateKey: string, subject?: string } | null }} [notification]
 * @returns {import('./types.js').CarrierContract}
 */
function resolveCarrier(injectedCarrier, ntfy, registry, { ping = true, approvalUrl = null, push = null } = {}) {
  if (injectedCarrier != null) {
    if (typeof injectedCarrier.publish !== 'function' || typeof injectedCarrier.onDecision !== 'function') {
      throw new TypeError('apply(ctx, config): config.carrier must expose publish() and onDecision()');
    }
    return injectedCarrier;
  }
  if (ntfy != null) {
    if (typeof ntfy !== 'object' || Array.isArray(ntfy)) {
      throw new TypeError('apply(ctx, config): config.ntfy must be an object like { baseUrl }');
    }
    if (push != null) {
      if (typeof push !== 'object' || typeof push.publicKey !== 'string' || typeof push.privateKey !== 'string') {
        throw new TypeError('apply(ctx, config): config.push must be { publicKey, privateKey } (base64url)');
      }
    }
    return createNtfyCarrier({
      transport: createHttpTransport({ baseUrl: ntfy.baseUrl }),
      registry,
      ping: ping === false ? false : { click: approvalUrl ?? undefined },
      push: push == null ? undefined : { vapid: { publicKey: push.publicKey, privateKey: push.privateKey }, subject: push.subject },
    });
  }
  return new InMemoryCarrier();
}

/**
 * How long a signed decision stays acceptable to the host.
 *
 * An explicit `ttlMs` always wins. The default is the delivery window plus the
 * permitted clock skew: a decision tapped at the last second the host is still
 * waiting must not be verified against a shorter window, or the phone shows
 * "sent" and the host silently refuses it as stale.
 *
 * @param {{ timeoutMs?: number, ttlMs?: number }} [opts]
 * @returns {number}
 */
export function resolveDecisionTtlMs({ timeoutMs = DEFAULT_TIMEOUT_MS, ttlMs } = {}) {
  if (ttlMs !== undefined) {
    if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new TypeError('apply(ctx, config): ttlMs must be a positive number');
    }
    return ttlMs;
  }
  return timeoutMs + DEFAULT_MAX_SKEW_MS;
}

/**
 * @param {{
 *   enabled?: boolean,
 *   armed?: boolean,
 *   timeoutMs?: number,
 *   ttlMs?: number,
 *   pairing?: { deviceId: string, key: string },
 *   phoneBehavior?: 'approve' | 'deny' | 'ignore',
 *   ntfy?: { baseUrl?: string },
 *   carrier?: import('./types.js').CarrierContract,
 *   approvalUrl?: string,
 *   ping?: boolean,
 *   push?: { publicKey: string, privateKey: string, subject?: string },
 * }} [config]
 *   `pairing` is a pre-provisioned identity (arrived out of band); when present it
 *   is registered and the carrier is started. With the in-memory/injected demo
 *   carrier a scripted `PairedPhone` is also attached; with `config.ntfy` the real
 *   phone answers, so no stand-in is attached (it would be an instance on the
 *   wrong side of the carrier). `phoneBehavior` is the scripted stand-in's
 *   behavior (default `'approve'`).
 *   `ntfy` wires the real carrier: `createNtfyCarrier({ transport:
 *   createHttpTransport({ baseUrl: ntfy.baseUrl }), registry })`, started for the
 *   paired device. `carrier` injects an already-built carrier instead (tests, or a
 *   self-hosted transport). With neither, the default stays `InMemoryCarrier`,
 *   the offline demo carrier. Without a paired device an armed request fails closed
 *   (`'unavailable'` -> `'rejected'`).
 *   `approvalUrl` is the approver page (the phone PWA) the ntfy notification
 *   should open; `ping: false` suppresses that wake notification entirely.
 *   `ttlMs` defaults to `timeoutMs + 5s` (see `resolveDecisionTtlMs`).
 * @param {{ on: (event: string, listener: import('./types.js').ApprovalAnswerer, options?: { prepend?: boolean }) => (() => void) | { dispose: () => void } }} ctx
 *   The Cordis context, of which only `ctx.on` is used. `inject` ensures
 *   `approval` is present in the real DSH runtime.
 * @returns {((() => void) & {
 *   pair: () => { deviceId: string, key: string },
 *   register: (identity: { deviceId: string, key: string }) => { deviceId: string, key: string },
 *   attachPhone: (identity: { deviceId: string, key: string }, behavior?: 'approve' | 'deny' | 'ignore') => (() => void),
 *   revoke: (deviceId: string) => void,
 *   revokeAll: () => void,
 *   isPaired: (deviceId: string) => boolean,
 *   pairedDevices: () => string[],
 * })}
 */
export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx.on !== 'function') {
    throw new TypeError("apply(ctx, config): ctx must expose on('approval/request', answerer)");
  }

  const {
    enabled = true,
    armed = false,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    // Resolved below: defaults to the delivery window plus the allowed skew.
    ttlMs,
    pairing = null,
    phoneBehavior = 'approve',
    ntfy = null,
    carrier: injectedCarrier = null,
    approvalUrl = null,
    ping = true,
    push = null,
  } = config;

  // A disabled plugin stays out of the waterfall entirely.
  if (!enabled) return () => {};

  const registry = new DeviceRegistry();
  const decisionTtlMs = resolveDecisionTtlMs({ timeoutMs, ttlMs });
  const carrier = resolveCarrier(injectedCarrier, ntfy, registry, { ping, approvalUrl, push });
  const attached = new Map(); // deviceId -> detach

  /**
   * Start the carrier's inbound side once a pairing exists. `InMemoryCarrier`
   * has no `start`, so this is a no-op for the offline demo; the ntfy carrier
   * uses it to subscribe each device's decision topic.
   */
  function startCarrier() {
    carrier.start?.();
  }

  function attachPhone(identity, behavior = phoneBehavior) {
    const phone = new PairedPhone(identity);
    const detach = phone.attach(carrier, { behavior });
    attached.set(identity.deviceId, detach);
    return detach;
  }

  function detachDevice(deviceId) {
    const detach = attached.get(deviceId);
    if (!detach) return;
    detach();
    attached.delete(deviceId);
  }

  function revoke(deviceId) {
    registry.revoke(deviceId);
    detachDevice(deviceId);
  }

  function revokeAll() {
    registry.revokeAll();
    for (const deviceId of [...attached.keys()]) detachDevice(deviceId);
  }

  // A pre-provisioned identity (arrived out of band) is adopted as-is; the key is
  // never put on the carrier. Without one the registry stays empty and delivery
  // fails closed.
  if (pairing) {
    const identity = registry.register({ deviceId: pairing.deviceId, key: pairing.key });
    startCarrier();
    // The scripted stand-in answers on the same carrier instance, which only the
    // in-memory (or an injected demo) carrier supports. Over ntfy the real phone
    // is external: attaching a host-side stand-in would call phone-mode methods
    // on a host-mode carrier.
    if (ntfy == null) attachPhone(identity, phoneBehavior);
  }

  const ledger = new AcceptedDecisions();
  const delivery = new InMemoryDelivery({ carrier, registry, ledger, ttlMs: decisionTtlMs });
  if (armed) delivery.arm();

  const phoneAnswerer = createPhoneAnswerer({ delivery, timeoutMs });
  // Prepend so an armed escalation reaches the phone before the local UI answerer.
  const off = ctx.on('approval/request', phoneAnswerer, { prepend: true });

  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    delivery.disarm();
    for (const deviceId of [...attached.keys()]) detachDevice(deviceId);
    // Close inbound carrier streams (ntfy decision subscriptions) after the
    // phones are detached, so nothing is delivered into a torn-down plugin.
    carrier.stop?.();
    if (typeof off === 'function') off();
    else if (off && typeof off.dispose === 'function') off.dispose();
  }

  // The returned cleanup doubles as the pairing control surface (it stays
  // callable as a disposer), so pair/revoke are reachable at runtime.
  return Object.assign(dispose, {
    pair: () => {
      const identity = registry.pair();
      startCarrier();
      return identity;
    },
    register: (identity) => {
      const adopted = registry.register(identity);
      startCarrier();
      return adopted;
    },
    attachPhone,
    revoke,
    revokeAll,
    isPaired: (deviceId) => registry.isPaired(deviceId),
    pairedDevices: () => registry.pairedDevices(),
  });
}
