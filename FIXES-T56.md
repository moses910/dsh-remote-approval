# T5+T6 review fixes

Apply these; keep every T1–T6 suite green with `node --test --test-isolation=none test/`.

## Must (majors + integration gap)

1. **`test/phone.test.js`** — remove the conditional `await import('../src/carrier-ntfy.js')` + `{ skip }`. Use a static top-level `import { topicFor as hostTopicFor } from '../src/carrier-ntfy.js'` and delete the skip option; update the README sentence that explains the conditional.
2. **`phone/app.js`** — guard `connect()` against overlapping connects: capture `const p = pairing` and `const gen = ++connectGeneration` before `await topicFor(...)`; after the await, bail (and `source.close()`) unless `gen === connectGeneration && p === pairing`; attach `.catch()` to every `void connect()` call site so a post-await throw cannot become an unhandled rejection.
3. **`src/carrier-ntfy.js`** — a device paired AFTER `start()` must still have its decision topic subscribed. Lazily ensure a device's `'d'` subscription from `publish()` and/or `onDecision()` (idempotent), and add a parity test: pair-after-start over ntfy still resolves `'approve'`.
4. **`src/plugin.js`** — wire the real carrier. Accept `config.ntfy = { baseUrl }` → `createNtfyCarrier({ transport: createHttpTransport({ baseUrl }), registry })` and call `start()` after pairing; or `config.carrier` (injected). Keep `InMemoryCarrier` as the default. Call `carrier.stop?.()` in `dispose()`. Add a plugin test with an injected fake carrier.

## Should (minors)

5. **`test/phone.test.js`** — fix tautologies: (a) the canonical-order test must pass fields in a different insertion order; (b) delete the meaningless key-length assertion (or add a real HKDF fixed vector); (c) replace the `deepEqual(phoneEnvelope, {...fields})` self-compare with explicit key/field assertions.
6. **`test/carrier-ntfy.test.js`** — replace the vacuous `!topic.includes(KEY)` (the topic is shorter than the key) with a window check or drop it; add one test feeding the real ntfy event shape `{ event: 'message', message }` through host `start()`/phone `subscribe()`.
7. **`package.json` + `dsh-plugin.json`** — bump to `0.5.0-t5t6`, describe T5+T6, and add `"phone/"` to `files`.
8. **`phone/app.js`** — extract DOM-free `questionStreamUrl(baseUrl, topic)` and `decisionPublishUrl(baseUrl, topic)` helpers; add a test asserting they are built from `topicFor`.
9. **`src/carrier-ntfy.js`** — bounded-backoff reconnect for the host `/json` stream: on stream end, re-subscribe unless unsubscribed/`stop()`-ed; drop the dead subscription from the tracked set; test with a stub stream that closes then reopens.

## Defer (record in `BUILD-LOG.md`)

- T6 UI expiry (`QUESTION_FRESH_MS`) vs configurable host `timeoutMs`: keep a drift-guard test (`QUESTION_FRESH_MS === DEFAULT_TIMEOUT_MS`) and note the config caveat.
- Full render → tap → POST behavioral test of `phone/app.js`: note as a T6 follow-up.
- Multi-host pairing / signed revoke-all from the phone: SPEC-level, record as deferred.

## Nits

- `phone/app.js`: remove the dead `pair` element lookup; surface the service-worker registration error (not an empty catch).
- `src/carrier-ntfy.js`: consume or drop the unused `TOPIC_PREFIX`/`TOPIC_DIGEST_LENGTH` exports; document phone-mode `deviceId` as contract shape.
- `test/phone.test.js`: the IV-tamper case should use `flipFirstByte(wire.iv)`.
- `src/types.js`: update the stale T1–T4 header and extend `CarrierContract` with `start`/`stop`/counters + the phone identity shape.
