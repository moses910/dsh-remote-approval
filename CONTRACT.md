# Build contract — T1 (tracer bullet)

This is the shared, no-code-change contract the builder implements and the reviewers
judge against. T1 is the thinnest end-to-end path: an **armed sandbox escalation** is
decided by a scripted phone over an in-memory fake carrier, and the host returns the grant.

## Seam 1 — the DSH approval waterfall (existing)

- `approval/request` is an agent-scoped waterfall event.
- An **answerer** is `(req, next) => Promise<ApprovalOutcome>`.
- `ApprovalOutcome` = `'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'`.
  `'allowed-once'` is the only grant. Calling `next()` delegates to the next answerer.
- `req` (ApprovalRequestEvent): `{ agent: { id }, toolName, callId?, reason?, displayReason?, signal? }`.
  `reason` is a plain string; `displayReason` is a locale-keyed **object** (`{ en, zh, … }`).
- Fail-closed facts from DSH: a missing or throwing answerer is normalized to
  `'unavailable'`; an aborted signal yields `'cancelled'`; anything outside the
  vocabulary is normalized to `'unavailable'`.

## Routing rules (the answerer)

1. **Not armed, OR not a sandbox escalation** → `next()` (delegate; the phone is never asked).
2. A pre-aborted request (`req.signal?.aborted`) → `'cancelled'`.
3. Armed + escalation → `delivery.deliver(question, { timeoutMs, signal })`, then:
   - an abort that arrives **during** delivery → `'cancelled'`;
   - `'approve'` → `'allowed-once'`
   - `'deny'` → `'rejected'`
   - `'timeout'` or `'unavailable'` → `'rejected'` (fail closed).

`isEscalation(req)` is an injectable predicate. The T1 default recognizes DSH's
escalation marker: `typeof req.reason === 'string' && req.reason.startsWith('escalate sandbox to ')`.
Every other approval (for example plugin-manager approvals) defers to the next answerer.
The string match is a stand-in for a future approval-kind field and must be revisited at T3.

`question` = `{ requestId, toolName, reason }`. `requestId` is `req.callId` when present,
otherwise a generated unique id. `reason` is `req.reason` (a plain string); the localized
`displayReason` object is never used as the string.

## Seam 2 — the delivery contract (dependency-injected, T1 = in-memory)

```js
delivery.arm()                 // void
delivery.disarm()              // void
delivery.isArmed()             // boolean
delivery.deliver(question, { timeoutMs, signal }) // Promise<'approve'|'deny'|'timeout'|'unavailable'>
```

T1 stand-ins (in-memory, no crypto):

- `InMemoryCarrier` — `publish(question)`; `subscribe(handler)` returns an unsubscribe;
  `onDecision(requestId, handler)` and `respond(requestId, decision)`. Replies are
  correlated by `requestId`: a late or foreign reply can never settle another request.
- `ScriptedPhone` — `attach(carrier, { behavior })` with `behavior` one of
  `'approve' | 'deny' | 'ignore'`. It returns a detach that removes only its own
  subscription (idempotent, independent per `attach`). On a question it calls
  `respond(question.requestId, behavior)` exactly once (`'ignore'` never answers).
- `InMemoryDelivery` — no phone → `'unavailable'`; a phone that ignores → `'timeout'`
  after `timeoutMs`; otherwise the phone's decision. Aborting mid-flight releases the
  timer and settles closed.

## Files

- `src/constants.js` — `DEFAULT_TIMEOUT_MS` (single source for the fail-closed timeout).
- `src/types.js` — JSDoc typedefs only.
- `src/delivery.js` — `InMemoryCarrier`, `ScriptedPhone`, `InMemoryDelivery`.
- `src/answerer.js` — `defaultIsEscalation`, `createPhoneAnswerer({ delivery, timeoutMs, isEscalation })`.
- `src/plugin.js` — `export const inject = ['approval']`; `apply(ctx, config)` wiring.
- `test/answerer.test.js` — the seam scenarios.
- `test/delivery.test.js` — carrier/phone correlation and detach cleanup.
- `test/plugin.test.js` — registration, prepend, idempotent dispose.

## Scenarios (red first, then green; `node:test`)

1. armed + phone approves → `'allowed-once'`
2. armed + phone denies → `'rejected'`
3. disarmed → `next()` is called and its value is returned
4. armed + phone ignores → `'rejected'` within the timeout (no hang)
5. pre-aborted signal → `'cancelled'`
6. armed + no phone attached → `'rejected'` promptly
7. every returned value is inside the vocabulary; question contract holds
8. armed + non-escalation → `next()` called, nothing published
9. abort **during** delivery → `'cancelled'` (not `'rejected'`)

## Plugin wiring

- `ctx.on('approval/request', phoneAnswerer, { prepend: true })` so an armed
  escalation reaches the phone before the local UI answerer.
- `dispose()` detaches the scripted phone, disarms the delivery, and unregisters the
  answerer exactly once (idempotent).
- `enabled: false` registers nothing.

## Constraints

- Plain ESM JavaScript only (`.js`, `"type": "module"`). No TypeScript, no npm install,
  no network. Tests run with `node --test --test-isolation=none test/` in this sandbox
  (plain `node --test` hits the child-spawn EPERM boundary).
- `src/answerer.js` and `src/delivery.js` import only `./constants.js` (and JSDoc type
  refs); no `@deepseek-ai/*` or other external package.

## Acceptance

- `node --test --test-isolation=none test/` passes all 9 scenarios plus the delivery
  and plugin suites.
- The request object is never mutated (tests pass frozen requests).
- Fail-closed on every non-grant path.
