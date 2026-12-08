import test from 'node:test';
import assert from 'node:assert/strict';

import { DeviceRegistry } from '../src/pairing.js';
import { InMemoryCarrier } from '../src/delivery.js';

// T2 seam 2: pair() / revoke(). The registry is the host-side source of truth for
// "which device may receive a question and have its decision accepted".

test('pair() marks the device paired and returns the out-of-band payload', () => {
  const registry = new DeviceRegistry();
  const payload = registry.pair();

  assert.equal(typeof payload.deviceId, 'string');
  assert.ok(payload.deviceId.length > 0, 'deviceId must be a non-empty string');
  assert.equal(typeof payload.key, 'string');
  assert.ok(payload.key.length > 0, 'key must be a non-empty string');

  assert.equal(registry.isPaired(payload.deviceId), true);
  assert.deepEqual(registry.pairedDevices(), [payload.deviceId]);
  assert.equal(registry.size, 1);
});

test('pair() returns a payload whose key is out-of-band, not part of pairedDevices()', () => {
  const registry = new DeviceRegistry();
  const payload = registry.pair();

  // The carrier-facing listing exposes device ids only: no secret crosses it.
  assert.deepEqual(registry.pairedDevices(), [payload.deviceId]);
  assert.ok(
    registry.pairedDevices().every((deviceId) => deviceId !== payload.key),
    'the pairing key must never be published as a device id',
  );
});

test('pair() never touches a carrier: the key is returned out-of-band only', () => {
  const carrier = new InMemoryCarrier();
  const received = [];
  // Even the id this pairing is about to produce is subscribed: pair() still
  // publishes nothing. The key can only reach the phone via the returned payload.
  carrier.subscribe('device-1', (question) => received.push(question));

  const registry = new DeviceRegistry();
  const payload = registry.pair();

  assert.equal(payload.deviceId, 'device-1');
  assert.equal(received.length, 0, 'pair() must not publish anything over the carrier');
});

test('pair() generates unique ids for successive pairings', () => {
  const registry = new DeviceRegistry();
  const first = registry.pair();
  const second = registry.pair();

  assert.notEqual(first.deviceId, second.deviceId);
  assert.notEqual(first.key, second.key);
  assert.deepEqual(registry.pairedDevices(), [first.deviceId, second.deviceId]);
  assert.equal(registry.size, 2);
});

test('pair() skips an id already taken by a pre-registered device', () => {
  const registry = new DeviceRegistry();
  registry.register({ deviceId: 'device-1', key: 'stand-in-key-1' });

  const payload = registry.pair();

  assert.notEqual(payload.deviceId, 'device-1', 'pair() must not overwrite a pre-registered id');
  assert.equal(registry.isPaired('device-1'), true);
  assert.equal(registry.isPaired(payload.deviceId), true);
  assert.equal(registry.size, 2);
});

test('register() requires a non-empty key (only pair() mints keys)', () => {
  const registry = new DeviceRegistry();

  assert.throws(() => registry.register({ deviceId: 'device-x' }), /key/);
  assert.throws(() => registry.register({ deviceId: 'device-x', key: '' }), /key/);
  assert.throws(() => registry.register({} ), /deviceId/);

  assert.equal(registry.size, 0);
});

test('isPaired() is false for an unknown device id', () => {
  const registry = new DeviceRegistry();
  registry.pair();

  assert.equal(registry.isPaired('device-unknown'), false);
  assert.equal(registry.isPaired(''), false);
  assert.equal(registry.isPaired(undefined), false);
});

test('revoke() un-pairs exactly one device', () => {
  const registry = new DeviceRegistry();
  const first = registry.pair();
  const second = registry.pair();

  registry.revoke(first.deviceId);

  assert.equal(registry.isPaired(first.deviceId), false);
  assert.equal(registry.isPaired(second.deviceId), true);
  assert.deepEqual(registry.pairedDevices(), [second.deviceId]);
  assert.equal(registry.size, 1);
});

test('revoke() of an unknown device is a no-op', () => {
  const registry = new DeviceRegistry();
  const paired = registry.pair();

  assert.doesNotThrow(() => registry.revoke('device-unknown'));
  assert.equal(registry.size, 1);
  assert.equal(registry.isPaired(paired.deviceId), true);
});

test('revokeAll() empties the registry', () => {
  const registry = new DeviceRegistry();
  registry.pair();
  registry.pair();
  assert.equal(registry.size, 2);

  registry.revokeAll();

  assert.equal(registry.size, 0);
  assert.deepEqual(registry.pairedDevices(), []);
});

