/**
 * Shared shapes for the remote-approval seam (T1–T6: routing, pairing, decisions,
 * confidential questions, the ntfy carrier, and the phone surface).
 *
 * Documentation only: this module holds no runtime code and no imports. It can
 * be referenced from JSDoc with `import('./types.js').ApprovalOutcome`.
 *
 * @typedef {'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'} ApprovalOutcome
 *   The vocabulary DSH accepts from an approval answerer. `allowed-once` is the
 *   only grant; every other value fails closed.
 *
 * @typedef {object} ApprovalRequestEvent
 *   An `approval/request` waterfall event as seen by an answerer.
 * @property {{ id: string }} agent The agent asking for the approval.
 * @property {string} toolName Tool the approval would authorize.
 * @property {string} [callId] Stable per-tool-call id when the host supplies one.
 * @property {string} [reason] Machine-facing justification. A sandbox escalation
 *   sets this to `escalate sandbox to <mode>: <justification>`.
 * @property {string} [approvalKind] Machine-facing kind. A sandbox escalation
 *   sets this to `'sandbox-escalation'`. Preferred over `reason` prefix matching.
 * @property {{ readonly en: string, readonly [locale: string]: string }} [displayReason]
 *   Localized human-facing copy. An object keyed by locale, never a plain string.
 * @property {AbortSignal} [signal] Aborted when the request is no longer wanted.
 *
 * @typedef {(req: ApprovalRequestEvent) => boolean} IsEscalation
 *   Decides whether a request is a sandbox escalation that may route to the phone.
 *   Anything else must defer to the next answerer.
 *
 * @typedef {(req: ApprovalRequestEvent, next: (req?: ApprovalRequestEvent) => Promise<ApprovalOutcome>) => Promise<ApprovalOutcome>} ApprovalAnswerer
 *   One answerer in the DSH approval waterfall. Calling `next()` delegates to
 *   the following answerer; the resolved value must be an `ApprovalOutcome`.
 *
 * @typedef {'approve' | 'deny' | 'timeout' | 'unavailable'} DeliveryDecision
 *   The decision vocabulary produced by a delivery backend. A delivery backend
 *   never talks DSH's vocabulary: mapping to `ApprovalOutcome` is the answerer's job.
 *
 * @typedef {object} Question
 *   The host-side plaintext question. It is sealed per paired device (see
 *   `SealedQuestion`) before any part of it crosses the carrier.
 * @property {string} requestId Unique per request, derived deterministically from it.
 * @property {string} toolName The tool the approval would authorize.
 * @property {string} [reason] The agent's stated justification (a plain string).
 *
 * @typedef {object} DecisionEnvelope
 *   A decision signed by the paired phone over (requestId, decision, nonce, issuedAt).
 * @property {string} requestId
 * @property {'approve' | 'deny'} decision
 * @property {string} nonce
 * @property {number} issuedAt
 * @property {string} signature
 *
 * @typedef {object} PairingPayload
 *   The out-of-band result of pairing one device: the phone keeps both, and the
 *   key is never published over the carrier.
 * @property {string} deviceId The device's carrier address / identity.
 * @property {string} key The 32-byte CSPRNG pairing secret (HMAC key for decisions,
 *   HKDF input for question sealing). Mints in `DeviceRegistry.pair()`.
 *
 * @typedef {object} PhoneIdentity
 *   The phone-mode carrier identity (T5/T6). ntfy topics derive from the key
 *   alone; `deviceId` is the carrier contract's addressing shape, validated by
 *   `subscribe()`/`respond()` and never sent on the wire.
 * @property {string} deviceId
 * @property {string} key
 *
 * @typedef {object} DeviceRegistryContract
 *   The host-side source of truth for which devices may receive questions and have
 *   their decisions accepted. Kept carrier-agnostic on purpose.
 * @property {() => PairingPayload} pair
 * @property {(identity: PairingPayload) => PairingPayload} register Adopt an out-of-band identity; the key is required.
 * @property {(deviceId: string) => boolean} isPaired
 * @property {() => string[]} pairedDevices
 * @property {(deviceId: string) => void} revoke
 * @property {() => void} revokeAll
 * @property {number} size
 *
 * @typedef {object} PairedPhoneContract
 *   The phone side of the seam: it holds its paired identity, decrypts the sealed
 *   question wire with its key, and answers by signing a decision envelope. The
 *   key stays on the phone and is never published.
 * @property {(carrier: CarrierContract, opts?: { behavior?: 'approve' | 'deny' | 'ignore' }) => (() => void)} attach
 *
 * @typedef {object} CarrierContract
 *   A carrier-agnostic, device-addressed transport. Sealed question wires are
 *   published to a list of device ids; decisions come back correlated by
 *   `requestId`. The carrier must never inspect a payload.
 *
 *   Host mode uses `publish`/`onDecision`, plus optional `start`/`stop` lifecycle
 *   hooks (the ntfy carrier subscribes each paired device's decision topic in
 *   `start()`, lazily re-ensuring devices paired later) and optional counters.
 *   Phone mode uses `subscribe`/`respond` with a `PhoneIdentity`.
 * @property {(deviceId: string, handler: (wire: import('./seal.js').SealedQuestion) => void) => (() => void)} subscribe
 * @property {(wire: import('./seal.js').SealedQuestion, recipients: Iterable<string>) => void} publish
 * @property {(requestId: string, handler: (deviceId: string, envelope: DecisionEnvelope) => void) => (() => void)} onDecision
 * @property {(deviceId: string, envelope: DecisionEnvelope) => void} respond
 * @property {(() => void) | undefined} [start] Open the host-side inbound streams; idempotent.
 * @property {(() => void) | undefined} [stop] Close every stream/subscription the carrier opened.
 * @property {number} [subscriberCount] Active topic subscriptions (observability/tests).
 * @property {number} [pendingCount] Requests still awaiting a decision (observability/tests).
 *
 * @typedef {object} DeliveryContract
 *   The carrier-agnostic seam between the host and the (paired) phone.
 * @property {() => void} arm
 * @property {() => void} disarm
 * @property {() => boolean} isArmed
 * @property {(question: Question, opts?: { timeoutMs?: number, ttlMs?: number, signal?: AbortSignal }) => Promise<DeliveryDecision>} deliver
 */
