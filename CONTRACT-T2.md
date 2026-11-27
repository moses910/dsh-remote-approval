# Build contract — T2 (pairing & revocation)

T2 cuts seam 2 (`pair` / `revoke`) and L4 (the phone holds a key), exercised through
the L1 routing. T1 behavior is preserved; the carrier becomes device-addressed so
pairing gates delivery.

## New: `src/pairing.js` — `DeviceRegistry`

- `pair(): { deviceId: string, key: string }` — generate a device identity and return
  the **out-of-band** payload. `key` is a stand-in secret (T3 replaces it with real
  crypto). `pair()` must NOT touch the carrier; the key travels only in the returned
  payload.
- `isPaired(deviceId): boolean`
- `pairedDevices(): string[]`
- `revoke(deviceId): void`
- `revokeAll(): void`
- `get size(): number`

Device ids are unique (`device-1`, `device-2`, …). Re-pairing after `revokeAll` must
work.

## Evolve: `src/delivery.js`

### `InMemoryCarrier` (device-addressed)

- `subscribe(deviceId, handler): () => void`
- `publish(question, recipients): void` — deliver only to subscribers whose `deviceId`
  is in `recipients` (an iterable of device ids).
- `onDecision(requestId, handler)` where `handler(deviceId, decision)`; returns an
  unsubscribe.
- `respond(deviceId, requestId, decision): void` — first response per `requestId` wins;
  an unknown or already-settled `requestId` is ignored.
- `get subscriberCount()`, `get pendingCount()`.

### `PairedPhone` (replaces `ScriptedPhone`)

- `constructor({ deviceId, key })`
- `attach(carrier, { behavior: 'approve' | 'deny' | 'ignore' }): () => void` — subscribe
  under its `deviceId`; on a question call
  `carrier.respond(this.deviceId, question.requestId, behavior)` unless
  `behavior === 'ignore'`. The returned detach removes only its own subscription and
  is idempotent.

### `InMemoryDelivery`

- `constructor({ carrier, registry })`
- `deliver(question, { timeoutMs, signal })`:
  - `recipients = registry.pairedDevices()`; if empty → resolve `'unavailable'`.
  - register a decision handler that **ignores** a decision whose `deviceId` is not
    currently paired (revocation is effective immediately, including mid-flight).
  - `publish(question, recipients)`; timer → `'timeout'`; abort → `'unavailable'`;
    clears the timer and abort listener on every settle path.

## Evolve: `src/plugin.js`

- Build `registry`, `carrier`, `delivery`.
- `config.pairing?: { deviceId, key }` — when present, register it and attach a
  `PairedPhone({ ...config.pairing })` with `config.phoneBehavior` (default `'approve'`).
- Register the answerer with `prepend: true`; return the idempotent disposer that
  detaches the phone, disarms, and unregisters exactly once.

## Routing (unchanged from T1)

- not armed **or not a sandbox escalation** → `next()`.
- no paired device / revoked → delivery `'unavailable'` → `'rejected'` (fail closed).
- `approve` → `'allowed-once'`; `deny`/`timeout`/`unavailable` → `'rejected'`;
  abort (pre-flight or mid-flight) → `'cancelled'`.

## Tests (update the T1 suite, add T2)

- `test/pairing.test.js` (new): `pair()` marks the device paired and returns a
  non-empty `deviceId` + `key`; ids are unique; `revoke` un-pairs; `revokeAll`
  empties the registry; re-pair after `revokeAll` works.
- `test/delivery.test.js` (update): a paired device receives and grants; an **unpaired**
  subscriber receives nothing (registry has `A`, subscriber `B` gets no question); a
  **revoked** device's decision is ignored (revoke mid-flight → `'timeout'`); the
  pairing `key` never appears in the published question.
- `test/answerer.test.js` (update): every fixture uses a paired device; keep all T1
  scenarios green; add: armed + **no paired device** → `'rejected'`; after `revoke` →
  the next request is `'rejected'` and the phone is not asked.
- `test/plugin.test.js` (update): a pre-paired device grants an armed escalation;
  `prepend: true`; idempotent dispose.

## Acceptance

- `node --test --test-isolation=none test/` is green (T1 + T2 suites).
- T1 behavior preserved; only local imports (`./constants.js`, `./pairing.js`,
  `./delivery.js`, `./answerer.js`); no `@deepseek-ai/*` or external package.

## Revision — applied after the T2 review

- `DeviceRegistry.register({ deviceId, key })` is part of the seam and **requires a
  non-empty key** (only `pair()` mints keys), so a malformed `config.pairing` cannot
  create a phantom device. `pair()` skips ids already taken by a pre-registered device.
- `apply()` returns the idempotent cleanup **augmented with the pairing control
  surface**: `pair()`, `register(identity)`, `attachPhone(identity, behavior?)`,
  `revoke(deviceId)`, `revokeAll()`, `isPaired(deviceId)`, `pairedDevices()`.
  `revoke`/`revokeAll` also detach the matching phone subscription.
- `InMemoryCarrier.publish(question, recipients)` requires an iterable `recipients`;
  `InMemoryDelivery.deliver` fails closed if a subscriber throws.
- `PairedPhone` keeps its key private (no public `key` getter) until T3 verifies it.
