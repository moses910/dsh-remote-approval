import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { sealQuestion, deriveQuestionKey as deriveHostQuestionKey } from '../src/seal.js';
import {
  signEnvelope as signHostEnvelope,
  verifyEnvelope,
} from '../src/decision.js';
import { topicFor as hostTopicFor } from '../src/carrier-ntfy.js';
import { DEFAULT_TIMEOUT_MS } from '../src/constants.js';
import {
  topicFor,
  deriveQuestionKey,
  openQuestion,
  signEnvelope,
} from '../phone/crypto.js';
import { decisionPublishUrl, questionStreamUrl } from '../phone/urls.js';

// T6 runs the phone's browser-grade crypto inside Node: the WebCrypto calls are
// the same ones the PWA makes in the phone's browser. No network, no DOM.

const SHARED_KEY = 'shared-pairing-key-1';
const QUESTION = Object.freeze({
  requestId: 'req-phone-1',
  toolName: 'fs.write',
  reason: 'escalate sandbox to danger-full-access: write the release artifact',
});

/**
 * T5's topic formula, recomputed here with `node:crypto` as the independent
 * reference the phone implementation must match.
 * @param {'q' | 'd' | 'p' | 's'} kind
 * @param {string} key
 */
function referenceTopic(kind, key) {
  const digest = createHash('sha256').update(`remote-approval-topic|${kind}|${key}`).digest('base64url');
  return `dsh-ra-${kind}-${digest.slice(0, 22)}`;
}

// ---------------------------------------------------------------------------
// Topic derivation (shared with T5 so both ends meet on the same ntfy topic)
// ---------------------------------------------------------------------------
test('phone topicFor matches the T5 formula byte-for-byte', async () => {
  for (const kind of /** @type {const} */ (['q', 'd', 'p', 's'])) {
    assert.equal(await topicFor(kind, SHARED_KEY), referenceTopic(kind, SHARED_KEY));
  }

  const q = await topicFor('q', SHARED_KEY);
  const d = await topicFor('d', SHARED_KEY);
  const p = await topicFor('p', SHARED_KEY);
  const s = await topicFor('s', SHARED_KEY);
  const otherKey = await topicFor('q', 'shared-pairing-key-2');

  assert.notEqual(q, d, 'questions and decisions must use different topics');
  assert.notEqual(q, p, 'the wake ping must not share the question topic');
  assert.notEqual(d, p, 'the wake ping must not share the decision topic');
  assert.notEqual(s, q);
  assert.notEqual(s, d);
  assert.notEqual(s, p);
  assert.notEqual(q, otherKey, 'different pairing keys must derive different topics');
  assert.match(q, /^[A-Za-z0-9_-]+$/, 'the topic must be ntfy-safe');
  assert.ok(!q.includes(SHARED_KEY), 'the topic must not contain the pairing key');
});

test('phone topicFor equals src/carrier-ntfy.js topicFor', async () => {
  for (const kind of /** @type {const} */ (['q', 'd', 'p', 's'])) {
    assert.equal(await topicFor(kind, SHARED_KEY), hostTopicFor(kind, SHARED_KEY));
    assert.equal(await topicFor(kind, 'shared-pairing-key-2'), hostTopicFor(kind, 'shared-pairing-key-2'));
  }
});

test('the phone URL helpers are built from the derived topics, not hand-written', async () => {
  const q = await topicFor('q', SHARED_KEY);
  const d = await topicFor('d', SHARED_KEY);

  assert.equal(questionStreamUrl('https://ntfy.sh', q), `https://ntfy.sh/${q}/sse`);
  assert.equal(decisionPublishUrl('https://ntfy.sh', d), `https://ntfy.sh/${d}`);
  assert.equal(questionStreamUrl('https://ntfy.sh///', q), `https://ntfy.sh/${q}/sse`, 'trailing slashes must not double up');
  assert.equal(decisionPublishUrl('https://ntfy.example.test', d), `https://ntfy.example.test/${d}`);
  assert.ok(decisionPublishUrl('https://ntfy.sh', d).endsWith(`/${hostTopicFor('d', SHARED_KEY)}`));
});

