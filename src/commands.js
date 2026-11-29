/**
 * Away-mode host commands: `/away` routes sandbox escalations to the paired
 * phone while the owner is out, `/back` restores local prompts.
 *
 * The definitions are pure. The plugin owns the `AwayState`, the persistence
 * callback and the paired-device registry and passes them in, so this module
 * only parses the owner's input, flips the state, persists it, and renders the
 * confirmation. No DSH imports, and no real timers (the clock is injected, see
 * src/away.js).
 */

import { formatAwayUntil, parseAwayUntil } from './away.js';

/** The input hint shown next to `/away` in the DSH command palette. */
export const AWAY_INPUT_HINT = '30m | 2h | 18:00 | forever (default 1h)';

/**
 * The small result vocabulary a DSH command handler returns.
 *
 * @typedef {object} AwayCommandResult
 * @property {'success' | 'error'} kind
 * @property {string} text
 */

/**
 * A DSH `CommandDefinition`-shaped object: the fields the plugin registers are
 * `name`, `description`, the optional `input.hint`, and `handler`.
 *
 * @typedef {object} AwayCommandDefinition
 * @property {string} name
 * @property {string} description
 * @property {{ hint: string }} [input]
 * @property {(invocation: { rawInput?: string }) => Promise<AwayCommandResult>} handler
 */

/**
 * Build the `/away` and `/back` command definitions.
 *
 * @param {{
 *   away: import('./away.js').AwayState,
 *   persist: (next?: { on: boolean, until: number }) => Promise<boolean>,
 *   describeTarget: () => string,
 *   pairedDevices?: () => string[],
 *   timeoutMs: number,
 *   now?: () => number,
 * }} deps
 *   `away` is the plugin's single away switch, `persist` writes the setting down
 *   (resolving `false` when the runtime cannot store it), `describeTarget` names
 *   where escalations go, `pairedDevices` (optional) is how "no phone paired" is
 *   detected, `timeoutMs` is the fail-closed delivery window, and `now` is the
 *   injected clock used to resolve durations and render the deadline.
 * @returns {AwayCommandDefinition[]} `[away, back]`.
 */
export function createAwayCommands(deps) {
  if (!deps || typeof deps !== 'object') {
    throw new TypeError('createAwayCommands(deps): deps must be an object');
  }
  const { away, persist, describeTarget, pairedDevices, timeoutMs, now = Date.now } = deps;

  if (!away || typeof away.arm !== 'function' || typeof away.disarm !== 'function') {
    throw new TypeError('createAwayCommands(deps): deps.away must be an AwayState');
  }
  if (typeof persist !== 'function') {
    throw new TypeError('createAwayCommands(deps): deps.persist must be a function');
  }
  if (typeof describeTarget !== 'function') {
    throw new TypeError('createAwayCommands(deps): deps.describeTarget must be a function');
  }
  if (pairedDevices !== undefined && typeof pairedDevices !== 'function') {
    throw new TypeError('createAwayCommands(deps): deps.pairedDevices must be a function when set');
  }
  if (typeof now !== 'function') {
    throw new TypeError('createAwayCommands(deps): deps.now must be a function when set');
  }
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError('createAwayCommands(deps): deps.timeoutMs must be a positive number');
  }

  // The fail-closed window is reported in whole seconds, matching how the owner
  // talks about it ("a minute").
  const failClosedSeconds = Math.round(timeoutMs / 1000);
  const listPaired = typeof pairedDevices === 'function' ? pairedDevices : null;

  /** @returns {boolean} Whether the registry has no phone to route to. */
  function noPhonePaired() {
    if (!listPaired) return false;
    const devices = listPaired();
    return Array.isArray(devices) && devices.length === 0;
  }

  /**
   * Arm away mode for an explicit window, the default window, or indefinitely.
   *
   * @param {{ rawInput?: string }} [invocation]
   * @returns {Promise<AwayCommandResult>}
   */
  async function awayHandler(invocation = {}) {
    const nowMs = now();

    // Parse and arm before touching persistence: input the owner mistyped must
    // leave the switch exactly as it was.
    try {
      const until = parseAwayUntil(invocation?.rawInput ?? '', nowMs);
      away.arm(until);
    } catch (error) {
      if (!(error instanceof RangeError) && !(error instanceof TypeError)) throw error;
      return {
        kind: 'error',
        text: `${error.message} Away mode is unchanged. Try ${AWAY_INPUT_HINT}.`,
      };
    }

    // Read the normalized deadline back from the state, so `forever` (until 0)
    // and any normalization are what get persisted.
    const armedUntil = away.until;
    let persisted = true;
    try {
      persisted = await persist({ on: true, until: armedUntil });
    } catch {
      // A settings service that throws is in the same position as one that
      // refuses: the runtime stays armed, but the setting will not survive a
      // restart, so report it as runtime-only below.
      persisted = false;
    }

    const deadline =
      armedUntil === 0 ? 'with no deadline' : `until ${formatAwayUntil(armedUntil, nowMs)}`;
    const parts = [
      `Away mode is on ${deadline}.`,
      `Escalation target: ${describeTarget()}.`,
      `Unanswered escalations fail closed after ${failClosedSeconds} s.`,
    ];
    // Arming without a paired phone is allowed but useless in practice: every
    // request is denied rather than waiting, so say so instead of pretending.
    if (noPhonePaired()) {
      parts.push(
        'Warning: no phone is paired, so every escalation will be denied until a phone is paired.',
      );
    }
    if (persisted === false) {
      parts.push('This setting is runtime-only; it resets on restart.');
    }
    return { kind: 'success', text: parts.join(' ') };
  }

  /**
   * Disarm away mode so escalations prompt on this machine again.
   *
   * @returns {Promise<AwayCommandResult>}
   */
  async function backHandler() {
    away.disarm();
    let persisted = true;
    try {
      persisted = await persist({ on: false, until: 0 });
    } catch {
      // A settings service that throws is in the same position as one that
      // refuses: the runtime is back, but the setting will not survive a restart.
      persisted = false;
    }
    const parts = ['Away mode is off. Sandbox escalations prompt locally again.'];
    if (persisted === false) parts.push('This setting is runtime-only; it resets on restart.');
    return { kind: 'success', text: parts.join(' ') };
  }

  return [
    {
      name: 'away',
      description:
        'Route sandbox escalations to the paired phone while you are away (default: 1 hour).',
      input: { hint: AWAY_INPUT_HINT },
      handler: awayHandler,
    },
    {
      name: 'back',
      description: 'Stop routing sandbox escalations to the phone; prompt on this machine again.',
      handler: backHandler,
    },
  ];
}
