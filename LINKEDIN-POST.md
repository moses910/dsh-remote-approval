# LinkedIn drafts — remote approval for DeepSeek Harness

Three drafts from the same material. Pick one, or mix. All numbers match
[SESSIONS.md](./SESSIONS.md) and [BUILD-LOG.md](./BUILD-LOG.md).

**Before posting:** do not invent metrics; add one real screenshot (the phone card or the
notification); never publish pairing keys, ntfy topics or device ids. The repository link
is optional; if the repo is private, skip it.

---

## Draft A — the product story (short, ~200 words)

The agent runs on my laptop. The moment it needs permission, it stops — and if I'm not
at the desk, the request fails closed.

That is the right default. It is also a terrible reason to walk back to the computer.

So I built a phone answerer for DeepSeek Harness.

The request — the operation and the agent's own stated reason — is encrypted end to end,
sent over ntfy, and opened on my phone. I tap Approve or Deny. The reply is signed, bound
to that exact request, accepted once, and valid for one operation only. Silence is a
denial.

171 tests. 16 commits. One runtime dependency. No build step.

The crypto was the easy part. The last mile took two days: silent streams, stale push
subscriptions, and Android dozing notifications for two minutes.

Final measured round trip: 20 seconds from request to accepted tap.

Next: let the agent ask me a question through the same phone, not just request
permission.

#AIagents #HumanInTheLoop #DeepSeekHarness #MobileDevelopment #BuildInPublic

---

## Draft B — the build story (medium, ~380 words)

My coding agent could not ask me for permission when I left the desk.

Over three days, I turned that into a DSH plugin and a phone PWA — built with the agent
itself.

The process was not "vibe and pray". It followed a workflow: align, spec, slice, build,
review.

1. **Align.** The agent inspected the running harness and the relevant source, separated
   facts from decisions, and put the open questions to me. I answered roughly 65 prompts
   over the three days.
2. **Spec.** Two seams: DSH's approval waterfall, and a delivery contract between host
   and phone.
3. **Slice.** Six vertical slices, each demoable on its own.
4. **Build.** Each slice was built by an agent, and most were reviewed on two axes and
   tested independently; one slice was self-reviewed when the team tooling was unavailable.

That last part mattered more than I expected. A spec reviewer caught a blocker in slice
one: the plugin claimed *every* approval, not just sandbox escalations. The tests were
green; the scope was wrong. A later review found a pairing key made with `Math.random`
— about 41 bits — behind all the signing. Also green.

What shipped:

- a DSH host plugin in plain Node ESM, one runtime dependency, no build step
- an E2E-encrypted question (HKDF + AES-256-GCM) over ntfy
- a signed, single-use decision (HMAC, TTL, replay ledger)
- a self-contained phone PWA with WebCrypto
- Web Push written against RFC 8291 and proved against the RFC's test vector
- fail closed on every unknown path

Then the real world showed up. Approvals the phone had signed were timing out on the
host. The relay still held the envelopes, every signature verified, and several had
arrived inside the window — but the host's long-lived decision stream had gone quiet
without an error. The fix was a two-second poll of the retained decisions while a request
is pending.

Notifications were the same story twice: a subscription the host never saw, then Android
dozing the push for two minutes. The last fix was not code. It was setting two apps to
"Unrestricted" on a Samsung phone.

Final measurement: 20 seconds from request to accepted approval.

171 tests. 16 commits. About 5,600 lines of source and 3,100 lines of tests.

The lesson I keep coming back to: the hard part of an agent feature is not making it
capable. It is deciding what must never happen, and making the boring path prove it.

#AIagents #HumanInTheLoop #DeepSeekHarness #SoftwareEngineering #BuildInPublic

---

## Draft C — the technical angle (longer, ~450 words)

Everyone is adding autonomy to agents. I spent the weekend adding a brake that works from
a pocket.

DeepSeek Harness already has the right primitive: an agent-scoped `approval/request`
waterfall. An answerer returns one of four outcomes — `allowed-once`, `rejected`,
`cancelled`, `unavailable` — and the only grant that exists is a single operation, never
a standing permission.