// Drift guard for the QUESTION_FRESH_MS fallback: every question now carries the
// host's own `expiresAt` inside the ciphertext, so this constant is only the
// fallback for a host that predates that field. It must still track the host's
// default delivery timeout so a stale build cannot silently disagree.
test('the phone expiry fallback matches the host delivery timeout (drift guard)', async () => {
  const app = await readFile(new URL('../phone/app.js', import.meta.url), 'utf8');
  const match = app.match(/const QUESTION_FRESH_MS = ([\d_]+);/);
  assert.ok(match, 'phone/app.js must define QUESTION_FRESH_MS so the UI expiry window is inspectable');
  assert.equal(
    Number(match[1].replaceAll('_', '')),
    DEFAULT_TIMEOUT_MS,
    'QUESTION_FRESH_MS must track src/constants.js DEFAULT_TIMEOUT_MS',
  );
});

// ---------------------------------------------------------------------------
// Question opening: a wire sealed by the Node host must open on the phone
// ---------------------------------------------------------------------------
test('a wire sealed by src/seal.js opens with phone/crypto.js and yields the exact question', async () => {
  const wire = sealQuestion(SHARED_KEY, QUESTION);

  const opened = await openQuestion(SHARED_KEY, wire);
  assert.deepEqual(opened, {
    requestId: QUESTION.requestId,
    toolName: QUESTION.toolName,
    reason: QUESTION.reason,
  });

  // The phone's derived key must be the same AES-256-GCM key the host sealed
  // with: the successful decryption above is the real proof. Check the shape
  // too (the key is non-extractable, so it cannot be exported for comparison).
  assert.equal(deriveHostQuestionKey(SHARED_KEY).length, 32, 'the host derives a 32-byte HKDF output');
  const phoneKey = await deriveQuestionKey(SHARED_KEY);
  assert.equal(phoneKey.algorithm.name, 'AES-GCM');
  assert.equal(phoneKey.algorithm.length, 256);
  assert.equal(phoneKey.extractable, false);
});

test('the host deadline crosses implementations and stays out of the wire', async () => {
  const expiresAt = Date.now() + 120_000;
  const wire = sealQuestion(SHARED_KEY, { ...QUESTION, expiresAt });

  const opened = await openQuestion(SHARED_KEY, wire);
  assert.deepEqual(opened, {
    requestId: QUESTION.requestId,
    toolName: QUESTION.toolName,
    reason: QUESTION.reason,
    expiresAt,
  });
  assert.ok(
    !JSON.stringify(wire).includes(String(expiresAt)),
    'the deadline is operation detail and must ride inside the ciphertext',
  );

  // A host that predates the field still opens on the phone (no expiresAt key at all).
  const legacy = await openQuestion(SHARED_KEY, sealQuestion(SHARED_KEY, QUESTION));
  assert.equal('expiresAt' in legacy, false, 'an absent deadline must stay absent, not become NaN/null');
});

test('openQuestion with the wrong pairing key throws (fail closed)', async () => {
  const wire = sealQuestion(SHARED_KEY, QUESTION);

  await assert.rejects(() => openQuestion('shared-pairing-key-2', wire));
  // The same wire still opens with the correct key: the failure was the key.
  assert.equal((await openQuestion(SHARED_KEY, wire)).requestId, QUESTION.requestId);
});

test('openQuestion rejects tampered ciphertext, tag, iv, or AAD-bound metadata', async () => {
  const wire = sealQuestion(SHARED_KEY, QUESTION);
  const flipFirstByte = (value) => {
    const bytes = Uint8Array.from(atob(value), (ch) => ch.charCodeAt(0));
    bytes[0] ^= 0xff;
    return btoa(String.fromCharCode(...bytes));
  };

  await assert.rejects(() => openQuestion(SHARED_KEY, { ...wire, data: flipFirstByte(wire.data) }));
  await assert.rejects(() => openQuestion(SHARED_KEY, { ...wire, tag: flipFirstByte(wire.tag) }));
  await assert.rejects(() => openQuestion(SHARED_KEY, { ...wire, iv: flipFirstByte(wire.iv) }));
  await assert.rejects(
    () => openQuestion(SHARED_KEY, { ...wire, sentAt: wire.sentAt + 1 }),
    'rewriting the AAD-bound sentAt must fail GCM authentication',
  );
});

