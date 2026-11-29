import test from 'node:test';
import assert from 'node:assert/strict';

import { Config } from '../src/config.js';

// ---------------------------------------------------------------------------
// The schema is what makes away mode a DSH setting: only `.volatile()` fields
// are projected into the settings document, so the live switch must stay
// volatile and the startup wiring must stay ordinary.
// ---------------------------------------------------------------------------
test('the Config is a Schemastery schema the Loader and settings service can read', () => {
  assert.equal(Config?.['~standard']?.vendor, 'schemastery');
  assert.equal(Config.type, 'object');
});

test('the away switch is volatile so Settings can change it without a remount', () => {
  assert.equal(Config.dict.away.meta?.volatile, true);
  assert.equal(Config.dict.awayUntil.meta?.volatile, true);
  // The legacy seed is volatile too: the row reads it so a profile that still
  // says `armed: true` shows as away instead of "off".
  assert.equal(Config.dict.armed.meta?.volatile, true);
});

test('startup wiring stays ordinary so the form never exposes it', () => {
  for (const field of ['enabled', 'timeoutMs', 'ttlMs', 'phoneBehavior', 'ntfy', 'carrier', 'approvalUrl', 'ping']) {
    assert.notEqual(Config.dict[field].meta?.volatile, true, `${field} must not be volatile`);
  }
});

test('the pairing key and the Web Push private key are secret fields', () => {
  assert.equal(Config.dict.pairing.dict.key.meta?.role, 'secret');
  assert.equal(Config.dict.push.dict.privateKey.meta?.role, 'secret');
});

test('documented defaults survive the schema', () => {
  assert.equal(Config.dict.enabled.meta?.default, true);
  assert.equal(Config.dict.ping.meta?.default, true);
  assert.equal(Config.dict.timeoutMs.meta?.default, 60_000);
  assert.equal(Config.dict.phoneBehavior.meta?.default, 'approve');
});
