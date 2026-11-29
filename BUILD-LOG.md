# Build log — T1 tracer bullet

Status: **complete** — build + two-axis review + independent test, all four shared
tasks closed.

## Bases used

- **ds-harness-remote** — the DSH host-bundle shape: `package.json` `dsh.bundle.patch`,
  `dsh-plugin.json` host facet, `cordis.patch.yml` insert row, and the
  `export function apply(ctx, config)` + `export const inject` host-plugin form.
- **DSH source** — the `approval/request` waterfall seam and the sandbox escalation
  marker (`reason: "escalate sandbox to <mode>: <justification>"`,
  `packages/sandbox/sandbox/src/escalation.ts`), plus `ctx.on(..., { prepend: true })`.
- **dsh-Go** — the mobile client + `sdk/plugin-kit` base for the phone surface in
  T2–T6.

## What was built

Bundle: `index.js`, `dsh-plugin.json`, `cordis.patch.yml`, `package.json`.
Source: `src/constants.js`, `src/types.js`, `src/delivery.js`, `src/answerer.js`, `src/plugin.js`.
Tests: `test/answerer.test.js` (9), `test/delivery.test.js` (4), `test/plugin.test.js` (4).

## Behavior

- Only **armed + sandbox escalation** routes to the phone; every other request defers
  through `next()` and is never published.
- `approve` → `allowed-once`; `deny`/`timeout`/`unavailable` → `rejected` (fail closed);
  an abort (pre-flight or mid-flight) → `cancelled`.
- The answerer is **prepended** so it reaches an armed escalation before the local UI.
- Delivery replies are **correlated by `requestId`**; late/foreign replies are ignored.
- `dispose()` detaches the scripted phone, disarms, and unregisters exactly once.

## Review outcomes (two axes, run independently)

| Axis | Findings | Resolution |
|---|---|---|
| **Spec** | 1 blocker, 2 major, 3 minor, 1 nit | Blocker (escalation-only routing) fixed; both majors (object `reason`, missing `prepend`) fixed; mid-flight abort fixed; request correlation fixed; patch `armed:false` fixed; requestId derivation deferred to T3. |
| **Standards** | 0 blocker, 0 major, 7 minor, 4 nit | All fixed: phone detach on dispose, per-attach detach, shared `DEFAULT_TIMEOUT_MS`, plugin cleanup test, scenario constants, removed write-by-construction assertion, `isArmed` validation. |

## Test result

```
node --test --test-isolation=none test/
tests 17 | pass 17 | fail 0 | duration ~209 ms
```

`plain node --test test/` hits the Windows sandbox child-process `EPERM` boundary;
the isolation flag runs the same suite in-process. This is environmental, not a
code failure.

## Next frontier

**T2 — Pairing & revocation** (the first ticket blocked only by T1). The carrier seam
already carries `requestId` correlation, and `pair`/`revoke` slot in beside
`arm`/`disarm`. The real phone delivery (T5/T6) builds on `dsh-Go`'s client.

---

## T2 — pairing & revocation (build log)

Status: **complete** — build + two-axis review + independent test, all tasks closed.

### What was built

- `src/pairing.js` — `DeviceRegistry`: `pair()` (out-of-band `{ deviceId, key }`),
  `register()` (requires a key; only `pair()` mints them), `isPaired`,
  `pairedDevices`, `revoke`, `revokeAll`, `size`. `pair()` skips taken ids.
- `src/delivery.js` — device-addressed `InMemoryCarrier`
  (`subscribe(deviceId)`, `publish(question, recipients)`, `onDecision`, `respond`),
  `PairedPhone` (holds its identity, answers under its `deviceId`), and
  `InMemoryDelivery({ carrier, registry })` that addresses only paired devices and
  re-checks `isPaired` at decision time (mid-flight revocation).
- `src/plugin.js` — builds registry/carrier/delivery, adopts `config.pairing`, and
  returns the idempotent cleanup **augmented with the pairing control surface**
  (`pair`/`register`/`attachPhone`/`revoke`/`revokeAll`/`isPaired`/`pairedDevices`);
  `revoke`/`revokeAll` also detach the matching phone.