test('openQuestion rejects malformed wires before decrypting', async () => {
  const wire = sealQuestion(SHARED_KEY, QUESTION);

  await assert.rejects(() => openQuestion(SHARED_KEY, null));
  await assert.rejects(() => openQuestion(SHARED_KEY, { ...wire, v: 2 }));
  await assert.rejects(() => openQuestion(SHARED_KEY, { ...wire, kind: 'decision' }));
  await assert.rejects(() => openQuestion(SHARED_KEY, { ...wire, iv: 'not base64!!' }));
  await assert.rejects(() => openQuestion(SHARED_KEY, { ...wire, tag: 'not base64!!' }));
  await assert.rejects(() => openQuestion(SHARED_KEY, { ...wire, data: 42 }));
  await assert.rejects(() => openQuestion(SHARED_KEY, { ...wire, data: '' }));
  await assert.rejects(() => openQuestion(SHARED_KEY, { ...wire, sentAt: 'later' }));
});

// ---------------------------------------------------------------------------
// Decision signing: the phone's envelope must verify on the Node host
// ---------------------------------------------------------------------------
test('an envelope signed by phone/crypto.js verifies with src/decision.js', async () => {
  const fields = { requestId: 'req-phone-1', decision: /** @type {const} */ ('approve'), nonce: 'nonce-1', issuedAt: 1_000 };

  const phoneEnvelope = await signEnvelope(SHARED_KEY, fields);
  // Explicit field assertions: a self-comparison against `...fields` would pass
  // even if the phone dropped or reordered a field.
  assert.deepEqual(Object.keys(phoneEnvelope), ['requestId', 'decision', 'nonce', 'issuedAt', 'signature']);
  assert.equal(phoneEnvelope.requestId, fields.requestId);
  assert.equal(phoneEnvelope.decision, fields.decision);
  assert.equal(phoneEnvelope.nonce, fields.nonce);
  assert.equal(phoneEnvelope.issuedAt, fields.issuedAt);
  assert.match(phoneEnvelope.signature, /^[0-9a-f]{64}$/, 'the signature must be a 32-byte hex HMAC-SHA256');
  assert.equal(
    phoneEnvelope.signature,
    signHostEnvelope(SHARED_KEY, fields).signature,
    'the hex HMAC-SHA256 must be byte-identical to the host signature',
  );
  assert.deepEqual(verifyEnvelope(SHARED_KEY, phoneEnvelope, { now: 1_000 }), { ok: true });

  const denyEnvelope = await signEnvelope(SHARED_KEY, { ...fields, decision: 'deny' });
  assert.deepEqual(verifyEnvelope(SHARED_KEY, denyEnvelope, { now: 1_000 }), { ok: true });
});

test('a phone-signed envelope fails host verification once tampered or re-keyed', async () => {
  const fields = { requestId: 'req-phone-1', decision: /** @type {const} */ ('approve'), nonce: 'nonce-1', issuedAt: 1_000 };
  const envelope = await signEnvelope(SHARED_KEY, fields);

  assert.equal(verifyEnvelope(SHARED_KEY, { ...envelope, decision: 'deny' }, { now: 1_000 }).reason, 'signature');
  assert.equal(verifyEnvelope(SHARED_KEY, { ...envelope, issuedAt: 1_001 }, { now: 1_000 }).reason, 'signature');
  assert.equal(verifyEnvelope('shared-pairing-key-2', envelope, { now: 1_000 }).reason, 'signature');
});

test('signEnvelope uses the canonical field order and validates its input', async () => {
  const fields = { requestId: 'r1', decision: /** @type {const} */ ('approve'), nonce: 'n1', issuedAt: 1 };
  const envelope = await signEnvelope(SHARED_KEY, fields);
  // Same canonical string T3 signs: signing order is fixed, not insertion order.
  // (Deliberately pass the fields in a different insertion order.)
  const reordered = await signEnvelope(SHARED_KEY, { issuedAt: 1, nonce: 'n1', decision: 'approve', requestId: 'r1' });
  assert.equal(envelope.signature, reordered.signature, 'signing must use the canonical order, not insertion order');
  assert.equal(reordered.signature, signHostEnvelope(SHARED_KEY, fields).signature);

  await assert.rejects(() => signEnvelope('', fields));
  await assert.rejects(() => signEnvelope(SHARED_KEY, { ...fields, requestId: '' }));
  await assert.rejects(() => signEnvelope(SHARED_KEY, { ...fields, decision: 'grant' }));
  await assert.rejects(() => signEnvelope(SHARED_KEY, { ...fields, nonce: '' }));
  await assert.rejects(() => signEnvelope(SHARED_KEY, { ...fields, issuedAt: Number.NaN }));
});

