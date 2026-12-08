# Session log — building a phone answerer for DeepSeek Harness

A reconstruction of the whole project from DSH's own session logs, written as source
material for a LinkedIn post. It is a record of what was asked, what the agent did,
what broke, and what shipped — not a polished case study.

- **Project:** `dsh-remote-approval` — a DSH host plugin plus a phone PWA that lets the
  owner approve a sandbox escalation from their pocket.
- **Sessions:** 5 root sessions and 24 subagent sessions, 27–29 November 2026.
- **Human prompts:** 75 prompt messages — 74 with text (65 distinct; nine replayed when a
  session forked) and one screenshot-only.
- **Tool calls:** 2,502 across all sessions.
- **Commits:** 16. **Tests:** 171 passing. **Time:** about 9 hours of hands-on session
  time across three calendar days.
- **Times below are Africa/Nairobi (EAT, UTC+3)**, converted from the UTC timestamps in
  the logs. Quotes are the owner's prompts, verbatim.

> The raw transcripts stay local: they contain pairing material and device details.
> `.session-analysis/` is gitignored. This document is sanitized.

---

## The project in one paragraph

DSH pauses when an agent needs to escalate a single operation from the
`workspace-write` sandbox to `danger-full-access`. If the owner has stepped away, the
prompt sits unanswered or fails closed, and the work stalls. The plugin joins DSH's
existing `approval/request` waterfall as a **phone answerer**: it seals the tool name
and the agent's own justification, sends them over ntfy to a paired phone, waits for a
signed decision, and returns `allowed-once` exactly once. The question is encrypted end
to end; the reply is HMAC-signed, bound to the request, TTL-checked, single-use, and
fail-closed. Away mode is an explicit live switch — `/away`, `/back`, or a Settings row —
not idle detection.

---

## At a glance

| | |
|---|---|
| First prompt | Fri 27 Nov, 17:58 — "if we were to create a notifications app…" |
| Last session | Sun 29 Nov, from 18:29 — this log (open) |
| Wall-clock span | 49 hours, with a 14-hour pause between the away-mode build and its field test |
| Root sessions | 5 |
| Subagent sessions | 24 (builders, two review axes, testers, doc writers) |
| Recorded approvals | 45 asked, 45 decided |
| Source / tests | ~5,600 lines of source, ~3,100 lines of tests |
| Docs | ~1,200 lines across SPEC, BUILD-LOG, contracts and README |
| Runtime dependencies | 1 (`@deepseek-ai/schemastery`) — no build step |
| Final round trip | 20 seconds, request to accepted phone decision |

---

## Timeline

| # | Window (EAT) | Session | Prompts | Tools | What came out |
|---|---|---|---|---|---|
| 1 | Fri 27, 17:55–19:33 | discovery | 9 | 117 | Facts, decision frontier, SPEC, six slices, sequence diagram, T1 |
| 2 | Fri 27, 19:35–20:36 | build (fork) | 6 new (9 replayed) | 214 | T2–T6: pairing, signatures, sealed questions, ntfy carrier, PWA |
| 3 | Fri 27, 20:36–00:45 | delivery | 27 | 400 | GitHub Pages, pairing link, Web Push, three test layers, a real phone tap |
| 4 | Sat 28, 00:46–01:27<br>Sun 29, 15:56–18:28 | away mode | 22 | 442 | `/away`, Settings row, model context, field test, push and battery fixes |
| 5 | Sun 29, from 18:29 | HITL questions | 2 | 70+ | Design for forwarding `ask_user_question` to the phone; this log |

Session 3 started the minute the build session closed; the delivery work then ran past
midnight. Session 4 paused at 01:27 on Saturday and resumed at 15:56 on Sunday with one
prompt: **"continue with the tasks at hand"**.

---

## Session 1 — "Don't build it yet"

**Window:** Fri 27 Nov, 17:55–19:33 · **9 prompts · 117 tool calls**

### The ask

