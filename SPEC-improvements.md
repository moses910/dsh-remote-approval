# Specification: Plugin Improvements (Local Changes Only)

This spec covers four local improvements to the dsh-remote-approval plugin. Each is a vertical tracer bullet cutting through config → registry → carrier → phone UI → tests.

---

## 1. Device Naming + Multi-Device Config

### Problem
- `DeviceRegistry` supports multiple devices but plugin config only accepts one `pairing` object
- Device IDs are opaque (`device-1`, `device-2`) — not shown in phone UI or notifications
- Owner cannot distinguish which phone approved what

### Solution
- **Config**: Accept `pairing[]` array (backward-compat: single `pairing` object still works)
- **Pairing payload**: Add optional `deviceName` field
- **Registry**: Store `deviceName` alongside `deviceId` and `key`
- **Phone UI**: Show `deviceName` in status line, question cards, and ntfy ping body
- **Wake notification**: Include device name in ntfy ping title/body

### Seams
- `DeviceRegistry.register({ deviceId, key, deviceName? })` — returns `{ deviceId, key, deviceName? }`
- `DeviceRegistry.pairedDevices()` → returns array of `{ deviceId, deviceName? }` (new shape)
- `createNtfyCarrier` — reads `deviceName` from registry for notifications
- Phone `app.js` — reads `deviceName` from pairing payload

### Testing
- `test/pairing.test.js`: register multiple devices with names; `pairedDevices()` returns names
- `test/carrier-ntfy.test.js`: notification body includes device name
- `test/phone.test.js`: pairing payload with `deviceName` persists and renders

---

## 2. Decision Rate Limiting

### Problem
- A compromised host (or buggy agent loop) could spam decisions to the phone
- ntfy has per-topic limits but no per-device decision quota in the plugin
- No visibility into decision rate

### Solution
- **Config**: `rateLimit?: { maxDecisionsPerMinute?: number }` (default: 10)
- **Delivery**: Track decision timestamps per `deviceId`; reject (`'rejected'`) if rate exceeded
- **Observability**: Expose `rateLimitExceededCount` on carrier/delivery
- **Phone**: Show "Rate limited" state on question card if decision rejected for rate

### Seams
- `InMemoryDelivery` / `NtfyCarrier` — rate limit check in `deliver()` / `publish()` path
- New `DecisionRateLimiter` class (testable in isolation)
- Config validation in `resolveCarrier` / `apply`

### Testing
- `test/delivery.test.js`: rapid decisions → first N succeed, (N+1)th fails with `'rejected'`
- `test/rate-limiter.test.js` (new): unit tests for sliding window logic
- `test/answerer.test.js`: rate-limited decision maps to `'rejected'`

---

## 3. Audit Log

### Problem
- No persistent record of approvals/denials for compliance or debugging
- Only in-memory `AcceptedDecisions` ledger (lost on restart)

### Solution
- **Config**: `auditLog?: { path?: string, format?: 'jsonl' | 'sqlite' }` (default: `./audit.log.jsonl`)
- **Delivery**: On every decision (approve/deny/timeout/cancelled), append one line:
  ```json
  {
    "timestamp": "2026-12-08T22:00:00.000Z",
    "requestId": "req-123",
    "toolName": "fs.write",
    "decision": "approve",
    "deviceId": "device-1",
    "deviceName": "alice-iphone",
    "outcome": "allowed-once"
  }
  ```
- **Rotation**: Daily rotation (keep 30 days), or size-based (10MB)
- **Query**: Helper script `npm run audit -- --since 2026-12-01 --device device-1`

### Seams
- `AuditLogger` class with `log(entry)` and `query(filters)`
- Injected into `InMemoryDelivery` and `NtfyCarrier` decision paths
- File I/O only on host (Node), never on phone

### Testing
- `test/audit-log.test.js`: writes entry on each decision; query filters work; rotation works
- `test/delivery.test.js`: verify audit entry written for each outcome

---

## 4. ApprovalKind Migration (Plugin-Side Preparation)

### Problem
- Current `defaultIsEscalation` matches `reason.startsWith('escalate sandbox to ')` — fragile string prefix
- DSH core needs to add `approvalKind` field to `ApprovalRequestEvent`

### Solution (Plugin Side Only)
- **Config**: `isEscalation?: (req) => boolean` — fully customizable predicate
- **Default**: Check `req.approvalKind === 'sandbox-escalation'` first; fall back to string prefix for backward compat
- **Documentation**: Clear migration path for when DSH core adds the field

### Seams
- `createPhoneAnswerer({ isEscalation })` — already injectable, just update default
- `defaultIsEscalation(req)` — new logic: `req.approvalKind === 'sandbox-escalation' || req.reason?.startsWith(ESCALATION_REASON_PREFIX)`

### Testing
- `test/answerer.test.js`: new default recognizes `approvalKind`; string prefix still works; custom predicate works

---

## Out of Scope
- Fallback carrier (Matrix/Signal/Email) — separate carrier implementation
- Metrics export (Prometheus) — separate observability module
- Biometric gate on phone — requires WebAuthn integration
- Rich question rendering — requires schema evolution across host/phone

---

## Implementation Order (Blocking Edges)

```
T1: Device Naming + Multi-Device Config
    ├─ T1a: DeviceRegistry.register/pairedDevices (blocks T1b, T1c)
    ├─ T1b: Plugin config pairing[] + deviceName (blocks T1c)
    ├─ T1c: NtfyCarrier notification includes deviceName (blocks T1d)
    └─ T1d: Phone UI shows deviceName (independent)

T2: Decision Rate Limiting
    ├─ T2a: DecisionRateLimiter class + tests (independent)
    ├─ T2b: Integrate into InMemoryDelivery (blocks T2c)
    ├─ T2c: Integrate into NtfyCarrier (independent)
    └─ T2d: Phone UI "rate limited" state (independent)

T3: Audit Log
    ├─ T3a: AuditLogger class + tests (independent)
    ├─ T3b: Integrate into delivery decision paths (blocks T3c)
    └─ T3c: Audit query CLI script (independent)

T4: ApprovalKind Migration
    └─ T4a: Update defaultIsEscalation + tests (independent)
```

All four tracks (T1–T4) are independent and can be worked in parallel.