// ---------------------------------------------------------------------------
// deviceName handling
// ---------------------------------------------------------------------------
test('phone parsePairingPayload extracts deviceName from identity', async () => {
  const app = await readFile(new URL('../phone/app.js', import.meta.url), 'utf8');
  // The parsePairingPayload function is not exported, so we test via source inspection
  // that it handles deviceName. A more thorough test would require a DOM environment.
  assert.match(app, /identity\.deviceName/, 'parsePairingPayload must read deviceName from identity');
  assert.match(app, /out\.deviceName = identity\.deviceName\.trim\(\)/, 'parsePairingPayload must trim and assign deviceName');
});

test('phone loadPairing/savePairing persist deviceName', async () => {
  const app = await readFile(new URL('../phone/app.js', import.meta.url), 'utf8');
  // Check that loadPairing reads deviceName from storage
  assert.match(app, /const \{ baseUrl, deviceId, key, vapidPublicKey, deviceName \} = stored;/, 'loadPairing must destructure deviceName');
  assert.match(app, /deviceName: deviceName\.trim\(\)/, 'loadPairing must include trimmed deviceName in returned object');
  // Check that savePairing writes deviceName to storage
  assert.match(app, /const \{ baseUrl, deviceId, key, vapidPublicKey, deviceName \} = value;/, 'savePairing must destructure deviceName');
  assert.match(app, /JSON\.stringify\(\{ baseUrl, deviceId, key, vapidPublicKey, deviceName \}\)/, 'savePairing must persist deviceName');
});

test('phone readForm accepts deviceName from payload', async () => {
  const app = await readFile(new URL('../phone/app.js', import.meta.url), 'utf8');
  assert.match(app, /fromPayload\.deviceName \? \{ deviceName: fromPayload\.deviceName \} : \{\}/, 'readForm must spread deviceName from payload');
});

test('phone connect() status shows deviceName when present', async () => {
  const app = await readFile(new URL('../phone/app.js', import.meta.url), 'utf8');
  assert.match(app, /const displayName = p\.deviceName \? `\$\{p\.deviceName\} \(\$\{p\.deviceId\}\)` : p\.deviceId;/, 'connect must format status with deviceName');
  assert.match(app, /setStatus\(`Listening as \$\{displayName\}`\)/, 'connect must set status with displayName');
});

test('phone renderQuestion shows deviceName in meta line', async () => {
  const app = await readFile(new URL('../phone/app.js', import.meta.url), 'utf8');
  assert.match(app, /const p = pairing;/, 'renderQuestion must access current pairing');
  assert.match(app, /const deviceDisplay = p\?\./, 'renderQuestion must build deviceDisplay from pairing');
  assert.match(app, /kindLabel\.textContent = `Sandbox escalation · \$\{deviceDisplay\}`;/, 'renderQuestion must include deviceDisplay in meta label');
});