> if we were to create a notifications app that passed the authorisations for privileges
> from workspace write to full access, to a mobile phone when i stepped away from the
> local machine?
> first dont build the app just write what we would require /dev-skills

### What happened

The agent refused to design from memory. It inspected the running DSH installation and
its source first, then separated **facts** from **decisions**:

- The privilege ladder is real: `read-only` → `workspace-write` → `danger-full-access`.
- Escalation is per tool call; the approval policy is `ask`.
- The seam is one agent-scoped waterfall: `approval/request`.
- The vocabulary is four outcomes: `allowed-once`, `rejected`, `cancelled`, `unavailable`.
- The payload is small: tool name, call id, the agent's justification, a cancellation
  signal.

It then presented a numbered frontier of decisions, each with a recommended answer. The
owner replied in three words:

> use all recomedations

That produced [SPEC.md](./SPEC.md): problem, solution, two seams, user stories, decisions,
testing decisions, out of scope. Then:

> persist this spec to a file in the workspace first

> slice

The spec became four layers (DSH seam, delivery contract, carrier, phone) and six
vertical tracer bullets, T1–T6, in [alice.md](./alice.md). T1 was the thinnest possible
end-to-end path: an armed escalation goes through an in-memory carrier to a scripted
phone and comes back as a grant.

Then `/archify` produced a sequence diagram of the whole request lifecycle
([remote-approval.html](./remote-approval.html)). The automated browser check failed on a
Chrome DevTools timeout — an environment problem, not a diagram defect — and the agent
said so instead of hiding it.

### The first build, and the blocker

T1 was built by a subagent and reviewed on two axes, in parallel, by two other
subagents, with a fourth running the tests independently.

The spec review found a **blocker**: the first implementation claimed *every* approval,
not only sandbox escalations. It would have hijacked plugin-install prompts and version
exemptions. The fix added an injectable `isEscalation` predicate, using DSH's real marker
(`escalate sandbox to <mode>: <justification>`) and `prepend: true`, so an escalation
reaches the phone before the local card and everything else defers with `next()`.

Other catches: a locale object leaking into the phone payload, a missing `prepend`, a
mid-flight abort mapped to the wrong outcome, replies not correlated by request id.

**Result:** 17/17 tests, all local imports.

### Worth quoting

- The whole first session is nine prompts. The owner mostly answered yes and picked the
  next slice.
- The blocker was found by an agent reviewing another agent's diff, before any code
  reached a phone.

---

## Session 2 — T2–T6, with a team per slice

**Window:** Fri 27 Nov, 19:35–20:36 · **6 new prompts · 214 tool calls**

This session forked the first one (replaying its history), then continued the same loop:
contract → builder → standards review + spec review + independent test → integrate →
next ticket.

| Ticket | What it added | Review catch | Tests |
|---|---|---|---|
| T2 | Device registry, pairing, revocation, device-addressed carrier | The pairing control surface was unreachable in the shipped wiring (major) | 51 |
| T3 | HMAC-SHA256 decisions, TTL, anti-replay ledger | No separate review loop (Agent Teams was unavailable at that moment); self-reviewed | 67 |
| T4 | Sealed questions: HKDF + AES-256-GCM, AAD-bound metadata | The pairing key came from `Math.random` (~41 bits) → 32-byte CSPRNG (major) | 76 |
| T5 | Real ntfy carrier behind the delivery contract | Conditional import and skipped cross-implementation test (fixed) | — |
| T6 | Phone PWA: WebCrypto, pairing, stream, render, sign, POST | Overlapping connects could orphan a stream; device paired after start was never subscribed | 109 |

The pattern is the point: every slice got a builder, a standards reviewer, a spec
reviewer and an independent tester. The lead agent integrated the findings and re-ran
the suite. The reviews were not ceremonial — T4's "major" was a pairing key with about
41 bits of entropy, which is the HMAC secret and the HKDF input for every question.