test('re-pairing after revokeAll() works', () => {
  const registry = new DeviceRegistry();
  registry.pair();
  registry.revokeAll();
  assert.equal(registry.size, 0);

  const again = registry.pair();

  assert.equal(typeof again.deviceId, 'string');
  assert.ok(again.deviceId.length > 0);
  assert.equal(registry.isPaired(again.deviceId), true);
  assert.equal(registry.size, 1);
  assert.deepEqual(registry.pairedDevices(), [again.deviceId]);
});

test('keyOf() exposes the stored key only while the device is paired', () => {
  const registry = new DeviceRegistry();
  const payload = registry.pair();

  assert.equal(registry.keyOf(payload.deviceId), payload.key);

  registry.revoke(payload.deviceId);
  assert.equal(registry.keyOf(payload.deviceId), undefined);
});

test('register() accepts optional deviceName and stores it', () => {
  const registry = new DeviceRegistry();
  registry.register({ deviceId: 'device-1', key: 'stand-in-key-1', deviceName: 'My Phone' });

  assert.equal(registry.isPaired('device-1'), true);
  assert.equal(registry.keyOf('device-1'), 'stand-in-key-1');
  assert.deepEqual(registry.pairedDevicesWithNames(), [{ deviceId: 'device-1', deviceName: 'My Phone' }]);
});

test('register() works without deviceName (backward compat)', () => {
  const registry = new DeviceRegistry();
  registry.register({ deviceId: 'device-1', key: 'stand-in-key-1' });

  assert.deepEqual(registry.pairedDevicesWithNames(), [{ deviceId: 'device-1', deviceName: undefined }]);
});

test('pair() accepts optional deviceName', () => {
  const registry = new DeviceRegistry();
  const payload = registry.pair({ deviceName: 'Tablet' });

  assert.equal(registry.isPaired(payload.deviceId), true);
  assert.deepEqual(registry.pairedDevicesWithNames(), [{ deviceId: payload.deviceId, deviceName: 'Tablet' }]);
});

test('pairedDevicesWithNames() returns names for all registered devices', () => {
  const registry = new DeviceRegistry();
  registry.register({ deviceId: 'device-1', key: 'key-1', deviceName: 'Phone' });
  registry.register({ deviceId: 'device-2', key: 'key-2' }); // no name
  registry.pair({ deviceName: 'Watch' });

  const withNames = registry.pairedDevicesWithNames();
  assert.equal(withNames.length, 3);
  assert.ok(withNames.some(d => d.deviceId === 'device-1' && d.deviceName === 'Phone'));
  assert.ok(withNames.some(d => d.deviceId === 'device-2' && d.deviceName === undefined));
  assert.ok(withNames.some(d => d.deviceName === 'Watch'));
});

test('pairedDevices() still returns string[] for backward compat', () => {
  const registry = new DeviceRegistry();
  registry.register({ deviceId: 'device-1', key: 'key-1', deviceName: 'Phone' });
  registry.pair({ deviceName: 'Tablet' });

  const devices = registry.pairedDevices();
  assert.ok(Array.isArray(devices));
  assert.equal(typeof devices[0], 'string');
  assert.ok(devices.includes('device-1'));
});

test('revoke() removes device from pairedDevicesWithNames()', () => {
  const registry = new DeviceRegistry();
  registry.register({ deviceId: 'device-1', key: 'key-1', deviceName: 'Phone' });
  registry.register({ deviceId: 'device-2', key: 'key-2', deviceName: 'Tablet' });

  registry.revoke('device-1');

  assert.deepEqual(registry.pairedDevicesWithNames(), [{ deviceId: 'device-2', deviceName: 'Tablet' }]);
});

test('revokeAll() clears pairedDevicesWithNames()', () => {
  const registry = new DeviceRegistry();
  registry.register({ deviceId: 'device-1', key: 'key-1', deviceName: 'Phone' });
  registry.pair({ deviceName: 'Tablet' });

  registry.revokeAll();

  assert.deepEqual(registry.pairedDevicesWithNames(), []);
  assert.equal(registry.size, 0);
});

test('register() throws if deviceName is not a string', () => {
  const registry = new DeviceRegistry();

  assert.throws(
    () => registry.register({ deviceId: 'device-1', key: 'key-1', deviceName: 123 }),
    /deviceName must be a string/
  );
  assert.equal(registry.size, 0);
});