- Tests: `pairing` (11), `delivery` (17), `answerer` (11), `plugin` (12) + a shared
  `test/helpers.js`.

### Review outcomes (two axes, run independently)

| Axis | Findings | Resolution |
|---|---|---|
| **Spec** | 1 major, 2 minor, 3 nit | Major (pairing surface unreachable in shipped wiring) fixed with the control surface; key-validation + detach-on-revoke fixed; revoke-one-of-many coverage added; bundle metadata bumped. |
| **Standards** | 5 minor, 7 nit | Publish guarded (fail closed, no timer leak), `pair()` id-collision fixed, typedefs completed, shared `withDeadline`, dispose test now asserts disarm, vacuous assertions removed, dead helper params dropped, key getter removed, `publish` recipients required, weak elapsed bound hardened. |

### Test result

```
node --test --test-isolation=none test/
tests 51 | pass 51 | fail 0 | duration ~442 ms
```

### Next frontier

**T3 — authenticated, bound, single-use decisions.** The registry now provisions the
key T3 will verify against; the remaining work is signatures over
`(request id + decision + nonce)`, TTL, and anti-replay.

---

## T3 — signed, bound, single-use decisions (build log)

Status: **complete** — built and verified directly (Agent Teams was unavailable in
this session, so there was no separate review-agent loop).

### What was built

- `src/decision.js` — HMAC-SHA256 decision envelopes: `canonicalDecision`,
  `createEnvelope`, `signEnvelope`, `verifyEnvelope` (constant-time compare; TTL and
  future-skew checks; reason codes `malformed`/`vocabulary`/`signature`/`future`/`ttl`).
- `src/ledger.js` — `AcceptedDecisions`: single-use request-id ledger.
- `src/pairing.js` — `keyOf(deviceId)` so the host can verify a device's signature.
- `src/delivery.js` — `respond(deviceId, envelope)`; `PairedPhone` signs each decision
  with its key; `InMemoryDelivery` verifies (still paired + request match + signature
  + TTL) and accepts exactly once, failing closed on a replayed request id.
- `src/plugin.js` — one shared ledger and `ttlMs` config.
- Tests: `decision` (8), `ledger` (2); `delivery` (+5 T3); `answerer`/`pairing`
  fixtures updated to signed envelopes.

### Verification

```
node --test --test-isolation=none test/
tests 67 | pass 67 | fail 0 | duration ~672 ms
```

### Self-review

- Replay, stale, tampered, wrong-key, and cross-request decisions all fail closed
  (dedicated tests).
- The pairing key never crosses the carrier (unchanged from T2).
- Imports are local plus `node:crypto`; no external package.

### Next frontier

**T4 — confidential questions** (encrypt the question payload so the relay sees only
metadata), then T5/T6 (real ntfy carrier + phone surface).

---

## T4 — confidential sealed questions (build log)

Status: **complete** — build + two-axis review + independent test.

### What was built

- `src/seal.js` — per-device HKDF-SHA256 question key; AES-256-GCM sealing into the
  wire `{v, kind, sentAt, iv, tag, data}` (metadata AAD-bound so a relay cannot rewrite
  it); `openQuestion` validates and throws on a wrong key or tamper.
- `src/delivery.js` — seals the question per paired device and publishes opaque wires;
  `PairedPhone` decrypts then signs; a decryption failure stays silent → fail closed.
- `src/pairing.js` — pairing keys are now 32-byte CSPRNG `base64url` (the major fix:
  that key is the T3 HMAC secret and the T4 HKDF IKM).
- Tests: `seal` (6); delivery/answerer fixtures updated to open sealed wires.

### Review outcomes (two axes, run independently)

| Axis | Findings | Resolution |
|---|---|---|
| **Spec** | 0 blocker, 0 major, 1 minor, 1 nit | The T2-era routing test now publishes a sealed wire; unused subscriber params renamed. |
| **Standards** | 1 major, 3 minor, 7 nit | Major: pairing key was `Math.random` (~41 bits) → `randomBytes(32)`; seal metadata AAD-bound; seal-time `toolName`/`reason` validation; typedef drift fixed; formatting; test assertions pinned; release metadata bumped. |