### Worth quoting

> lets go toT5 and T6 then

> does the architecture change

> yes and update the html and json files

The architecture diagrams were kept current, not left to drift.

---

## Session 3 — Getting it to a phone

**Window:** Fri 27 Nov, 20:36–00:45 · **27 prompts (one screenshot-only) · 400 tool calls**

### The ask

> now that the app is build we look at getting it to be delivered to my phone. i suggest
> /dev-skills having it on github and downloadable to any device. also how do we test the
> functionality?

### What happened

This is where the project stopped being a library and became a product:

- The phone page became an installable PWA served from GitHub Pages.
- Pairing moved out of band: `npm run pair` mints a device identity and prints a link,
  a payload and the profile YAML. The key never crosses the relay.
- The ntfy mobile app got a contentless wake ping as a fallback.
- The page re-reads the last two minutes of its topic on open, so a request raised while
  it was closed is still visible.
- The host seals its own deadline into the question, and the decision TTL became
  `timeoutMs + 5 s`, fixing a tap at second 40 of a 60-second window that the phone
  showed as "sent" and the host rejected as stale.
- Web Push arrived: VAPID and RFC 8291 `aes128gcm` implemented on `node:crypto`, proved
  against the RFC's test vector, so the approver can notify a locked phone without a
  second app.

The owner's side of this session is a device-debugging loop in one-liners:

> this is how the app looks like am stack at the pairing key

> let me restart dsh

> Observation: I first get a notification from ntfy, then a second notification from the
> app. Could we get one notification, preferably from the app?

> i have un installed the plug in and now need to reinstall it could you assits.(the git
> hub commit was done)

> i'v deleted the cache on Chrome and reinstalled the approver app again.

> test one more time while the app is closed and screen is off.

> we are now at version six on the phone.

Three bugs came out of the Web Push round trip, each found from a single on-page message:
an AAD mistake that produced the RFC's ciphertext but not its tag; a pairing link that
silently dropped the push key; and a phone-side `topicFor()` that did not know the new
subscription topic. The page now says *why* it cannot notify, and stamps its build in the
footer.

**Evidence:** the physical phone approval was witnessed on 27 November — a real
`danger-full-access` escalation, a tap on the real device, `allowed-once` on the host.
Test layers: offline suite (115), a headless run over the real ntfy relay, a real Chrome
run that taps the real page, and a real phone.

### Worth quoting

- The first end-to-end proof was not a unit test. It was a phone in a pocket.
- The duplicate-notification complaint turned into the notification strategy: the app
  notifies, ntfy is the fallback, `ping: false` leaves only one.

---

## Session 4 — Away mode, and the two-day notification bug

**Window:** Sat 28 Nov, 00:46–01:27, then Sun 29 Nov, 15:56–18:28 · **22 prompts · 442
tool calls**

### The ask

> with the approval now runing, how do we make a setting that tells dsh that you have
> walked away from the computer and now will be accepting approvals on the appovals app

> yes build them /dev-skills use sub-agent teams where necessary

### What was built

- `away` and `awayUntil` as volatile DSH Config fields, so `/away`, `/back`, the Settings
  row and a profile edit all write the same live state without a restart.
- `src/away.js`: duration and clock-time parsing, one expiry timer, a state machine tested
  with an injected clock.
- `/away [30m | 2h | 18:00 | forever]` and `/back` as commands.
- One "Away mode" row in Settings → General, written in plain browser JS, no build.
- A model-visible runtime context while away: the owner is away until T, answers arrive on
  the phone, unanswered requests are denied, no desktop prompt should be expected.

Then the meta moment: the plugin was installed into the **running** profile mid-session,
and its away line appeared in the agent's own system context. The thing being built was
now part of the environment building it.

The session paused at 01:27 and resumed the next afternoon:

> continue with the tasks at hand