test('phone adoptPairing shows deviceName field in form when present', async () => {
  const app = await readFile(new URL('../phone/app.js', import.meta.url), 'utf8');
  assert.match(app, /if \(value\.deviceName\) \{/, 'adoptPairing must check for deviceName');
  assert.match(app, /el\.deviceName\.value = value\.deviceName;/, 'adoptPairing must populate deviceName field');
  assert.match(app, /el\.deviceNameLabel\.hidden = false;/, 'adoptPairing must show deviceName label');
  assert.match(app, /el\.deviceNameLabel\.hidden = true;/, 'adoptPairing must hide deviceName label when absent');
});

test('phone forget handler hides deviceName field', async () => {
  const app = await readFile(new URL('../phone/app.js', import.meta.url), 'utf8');
  const forgetHandler = app.slice(app.indexOf('el.forget.addEventListener'));
  assert.match(forgetHandler.slice(0, 500), /el\.deviceNameLabel\.hidden = true;/, 'forget must hide deviceName label');
});

// ---------------------------------------------------------------------------
// Browser-only constraints
// ---------------------------------------------------------------------------
test('phone/ uses browser globals only (no Node-only imports, no DOM in crypto.js or urls.js)', async () => {
  for (const file of ['../phone/crypto.js', '../phone/app.js', '../phone/urls.js']) {
    const source = await readFile(new URL(file, import.meta.url), 'utf8');
    assert.ok(!/from\s+['"]node:/.test(source), `${file} must not import a node: builtin`);
    assert.ok(!/\brequire\s*\(/.test(source), `${file} must not use require()`);
  }

  const cryptoSource = await readFile(new URL('../phone/crypto.js', import.meta.url), 'utf8');
  assert.ok(!/\b(document|window|localStorage|EventSource)\b/.test(cryptoSource), 'crypto.js must be DOM-free');
  const urlsSource = await readFile(new URL('../phone/urls.js', import.meta.url), 'utf8');
  assert.ok(!/\b(document|window|localStorage|EventSource|fetch)\b/.test(urlsSource), 'urls.js must be DOM-free');
});

test('the pairing link carries fields it does not know about (the dropped-push-key bug)', async () => {
  // Regression: pairingFromLocation rebuilt the pairing field by field, so the VAPID
  // key in the link was silently dropped and notifications could never be enabled from
  // a link — only by pasting the same JSON. Spreading the parsed payload is what keeps
  // it, and any future field, intact.
  const app = await readFile(new URL('../phone/app.js', import.meta.url), 'utf8');
  const linkFn = app.slice(app.indexOf('function pairingFromLocation'));
  assert.match(linkFn.slice(0, 1200), /\.\.\.linked,/, 'pairingFromLocation must spread the parsed payload');
});

test('the phone shell is self-contained and wired to the crypto module', async () => {
  const phoneFile = (name) => new URL(`../phone/${name}`, import.meta.url);
  const html = await readFile(phoneFile('index.html'), 'utf8');
  const app = await readFile(phoneFile('app.js'), 'utf8');
  const crypto = await readFile(phoneFile('crypto.js'), 'utf8');
  const sw = await readFile(phoneFile('sw.js'), 'utf8');
  const manifest = JSON.parse(await readFile(phoneFile('manifest.webmanifest'), 'utf8'));
  const icon = await readFile(phoneFile('icon.svg'), 'utf8');

  // No third-party code: the PWA is installable/offline and touches no CDN.
  // The `?v=` query is what lets a stale service worker miss its own cache.
  assert.match(html, /<script type="module" src="\.\/app\.js(\?v=\d+)?"><\/script>/);
  assert.match(html, /rel="manifest" href="\.\/manifest\.webmanifest"/);
  assert.ok(!/<script[^>]+src="https?:/i.test(html), 'the shell must not load a remote script');
  assert.ok(!/<link[^>]+href="https?:/i.test(html), 'the shell must not load a remote stylesheet/font');
  assert.match(app, /from '\.\/crypto\.js(\?v=\d+)?'/, 'app.js must import the phone crypto module');
  assert.match(app, /from '\.\/urls\.js(\?v=\d+)?'/, 'app.js must import the DOM-free URL helpers');
  assert.match(app, /new EventSource\(questionStreamUrl\(/, 'the EventSource URL must come from questionStreamUrl()');
  assert.match(app, /fetch\(decisionPublishUrl\(/, 'the decision POST URL must come from decisionPublishUrl()');
  assert.match(sw, /\.\/app\.js/);
  assert.match(sw, /\.\/urls\.js/, 'the offline shell must cache the URL helper module');
  assert.match(sw, /origin !== self\.location\.origin/, 'the service worker must leave carrier traffic alone');

  // Every DOM id the app looks up must exist in the shell (no runtime typo).
  for (const match of app.matchAll(/getElementById\('([^']+)'\)/g)) {
    assert.ok(html.includes(`id="${match[1]}"`), `index.html must define #${match[1]}`);
  }
  assert.ok(crypto.length > 0, 'crypto.js must exist and be non-empty');
  assert.ok(icon.includes('<svg'), 'the PWA icon must be a self-contained SVG');
  assert.equal(manifest.start_url, './index.html');
  assert.equal(manifest.display, 'standalone');
  for (const iconEntry of manifest.icons) {
    assert.equal(iconEntry.src, './icon.svg', 'the manifest must reference the bundled icon');
  }
});