### Test result

```
node --test --test-isolation=none test/
tests 76 | pass 76 | fail 0 | duration ~700 ms
```

### Next frontier

**T5 — real carrier (ntfy) behind the delivery contract**, then T6 — the phone surface.

---

## T5 — ntfy carrier + T6 — phone surface (build log)

Status: **complete** — built, then the T5+T6 review findings (`FIXES-T56.md`) applied.

### What was built

- `src/carrier-ntfy.js` — `topicFor` (the shared secret-derived topic formula),
  `createNtfyCarrier` host/phone modes behind the same carrier contract as
  `InMemoryCarrier`, and `createHttpTransport` (POST + NDJSON `/json` stream) with
  bounded-backoff reconnect.
- `phone/crypto.js` — WebCrypto topic / HKDF / AES-256-GCM / HMAC helpers,
  byte-compatible with the Node host (`src/seal.js`, `src/decision.js`).
- `phone/urls.js` — DOM-free `questionStreamUrl` / `decisionPublishUrl` builders over
  `topicFor` (importable from Node so the URL wiring is testable).
- `phone/app.js` — pairing, `EventSource` subscription, sealed-question rendering,
  signed Approve/Deny POSTs; a connect-generation guard so overlapping connects
  cannot orphan a stream or throw after an `await`.
- `phone/index.html`, `phone/sw.js`, `phone/manifest.webmanifest`, `phone/icon.svg`,
  `phone/README.md` — the installable PWA.
- `src/plugin.js` — real carrier wiring: `config.ntfy = { baseUrl }` builds
  `createNtfyCarrier({ transport: createHttpTransport({ baseUrl }), registry })`,
  `config.carrier` injects an already-built carrier, and with neither the default
  stays `InMemoryCarrier`. The carrier is started after pairing (`start()`) and
  stopped on `dispose()` (`carrier.stop?.()`).
- Tests: `test/carrier-ntfy.test.js` (16), `test/phone.test.js` (cross-impl, no
  conditional skip) and `test/plugin.test.js` (+4: injected carrier, runtime pair
  start, wiring validation, offline `config.ntfy` start).

### Review fixes applied

| Item | Resolution |
|---|---|
| Conditional T5 import + skipped cross-impl test | Static top-level `import { topicFor as hostTopicFor } from '../src/carrier-ntfy.js'`; no skips. |
| `connect()` overlapping/after-`await` races | `const p = pairing` + `const gen = ++connectGeneration` captured before the topic `await`; bail and `source.close()` unless both still current; `.catch()` attached at every `void connect()` call site. |
| Device paired **after** `start()` never subscribed | Carrier lazily ensures each device's `'d'` subscription from `publish()`/`onDecision()` (idempotent, keyed by device, re-subscribed on key change); pair-after-start parity test resolves `'approve'`. |
| `src/plugin.js` could only use the in-memory carrier | `config.ntfy`/`config.carrier` wiring, `start()` after pairing and for runtime pairs, `carrier.stop?.()` in `dispose()`; injected fake-carrier test plus an offline `config.ntfy` start test. With `config.ntfy` the real phone answers, so the scripted host-side stand-in is not auto-attached. |
| Tautological T6 tests | Canonical-order test passes fields in a different insertion order; HKDF key-length assertion replaced with shape/extractability checks plus the decryption proof; envelope self-compare replaced with explicit field assertions; IV tamper uses `flipFirstByte(wire.iv)`. |
| Vacuous topic-leak assertion | 12-character key-window check; plus a test feeding ntfy's real `{ event: 'message', message }` shape through host `start()` and phone `subscribe()`. |
| No reconnect on a dropped `/json` stream | `createHttpTransport` re-opens with bounded exponential backoff (50 ms doubling, 5 s cap), reset on the first message, cancelled by unsubscribe; a stub stream that closes then reopens is tested. |
| Release metadata | `0.5.0-t5t6`, T5+T6 description, `"phone/"` in `files`; `dsh-plugin.json` version bumped. |
| Nits | Dead `#pair` lookup removed; service-worker registration failure surfaced; unused `TOPIC_PREFIX`/`TOPIC_DIGEST_LENGTH` exports dropped; phone-mode `deviceId` documented as a contract shape; `src/types.js` header T1–T6, `CarrierContract` start/stop/counters + `PhoneIdentity`. |