Both review axes had landed while it was paused. The standards review found three
blockers: an empty `push: {}` would fail the plugin at load, a volatile update after
dispose could re-arm it, and prompt registration from an injected child scope never
reached the agent prompt. The spec review found two more: a legacy `armed` profile would
look "off" in the new row, and a 25–30 day window expired instantly because of Node's
timer clamp. All fixed with regression tests.

### The field test, and the real bug

The owner tested both directions:

- **Away off:** approved on the laptop in three seconds.
- **Away on:** the request reached the phone, but no notification appeared. The owner
  opened the app and tapped Approve; the tap did not reach the host before the
  120-second deadline, so the request was rejected.

Then the evidence started talking. The ntfy decision topic still held 16 envelopes; every
signature verified, every `issuedAt` matched the relay's receive time, several arrived
*inside* the window. The phone, key, relay and verification were all correct — the host's
long-lived decision stream had gone quiet without erroring.

**Fix 1:** while a decision is pending, poll the relay's retained decisions every two
seconds. Both paths go through the same verification and single-use ledger.

> the notifacations reached but i tap approve the app says success but nothing is
> happening to the host. i think approvals are not comming to the host

**Fix 2:** the same silence affected the push-subscription stream. The host adopted the
newest retained subscription at start, then, when that still missed, read the retained
subscription on demand before notifying and retried once on a `410`.

> what i would like more off is the notifications on the phone. the card was on the app
> but i recieved no  notification.

Then a probe was accepted by FCM at 18:16 and displayed at **18:18**:

> this appeared at 18;18

Two minutes late. The push worked; Samsung's battery policy was dozing it. Setting the
app and Chrome to **Unrestricted**, and removing them from sleeping apps, fixed it. The
final measurement: **asked 18:27:14, allowed-once 18:27:34 — 20 seconds**.

**Result:** 171/171 tests, away mode proven end to end, phone build v7 with an Expired
state and refusal of late taps.

### Worth quoting

- "The host had no endpoint when it tried to notify and skipped silently" is a bug class,
  not a one-off. Every silent skip became either a fallback or a refusal.
- The last mile of a mobile feature is the phone OS, not the API.

---

## Session 5 — The next question: HITL questions

**Window:** Sun 29 Nov, from 18:29 · **2 prompts · 70+ tool calls**

> for a future apdate could you we pass the HITL quetions to the app too?

The answer was yes, because DSH exposes questions through the same kind of seam:
`ctx.userQuestions` is an answerer waterfall on `user-questions/request`, with a batch of
`{ id, question, header, detail, options, multiSelect }` and an answer of
`{ answers: [{ id, selected, custom }] }`. A host plugin can prepend another answerer,
exactly as it does for approvals; once away, the phone would claim the question and the
desktop card would not appear.

The design work (no code yet) covered the wire format, a sealed answer body, HMAC binding
to the request and the question batch, single-use, the timeout/fail-closed rule, and the
line to draw: generic `ask_user_question` in v1, but not plan-review or CUA approval
cards, which carry an intent and need a different view.

Then:

> i would like a session logs for the entire project to write a linkedin post about it.

Which is this document.

---

## How it was built

### The flow

`dev-skills` supplied the shape: **Align → Spec → Slice → Build → Review**. In practice:

1. **Align** — facts first, then a numbered decision frontier with recommendations. No
   code until the tree was empty.
2. **Spec** — seams, stories, decisions, out of scope. No file paths, no code.
3. **Slice** — vertical tracer bullets, each cutting every layer, with blocking edges.
4. **Build** — one test at a seam, minimal implementation, repeat.
5. **Review** — the same diff reviewed twice, in parallel: standards and spec.

### The agent team

Each slice used a small team on a shared task board:

- **builder** — red-green implementation in its own session.
- **standards reviewer** — the repo's rules plus a fixed smell baseline.
- **spec reviewer** — does the diff faithfully implement the contract?
- **tester** — independent run, no edits.

The lead agent wrote the contract, integrated the findings, ran the suite itself, and
kept the build log. 24 subagent sessions in total.

