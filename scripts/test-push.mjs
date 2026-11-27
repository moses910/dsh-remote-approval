#!/usr/bin/env node
/**
 * Send one Web Push straight to the phone's stored subscription.
 *
 * This skips DSH entirely: it reads the newest push subscription the approver
 * published to its topic, encrypts a payload with the host's VAPID key, and posts it to
 * the push service. That isolates "does the device receive a push at all?" from "did DSH
 * route an escalation?", which are otherwise tangled together — and it needs no approval
 * prompt, so it is safe to run any time.
 *
 * The push service's answer is the verdict:
 *   201  accepted; the phone should notify within a second or two
 *   403  authorization rejected — usually a VAPID subject or key mismatch
 *   404/410  the subscription is dead (cleared data, reinstalled browser); re-pair
 *
 * Usage:
 *   npm run test-push
 *   npm run test-push -- --body "custom text"
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { topicFor } from '../src/carrier-ntfy.js';
import { sendPush } from '../src/webpush.js';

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
const pairingFile = join(ROOT, 'pairing.json');
if (!existsSync(pairingFile)) {
  process.stderr.write('\nNo pairing.json. Run `npm run pair -- --approver <your Pages URL>` first.\n\n');
  process.exit(1);
}

const pairing = JSON.parse(readFileSync(pairingFile, 'utf8'));
if (typeof pairing.vapid?.privateKey !== 'string') {
  process.stderr.write('\npairing.json has no VAPID keys. Re-run npm run pair to mint them.\n\n');
  process.exit(1);
}

const baseUrl = String(pairing.baseUrl ?? 'https://ntfy.sh').replace(/\/+$/, '');
const topic = topicFor('s', pairing.key);

process.stdout.write(`\nReading the newest push subscription from ${baseUrl}/${topic}\n`);

const response = await fetch(`${baseUrl}/${topic}/json?poll=1&since=12h`);
if (!response.ok) {
  process.stderr.write(`Could not read the subscription topic (${response.status}).\n\n`);
  process.exit(1);
}

const events = (await response.text())
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  })
  .filter((event) => event && event.event === 'message');

/** @type {{ endpoint: string, keys: { p256dh: string, auth: string } } | null} */
let subscription = null;
let publishedAt = 0;
for (const event of events) {
  try {
    const parsed = JSON.parse(event.message);
    const candidate = parsed?.subscription;
    if (typeof candidate?.endpoint === 'string' && candidate.keys?.p256dh && candidate.keys?.auth) {
      subscription = candidate;
      publishedAt = event.time;
    }
  } catch {
    // Not a subscription message; ignore anything else on the topic.
  }
}

if (!subscription) {
  process.stderr.write('\nNo push subscription on the topic. Open the approver and tap "Turn on notifications".\n\n');
  process.exit(1);
}

const age = Math.round((Date.now() / 1000 - publishedAt) / 60);
process.stdout.write(`  endpoint host  ${new URL(subscription.endpoint).origin}\n`);
process.stdout.write(`  published      ${new Date(publishedAt * 1000).toISOString()} (${age} min ago)\n`);

const body = args.body ?? 'fs.write - one-notification test, nothing is executed';
const started = Date.now();
const result = await sendPush({
  subscription,
  payload: JSON.stringify({
    title: 'DSH approval requested',
    body,
    requestId: `push-test-${started}`,
    url: pairing.approverUrl,
  }),
  vapid: pairing.vapid,
  subject: 'mailto:owner@localhost',
});

process.stdout.write(`\nPush service answered: ${result.status ?? 'no response'}\n`);
if (result.ok) {
  process.stdout.write(`  Accepted. The phone should notify within a second or two.\n`);
  process.stdout.write(`  Body shown: "${body}"\n\n`);
  process.exit(0);
}
if (result.gone) {
  process.stderr.write('  Subscription is dead (404/410). Open the approver and re-enable notifications.\n\n');
  process.exit(2);
}
process.stderr.write(`  Rejected${result.error ? `: ${result.error}` : ''}.\n\n`);
process.exit(1);