### Deferred (recorded, not built)

- **T6 UI expiry vs configurable host timeout.** The phone hard-codes
  `QUESTION_FRESH_MS = 60_000`; the host fail-closed timeout is
  `DEFAULT_TIMEOUT_MS = 60_000`, but `apply(ctx, { timeoutMs })` can change it.
  Drift guard: `test/phone.test.js` asserts
  `QUESTION_FRESH_MS === DEFAULT_TIMEOUT_MS`. Caveat: a non-default host
  `timeoutMs` still makes the phone's expired/live label wrong; carrying the
  timeout in the pairing payload is the T6 follow-up.
- **Full render → tap → POST behavioral test of `phone/app.js`.** Current coverage is
  the crypto cross-implementation suite, shell/wiring static checks, and the
  DOM-free URL helpers; exercising the DOM event path (render a question, click
  Approve, POST the envelope) needs a DOM harness — recorded as a T6 follow-up.
- **Multi-host pairing / signed revoke-all from the phone.** SPEC-level: the current
  model is one host ↔ one phone identity; mutual revocation needs a protocol
  change, so it is deferred rather than half-built.

### Test result

```
node --test --test-isolation=none test/
tests 109 | pass 109 | fail 0 | skipped 0 | duration ~1.1 s
```

---

## T7 — delivery to a phone, and the three test layers (build log)

Status: **complete** — repo packaging, wake path, and every layer below run against the
real ntfy relay.

### What was built

- **Wake ping** (`src/carrier-ntfy.js`): a third per-device topic, `topicFor('p', key)`.
  Each question now also posts a fixed-title/fixed-body ntfy notification with a
  `Click` header pointing at the approver page (`config.approvalUrl`), so the ntfy
  mobile app can raise a real OS notification. `ping: false` disables it. The carrier
  never derives the ping from the question: no tool name, no justification, no request
  id. `createHttpTransport().publish()` grew an optional ntfy-header argument.
- **Pairing link + payload** (`scripts/pair.mjs`, `phone/app.js`): the loader discards
  `apply()`'s return value, so `pair()` is unreachable from a real profile; a
  pre-provisioned `config.pairing` is the only production path. The script mints one,
  writes `pairing.json` (gitignored), and prints a `#pair=<base64url>` link, the
  payload, the wake topic, and the profile YAML. The page adopts the fragment, strips
  it from the address bar, and also accepts the link pasted into the payload box.
- **History catch-up** (`phone/app.js`, `phone/urls.js`): an ntfy stream only carries
  what is published after it attaches, so the page now re-reads the last two minutes of
  its question topic on every (re)connect (`?poll=1&since=2m`) and feeds it through the
  same render path; `seen` keeps a redelivery from rendering twice.
- **Honest deadlines** (`src/seal.js`, `src/answerer.js`, `src/plugin.js`,
  `phone/app.js`): the host seals `expiresAt` into the question so the card expires on
  the host's clock, and `ttlMs` now defaults to `timeoutMs + 5 s`
  (`resolveDecisionTtlMs`) instead of a flat 30 s. Bug this fixes: with the old
  default, a tap at 40 s of a 60 s window was signed, shown as "sent" on the phone, and
  then rejected by the host as stale.
- **Repo packaging**: `README.md`, `LICENSE`, `.gitignore`, `.gitattributes`,
  `.npm-cache/` ignored, and a root `index.html` that redirects GitHub Pages to
  `./phone/` (no duplicated copy of the phone files).
- **Test layers**: `scripts/e2e-ntfy.mjs` (headless dry run over the real relay) and
  `scripts/ui-test.mjs` (real Chrome over CDP, real page, real tap).