### What the reviews actually caught

| Slice | Axis | Finding |
|---|---|---|
| T1 | spec | **Blocker:** claimed every approval, not just sandbox escalations |
| T1 | spec | Locale object leaked into the phone payload; missing `prepend`; aborts mis-mapped |
| T2 | spec | **Major:** pairing/revoke control surface unreachable in shipped wiring |
| T4 | standards | **Major:** pairing key from `Math.random` (~41 bits) |
| T5/T6 | standards | Conditional import, skipped cross-impl test, overlapping connects, late pairings |
| Away | standards | **Blockers:** `push: {}` load failure, post-dispose re-arm, prompt registration from the wrong scope |
| Away | spec | Legacy `armed` shown as off; 25–30 day windows expired instantly |

The pattern: where a slice had a review, the reviewers found at least one real defect,
and the blockers came from reviews rather than from the tests.

### The test ladder

| Layer | Command | Proves | Cannot prove |
|---|---|---|---|
| Offline suite | `npm test` | 171 tests through the approval seam, the delivery contract, the away state machine, crypto cross-implementation | A real relay, browser or phone |
| Dry run over the relay | `npm run e2e` | Host → real ntfy → phone crypto → host, headless | The DOM, a human tap |
| Your phone, no DSH | `npm run test-question` | The paired device can open, sign, and be verified | DSH routing |
| Real page, real tap | `npm run ui-test` | Chrome drives the real page, taps Approve, host grants | Phone OS behaviour |
| Physical phone | manual | The whole chain from a pocket | Nothing automated |

That ladder exists because each layer has a different blind spot — and the top one caught
what the bottom could not.

### Design decisions worth repeating

- **Join the seam, don't modify the machinery.** The plugin is one answerer in DSH's
  existing waterfall. No fork, no patch.
- **Fail closed, always.** Timeout, no phone, malformed reply, revoked device — all
  `rejected`, never a hang.
- **Single-use, bound, signed.** `allowed-once` applies to one operation, once. The phone
  signs `(requestId, decision, nonce, issuedAt)`; the ledger refuses a replay.
- **Declared presence, not inferred.** Away mode is a switch. No idle timer, no lock
  screen, no presence heuristics. The phone answers questions; it cannot flip the switch.
- **The question is encrypted; the answer is a capability.** The relay sees an opaque blob.
  The reply is a signed decision, not a bearer token.

---

## Bugs worth retelling

| # | Symptom | Root cause | Fix |
|---|---|---|---|
| 1 | Every approval would route to the phone | No escalation predicate | Match DSH's `escalate sandbox to …` marker; defer everything else |
| 2 | Tap at 40 s of a 60 s window was "sent" then rejected | Decision TTL was a flat 30 s | TTL = window + 5 s skew; seal `expiresAt` into the question |
| 3 | Pairing link never enabled notifications | Rebuilt the payload field by field and dropped `vapidPublicKey` | Spread the parsed payload |
| 4 | Phone rejected its own subscription topic | Two `topicFor()` copies; only the host learned `'s'` | Test every kind on both copies |
| 5 | Approvals timed out although the phone sent them | Host's long-lived decision stream went quiet silently | Poll retained decisions every 2 s while pending |
| 6 | No notification, though FCM accepted it | Push subscription stream also silent; endpoint stale or missing | Adopt retained subscription at start and on demand; retry once on `410` |
| 7 | Notification arrived 2 minutes late | Samsung battery dozing | Set app + Chrome to Unrestricted; document it |

---

## For the post

### Numbers you can use

- 5 sessions, 24 subagents, 2,500+ tool calls, 65 distinct human prompts.
- 3 days, about 9 hours of session time, one 14-hour pause.
- 16 commits, 171 tests, ~5,600 lines of source, ~3,100 lines of tests.
- 1 runtime dependency, no build step.
- 45 approval prompts were asked and answered across these sessions — some local, some on
  the phone during the field test. Same event the plugin extends.
