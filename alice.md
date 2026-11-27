# Slice Plan — Remote Escalation Approval

Vertical tracer-bullet tickets. Four layers cut end-to-end, top to bottom:

- **L1 — DSH seam**: the answerer joining `approval/request`; routing (escalation? armed?); mapping to an outcome.
- **L2 — delivery contract**: `pair` / `deliver` / `arm-disarm` / `revoke`; the question and decision shapes.
- **L3 — carrier**: the bytes in transit (fake now, ntfy later).
- **L4 — phone**: receive, render, tap, produce a decision.

## Status

All six tickets are **built and green** (109/109 offline tests). T1–T4 are the
in-memory/security core; T5 wires the real ntfy carrier; T6 is the phone PWA. See
`BUILD-LOG.md` for per-slice review outcomes.

## Tickets

### T1 — Tracer: arm → deliver → decide → grant *(frontier, nothing blocks it)*
The thinnest end-to-end path, security stubbed. A host plugin joins L1; an armed escalation is published through L2 over an in-memory fake carrier (L3) to a scripted phone (L4) that answers, and the host returns the grant.
- **Cuts:** L1 → L2 → L3 → L4, full depth.
- **Demo:** trigger a real `workspace-write → danger-full-access` escalation; it is granted because the scripted phone approved it. Disarm, repeat, and it defers to the local UI.
- **Acceptance:**
  - Armed + escalation → the scripted phone is asked and `allowed-once` returns.
  - Disarmed, or a non-escalation approval → the request defers to the next answerer (L1 untouched).
  - No answer within the timeout → fail closed (`rejected`), no hang.
- **Blocks:** T2 (needs L2's verb shapes).

### T2 — Pairing & revocation
Real device identity: one-time QR/out-of-band pairing provisions a key to one phone; `revoke` (single or all) removes access from either side.
- **Cuts:** L2 (pair/revoke) + L4 (device holds a key), exercised through L1 routing.
- **Demo:** pair a second process standing in for the phone via QR; it receives questions. Revoke it; it stops receiving. "Revoke all" from the phone kills every pairing.
- **Acceptance:**
  - A paired device receives questions; an unpaired or revoked device gets nothing.
  - Revocation is effective immediately on the next request.
  - Pairing is out-of-band; no secret crosses the carrier.
- **Blocks:** T3, T4 (both need the provisioned keys).

### T3 — Authenticated, bound, single-use decisions
The decision is a signature over (request id + decision + nonce); the host verifies, enforces a short TTL, and accepts each approval exactly once.
- **Cuts:** L2 (decision shape) + L4 (signs) + L1 (host verifies before granting).
- **Demo:** replay the same signed approval → rejected; reuse it for a different request → rejected; wait past TTL → rejected.
- **Acceptance:**
  - Only a correctly signed, in-TTL, request-matching decision grants.
  - Replay, cross-request reuse, and stale decisions all fail closed.
- **Blocks:** T5 (real carrier must carry signed decisions).

### T4 — Confidential questions
The question body is end-to-end encrypted so the carrier sees only an opaque blob plus metadata (tool name, timestamp).
- **Cuts:** L2 (question shape) + L3 (wire payload), verified at the L3 boundary.
- **Demo:** capture the carrier's traffic; the tool name and the agent's justification are unreadable plaintext.
- **Acceptance:**
  - Relay-visible payload contains no plaintext of the operation being authorized.
  - Decryption succeeds only on the paired phone.
- **Blocks:** T5 (real carrier must not see plaintext).

### T5 — Real carrier: ntfy behind L2
Swap the fake carrier for ntfy.sh (public instance) implementing the same L2 contract — host publishes encrypted questions, subscribes for signed decisions.
- **Cuts:** L3 (real transport), leaving L1/L2/L4 unchanged.
- **Demo:** an escalation reaches the pocket off-LAN via a real push, and an answer returns to the host.
- **Acceptance:**
  - Behavior is identical to the fake carrier (carrier-independence proven at seam 2).
  - Works when the phone is off the local network.
- **Blocks:** T6 (real phone needs the real carrier).

### T6 — Real phone surface
The actual tap-to-decide UI: renders tool name + the agent's justification, and produces a signed Approve/Deny (a thin PWA or ntfy action buttons for v1).
- **Cuts:** L4 (real human surface) over the full L1→L3 path.
- **Demo:** on a real device, receive a push, tap **Approve** → host grants; tap **Deny** → host rejects; ignore it → timeout fail-closed.
- **Acceptance:**
  - A human tap yields a signed, bound decision.
  - Both outcomes work; the unanswered path still fails closed.

## Dependency graph & status

```
T1 ──► T2 ──► T3 ──► T5 ──► T6
              └► T4 ──┘
```

- **Done:** T1, T2, T3, T4, T5, T6.
- **Deferred (see SPEC.md / BUILD-LOG.md):** phone expiry vs configurable timeout,
  full render→tap→POST UI test, multi-host pairing + phone-initiated revoke-all,
  extended host-reconnect testing.

Every ticket is demoable alone and fits one fresh context.
