/**
 * Shared test helpers. Local-only ESM so the suites stay dependency-free.
 */

/**
 * Race a promise against a rejection deadline so a hung test fails loudly instead
 * of hanging the runner.
 * @param {Promise<unknown>} promise
 * @param {number} ms
 */
export function withDeadline(promise, ms) {
  let timer = null;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`test deadline exceeded after ${ms}ms`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}
