# Spec — Remote Escalation Approval

## Problem
Running DSH on a local machine under the `workspace-write` sandbox, an agent occasionally asks to escalate a single operation to `danger-full-access`. DSH pauses and waits for a human to answer an approval prompt *on that machine*. If the owner has stepped away, the prompt sits unanswered or fails closed — work stalls, or a needed escalation is denied — with no way to approve from the phone in their pocket.

## Solution
A DSH host plugin that joins DSH's existing approval mechanism as a **phone answerer**. When an escalation approval is requested while away mode is on, the plugin sends the request — tool name plus the agent's own stated justification — to the owner's paired phone over a push carrier, waits for a decision within a timeout, and returns that decision to DSH. Away mode itself is a live setting with an optional deadline; `/away` and `/back` change it from the command line and a Settings → General row changes it from the Web app. Approvals are **single-use**, **cryptographically bound to the exact request**, **signed by the paired phone**, and **fail closed** if the phone is unreachable, silent, or sends anything malformed.

## Delivery status (built)

All slices are implemented and verified: **169/169 tests green**, offline
(`node --test --test-isolation=none test/`).

- **Host plugin** joins `approval/request` (prepended), routes only sandbox
  escalations raised while away mode is on, and maps a grant to `allowed-once`
  (single-use); everything else fails closed.
- **Delivery contract**: out-of-band pairing (`DeviceRegistry`), a device-addressed
  carrier, immediate revocation (including mid-flight), and a runtime control surface
  (`pair`/`attachPhone`/`revoke`/`revokeAll`).
- **Decisions**: HMAC-SHA256 over `(requestId, decision, nonce, issuedAt)`, TTL-bound,
  single-use via a ledger.
- **Questions**: sealed per device with AES-256-GCM (HKDF-SHA256 key), metadata
  AAD-bound; the carrier sees only an opaque blob.
- **Transport**: the ntfy carrier (`src/carrier-ntfy.js`) is wired into the plugin via
  `config.ntfy = { baseUrl }` (or an injected `config.carrier`); the in-memory carrier
  remains the default.
- **Phone surface**: a self-contained PWA (`phone/`) whose WebCrypto matches the host
  byte-for-byte.
- **Away mode (live switch)**: `away` and `awayUntil` (epoch ms; 0 = no deadline) are
  volatile Config fields (Schemastery, `src/config.js`); `src/away.js` derives the
  on/until pair, owns the expiry timer, and announces changes; the plugin seeds it from
  Config, persists every change through the settings service, and adopts committed
  writes on `loader/volatile-update`. An already-passed deadline is treated as off and
  persisted closed once, so a stale `away: true` never routes. The legacy `armed` flag
  seeds `away` only until `away` has been written. This closes the deferred
  "Arm/disarm at runtime" item.
- **Commands**: `/away [30m | 2h | 18:00 | forever]` (default 1 hour) and `/back`,
  registered on the commands service through `ctx.inject`. `/away` names the deadline,
  the target device, and the fail-closed window, warns when no phone is paired, says
  when the setting is runtime-only, and refuses bad input without changing the switch.
- **Model visibility**: while away, one runtime context (`remote-approval:away`) tells
  the model the owner is away until T, that escalations are answered on the paired
  phone, that a tap may take up to `timeoutMs`, and that unanswered requests are
  denied; it is removed on return.
- **Settings row**: the client half (`client/client.js`, plain browser JS, no build)
  registers an "Away mode" switch in Settings → General, gated on the namespace being
  served. It writes `away` and `awayUntil` in one atomic form mutation, shows the
  deadline and the fail-closed rule, and disables itself when the namespace is
  read-only. The switch is host-side: the phone has no away control.
- **Reaching a pocket (delivery)**: the approver raises its own Web Push notification
  and, as a fallback, the host also publishes a contentless wake ping to a third
  per-device topic; the ntfy mobile app shows it as an OS notification and its tap
  opens the approver. The page re-reads the last couple of minutes of its question
  topic on open, so a request raised while it was closed is still visible. The carrier
  adopts the newest push subscription retained on that topic at startup, so a host
  restart does not silence push until the phone reloads; the page flips a card to
  Expired at the sealed deadline and refuses a late tap.
  `scripts/pair.mjs` mints the identity out of band and prints a pairing link, a payload
  and the profile config.

