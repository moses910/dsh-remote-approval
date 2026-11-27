# Build contract — T4 (confidential questions)

Goal: the carrier sees only an **opaque sealed blob plus minimal metadata**; the
question's operation details (requestId, toolName, reason) never cross the carrier in
plaintext. Only the paired phone can decrypt it.

Primitive: **AES-256-GCM** with a per-device key derived from the shared pairing key
(**HKDF-SHA256**), using Node's built-in `node:crypto`. No npm install, no network.

## New: `src/seal.js`

- `deriveQuestionKey(sharedKey)` → 32-byte `Buffer` (HKDF-SHA256, info
  `'remote-approval-question-v1'`, empty salt).
- `sealQuestion(sharedKey, question)` → a wire object
  `{ v: 1, kind: 'question', sentAt: number, iv: base64, tag: base64, data: base64 }`.
  - The ciphertext is of `JSON.stringify({ requestId, toolName, reason })`, sealed
    with AES-256-GCM and a random 12-byte IV.
  - `sentAt` is the only operation-independent metadata (a timestamp).
- `openQuestion(sharedKey, wire)` → the plaintext question object.
  - Throws on a wrong key or tampered data (GCM auth tag failure).
  - Must validate `wire.v === 1`, `wire.kind === 'question'`, and the base64 fields.
- The wire must expose **no** plaintext `requestId`, `toolName`, `reason`, or the key.

## Evolve: `src/delivery.js`

- `InMemoryDelivery.deliver(question)`: instead of publishing the plaintext question
  once, seal the question **per paired device** with that device's key (
  `registry.keyOf(deviceId)`) and call `carrier.publish(wire, [deviceId])` for each.
  If sealing throws, fail closed (`finish('unavailable')`).
- `PairedPhone.attach`: the subscriber receives the sealed `wire`, calls
  `openQuestion(this.#key, wire)` to recover the question, and signs the decision
  envelope with the decrypted `requestId`. If decryption fails, it stays silent (the
  delivery then times out → fail closed).
- The carrier stays opaque and unchanged; it must not inspect the payload.

## Evolve: tests

- `test/seal.test.js` (new):
  - seal → open roundtrip recovers the exact question.
  - opening with a wrong key throws.
  - tampering `data` (or `tag`) throws.
  - the wire's visible keys are metadata only, and `JSON.stringify(wire)` contains
    none of `requestId`, `toolName`, `reason`, or the key.
- `test/delivery.test.js` (update):
  - the "pairing key never appears" test becomes "the carrier wire carries no plaintext
    operation details" (assert on the raw wire).
  - `recordQuestions` opens the wire with the device key before recording.
  - the mid-flight-revoke subscriber opens the wire before signing.
- `test/answerer.test.js` (update):
  - scenario 1/2 subscribers open the wire with `device.key` before asserting fields.
  - scenario 11 subscriber opens the wire before signing.
- Keep all T1/T2/T3 behavior green.

## Acceptance

- `node --test --test-isolation=none test/` is green (T1 + T2 + T3 + T4).
- The relay-visible wire contains no plaintext of `requestId`, `toolName`, or `reason`.
- Decryption succeeds only with the paired device's key (wrong key → `openQuestion` throws).
- Only local imports plus `node:crypto`; no `@deepseek-ai/*` or external package.

## Note on scope

The SPEC allows "tool name" as relay metadata, but the T4 demo and acceptance say the
tool name must be unreadable, so this contract seals it too (stricter). Only `sentAt`
and the format tags are visible.
