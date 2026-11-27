# Build contract — T6 (phone surface)

Goal: a self-contained PWA that receives sealed questions, renders the tool name and
the agent's justification, and produces a signed Approve/Deny decision. Its crypto
must be byte-compatible with the Node host (`src/seal.js`, `src/decision.js`).

## Files

- `phone/crypto.js` — pure WebCrypto helpers (`crypto.subtle`), no DOM:
  - `topicFor(kind, key)` — **same formula as T5**:
    `'dsh-ra-' + kind + '-' + base64url(sha256('remote-approval-topic|' + kind + '|' + key)).slice(0, 22)`.
  - `deriveQuestionKey(sharedKey)` → `CryptoKey` (HKDF-SHA256, empty salt, info
    `'remote-approval-question-v1'`, 256 bits).
  - `openQuestion(sharedKey, wire)` → question object: AES-256-GCM decrypt with
    `additionalData = enc(`${v}|${kind}|${sentAt}`)`, `tagLength: 128`, base64 fields.
  - `signEnvelope(sharedKey, { requestId, decision, nonce, issuedAt })` → the
    envelope plus a hex HMAC-SHA256 `signature` over
    `JSON.stringify({ requestId, decision, nonce, issuedAt })` (same canonical order).
- `phone/index.html` — the shell (pairing form, push list, Approve/Deny buttons).
- `phone/app.js` — the UI wiring: read the pairing payload, connect to ntfy
  (`EventSource` on `baseUrl + '/' + topicFor('q', key) + '/sse'`), open each wire,
  render `toolName` + `reason`, and on tap call `signEnvelope` and POST it to
  `baseUrl + '/' + topicFor('d', key)`.
- `phone/README.md` — how to serve it and pair.
- `test/phone.test.js` — cross-implementation proof (offline, Node's `crypto.subtle`):
  - a wire sealed by `src/seal.js` opens with `phone/crypto.js` and yields the exact question;
  - an envelope signed by `phone/crypto.js` verifies with `src/decision.js`;
  - `phone/crypto.js` `topicFor` equals `src/carrier-ntfy.js` `topicFor`;
  - wrong key throws.

## Acceptance

- `node --test --test-isolation=none test/` green including the cross-impl test.
- The phone crypto is byte-compatible with the host crypto.
- No network in tests; `phone/` has no Node-only imports (browser `crypto.subtle` only).