### Evidence

```
node --test --test-isolation=none test/     tests 115 | pass 115 | fail 0
npm run e2e                                 all 7 checks, 5.1 s over https://ntfy.sh
npm run ui-test                             Chrome: card "fs.write" / NEEDS A DECISION
                                            -> Approve -> allowed-once
```

The dry run proves: approve -> `allowed-once`, deny -> `rejected`, silence ->
`rejected` after 2.5 s, the wake ping carries the approver link and none of
`fs.write` / the justification, and a replay is refused by the ledger. The browser run
proves: pairing from the link clears the hash, the tool and reason render, a fresh
question is not "Expired", Approve sends a signed envelope, and the host grants it.

**Physical phone, 2026-11-27.** After a DSH restart the plugin ran armed with the
pairing from the profile patch. A real `danger-full-access` escalation (a write outside
the workspace) reached the paired phone through ntfy.sh, the owner tapped Approve on
that device, and the host returned `allowed-once` — the operation then completed. The
device path had already been proven separately by `npm run test-question`
(`allowed-once` in 55.7 s against `phone-32e35653`), which is the diagnostic to reach
for when DSH routing, rather than the device, is in question.

### Environment findings (for the next run, not code problems)

- `node --test test/` without `--test-isolation=none` hits the Windows sandbox
  child-process `EPERM` boundary; the in-process form is the supported one.
- Chrome cannot start under `workspace-write` at all: `FATAL mojo
  platform_channel.cc: Access is denied`, i.e. it cannot create its named pipes. The
  browser test therefore needs one `danger-full-access` run, or an ordinary terminal.
  Inside it, Playwright's `launch()` also fails (`spawn EPERM`) for the same reason, so
  the script starts Chrome with `--remote-debugging-port=0` and attaches over CDP.
- `npm install` writes its cache outside the workspace and is refused; setting
  `npm_config_cache` to a workspace path makes dev dependency installs work.

### Still open

