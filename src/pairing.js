/**
 * T2 pairing seam: the host-side registry of devices allowed to receive questions
 * and have their decisions accepted. Pairing is out-of-band: `pair()` returns the
 * device identity + stand-in secret to the caller (local QR/out-of-band channel in
 * the real product); the registry never publishes a key over the carrier. T3
 * replaces the stand-in key with real crypto.
 */

import { randomBytes } from 'node:crypto';

/**
 * The host-side source of truth for paired devices.
 *
 * A device is paired until it is revoked. `pair()` mints a new identity; `register()`
 * adopts an identity provisioned out of band (the plugin's `config.pairing` wiring).
 * Neither method touches a carrier.
 */
export class DeviceRegistry {
  /** @type {Map<string, string>} deviceId -> stand-in pairing key */
  #devices = new Map();
  #nextDeviceNumber = 0;

  /**
   * Generate a device identity and return the out-of-band pairing payload.
   * Skips any id already taken by a pre-registered device. The key is returned to
   * the caller only: nothing is published anywhere.
   *
   * @returns {{ deviceId: string, key: string }}
   */
  pair() {
    let deviceId;
    do {
      deviceId = `device-${++this.#nextDeviceNumber}`;
    } while (this.#devices.has(deviceId));
    return this.register({ deviceId, key: this.#makeKey() });
  }

  /**
   * Adopt an identity provisioned out of band. The key is required: only `pair()`
   * mints keys, so a malformed config cannot "pair" a device the phone never
   * received a key for (a phantom the phone could never authenticate).
   *
   * @param {{ deviceId: string, key: string }} identity
   * @returns {{ deviceId: string, key: string }} the registered identity
   */
  register({ deviceId, key } = {}) {
    if (typeof deviceId !== 'string' || deviceId.length === 0) {
      throw new TypeError('DeviceRegistry.register({ deviceId }): deviceId must be a non-empty string');
    }
    if (typeof key !== 'string' || key.length === 0) {
      throw new TypeError('DeviceRegistry.register({ key }): key must be a non-empty string');
    }
    this.#devices.set(deviceId, key);
    return { deviceId, key };
  }

  /**
   * @param {string} deviceId
   * @returns {boolean} whether the device may currently be addressed / trusted
   */
  isPaired(deviceId) {
    return this.#devices.has(deviceId);
  }

  /**
   * The carrier-facing view of the registry: device ids only, never keys.
   * @returns {string[]}
   */
  pairedDevices() {
    return [...this.#devices.keys()];
  }

  /**
   * The host's stored shared key for a paired device, used to verify a decision
   * envelope. Returns `undefined` once the device is revoked.
   * @param {string} deviceId
   * @returns {string | undefined}
   */
  keyOf(deviceId) {
    return this.#devices.get(deviceId);
  }

  /**
   * Remove one device's access. Effective immediately for both delivery and
   * decision acceptance.
   * @param {string} deviceId
   */
  revoke(deviceId) {
    this.#devices.delete(deviceId);
  }

  /** Remove every device's access ("revoke all" from either side). */
  revokeAll() {
    this.#devices.clear();
  }

  /** @returns {number} number of currently paired devices */
  get size() {
    return this.#devices.size;
  }

  /**
   * A cryptographically random 32-byte secret (base64url). T3 signs decisions with
   * it and T4 derives the question-encryption key from it, so it must be a CSPRNG
   * value that never crosses the carrier.
   * @returns {string}
   */
  #makeKey() {
    return randomBytes(32).toString('base64url');
  }
}
