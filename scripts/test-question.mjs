#!/usr/bin/env node
/**
 * Send one harmless self-test question to the paired phone, so "does my phone
 * actually work?" can be answered without restarting DSH and without granting a real
 * escalation.
 *
 * It reads the identity `npm run pair` minted (`pairing.json`), stands up the same
 * answerer + sealed delivery the plugin uses, publishes a question whose tool name is
 * `remote_approval_self_test`, and reports what comes back. Approving it authorizes
 * nothing: the question never reaches DSH's approval machinery, and the grant is
 * discarded when this process exits.
 *
 * Usage:
 *   npm run test-question
 *   npm run test-question -- --timeout 60
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createPhoneAnswerer } from '../src/answerer.js';
import { createHttpTransport, createNtfyCarrier } from '../src/carrier-ntfy.js';
import { InMemoryDelivery } from '../src/delivery.js';
import { AcceptedDecisions } from '../src/ledger.js';
import { DeviceRegistry } from '../src/pairing.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SELF_TEST_TOOL = 'remote_approval_self_test';
const SELF_TEST_REASON = 'escalate sandbox to danger-full-access: self-test, nothing is executed — approve or deny freely';

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {Record<string, string>} */
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) throw new Error(`unexpected argument "${token}"`);
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`--${token.slice(2)} needs a value`);
    args[token.slice(2)] = value;
    i += 1;
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const timeoutMs = Number(args.timeout ?? 120_000);
if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('--timeout must be a positive number of milliseconds');

const pairingFile = join(ROOT, 'pairing.json');
if (!existsSync(pairingFile)) {
  process.stderr.write('\nNo pairing.json. Run `npm run pair -- --approver <your Pages URL>` first.\n\n');
  process.exit(1);
}

const pairing = JSON.parse(readFileSync(pairingFile, 'utf8'));
for (const field of ['deviceId', 'key', 'baseUrl']) {
  if (typeof pairing[field] !== 'string' || pairing[field].length === 0) {
    process.stderr.write(`\npairing.json has no usable "${field}". Re-run npm run pair.\n\n`);
    process.exit(1);
  }
}

/** @param {number} ms */
const settle = (ms) => new Promise((resolveSettle) => setTimeout(resolveSettle, ms));

const baseUrl = String(pairing.baseUrl).replace(/\/+$/, '');
const registry = new DeviceRegistry();
registry.register({ deviceId: pairing.deviceId, key: pairing.key });

const carrier = createNtfyCarrier({
  transport: createHttpTransport({ baseUrl }),
  registry,
  // Same wake ping the plugin sends, so an ntfy-app subscriber sees the notification too.
  ping: pairing.approverUrl ? { click: pairing.approverUrl } : {},
});
const delivery = new InMemoryDelivery({
  carrier,
  registry,
  ledger: new AcceptedDecisions(),
  ttlMs: timeoutMs + 5_000,
});
delivery.arm();
carrier.start();

process.stdout.write(`\nSending a self-test question to ${pairing.deviceId} over ${baseUrl}\n`);
process.stdout.write(`You have ${Math.round(timeoutMs / 1000)}s. Nothing is authorized by answering it.\n\n`);

const started = Date.now();
// Let the host's decision stream attach before the phone can possibly answer.
await settle(1_500);

const answerer = createPhoneAnswerer({ delivery, timeoutMs });
const requestId = `self-test-${randomUUID()}`;
const outcome = await answerer({ callId: requestId, toolName: SELF_TEST_TOOL, reason: SELF_TEST_REASON }, async () => 'rejected');

const elapsed = Date.now() - started;
const verdict = outcome === 'allowed-once'
  ? 'APPROVED — the phone answered with a valid, single-use grant'
  : outcome === 'cancelled'
    ? 'CANCELLED before it reached the phone'
    : 'REJECTED — denied, unanswered, or unverifiable (fail closed)';

process.stdout.write(`\n${verdict}\n`);
process.stdout.write(`  outcome   ${outcome}\n`);
process.stdout.write(`  requestId ${requestId}\n`);
process.stdout.write(`  elapsed   ${elapsed}ms\n\n`);

if (outcome !== 'allowed-once') {
  process.stdout.write('If the phone never showed a card: is the approver page open and showing a green "Listening as" dot?\n');
  process.stdout.write('If it showed the card but nothing arrived: the host may have missed the reply — rerun.\n\n');
}

carrier.stop();

// The answerer settles as soon as the decision verifies; give the carrier a beat to
// flush and then exit without waiting on any lingering stream.
process.exit(outcome === 'allowed-once' ? 0 : 2);
