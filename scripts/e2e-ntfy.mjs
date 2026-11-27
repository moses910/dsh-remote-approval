#!/usr/bin/env node
/**
 * Headless end-to-end dry run over the **real** ntfy relay.
 *
 * The offline suite proves the pieces; this proves the wire. It pairs a fake
 * device, stands the real host answerer up behind the real ntfy carrier, and
 * answers from `phone/crypto.js` — the same module the browser runs — so a pass
 * means: sealed question → hashed topic → ntfy → phone decryption → signed
 * decision → hashed topic → ntfy → host verification → grant, with no device and
 * no human in the loop.
 *
 * What it cannot prove: the phone's rendering, a human tap, or OS notification
 * delivery. Those are the browser and physical-phone layers.
 *
 * Usage:
 *   npm run e2e
 *   NTFY_BASE_URL=https://ntfy.example npm run e2e
 */

import { randomBytes, randomUUID } from 'node:crypto';

import { createPhoneAnswerer } from '../src/answerer.js';
import {
  DEFAULT_PING_BODY,
  createHttpTransport,
  createNtfyCarrier,
  topicFor,
} from '../src/carrier-ntfy.js';
import { InMemoryDelivery } from '../src/delivery.js';
import { AcceptedDecisions } from '../src/ledger.js';
import { DeviceRegistry } from '../src/pairing.js';
import { openQuestion, signEnvelope } from '../phone/crypto.js';

const BASE_URL = (process.env.NTFY_BASE_URL ?? 'https://ntfy.sh').replace(/\/+$/, '');
const ESCALATION = 'escalate sandbox to danger-full-access: end-to-end dry run';
const APPROVER_URL = 'https://example.invalid/approver/';
/** How long to let both sides' NDJSON streams attach before publishing. */
const SETTLE_MS = 1_500;
/** Long enough that a slow relay is not mistaken for a broken protocol. */
const DECISION_TIMEOUT_MS = 20_000;
/** Short delivery timeout for the "nobody answers" case. */
const SILENT_TIMEOUT_MS = 2_500;

const started = Date.now();
/** @param {string} text */
const log = (text) => process.stdout.write(`  ${String(Date.now() - started).padStart(5)}ms  ${text}\n`);

/** @param {number} ms */
const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} label
 * @returns {Promise<T>}
 */
function withTimeout(promise, ms, label) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms);
  });
  return /** @type {Promise<T>} */ (Promise.race([promise, timeout])).finally(() => clearTimeout(timer));
}

/**
 * @param {unknown} condition
 * @param {string} message
 * @returns {asserts condition}
 */
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/** @param {string} title */
function step(title) {
  process.stdout.write(`\n${title}\n`);
}

