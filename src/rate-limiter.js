/**
 * T2a DecisionRateLimiter: sliding-window rate limiting per device.
 * Uses a Map<deviceId, number[]> storing timestamps of decisions.
 */

const WINDOW_MS = 60_000;

/**
 * @param {{ maxPerMinute?: number }} [options]
 */
export class DecisionRateLimiter {
  /**
   * @param {{ maxPerMinute?: number }} [options]
   */
  constructor({ maxPerMinute = 10 } = {}) {
    /** @type {Map<string, number[]>} */
    this._buckets = new Map();
    /** @type {number} */
    this._maxPerMinute = maxPerMinute;
  }

  /**
   * Check if a decision would be allowed for the device without recording it.
   * Cleans expired timestamps first.
   * @param {string} deviceId
   * @returns {boolean} true if allowed, false if rate exceeded
   */
  check(deviceId) {
    if (this._maxPerMinute <= 0) return true;

    const now = Date.now();
    const bucket = this._getOrCreateBucket(deviceId);
    this._prune(bucket, now);

    return bucket.length < this._maxPerMinute;
  }

  /**
   * Record a decision for the device.
   * Cleans expired timestamps first.
   * @param {string} deviceId
   */
  record(deviceId) {
    if (this._maxPerMinute <= 0) return;

    const now = Date.now();
    const bucket = this._getOrCreateBucket(deviceId);
    this._prune(bucket, now);
    bucket.push(now);
  }

  /**
   * Check if a decision would be allowed AND record it atomically.
   * This is the primary method for rate limiting decisions - it checks the
   * current count and records the new decision in one operation.
   * @param {string} deviceId
   * @returns {boolean} true if allowed (and recorded), false if rate exceeded
   */
  checkAndRecord(deviceId) {
    if (this._maxPerMinute <= 0) return true;

    const now = Date.now();
    const bucket = this._getOrCreateBucket(deviceId);
    this._prune(bucket, now);

    if (bucket.length >= this._maxPerMinute) {
      return false;
    }
    bucket.push(now);
    return true;
  }

  /**
   * @param {string} deviceId
   * @returns {number[]}
   */
  _getOrCreateBucket(deviceId) {
    let bucket = this._buckets.get(deviceId);
    if (!bucket) {
      bucket = [];
      this._buckets.set(deviceId, bucket);
    }
    return bucket;
  }

  /**
   * Remove timestamps older than the sliding window.
   * @param {number[]} bucket
   * @param {number} now
   */
  _prune(bucket, now) {
    const cutoff = now - WINDOW_MS;
    // Since timestamps are added in order, we can find the first valid index
    let i = 0;
    while (i < bucket.length && bucket[i] < cutoff) {
      i++;
    }
    if (i > 0) {
      bucket.splice(0, i);
    }
  }
}