- Arm/disarm needs a profile edit + reload; there is no runtime switch (recorded in
  SPEC's follow-ups).
- The physical phone tap is the one layer no script can claim.

---

## T8 — Web Push: the approver notifies its own device (build log)

Status: **complete and witnessed on the phone.** A live `danger-full-access` escalation
produced two notifications on a locked Android device: one from DSH Approval reading
`fs.write — write the…`, and one from ntfy.

### What was built

- **`src/webpush.js`** — VAPID (ES256 JWT) and RFC 8291 `aes128gcm` encryption on
  `node:crypto`, no dependency. Verified byte-for-byte against RFC 8291 §5.
- **Alert plane split** — `publish()` posts the sealed wire; `notify(deviceId, question)`
  announces it (ntfy ping and/or Web Push). A test pins that `publish()` alone notifies
  nothing, so delivery keeps deciding what is announced.
- **Fourth topic `topicFor('s')`** — the page posts its subscription, the host stores it
  per device, a `410` forgets a dead endpoint, malformed messages are ignored.
- **`phone/sw.js`** — `push` → `showNotification` (tool + reason, one notification per
  request id), `notificationclick` → focus or open the approver.
- **`phone/app.js`** — a **Turn on notifications** button, because the permission prompt
  cannot be raised from page load; silent subscribe when permission already exists.
- **`scripts/pair.mjs`** — mints and reuses the VAPID pair, puts the public key in the
  pairing link, prints the private key for the profile patch.

### Three bugs the round trip exposed

1. **The AAD was wrong.** Encrypting with the header as AAD produced a body that matched
   the RFC's ciphertext but not its tag; GCM ciphertext is independent of AAD, so that
   signature localised it. The scheme uses an empty AAD — tamper resistance comes from
   the salt and ephemeral key being HKDF inputs.
2. **The pairing link dropped the push key.** `pairingFromLocation()` rebuilt the object
   field by field and lost `vapidPublicKey`, so the link could never enable notifications
   while pasting the same JSON worked. It now spreads the parsed payload.
3. **The phone rejected its own subscription topic.** `phone/crypto.js` has its own
   `topicFor()` and only the host's copy learned `'s'`, so subscribing failed after the
   permission was already granted. Both copies are now exercised for every kind.

Each of the last two was found from a single on-page message, which is why the page now
states the reason it cannot notify (missing push key, blocked permission, no Web Push
support, subscribe error) and stamps its build in the footer.

### Still open

- `ping: false` has not been set, so the phone still receives an ntfy notification as
  well; that is one config line, and it is deliberate until push has proven itself.
- The push subscription lives in host memory: a DSH restart loses it until the approver
  page is opened again.
- The ntfy channel is the only fallback if a subscription expires (cleared site data,
  reinstalled browser); nothing currently detects that a push silently stopped arriving.

---

## Away mode — the live switch (build log)

Built 2026-11-28. Status: **built and offline-tested** — the host state machine, the two
commands, the Config schema, and the plugin wiring are covered by `npm test`; the
Settings row registers through the slot and form APIs and was reviewed at that level,
but it has not been flipped in a live browser yet (see *Still unverified*).

### What was built

- **`src/away.js`** — the away state machine: `parseAwayUntil` (durations, a bare minute
  count, a clock time, `forever`-style words, default 1 hour, 30-day cap),
  `formatAwayUntil`, and `AwayState` (derived on/until, one expiry timer at the
  deadline, change notification, `sync` that reports an already-passed deadline as
  `expired`). Clock and timer are injected, so expiry is tested without waiting.
- **`src/config.js`** — the bundle's Schemastery Config. `away` and `awayUntil` are
  `.volatile()`, which is what makes them a DSH setting: the settings service projects
  them into Settings and `/away` can write them in the running plugin. The legacy
  `armed` seed is volatile as well, so the row can show a profile that has not written
  `away` yet as away instead of "off". The pairing key and the Web Push private key
  carry `role('secret')`. `index.js` re-exports `Config`.
- **`src/commands.js`** — `/away [30m | 2h | 18:00 | forever]` (default 1 hour) and
  `/back`, with the input hint. `/away` parses and arms before persisting (a refused
  input leaves the switch unchanged), then names the deadline, the target device, and
  the rounded fail-closed window; it warns when no phone is paired and says when the
  setting is runtime-only. `/back` disarms and persists `false`/0.
- **`src/plugin.js`** — reads `away`/`awayUntil` as live references (seeding from the
  legacy `armed` flag only while `away` has never been written), keeps the `AwayState`
  in sync with the delivery switch, persists every change through the settings service
  under the profile entry id, adopts committed writes on `loader/volatile-update`, and
  registers one model-visible runtime context (`remote-approval:away`) while away. A
  stale `away: true` is closed and persisted once at load. The commands are registered
  through `ctx.inject(['commands'])` so a missing commands service does not break the
  approval path, and `dispose()` unregisters them and removes the context.
- **`client/client.js`** — the browser half, plain JS on the
  page's module loader, no build. It registers one "Away mode" row in
  `settings.general.item` behind `ctx.configForms.whileServed(['dsh-remote-approval'])`,
  writes `away` and `awayUntil` in one atomic `mutate()` (`now + 1h` on, `false`/0 off),
  shows the deadline and the fail-closed rule, and disables itself (with the reason) when
  the namespace is read-only or unavailable. The `dsh.client` facet names it through
  `exports["./client"]`, so no separate host stub is shipped.
- **`locale/en.json`**, **`locale/zh.json`** — bundle metadata (title + description) for
  the plugin's Settings entry.
- **Packaging** — `0.7.0` in `package.json` and `dsh-plugin.json`; `exports["./client"]`,
  `exports["./locale/*.json"]`, `files` entries for `client/` and `locale/`, the
  `dsh.client` facet (platform `web`, `immediately`, locale + settings service
  injections), and the one runtime dependency, `@deepseek-ai/schemastery@3.20.0-alpha.1`
  — the same version the running DSH installation resolves. `cordis.patch.yml` gains
  `away: false` + `awayUntil: 0` and documents the live fields.
- Tests — `test/away.test.js` (13), `test/commands.test.js` (11),
  `test/config.test.js` (5), and twelve added to `test/plugin.test.js`: live volatile
  adoption, the `away` field winning over the `armed` seed, the stale deadline closed
  exactly once, command registration and persistence, `/back` reporting a refused write
  as runtime-only, the model context lifecycle, the `setAway`/`back` runtime surface,
  schema-resolved empty optionals reading as "not configured" rather than a broken
  carrier, an empty `push` beside a configured relay, a misspelled relay address, a
  volatile update after `dispose()` not re-arming the plugin, a window beyond the
  timer ceiling that re-arms instead of closing early, the retained push subscription
  adopted at start, and the away context registering from the plugin context when the
  inject child never runs.

### Seams tested

- **Away state machine:** durations and clock times resolve in local time and roll to
  tomorrow when the clock time has passed; the empty input is the 1-hour default; typo-
  like input and a window over the cap are refused; the expiry timer fires at the
  deadline, not on a poll; a deadline beyond Node's timer ceiling is scheduled in hops
  and does not close early; a passed deadline reported at sync does not route and is
  persisted closed; `dispose()` cancels the timer and stays silent.
- **Commands:** both definitions and the hint; explicit/default/open-ended arming;
  refused input persists nothing; a persist that resolves false arms but is reported
  runtime-only; no paired phone warns that every escalation will be denied; `/back` is
  safe when already back; the success text names the device and the rounded window.
- **Config schema:** the schema is readable by the Loader and settings service, exactly
  `away`/`awayUntil` are volatile, startup wiring stays non-volatile, and the secret
  fields carry `role('secret')`.
- **Plugin wiring (fake DSH context):** a live `away` reference arms delivery and a
  volatile update disarms it without a remount; a written `away: false` beats
  `armed: true`; a stale deadline is persisted closed exactly once; `/away` and `/back`
  register, persist the right patches, and unregister on dispose; the model context is
  registered while away and disposed on return; `setAway`/`back` return `persisted`.

### Test result

```
node --test --test-isolation=none test/
tests 171 | pass 171 | fail 0 | skipped 0 | duration ~3.4 s
```

### Field test (2026-11-29)

Both directions were exercised against the real phone:

- **Away off:** a sandbox-denied write plus its escalated retry produced
  `approval/asked` 17:00:17 and `approval/decided allowed-once` 17:00:20 — the local
  card answered in three seconds.
- **Away on (1 h):** the same pair was asked at 17:04:42. No notification reached the
  phone; the owner opened the approver (its subscription republished 17:06:27) and
  tapped Approve, but the host had already failed closed at 17:06:42 — exactly 120 s,
  the configured `timeoutMs` — so the decision was discarded and the approval logged
  `rejected`.
- **Root cause of the missed notification:** the carrier only learns the push
  subscription from messages it hears after it starts. A host/plugin reload starts with
  an empty map, and the page republishes only when it loads, so a request raised before
  that had no push endpoint at all. The wake ping is unaffected, but it needs the
  optional ntfy app.
- **Fixes:** the carrier now adopts the newest retained subscription from the relay at
  start (`transport.read` + `adoptSubscription`, covered by a new carrier test); the
  approver flips a card to Expired at the sealed deadline and refuses a late tap instead
  of sending a decision the host will discard.

The fixed host build and phone page were not loaded at the time of writing: the host
needs a restart/recompose (the management escalation was declined), and the page fix
needs a GitHub Pages deploy.

### Field test, follow-up (2026-11-29, 17:19–17:39)

The retest after the restart still timed out at exactly 120 s, and the retained decision
topic explained it:

- 16 envelopes were still on `topicFor('d')`; **every signature verified** with the host
  key, `issuedAt` matched the relay's receive time to the second (`skewSeconds: 0`), and
  several arrived **inside** the window — 17:06:11 and 17:06:30 for the 17:04:42 request,
  and 17:32:57, 17:33:23, 17:33:39 for the 17:32:44 one.
- The out-of-DSH `test-question` self-test also ended `REJECTED` after 181 s, while three
  `approve` envelopes for its exact request id were on the relay.
- A carrier + delivery loopback over the real relay accepted an approve in 2.7 s, and a
  stream left idle for 120 s still delivered a later publish. So the phone, key, relay
  and verification were all correct; the host's long-lived decision stream had gone
  quiet without erroring.

**Fix:** while a decision is pending, the carrier also reads the relay's retained
decisions every 2 s (`pollDecisions`, `DECISION_POLL_SINCE = 10m`). Both paths go through
the same `dispatchDecision` → delivery verification → single-use ledger, so a duplicate
is harmless. Covered by "a decision already on the relay is accepted even when the
stream stays silent". `timeoutMs` was raised to 300 000 at the owner's request.

**Final retest (17:48:42):** with the polling fallback and the 300 s window loaded, the
same denied write + escalated retry produced `approval/asked` 17:48:42 and
`approval/decided allowed-once` 17:49:47 — 65 s from request to a phone approval, and the
command wrote and removed its test file. The away context was back in the model's
runtime context ("until 18:47", "300 s"), confirming the prompt fix too. A second run
after the phone deployed build v7 repeated it: asked 17:56:21, allowed-once 17:57:41.

**Notification follow-up (17:56 run):** that second run was approved but the phone
showed only the in-app card — no push. The subscription topic is the same kind of
long-lived stream that had gone quiet for decisions, so the host had no endpoint when it
tried to notify and skipped silently. **Fix:** `notify()` now reads the retained
subscription on demand when its map is empty, and on a `410` adopts a newer retained
endpoint and retries once (`readPushSubscription`, coalesced across callers and
version-guarded so a late history read cannot overwrite a newer live publication). Two
carrier tests cover the empty-map and dead-endpoint paths; the live stream stays the
fast path.

**Notification latency (18:16–18:27):** a probe accepted by FCM at 18:16 displayed at
18:18 — the push worked but was dozed by Samsung's battery policy. Setting *DSH Approval*
and *Chrome* to **Unrestricted** and removing them from sleeping apps fixed it: the next
real request (asked 18:27:14) was approved at 18:27:34, a 20 s round trip.

### Live evidence (installed locally, 2026-11-29)

The bundle was installed into the `web` profile from the checkout (`0.7.0`, `link:`),
replacing the 0.6.0 GitHub install. In the running profile:

- `cordis_inspect` Config reports the entry with `status: "schema"` and both `away` and
  `awayUntil` carry `x-cordis.volatile: true`; the pairing key and Push private key carry
  `x-cordis.role: "secret"`.
- `cordis_inspect` Client Slots lists `remote-approval` (order 50, active) among the
  `settings.general.item` occupants, so the browser module loaded, the namespace was
  served, and the row registered.
- The plugin's away runtime context appeared in a live session's system context
  ("The owner is away from this computer with no deadline…"), which proves the
  `systemPrompt` registration and the legacy `armed: true` seed on a real profile.

Not verified live: flipping the switch on a real page, and a settings write surviving a
real restart. The later review fixes (the `push: {}` guard, the post-dispose guards, the
volatile `armed` field the row reads for a legacy profile, and the timer-ceiling hop)
were written after that install and are covered by the offline suite only; they load on
the next recomposition or restart. The plugin-management recompose was declined, so the
profile still runs the first 0.7.0 build until then.

### Still unverified

- **The Settings row's interaction.** No browser run flips the switch or reads a rendered
  deadline; registration is observed live, but the click path and the visual result are
  not.
- **Persistence across a restart.** The settings write is tested against a fake service;
  nothing automated confirms a written `away`/`awayUntil` survives a real DSH restart.
- **A phone tap for a request routed by `/away`.** The witnessed physical tap
  (2026-11-27) used the `armed` seed. The delivery path a `/away` request takes is the
  same one, but the new switch has not itself carried a request to the phone.
- **The commands on a live page.** `/away` and `/back` are tested through registered
  definitions; the slash menu itself was not exercised.
- **Legacy profiles.** That an existing profile with `armed: true` and no written
  `away` still routes is covered by a unit test, not by upgrading a real profile.
