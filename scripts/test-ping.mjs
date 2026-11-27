#!/usr/bin/env node
/**
 * Fire one wake ping -?and nothing else.
 *
 * This tests the only channel that can reach a locked phone: the ntfy mobile app
 * subscribed to `topicFor('p', key)`. It deliberately does *not* publish a sealed
 * question, so:
 *
 * - no approver card appears (the PWA's question topic is untouched),
 * - nothing waits for a decision, and
 * - the result is unambiguous: a notification means the ntfy app is subscribed and
 *   the OS delivered it; silence means it is not (or notification permission is off).
 *
 * The ping is the same publish the carrier makes on a real escalation, including the
 * `Click` header that opens the approver, so nothing here is a special test-only path.
 *
 * Usage:
 *   npm run test-ping
 *   npm run test-ping -- --observe 20
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_PING_BODY,
  DEFAULT_PING_TITLE,
  createHttpTransport,
  topicFor,
} from '../src/carrier-ntfy.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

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
const observeMs = Number(args.observe ?? 8_000);
if (!Number.isFinite(observeMs) || observeMs <= 0) throw new Error('--observe must be a positive number of milliseconds');
/**
 * A distinguishable title, so a test ping can be told apart from the pings a real
 * escalation sends -?and from every other notification already on a lock screen.
 * The default is exactly what production sends.
 */
const title = args.title ?? DEFAULT_PING_TITLE;

const pairingFile = join(ROOT, 'pairing.json');
if (!existsSync(pairingFile)) {
  process.stderr.write('\nNo pairing.json. Run `npm run pair -- --approver <your Pages URL>` first.\n\n');
  process.exit(1);
}
const pairing = JSON.parse(readFileSync(pairingFile, 'utf8'));
if (typeof pairing.key !== 'string' || pairing.key.length === 0) {
  process.stderr.write('\npairing.json has no usable key. Re-run npm run pair.\n\n');
  process.exit(1);
}

const baseUrl = String(pairing.baseUrl ?? 'https://ntfy.sh').replace(/\/+$/, '');
const topic = topicFor('p', pairing.key);
const click = typeof pairing.approverUrl === 'string' ? pairing.approverUrl : undefined;

process.stdout.write(`\nWake ping -> ${baseUrl}/${topic}\n`);
process.stdout.write(`  title  ${title}\n`);
process.stdout.write(`  body   ${DEFAULT_PING_BODY}\n`);
process.stdout.write(`  click  ${click ?? '(none -?pair with --approver to set one)'}\n\n`);

// Observe the topic ourselves, so a silent phone can be told apart from a ping that
// never reached ntfy at all. Any listener can read this topic; it is only a doorbell.
const observer = createHttpTransport({ baseUrl });
/** @type {Record<string, unknown> | null} */
let seen = null;
const gotPing = new Promise((resolvePing) => {
  const stop = observer.subscribe(topic, (event) => {
    if (!event || typeof event !== 'object') return;
    const message = /** @type {{ event?: unknown, message?: unknown }} */ (event);
    if (message.event !== 'message' || message.message !== DEFAULT_PING_BODY) return;
    if (seen === null) {
      seen = /** @type {Record<string, unknown>} */ (event);
      stop();
      resolvePing(undefined);
    }
  });
});

// Give our observer a moment to attach before publishing, or it proves nothing.
await new Promise((resolveWait) => setTimeout(resolveWait, 1_500));

const publisher = createHttpTransport({ baseUrl });
const published = await publisher.publish(topic, DEFAULT_PING_BODY, {
  title,
  click,
  priority: 'high',
  tags: ['warning'],
});
if (!published) {
  process.stderr.write('ntfy rejected the publish. Check connectivity and the base URL.\n\n');
  process.exit(1);
}

const observed = await Promise.race([
  gotPing.then(() => true),
  new Promise((resolveRace) => setTimeout(() => resolveRace(false), observeMs)),
]);

if (!observed) {
  process.stderr.write(`\nPublished, but no message came back on the topic within ${observeMs}ms.\n`);
  process.stderr.write('That is a relay problem, not a phone problem. Try again.\n\n');
  process.exit(1);
}

const seenMessage = /** @type {Record<string, unknown>} */ (seen);
process.stdout.write('Published, and observed on the topic by a second subscriber:\n');
process.stdout.write(`  time   ${new Date().toISOString()}\n`);
process.stdout.write(`  title  ${String(seenMessage.title ?? '(absent)')}\n`);
process.stdout.write(`  click  ${String(seenMessage.click ?? '(absent)')}\n\n`);
process.stdout.write('So the relay is fine. Whether your phone notified you is now purely\n');
process.stdout.write(`the ntfy app: is it installed, subscribed to the topic above, and allowed to notify?\n\n`);
process.exit(0);
