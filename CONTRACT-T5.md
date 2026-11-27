# Build contract — T5 (real carrier: ntfy behind the delivery contract)

Goal: an ntfy-backed carrier implementing the **same carrier contract** as
`InMemoryCarrier`, so the delivery/phone layers do not change. Wires and envelopes
stay opaque to the carrier. The transport is injectable so tests run offline.

## Topic derivation (shared with the phone — T6 must mirror it exactly)

```
topicFor(kind, key) =
  'dsh-ra-' + kind + '-' +
  base64url(sha256('remote-approval-topic|' + kind + '|' + key)).slice(0, 22)
```

- `kind` is `'q'` (question) or `'d'` (decision).
- Deterministic and secret-derived (unguessable without the pairing key); ntfy-safe
  charset (`[A-Za-z0-9_-]`).

## New: `src/carrier-ntfy.js`

- `topicFor(kind, key)` (uses `node:crypto` sha256).
- `createNtfyCarrier({ transport, registry?, identity? })`:
  - **host mode** (`registry`):
    - `publish(wire, recipients)` → for each `deviceId`, `transport.publish(topicFor('q', registry.keyOf(deviceId)), JSON.stringify(wire))`.
    - `onDecision(requestId, handler)` → a pending map keyed by `requestId`.
    - `start()` → subscribe to `topicFor('d', registry.keyOf(deviceId))` for every paired device; for each parsed envelope call `pending.get(envelope.requestId)?.(deviceId, envelope)`.
    - `get subscriberCount()`, `get pendingCount()`.
  - **phone mode** (`identity`):
    - `subscribe(deviceId, handler)` → `transport.subscribe(topicFor('q', identity.key), (raw) => handler(JSON.parse(raw)))`; returns an unsubscribe.
    - `respond(deviceId, envelope)` → `transport.publish(topicFor('d', identity.key), JSON.stringify(envelope))`.
- `createHttpTransport({ baseUrl = 'https://ntfy.sh' })`:
  - `publish(topic, payload)` → `fetch(baseUrl + '/' + topic, { method: 'POST', body: payload })`.
  - `subscribe(topic, onMessage)` → stream `baseUrl + '/' + topic + '/json'` (NDJSON); for each line with `event === 'message'`, call `onMessage(message)`; return an unsubscribe (AbortController).
  - Export it, but tests need not hit the network.

## Tests: `test/carrier-ntfy.test.js`

- A fake in-process transport (topic pub/sub) so the suite is offline.
- **Carrier independence**: the same escalation flow works over the ntfy carrier:
  host `InMemoryDelivery({ carrier: ntfyHostCarrier, registry })` + phone-side
  `createNtfyCarrier({ transport, identity })` + `PairedPhone` → sealed question
  reaches the phone, a signed decision returns, the delivery resolves `'approve'`.
- Topic derivation: deterministic, distinct for `'q'` vs `'d'`, distinct per key, and
  the topic string does not contain the key.
- The fake transport proves the wire is sealed (no plaintext op details) and the
  envelope is signed (verifiable with the device key).

## Acceptance

- `node --test --test-isolation=none test/` green.
- Delivery behavior over the ntfy carrier matches `InMemoryCarrier` (carrier independence).
- Only local imports + `node:crypto` + global `fetch`; no external packages.