The automated path is complete end-to-end, and the physical step is now witnessed: on
2026-11-27 the plugin (installed from GitHub into the `web` profile, armed) routed a
live `danger-full-access` escalation to a paired phone over the real ntfy.sh; the owner
tapped Approve on that phone and the host returned `allowed-once`, so the operation
proceeded. Every layer of that escalation path has been observed at least once against
the real service. The away-mode slice added later is verified offline — its host wiring,
commands, and schema are tested — while its Settings row has only been checked through
slot and form registration, not by a live browser run.

## Seams (the agreed boundaries)

1. **The DSH approval seam (existing, highest).** The plugin is *one answerer* in DSH's existing approval waterfall. All host-side behavior is expressed and tested through this boundary: an escalation request enters; exactly one of four outcomes — `allowed-once`, `rejected`, `cancelled`, `unavailable` — leaves; and the ask/outcome pair is audited into the session log. We don't modify DSH's approval machinery; we join it.

2. **The delivery contract (new, host ↔ phone).** A narrow, carrier-agnostic boundary with four verbs: **pair**, **deliver**(question) → **decision**, **arm/disarm**, **revoke**. The host publishes an encrypted, uniquely-id'd question and awaits one signed decision; the paired phone is the only party that can produce a valid one. The carrier (ntfy now, FCM/APNs optionally later) sits *behind* this seam and is swappable without changing behavior tested above it.

## User stories
- As an owner, I arm remote approval before stepping away; escalation requests then route to my phone instead of the unattended machine.
- As an owner, I arm it with `/away 2h` (or flip the Settings → General row) and disarm it with `/back`; the deadline disarms it even if I forget.
- As an owner, I get a push showing the tool name and the agent's stated reason, and I tap **Approve** or **Deny**.
- As an owner, my Approve is accepted only for that exact request, exactly once, and only while I'm paired; a replay, a stale request, or a phone that lost its key is ignored.
- As an owner, if I don't answer within the timeout (or my phone is off), the request fails closed instead of hanging.
- As an owner, I can revoke a phone (or all phones) from either side, immediately.

## Implementation decisions
- **Routing scope:** only sandbox escalations (`workspace-write → danger-full-access`) in v1; other approval kinds stay local.
- **Away detection:** explicit switch only — `/away`/`/back` or the Settings → General row — with the deadline auto-disarming; no idle/lock-screen detection in v1.
- **Away state model:** `away` (boolean) and `awayUntil` (epoch ms; 0 = no deadline) are volatile Config fields, so DSH can project them into Settings and change them in the running plugin. "On" is derived: `away` is true and the deadline is 0 or in the future, so a stale `away: true` never routes. The plugin seeds the state from Config, writes each change through the settings service (under the profile entry id) when one is available, and adopts committed writes on `loader/volatile-update` — the commands, the Settings row, and the profile all agree without a restart.
- **Expiry:** the state owns one timer for the deadline. Passing it flips the switch, persists the closed state once, and removes the model context. A deadline already passed at load is likewise treated as off and persisted closed once.
- **Legacy `armed`:** kept as the static seed, read only while `away` has never been written; once `away` exists it wins, so an existing profile keeps its behavior across the upgrade. `armed` is volatile too, so the Settings row reads it and shows a legacy-seeded profile as away instead of "off" while the host is routing.
- **Away commands:** `/away` accepts durations (`30m`, `2h`, `1d`), a bare number of minutes, clock times (`18:00`, `6pm`), or an open-ended word (`forever`), defaulting to 1 hour. Malformed input is refused and leaves the switch unchanged. `/back` disarms and writes `false`/0. The reply names the target device and the fail-closed timeout, warns when nothing is paired, and flags a runtime-only setting when persistence is unavailable.
- **Client row:** the browser half writes both volatile fields in one atomic form mutation (`away: true` + `now + 1h`, or `false` + 0), shows the deadline and the fail-closed rule, and is disabled when the namespace is read-only. It is gated on the namespace being served (`ctx.configForms.whileServed`) and adds no phone-side away control.
- **Phone capability:** approve + deny. Approve is always `allowed-once` — never a standing grant.
- **Transport:** ntfy.sh (public instance; self-hostable later), wired into the plugin; native app + FCM/APNs is a deferred upgrade; LAN-direct is out.
- **Payload privacy:** end-to-end encrypted per device; the relay sees only an opaque blob plus `sentAt`/format metadata. The tool name and justification are inside the ciphertext (stricter than the original "tool name as metadata" wording).
- **Pairing:** one-time out-of-band/QR pairing provisions the phone a key; no password ever leaves the machine.
- **Binding & anti-replay:** unique request id + short TTL; the decision is an HMAC-SHA256 over (request id + decision + nonce + issuedAt), verified by the host against the paired key, single-use via a ledger.
- **Grant model:** strictly single-use; no "remember / approve-all" in v1.
- **Failure:** fail closed after a configurable timeout (~60s default); optional local-UI fallback only when the owner is present.
- **Topology:** many machines → one phone; pairings revocable from either side; phone has a "revoke all".
- **Notification content:** tool name + the agent's own justification; never auto-executes.
- **Ordering:** the phone answerer is prepended so an away-mode request reaches it before the local UI.

