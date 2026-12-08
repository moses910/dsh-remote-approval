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
import { createNtfyCarrier, createHttpTransport } from './carrier-ntfy.js';
import { AwayState, formatAwayUntil } from './away.js';
import { createAwayCommands } from './commands.js';
import { DecisionRateLimiter } from './rate-limiter.js';
import { AuditLogger } from './audit-log.js';

export const inject = ['approval'];

/**
 * Pick the carrier for one plugin instance: the injected one when supplied
 * (tests or a custom transport), the real ntfy carrier over HTTP when
 * `config.ntfy` is set, and the offline `InMemoryCarrier` otherwise.
 *
 * @param {import('./types.js').CarrierContract | null} injectedCarrier
 * @param {{ baseUrl?: string } | null} ntfy
 * @param {import('./pairing.js').DeviceRegistry} registry
 * @param {{ ping?: boolean, approvalUrl?: string | null, push?: { publicKey: string, privateKey: string, subject?: string } | null, auditLogger?: import('./audit-log.js').AuditLogger }} [notification]
 * @returns {import('./types.js').CarrierContract}
 */
function resolveCarrier(injectedCarrier, ntfy, registry, { ping = true, approvalUrl = null, push = null, auditLogger = null } = {}) {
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
    // A declared Config schema resolves an absent optional object to `{}`. An
    // empty object is "no relay configured"; a non-empty one without an address
    // is a typo, and silently falling back to the offline carrier would make the
    // phone stop receiving questions without saying why.
    const configured = Object.keys(ntfy).length > 0;
    if (configured && (typeof ntfy.baseUrl !== 'string' || ntfy.baseUrl.length === 0)) {
      throw new TypeError('apply(ctx, config): config.ntfy.baseUrl must be a non-empty string');
    }
    if (configured) {
      const pushConfigured = push != null && Object.keys(push).length > 0;
      if (pushConfigured && (typeof push.publicKey !== 'string' || typeof push.privateKey !== 'string')) {
        throw new TypeError('apply(ctx, config): config.push must be { publicKey, privateKey } (base64url)');
      }
      return createNtfyCarrier({
        transport: createHttpTransport({ baseUrl: ntfy.baseUrl }),
        registry,
        ping: ping === false ? false : { click: approvalUrl ?? undefined },
        push: pushConfigured ? { vapid: { publicKey: push.publicKey, privateKey: push.privateKey }, subject: push.subject } : undefined,
        auditLogger,
      });
    }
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
 *   away?: boolean | { get: () => unknown },
 *   awayUntil?: number | { get: () => unknown },
 *   timeoutMs?: number,
 *   ttlMs?: number,
 *   pairing?: { deviceId: string, key: string, deviceName?: string } | Array<{ deviceId: string, key: string, deviceName?: string }>,
 *   phoneBehavior?: 'approve' | 'deny' | 'ignore',
 *   ntfy?: { baseUrl?: string },
 *   carrier?: import('./types.js').CarrierContract,
 *   approvalUrl?: string,
 *   ping?: boolean,
 *   push?: { publicKey: string, privateKey: string, subject?: string },
 *   rateLimit?: { maxDecisionsPerMinute?: number },
 *   auditLog?: { path?: string, maxSize?: number, maxDays?: number },
 * }} [config]
 *   `pairing` is a pre-provisioned identity (arrived out of band); when present it
 *   is registered and the carrier is started. With the in-memory/injected demo
 *   carrier a scripted `PairedPhone` is also attached; with `config.ntfy` the real
 *   phone answers, so no stand-in is attached (it would be an instance on the
 *   wrong side of the carrier). `phoneBehavior` is the scripted stand-in's
 *   behavior (default `'approve'`). `pairing` may be a single object or an array;
 *   each entry may include an optional `deviceName` which is stored in the
 *   registry and surfaced via `pairedDevicesWithNames()`.
 *   `ntfy` wires the real carrier: `createNtfyCarrier({ transport:
 *   createHttpTransport({ baseUrl: ntfy.baseUrl }), registry })`, started for the
 *   paired device. `carrier` injects an already-built carrier instead (tests, or a
 *   self-hosted transport). With neither, the default stays `InMemoryCarrier`,
 *   the offline demo carrier. Without a paired device an armed request fails closed
 *   (`'unavailable'` -> `'rejected'`).
 *   `approvalUrl` is the approver page (the phone PWA) the ntfy notification
 *   should open; `ping: false` suppresses that wake notification entirely.
 *   `ttlMs` defaults to `timeoutMs + 5s` (see `resolveDecisionTtlMs`).
 *   `away`/`awayUntil` may arrive as live volatile references from a declared
 *   Config schema; a plain boolean/number keeps the offline and test path.
 *   `auditLog` configures audit logging: `path` (default './audit.log.jsonl'),
 *   `maxSize` (default 10MB), `maxDays` (default 30).
 * @param {{
 *   on: (event: string, listener: import('./types.js').ApprovalAnswerer, options?: { prepend?: boolean }) => (() => void) | { dispose: () => void },
 *   get?: (name: string) => unknown,
 *   inject?: (deps: string[], callback: (scope: any) => void) => (() => void),
 *   fiber?: { entry?: { options?: { id?: string } } },
 * }} ctx
 *   The Cordis context. `ctx.on` registers the answerer; `ctx.get`/`ctx.inject`
 *   reach the optional `settings`, `commands`, and `systemPrompt` services (the
 *   plugin still loads without them), and `ctx.fiber.entry` supplies the profile
 *   entry id used as the settings namespace.
 * @returns {((() => void) & {
 *   pair: () => { deviceId: string, key: string },
 *   register: (identity: { deviceId: string, key: string, deviceName?: string }) => { deviceId: string, key: string },
 *   attachPhone: (identity: { deviceId: string, key: string }, behavior?: 'approve' | 'deny' | 'ignore') => (() => void),
 *   revoke: (deviceId: string) => void,
 *   revokeAll: () => void,
 *   isPaired: (deviceId: string) => boolean,
 *   pairedDevices: () => string[],
 *   away: () => { on: boolean, until: number },
 *   setAway: (untilMs?: number) => Promise<{ on: boolean, until: number, persisted: boolean }>,
 *   back: () => Promise<{ on: false, until: 0, persisted: boolean }>,
 *   persistAway: (next?: { on: boolean, until: number }) => Promise<boolean>,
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
    rateLimit = null,
    auditLog = null,
  } = config;

  // A disabled plugin stays out of the waterfall entirely.
  if (!enabled) return () => {};

  // -------------------------------------------------------------------------
  // Away mode: the owner has stepped away and answers escalations on the
  // phone. The state is seeded from Config, kept live by loader volatile
  // updates, and persisted back through the settings service so it survives a
  // restart. `armed` is the legacy static seed, used only until `away` is
  // written for the first time.
  // -------------------------------------------------------------------------
  /** Read a Config field that may be a live volatile reference or a plain value. */
  const readConfig = (value, fallback) => {
    if (value && typeof value.get === 'function') {
      const live = value.get();
      return live === undefined ? fallback : live;
    }
    return value === undefined ? fallback : value;
  };
  const isVolatileRef = (value) => Boolean(value) && typeof value.get === 'function';

  const away = new AwayState();
  const seedAway = () => {
    const rawAway = readConfig(config.away, undefined);
    const rawUntil = readConfig(config.awayUntil, 0);
    return away.sync(rawAway === undefined ? Boolean(armed) : Boolean(rawAway), rawUntil);
  };
  const seeded = seedAway();

  // Declared early: the away handlers run from timers, config commits, and the
  // model context, all of which may outlive an explicit dispose() call.
  let disposed = false;

  const entryId = () => ctx.fiber?.entry?.options?.id;
  const settingsService = () => (typeof ctx.get === 'function' ? ctx.get('settings') : undefined);

  /**
   * Write the current away state into the profile's settings document. A
   * refusal is reported to the caller (the command says so) but never breaks an
   * approval path. Refused after dispose.
   * @param {{ on: boolean, until: number }} [next]
   * @returns {Promise<boolean>}
   */
  async function persistAway(next = { on: away.on, until: away.until }) {
    if (disposed) return false;
    const settings = settingsService();
    const id = entryId();
    if (!settings || typeof settings.update !== 'function' || !id) return false;
    try {
      await settings.update(id, { away: next.on, awayUntil: next.until });
      return true;
    } catch {
      return false;
    }
  }

  /** The model-visible line while the owner is away; empty otherwise. */
  function awayContextText() {
    if (!away.on) return '';
    const until = formatAwayUntil(away.until, Date.now());
    const window = away.until === 0 ? until : `until ${until}`;
    const seconds = Math.round(timeoutMs / 1000);
    return `The owner is away from this computer ${window}. Sandbox escalations are answered on their paired phone; a tap may take up to ${seconds} s, after which the operation is denied. Do not assume a desktop approval prompt will appear.`;
  }

  let promptService = null;
  let awayContextDisposer = null;
  /**
   * Adopt the systemPrompt service from the plugin's own context. Registration is
   * retried on the next state change when the service activates later, and it
   * must happen on this context: an injected child scope is not the scope that
   * renders the agent prompt.
   * @returns {boolean} whether the service is now available
   */
  function adoptPromptService() {
    const prompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : undefined;
    if (!prompt || typeof prompt.context !== 'function') return false;
    promptService = prompt;
    return true;
  }

  /** Keep one runtime-context registration while away, and none while back. */
  function syncAwayContext() {
    if (disposed) return;
    if (promptService === null && !adoptPromptService()) return;
    if (away.on && awayContextDisposer === null) {
      awayContextDisposer = promptService.context({
        name: 'remote-approval:away',
        order: 150,
        text: awayContextText,
      });
    } else if (!away.on && awayContextDisposer !== null) {
      awayContextDisposer();
      awayContextDisposer = null;
    }
  }

  const attachSystemPrompt = () => {
    if (adoptPromptService()) syncAwayContext();
  };

  const applyAway = (state) => {
    if (disposed) return;
    if (state.on) delivery.arm();
    else delivery.disarm();
    // A deadline that passed while running is persisted once, so a fresh read
    // (Settings, the phone, a restart) sees the closed state rather than a stale
    // open one.
    if (state.expired) void persistAway({ on: false, until: 0 });
    syncAwayContext();
  };

  const registry = new DeviceRegistry();
  const decisionTtlMs = resolveDecisionTtlMs({ timeoutMs, ttlMs });
  
  // Create audit logger if configured
  const auditLogger = auditLog && typeof auditLog === 'object'
    ? new AuditLogger({
        path: auditLog.path,
        maxSize: auditLog.maxSize,
        maxDays: auditLog.maxDays,
      })
    : null;
  
  const carrier = resolveCarrier(injectedCarrier, ntfy, registry, { ping, approvalUrl, push, auditLogger });
  const rateLimiter = rateLimit && typeof rateLimit.maxDecisionsPerMinute === 'number'
    ? new DecisionRateLimiter({ maxPerMinute: rateLimit.maxDecisionsPerMinute })
    : null;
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
  // fails closed. A declared Config schema resolves an absent optional object to
  // `{}`, so require the two identity fields rather than the object itself.
  // `pairing` may be a single object or an array; each entry may include an
  // optional `deviceName` which is stored in the registry.
  const pairings = Array.isArray(pairing) ? pairing : (pairing ? [pairing] : []);
  for (const p of pairings) {
    if (p?.deviceId && p?.key) {
      registry.register({ deviceId: p.deviceId, key: p.key, deviceName: p.deviceName });
    }
  }
  if (pairings.length > 0) {
    startCarrier();
    // The scripted stand-in answers on the same carrier instance, which only the
    // in-memory (or an injected demo) carrier supports. Over ntfy the real phone
    // is external: attaching a host-side stand-in would call phone-mode methods
    // on a host-mode carrier.
    if (ntfy == null) {
      for (const p of pairings) {
        if (p?.deviceId && p?.key) {
          attachPhone({ deviceId: p.deviceId, key: p.key }, phoneBehavior);
        }
      }
    }
  }

  const ledger = new AcceptedDecisions();
  const delivery = new InMemoryDelivery({ carrier, registry, ledger, ttlMs: decisionTtlMs, rateLimiter, auditLogger });
  if (away.on) delivery.arm();
  away.onChange(applyAway);

  const phoneAnswerer = createPhoneAnswerer({ delivery, timeoutMs });
  // Prepend so an armed escalation reaches the phone before the local UI answerer.
  const off = ctx.on('approval/request', phoneAnswerer, { prepend: true });

  // A committed settings write (Settings row, `/away`, or a profile edit)
  // arrives as a volatile update; adopt it without remounting the plugin. The
  // listener is captured so dispose() can remove it instead of leaving a torn
  // down plugin that re-arms on the next commit.
  let offVolatile = null;
  if (isVolatileRef(config.away) || isVolatileRef(config.awayUntil)) {
    offVolatile = ctx.on('loader/volatile-update', () => {
      if (disposed) return;
      const outcome = seedAway();
      // `sync` announces a change (applyAway persists expiry); it does not
      // announce an already-stale value that changed nothing, so persist that
      // case here instead of writing twice.
      if (outcome.expired && !outcome.changed) void persistAway({ on: false, until: 0 });
      syncAwayContext();
    });
  }

  // The first read may already be stale (`away: true` from a previous run whose
  // deadline has passed); persist the closed state once so every surface agrees.
  // A legacy-seeded profile needs no write: `armed` is volatile too, so the row
  // reads it and shows the live routing state without touching the profile.
  if (seeded.expired) void persistAway({ on: false, until: 0 });
  syncAwayContext();

  // The model context and the commands are optional services. The immediate
  // attempt uses the plugin's own context (the one that renders prompts); the
  // inject child only serves as a wake-up for a service that activates later.
  let offPromptScope = null;
  attachSystemPrompt();
  if (typeof ctx.inject === 'function') {
    offPromptScope = ctx.inject(['systemPrompt'], attachSystemPrompt);
  }

  // /away and /back: the human-initiated switch.
  const commandDisposers = [];
  let commandsRegistered = false;
  const registerCommands = () => {
    if (commandsRegistered) return;
    const commands = typeof ctx.get === 'function' ? ctx.get('commands') : undefined;
    if (!commands || typeof commands.register !== 'function') return;
    const definitions = createAwayCommands({
      away,
      persist: persistAway,
      describeTarget: () => registry.pairedDevices()[0] ?? 'no paired phone',
      pairedDevices: () => registry.pairedDevices(),
      timeoutMs,
    });
    commandsRegistered = true;
    for (const definition of definitions) {
      const disposer = commands.register(definition);
      if (typeof disposer === 'function') commandDisposers.push(disposer);
      else if (disposer && typeof disposer.dispose === 'function') commandDisposers.push(() => disposer.dispose());
    }
  };
  let offCommandsScope = null;
  registerCommands();
  if (typeof ctx.inject === 'function') {
    offCommandsScope = ctx.inject(['commands'], registerCommands);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    delivery.disarm();
    if (awayContextDisposer !== null) {
      awayContextDisposer();
      awayContextDisposer = null;
    }
    if (typeof offVolatile === 'function') offVolatile();
    else if (offVolatile && typeof offVolatile.dispose === 'function') offVolatile.dispose();
    if (typeof offPromptScope === 'function') offPromptScope();
    if (typeof offCommandsScope === 'function') offCommandsScope();
    while (commandDisposers.length > 0) commandDisposers.pop()();
    away.dispose();
    for (const deviceId of [...attached.keys()]) detachDevice(deviceId);
    // Close inbound carrier streams (ntfy decision subscriptions) after the
    // phones are detached, so nothing is delivered into a torn-down plugin.
    carrier.stop?.();
    if (typeof off === 'function') off();
    else if (off && typeof off.dispose === 'function') off.dispose();
  }

  // The returned cleanup doubles as the pairing control surface (it stays
  // callable as a disposer), so pair/revoke and away are reachable at runtime.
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
    pairedDevicesWithNames: () => registry.pairedDevicesWithNames(),
    /** @returns {{ on: boolean, until: number }} the current away state */
    away: () => ({ on: away.on, until: away.until }),
    /**
     * Turn away mode on for a deadline (epoch ms; 0 = no deadline).
     * @param {number} [untilMs]
     */
    setAway: async (untilMs = 0) => {
      away.arm(untilMs);
      const persisted = await persistAway({ on: true, until: away.until });
      return { on: away.on, until: away.until, persisted };
    },
    /** Turn away mode off; escalations prompt on this computer again. */
    back: async () => {
      away.disarm();
      const persisted = await persistAway({ on: false, until: 0 });
      return { on: false, until: 0, persisted };
    },
    persistAway,
  });
}
