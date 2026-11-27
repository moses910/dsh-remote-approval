# Build contract — T3 (authenticated, bound, single-use decisions)

T3 cuts L2 (decision shape) + L4 (the phone signs) + L1 (the host verifies before
granting). Every grant becomes a **decision envelope** signed by the paired phone,
verified by the host, bound to the exact request, single-use, and TTL-limited.
Replay, cross-request reuse, and stale decisions fail closed.

Primitive: **HMAC-SHA256** over a canonical payload, using the shared key the T2
registry already provisions (`DeviceRegistry` stores it; `PairedPhone` holds it).
Node's built-in `node:crypto` only — no npm install, no network.

## New: `src/decision.js`

- `DEFAULT_DECISION_TTL_MS = 30_000`, `DEFAULT_MAX_SKEW_MS = 5_000`.
- `canonicalDecision({ requestId, decision, nonce, issuedAt })` → a stable JSON
  string with a fixed key order. Both signing and verification must use it.
- `createEnvelope({ requestId, decision, nonce?, issuedAt? })` →
  `{ requestId, decision, nonce, issuedAt }` (nonce defaults to `randomUUID()`,
  issuedAt to `Date.now()`).
- `signEnvelope(key, envelope)` → the envelope plus `signature` (hex HMAC-SHA256 of
  `canonicalDecision(...)`).
- `verifyEnvelope(key, envelope, { now = Date.now(), ttlMs, maxSkewMs } = {})` →
  `{ ok: true }` or `{ ok: false, reason }` with reason one of
  `'malformed' | 'vocabulary' | 'signature' | 'future' | 'ttl'`.
  - signature compare is constant-time (`timingSafeEqual`).
  - `issuedAt - now > maxSkewMs` → `'future'`; `now - issuedAt > ttlMs` → `'ttl'`.

## New: `src/ledger.js`

- `AcceptedDecisions`: `has(requestId)`, `accept(requestId)` → boolean (true when
  newly accepted, false on replay), `size`.

## Evolve: `src/pairing.js`

- `keyOf(deviceId)` → the stored shared key, or `undefined`. The host's own secret,
  used by the delivery to verify an envelope.

## Evolve: `src/delivery.js`

- `InMemoryCarrier.respond(deviceId, envelope)` — routes by `envelope.requestId`;
  `onDecision(requestId, handler(deviceId, envelope))`.
- `PairedPhone` — on a question, build an envelope from its `behavior`
  (`'approve'`/`'deny'`), **sign it with its key**, and
  `carrier.respond(this.deviceId, envelope)`. `'ignore'` answers nothing.
- `InMemoryDelivery({ carrier, registry, ledger = new AcceptedDecisions() })`:
  - `deliver(question, { timeoutMs, ttlMs })`:
    - no paired device → `'unavailable'`.
    - `ledger.has(question.requestId)` → `'unavailable'` (a replay of an accepted
      request id).
    - on a decision, accept only when ALL hold, else ignore (→ timeout):
      1. the responder `deviceId` is still paired;
      2. `envelope.requestId === question.requestId`;
      3. `verifyEnvelope(registry.keyOf(deviceId), envelope, { now: Date.now(), ttlMs })` is ok;
      4. `ledger.accept(question.requestId)` is true (single-use).
    - timeout → `'timeout'`.

## Evolve: `src/plugin.js`

- Create one `AcceptedDecisions` and pass it to the delivery.
- `config.ttlMs` (default `DEFAULT_DECISION_TTL_MS`).
- Keep the T2 control surface and the idempotent disposer.

## Tests

- `test/decision.test.js` (new): sign/verify roundtrip; a tampered `decision` or
  `issuedAt` → `'signature'`; a wrong key → `'signature'`; stale → `'ttl'`;
  future → `'future'`; bad vocabulary → `'vocabulary'`; malformed → `'malformed'`;
  canonical output is stable.
- `test/ledger.test.js` (new): first accept true, replay false, `size` grows once.
- `test/delivery.test.js` (update): a valid signed envelope grants; a forged /
  stale / cross-request envelope is ignored (→ `'timeout'`); a replay of an accepted
  request id → `'unavailable'`. Manual `respond` calls must build signed envelopes
  via `signEnvelope(device.key, createEnvelope(...))`.
- `test/answerer.test.js` (update): `PairedPhone` now signs automatically, so the
  approve/deny fixtures still work; the mid-flight-revoke test must send a signed
  envelope. Keep all T1/T2 behaviors green.
- `test/pairing.test.js` (update): `keyOf` returns the key for a paired device and
  `undefined` after revoke.
- `test/plugin.test.js` (update): a pre-paired device grants an armed escalation
  (auto-signed); control surface still works.

## Acceptance

- `node --test --test-isolation=none test/` is green (T1 + T2 + T3).
- A replayed, stale, tampered, or cross-request decision can never grant.
- Only local imports (`./constants.js`, `./decision.js`, `./ledger.js`,
  `./pairing.js`, `./delivery.js`, `./answerer.js`) plus `node:crypto`; no
  `@deepseek-ai/*` or external package.
