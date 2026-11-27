/**
 * Shared constants for the remote-approval seam.
 *
 * The fail-closed delivery timeout has a single named source so the answerer,
 * the delivery backend, the plugin wiring and the tests cannot drift apart.
 */

/** @type {number} default fail-closed timeout for an unanswered phone question */
export const DEFAULT_TIMEOUT_MS = 60_000;