- Final measured round trip: 20 seconds.

### Five angles

1. **The gap:** agent safety is only useful if a human can answer from where they are.
   Remote approval turns a stall into a tap.
2. **The seam:** the interesting part is not the app; it is that DSH already had a
   waterfall for this. One answerer, four outcomes, no fork.
3. **The reviews:** agents reviewing agents found the blocker that would have shipped
   (every approval claimed). The builder's tests were green; the reviewer caught the
   missing scope.
4. **The last mile:** crypto took an afternoon; Android battery policy took two days.
   Mobile features are mostly the phone's opinion of your app.
5. **The next step:** the same seam answers questions, not just approvals. The agent can
   ask "which scope?" and the owner can answer from a lock screen.

### Hooks

- "The approval prompt is a single point of failure for an agent that runs while you're
  away."
- "I didn't need more autonomy. I needed a way to say yes from my pocket."
- "The hardest bug in my remote approval app was Samsung's battery policy."
- "One event. Four outcomes. That is the whole security model."
- "I gave the agent a phone number. It still can't do anything without a signed tap."

### A structure that fits LinkedIn

1. Hook: the stall (or the 20-second result).
2. What you built, in one sentence.
3. How it works, in three beats: sealed question → signed decision → fail closed.
4. One hard part, with a concrete bug and the evidence.
5. Numbers, briefly.
6. The lesson, or the next step.
7. One question for the reader.

### What not to claim

- The physical approval was one witnessed run, not a fleet deployment.
- The Settings row and the multi-host case remain unverified live (see
  [BUILD-LOG.md](./BUILD-LOG.md), *Still unverified*).
- It is not a native app: it is a PWA plus ntfy, and iOS deep links are still awkward.
- No "works for every approval": v1 routes only sandbox escalations.

---

## Appendix — sessions and how this was produced

| Root session | Window (EAT) | Prompts | Tool calls | Outcome |
|---|---|---|---|---|
| `704ce05f` discovery | Fri 27, 17:55–19:33 | 9 | 117 | SPEC, slices, diagram, T1 |
| `23544460` build | Fri 27, 19:35–20:36 | 15 (9 replay) | 214 | T2–T6 |
| `81f50756` delivery | Fri 27, 20:36–00:45 | 27 | 400 | PWA, Web Push, real device |
| `1a4badcd` away | Sat 28 00:46–01:27; Sun 29 15:56–18:28 | 22 | 442 | Away mode, field test |
| `19d39acd` HITL | Sun 29, from 18:29 | 2 | 70+ | Question-forwarding design |

### Subagent roster

| Parent | Subagents |
|---|---|
| discovery | T1 build, T1 standards, T1 spec, T1 test, T2 build, T2 standards, T2 spec, T1+T2 test |
| build | T4 build, T4 standards, T4 spec, T1–T4 test, T5 build, T6 build, T5+T6 standards, T5+T6 spec, T1–T6 test, T5+T6 fix pass |
| delivery | repo packaging docs |
| away | `/away` commands, Settings row, docs, standards review, spec review |

### Regenerating this

```sh
node scripts/session-digest.mjs              # one JSON line per session
node scripts/session-transcript.mjs <id>     # readable transcript
node scripts/session-transcript.mjs <id> --users-only   # just the human prompts
```

The scripts read the local DSH session store (`~/.dsh/sessions/…`), never write to it,
and need Node 22+ for `zlib.zstdDecompress`. Raw transcripts include pairing material;
`.session-analysis/` and `.session-digest.jsonl` are gitignored.

### Caveats

- Duration is wall-clock between the first and last event, minus gaps over 20 minutes;
  it is an estimate, not a timesheet.
- The build session is a fork: its log replays the discovery history, so prompt totals
  are counted once here.
- The logs record tool calls and prompts, not the quality of the work; the review
  findings and test counts are the evidence for that.
