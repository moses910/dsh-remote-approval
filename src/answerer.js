/**
 * T1 phone answerer: routes DSH approval requests to the phone delivery backend
 * and maps its decisions onto DSH's approval vocabulary. See CONTRACT.md.
 */

import { DEFAULT_TIMEOUT_MS } from './constants.js';

/** Prefix the DSH sandbox escalation asker puts on `reason`. */
export const ESCALATION_REASON_PREFIX = 'escalate sandbox to ';

/**
 * Default escalation detector. DSH sets `approvalKind` to
 * `'sandbox-escalation'` for sandbox escalations (preferred, new field).
 * For backward compatibility, DSH also sets `reason` to
 * `escalate sandbox to <mode>: <justification>` for sandbox escalations.
 * Anything else (for example plugin-manager approvals) must not reach the phone.
 * The check is injectable via the `isEscalation` option of `createPhoneAnswerer`.
 *
 * @type {import('./types.js').IsEscalation}
 */
export function defaultIsEscalation(req) {
  // New preferred field
  if (req?.approvalKind === 'sandbox-escalation') return true;
  // Backward compatibility: reason string prefix
  return typeof req?.reason === 'string' && req.reason.startsWith(ESCALATION_REASON_PREFIX);
}

/**
 * @param {{
 *   delivery: import('./types.js').DeliveryContract,
 *   timeoutMs?: number,
 *   isEscalation?: import('./types.js').IsEscalation,
 * }} opts
 * @returns {import('./types.js').ApprovalAnswerer}
 */
export function createPhoneAnswerer({
  delivery,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  isEscalation = defaultIsEscalation,
} = {}) {
  if (!delivery || typeof delivery.deliver !== 'function') {
    throw new TypeError('createPhoneAnswerer({ delivery }): delivery must expose deliver()');
  }
  if (typeof delivery.isArmed !== 'function') {
    throw new TypeError('createPhoneAnswerer({ delivery }): delivery must expose isArmed()');
  }
  if (typeof isEscalation !== 'function') {
    throw new TypeError('createPhoneAnswerer({ isEscalation }): isEscalation must be a function');
  }

  let requestCounter = 0;

  return async function phoneAnswerer(req, next) {
    // Routing rule 1: only an armed, sandbox-escalation request is ours; every
    // other request defers to the next answerer and is never sent to the phone.
    if (!delivery.isArmed() || !isEscalation(req)) return next();

    // Routing rule 2: an already-withdrawn request is cancelled, never delivered.
    if (req?.signal?.aborted) return 'cancelled';

    const question = {
      requestId: req?.callId ?? `remote-approval-${++requestCounter}`,
      toolName: req?.toolName,
      reason: req?.reason,
      // The phone learns the host's actual deadline inside the ciphertext, so a
      // custom timeoutMs cannot drift from what the phone tells the owner.
      expiresAt: Date.now() + timeoutMs,
    };

    const decision = await delivery.deliver(question, { timeoutMs, signal: req?.signal });

    // Routing rule 3: an abort that arrives during delivery is a cancellation,
    // not a carrier failure; only then map the delivery decision.
    if (req?.signal?.aborted) return 'cancelled';
    if (decision === 'approve') return 'allowed-once';
    if (decision === 'deny' || decision === 'timeout' || decision === 'unavailable') return 'rejected';
    return 'unavailable';
  };
}