The whole plugin is one more answerer on that seam.

The design that fell out:

- **The question is encrypted to the device.** The tool name and the agent's justification
  are sealed with AES-256-GCM under a key derived from the pairing secret. The relay sees
  an opaque blob and a timestamp.
- **The decision is a capability, not a message.** The phone signs
  `(requestId, decision, nonce, issuedAt)` with HMAC-SHA256. The host verifies the
  signature, the request binding, the TTL and the replay ledger before granting.
- **Away mode is declared, not inferred.** `/away`, `/back` or a Settings row. No idle
  timer, no lock screen, no presence heuristics. The phone can answer; it cannot flip the
  switch.
- **Every failure is a denial.** No phone, timeout, malformed reply, revoked device: all
  `rejected`. A late tap is refused on the phone rather than sent to be discarded.

The unglamorous part was the transport. ntfy is a good relay, but a long-lived HTTP stream
is not a guarantee: the host's decision stream went silent after a while, with no error,
and every phone approval looked lost. The relay had the envelopes the whole time. The fix
was to poll the retained decisions while a request is pending, through the same
verification and single-use ledger.

Push had its own two failures. The host can raise a Web Push notification itself; I
implemented VAPID and RFC 8291 on `node:crypto` and checked it against the RFC vector. But
the subscription arrives over another long-lived stream, so after a restart the host had
no endpoint and skipped silently. It now reads the retained subscription on demand and
retries once on a `410`. And the last two minutes of delay were not code at all:
Samsung's battery policy was dozing the push.

Numbers: 171 tests, 16 commits, one runtime dependency, no build step, 20 seconds from
request to accepted approval.

The next iteration uses the same seam for `ask_user_question` — the agent asks which scope
or which option, and the answer arrives from the phone. Approvals are binary; questions
are the interesting case.

If you are building agentic systems: what is your equivalent of `allowed-once`, and what
happens when nobody is at the desk?

#AIagents #HumanInTheLoop #DeepSeekHarness #Engineering #Security

---

## Hooks (pick one as the first line)

- The approval prompt is a single point of failure for an agent that runs while you're
  away.
- I didn't need more autonomy. I needed a way to say yes from my pocket.
- The hardest bug in my remote approval app was Samsung's battery policy.
- One event. Four outcomes. That is the whole security model.
- My agent can run a command on my laptop while I'm at lunch. Only if I tap first.
- Everyone adds autonomy. I added a brake.

## Carousel outline (if you prefer 6–8 slides)

1. **The stall.** Agent asks for permission; nobody at the desk; request denied.
2. **The idea.** One answerer in DSH's existing approval waterfall.
3. **The flow.** Escalation → sealed question → phone tap → signed decision → one grant.
4. **The security model.** Four outcomes, single-use, fail closed, away is explicit.
5. **The team.** 24 subagents: builder, standards reviewer, spec reviewer, tester.
6. **The reviews.** The blocker and the 41-bit key the tests missed.
7. **The last mile.** Silent streams, stale subscriptions, Android doze.
8. **The result.** 171 tests, 16 commits, 20 seconds. Next: questions, not just approvals.

## Visuals

- The sequence diagram: `remote-approval.html` (open in a browser, screenshot the middle).
- The architecture diagram: `remote-approval-architecture.html`.
- A real phone screenshot: the notification on the lock screen + the card in the app.
- A terminal shot of `npm test` ending in `171 pass`.
- Commit list: `git log --oneline` — 16 commits tell the story in one image.

## Notes

- "I built" is fair: you set the direction and made every decision. If you want to be
  precise, Draft B says the agent did the typing and you answered the prompts.
- The physical phone approval was one witnessed run, not a production rollout.
- The Settings row and multi-host pairing are still listed as unverified live in
  [BUILD-LOG.md](./BUILD-LOG.md). Don't claim them.
- Avoid "fully secure" or "unhackable". The honest claim is narrower and stronger: signed,
  single-use, fail-closed, E2E-encrypted question.
- 20 seconds is the best measured run, not the average. Say "measured", not "always".