## Testing decisions
- **Test through the two seams, not internals.** The away state machine is the one deliberate exception: its clock and persistence are injected, so it is tested directly without reaching into the plugin's internals.
- **Seam 1 (approval):** drive escalation requests against a harness approval setup with a scripted phone side (no real device). Cover: routes-when-away, ignores-when-back, non-escalation requests defer to the next answerer, every outcome maps correctly, the audit pair is logged, fail-closed when no phone is present.
- **Seam 2 (delivery contract):** an in-memory fake carrier that can drop, delay, corrupt, and replay messages. Cover: pairing-key check, signature verification, TTL expiry, replay rejection, cross-request reuse rejection, timeout → closed, and carrier-independence (same behavior under ntfy vs the fake).
- **Away coverage:** the state machine is a dependency-free module tested directly with an injected clock — duration and clock-time parsing, the 1-hour default and open-ended windows, expiry firing at the deadline, stale deadlines, and change notification. The two command handlers are tested over a recording persist sink (arm, disarm, refused input, no-phone warning, runtime-only). The Config schema pins which fields are volatile, and the plugin wiring is driven through a fake DSH context (`settings`, `systemPrompt`, `commands`): volatile-update adoption, stale close persisted exactly once, model-context lifecycle, and schema-resolved empty optionals read as "not configured". The client row has no automated test; it was checked through slot and form registration.
- **Tracer (end-to-end):** one real escalation, armed, answered on a paired test device → `allowed-once`; one left unanswered → closed within the timeout.

## Out of scope (v1)
- Changing the session *preset* to permanent `danger-full-access` (we only relay one-off escalations).
- Routing non-escalation approvals (plugin installs, version exemptions) to the phone.
- Automatic presence detection.
- A phone-side away switch: the switch is host-side (commands and the desktop Settings row); the phone only answers questions.
- "Approve all / remember" semantics.
- A native branded app + FCM/APNs (deferred transport upgrade).
- Multi-user / shared machines with more than one owner.

## Deferred / follow-ups (post-v1)

- **Full UI behavioral test:** the render → tap → POST path has a browser-level script
  (`npm run ui-test`, real Chrome over the served page) but no DOM-free unit harness;
  the page itself still has no automated coverage inside `npm test`.
- **Live-browser test of the Settings row:** the "Away mode" row registers through the
  slot and form APIs and was reviewed at that level, but no automated browser run
  exercises the switch yet.
- **Multi-host pairing / signed revoke-all from the phone:** the PWA stores one pairing
  and only a local "forget"; SPEC's "many machines → one phone" and phone-initiated
  revoke remain unbuilt.
- **Host reconnect:** bounded-backoff reconnect exists; extended offline testing is a
  follow-up.
- **iOS deep links:** a home-screen PWA does not receive links from other apps, so the
  pairing link and the notification tap open Safari rather than the installed app. Pair
  by pasting the payload inside the installed app on iOS.
