/**
 * T3 single-use ledger: a decision can settle a request id exactly once. A replay
 * of an already-accepted request id is refused.
 */

export class AcceptedDecisions {
  /** @type {Set<string>} */
  #accepted = new Set();

  /** @param {string} requestId */
  has(requestId) {
    return this.#accepted.has(requestId);
  }

  /**
   * @param {string} requestId
   * @returns {boolean} true when newly accepted, false on replay
   */
  accept(requestId) {
    if (this.#accepted.has(requestId)) return false;
    this.#accepted.add(requestId);
    return true;
  }

  /** @returns {number} number of accepted request ids */
  get size() {
    return this.#accepted.size;
  }
}
