#!/usr/bin/env node
/**
 * Mint a pairing identity out of band, the only way to get one into a real DSH
 * deployment: the loader discards `apply()`'s return value, so the runtime
 * `pair()` control surface is unreachable from the profile. This writes the
 * identity to `pairing.json` (gitignored) and prints the three things a person
 * actually needs — a link to open on the phone, the payload to paste by hand,
 * and the config to paste into the profile.
 *
 * Usage:
 *   node scripts/pair.mjs
 *   node scripts/pair.mjs --approver https://you.github.io/dsh-remote-approval/phone/
 *   node scripts/pair.mjs --ntfy https://ntfy.example --device phone-living-room
 *
 * Nothing here talks to the network: pairing is deliberately out of band.
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { topicFor } from '../src/carrier-ntfy.js';
import { generateVapidKeys } from '../src/webpush.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** @returns {Record<string, string>} */
function parseArgs(argv) {
  /** @type {Record<string, string>} */
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) throw new Error(`unexpected argument "${token}"`);
    const name = token.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`--${name} needs a value`);
    args[name] = value;
    i += 1;
  }
  return args;
}

/**
 * @param {string} raw
 * @param {string} flag
 * @returns {string}
 */
function requireHttpUrl(raw, flag) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`--${flag} must be an absolute URL, got "${raw}"`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error(`--${flag} must be http(s), got "${url.protocol}"`);
  }
  return url.href;
}

/**
 * @param {string} value
 * @returns {string} base64url of the UTF-8 bytes
 */
function base64url(value) {
  return Buffer.from(value, 'utf8').toString('base64url');
}

const args = parseArgs(process.argv.slice(2));
const ntfyBaseUrl = requireHttpUrl(args.ntfy ?? 'https://ntfy.sh', 'ntfy').replace(/\/+$/, '');
const approverUrl = args.approver ? requireHttpUrl(args.approver, 'approver').replace(/#.*$/, '') : null;

const outFile = join(ROOT, 'pairing.json');

/** The pairing already on disk, if it is usable. @returns {{ deviceId: string, key: string, vapid?: { publicKey: string, privateKey: string } } | null} */
function existingPairing() {
  try {
    const previous = JSON.parse(readFileSync(outFile, 'utf8'));
    if (typeof previous?.deviceId === 'string' && typeof previous?.key === 'string') return previous;
  } catch {
    // No previous pairing, or an unreadable one: mint a fresh identity below.
  }
  return null;
}

/**
 * Reuse the identity already on disk unless the caller asks for a new one.
 *
 * Re-running this script to pick up a new option must not silently unpair the phone:
 * rotating the key invalidates every question and decision that device can verify, and
 * the only symptom is an approver that sits there doing nothing. `--new` (or naming a
 * different `--device`) is the explicit way to rotate.
 */
const previous = existingPairing();
const mintNewIdentity = args.new === 'true' || (args.device !== undefined && args.device !== previous?.deviceId);
const deviceId = mintNewIdentity ? args.device ?? `phone-${randomUUID().slice(0, 8)}` : previous.deviceId;
const key = mintNewIdentity || !previous ? randomBytes(32).toString('base64url') : previous.key;

/**
 * Reuse the VAPID key pair already on disk when there is one.
 *
 * Rotating it would silently invalidate every push subscription already stored on a
 * phone, and the phone would only recover the next time the page was opened — which is
 * exactly when it does not need recovering.
 */
function existingVapidKeys() {
  const vapid = previous?.vapid;
  if (typeof vapid?.publicKey === 'string' && typeof vapid?.privateKey === 'string') return vapid;
  return null;
}

const vapid = existingVapidKeys() ?? generateVapidKeys();

const pairing = {
  deviceId,
  key,
  baseUrl: ntfyBaseUrl,
  vapid,
  ...(approverUrl ? { approverUrl } : {}),
};

/** What the phone needs: the payload, or this link. Nothing else. */
const payload = {
  deviceId,
  key,
  baseUrl: ntfyBaseUrl,
  vapidPublicKey: vapid.publicKey,
};
const pairingLink = approverUrl ? `${approverUrl}#pair=${base64url(JSON.stringify(payload))}` : null;

const topics = {
  question: topicFor('q', key),
  decision: topicFor('d', key),
  ping: topicFor('p', key),
  subscription: topicFor('s', key),
};

writeFileSync(outFile, `${JSON.stringify(pairing, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });

const config = [
  '- insert:',
  '    - id: dsh-remote-approval',
  '      name: dsh-remote-approval',
  '      inject:',
  '        - approval',
  '      config:',
  '        enabled: true',
  '        # Armed means every sandbox escalation waits on this phone and fails',
  '        # closed if the phone is asleep. Set false to keep the local prompts.',
  '        armed: true',
  '        timeoutMs: 120000',
  '        ntfy:',
  `          baseUrl: ${ntfyBaseUrl}`,
  ...(approverUrl ? [`        approvalUrl: ${approverUrl}`] : []),
  '        # Web Push: the approver notifies a locked phone by itself, with no',
  '        # second app installed. Set ping: false once a push has arrived.',
  '        push:',
  `          publicKey: ${vapid.publicKey}`,
  `          privateKey: ${vapid.privateKey}`,
  '          subject: mailto:owner@localhost',
  '        pairing:',
  `          deviceId: ${deviceId}`,
  `          key: ${key}`,
].join('\n');

const line = '─'.repeat(72);
const say = (text = '') => process.stdout.write(`${text}\n`);

say(line);
say('Paired identity minted (out of band; never sent over ntfy)');
say(line);
say(`  device    ${deviceId}`);
say(`  ntfy      ${ntfyBaseUrl}`);
say(`  saved     ${outFile}`);
say('');
if (pairingLink) {
  say('1. Open this on the phone (it pairs and strips the key from the address bar):');
  say('');
  say(`   ${pairingLink}`);
  say('');
} else {
  say('1. No --approver URL given, so there is no pairing link. Either rerun with');
  say('   --approver <your Pages URL> or paste the payload below on the phone under');
  say('   "Or paste the host pairing payload".');
  say('');
}
say('2. Subscribe the ntfy app (Android/iOS) to the wake topic — this is how the');
say(`   phone hears about an escalation while the approver is closed:`);
say('');
say(`   ${ntfyBaseUrl}/${topics.ping}`);
say('');
say('3. Paste this into the DSH profile patch (~/.dsh/profiles/<profile>/cordis.patch.yml)');
say('   and restart DSH:');
say('');
say(config);
say('');
say(line);
say('Payload, if you are pairing by hand');
say(line);
say(JSON.stringify(payload, null, 2));
say('');
say(line);
say('Topics (for debugging only — they are derived from the key)');
say(line);
say(`  question  ${topics.question}`);
say(`  decision  ${topics.decision}`);
say(`  ping      ${topics.ping}`);
say(`  subscribe ${topics.subscription}`);
say('');