async function main() {
  process.stdout.write(`\nDSH remote approval — end-to-end dry run over ${BASE_URL}\n`);

  // ---- 1. an out-of-band pairing, exactly like scripts/pair.mjs mints one ----
  const key = randomBytes(32).toString('base64url');
  const deviceId = `e2e-${randomBytes(4).toString('hex')}`;
  const registry = new DeviceRegistry();
  registry.register({ deviceId, key });

  step('1. host side: registry, ntfy carrier, answerer');
  const hostTransport = createHttpTransport({ baseUrl: BASE_URL });
  const hostCarrier = createNtfyCarrier({
    transport: hostTransport,
    registry,
    ping: { click: APPROVER_URL },
  });
  const ledger = new AcceptedDecisions();
  const delivery = new InMemoryDelivery({ carrier: hostCarrier, registry, ledger, ttlMs: 70_000 });
  delivery.arm();
  const answerer = createPhoneAnswerer({ delivery, timeoutMs: DECISION_TIMEOUT_MS });
  const stopHost = hostCarrier.start();
  log(`host listening on d/${topicFor('d', key)}`);

  // ---- 2. the phone: the browser module, unmodified ----
  step('2. phone side: phone/crypto.js over its own ntfy connection');
  const phoneTransport = createHttpTransport({ baseUrl: BASE_URL });
  const phoneCarrier = createNtfyCarrier({ transport: phoneTransport, identity: { deviceId, key } });

  /** Questions the phone has seen, in arrival order. @type {string[]} */
  const asked = [];
  /** What the "human" does with the next question. @type {Array<'approve' | 'deny' | 'ignore'>} */
  const behaviorQueue = ['approve', 'deny', 'ignore'];
  /** @type {string[]} */
  const phoneErrors = [];

  const stopPhone = phoneCarrier.subscribe(deviceId, (wire) => {
    void (async () => {
      const question = await openQuestion(key, wire);
      asked.push(question.requestId);
      const behavior = behaviorQueue.shift() ?? 'ignore';
      log(`phone opened ${question.requestId} (${question.toolName}) -> ${behavior}`);
      if (behavior === 'ignore') return;
      const envelope = await signEnvelope(key, { requestId: question.requestId, decision: behavior });
      phoneCarrier.respond(deviceId, envelope);
    })().catch((error) => {
      phoneErrors.push(error?.message ?? String(error));
    });
  });

  // The wake ping, as the ntfy mobile app would receive it.
  /** @type {Array<Record<string, unknown>>} */
  const pings = [];
  const stopPing = phoneTransport.subscribe(topicFor('p', key), (event) => {
    if (event && typeof event === 'object' && /** @type {{ event?: unknown }} */ (event).event === 'message') {
      pings.push(/** @type {Record<string, unknown>} */ (event));
    }
  });

  await settle(SETTLE_MS);
  log('both streams attached');

  // ---- 3. approve ----
  step('3. an armed escalation the owner approves');
  const approveId = `e2e-${randomUUID()}`;
  const approved = await withTimeout(
    answerer({ callId: approveId, toolName: 'fs.write', reason: ESCALATION }, async () => 'rejected'),
    DECISION_TIMEOUT_MS + 5_000,
    'approve case',
  );
  assert(approved === 'allowed-once', `expected allowed-once, got ${approved}`);
  log(`host granted ${approved}`);

  // ---- 4. the wake ping carried no operation detail ----
  step('4. the wake ping the ntfy app would show');
  assert(pings.length > 0, 'no wake ping arrived; the phone would never be told');
  const ping = pings[pings.length - 1];
  assert(ping.message === DEFAULT_PING_BODY, `unexpected ping body: ${String(ping.message)}`);
  assert(ping.click === APPROVER_URL, `ping did not carry the approver click-through: ${String(ping.click)}`);
  assert(!JSON.stringify(ping).includes('fs.write'), 'the ping leaked the tool name');
  assert(!JSON.stringify(ping).includes('danger-full-access'), 'the ping leaked the justification');
  log(`ping: "${String(ping.title ?? '')}" -> ${String(ping.click)} (no operation detail)`);

  // ---- 5. deny ----
  step('5. an armed escalation the owner denies');
  const denied = await withTimeout(
    answerer({ callId: `e2e-${randomUUID()}`, toolName: 'fs.write', reason: ESCALATION }, async () => 'allowed-once'),
    DECISION_TIMEOUT_MS + 5_000,
    'deny case',
  );
  assert(denied === 'rejected', `expected rejected, got ${denied}`);
  log(`host returned ${denied}`);

  // ---- 6. silence fails closed ----
  step('6. an escalation nobody answers');
  const silentStarted = Date.now();
  const silent = await withTimeout(
    createPhoneAnswerer({ delivery, timeoutMs: SILENT_TIMEOUT_MS })(
      { callId: `e2e-${randomUUID()}`, toolName: 'fs.write', reason: ESCALATION },
      async () => 'allowed-once',
    ),
    SILENT_TIMEOUT_MS + 10_000,
    'silent case',
  );
  assert(silent === 'rejected', `expected rejected on timeout, got ${silent}`);
  log(`host returned ${silent} after ${Date.now() - silentStarted}ms (fail closed)`);

  // ---- 7. the same approval cannot be used twice ----
  step('7. replay of the approval already used');
  assert(ledger.has(approveId), 'the approved request is not in the single-use ledger');
  assert(ledger.accept(approveId) === false, 'the ledger accepted a second use of the same approval');
  log('second use refused by the ledger');

  assert(phoneErrors.length === 0, `phone side errored: ${phoneErrors.join('; ')}`);
  assert(asked.includes(approveId), 'the phone never saw the approved request');

  stopPing();
  stopPhone();
  stopHost();

  process.stdout.write(`\nAll 7 checks passed in ${Date.now() - started}ms over ${BASE_URL}.\n`);
  process.stdout.write('Not covered here: page rendering, a human tap, OS notifications.\n\n');
}

main().catch((error) => {
  process.stderr.write(`\nDRY RUN FAILED: ${error?.stack ?? error}\n\n`);
  process.exitCode = 1;
});
