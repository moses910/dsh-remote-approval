/**
 * T6 phone app: pairing form, ntfy subscription, sealed-question rendering, and
 * signed Approve/Deny decision POSTs.
 *
 * The page is plain browser ESM served over HTTPS (or localhost): `crypto.subtle`
 * needs a secure context. There is no build step, no third-party script, and no
 * network traffic other than to the ntfy server the owner pairs with.
 *
 * Every question is opened with `phone/crypto.js` (the pairing key never leaves
 * the phone except as an HMAC signature over a decision), and every decision is
 * signed and bound to the exact `requestId` before it is sent back.
 */

import { openQuestion, signEnvelope, topicFor } from './crypto.js?v=7';
import { decisionPublishUrl, questionHistoryUrl, questionStreamUrl, subscriptionPublishUrl } from './urls.js?v=7';

/**
 * The build this page is running, shown in the footer.
 *
 * The service worker is cache-first, so an installed copy can keep serving an old
 * shell long after a new one is deployed, with no visible difference. A stamp turns
 * "is my phone running the new code?" into a screenshot instead of a guess.
 */
const BUILD = 'v7';

/** Where the out-of-band pairing payload is kept on this phone. */
const STORAGE_KEY = 'dsh-ra-pairing-v1';

/**
 * Fallback freshness window for a question that carries no host deadline
 * (`question.expiresAt`). The host now seals its own deadline into every
 * question, so this only applies to a host built before that field existed; it
 * still matches `src/constants.js` DEFAULT_TIMEOUT_MS.
 */
const QUESTION_FRESH_MS = 60_000;

const el = {
  form: document.getElementById('pairing-form'),
  baseUrl: document.getElementById('base-url'),
  deviceId: document.getElementById('device-id'),
  key: document.getElementById('pairing-key'),
  payload: document.getElementById('pairing-payload'),
  deviceName: document.getElementById('device-name'),
  deviceNameLabel: document.getElementById('device-name-label'),
  forget: document.getElementById('forget'),
  status: document.getElementById('status'),
  liveDot: document.getElementById('live-dot'),
  inbox: document.getElementById('questions'),
  empty: document.getElementById('empty'),
  notifySection: document.getElementById('notify-section'),
  notifyHint: document.getElementById('notify-hint'),
  notifyOutcome: document.getElementById('notify-outcome'),
  enableNotifications: document.getElementById('enable-notifications'),
};

/**
 * @typedef {{ baseUrl: string, deviceId: string, key: string, vapidPublicKey?: string, deviceName?: string }} Pairing
 */

/** @type {Pairing | null} */
let pairing = null;
/** @type {EventSource | null} */
let stream = null;
/**
 * Monotonic connect generation. Every `connect()` captures it before its
 * `await`; a newer connect (or a forget) bumps the pairing/generation and makes
 * the older one bail instead of opening a second, orphaned EventSource.
 */
let connectGeneration = 0;
/** requestIds rendered in this session, so a redelivered push is not shown twice. */
const seen = new Set();

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/**
 * Normalise the ntfy base URL: absolute http(s), no trailing slash.
 * @param {string} raw
 * @returns {string}
 */
function normalizeBaseUrl(raw) {
  const value = String(raw || '').trim() || 'https://ntfy.sh';
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('The ntfy server URL is not a valid URL.');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('The ntfy server URL must start with https:// (or http:// for a self-hosted dev server).');
  }
  return url.href.replace(/\/+$/, '');
}

/**
 * @param {string} message
 * @param {'' | 'warn' | 'error'} [kind]
 */
function setStatus(message, kind = '') {
  el.status.textContent = message;
  el.status.className = `status${kind ? ` ${kind}` : ''}`;
}

/** @param {boolean} live */
function setLive(live) {
  el.liveDot.classList.toggle('live', live);
}

/** @param {string} value */
function base64LooksValid(value) {
  return typeof value === 'string' && value.length > 0 && /^[A-Za-z0-9_-]+$/.test(value);
}

// ---------------------------------------------------------------------------
// Pairing payload: out-of-band JSON, or manual entry
// ---------------------------------------------------------------------------

/**
 * Decode unpadded base64url (what `scripts/pair.mjs` puts in a pairing link).
 * @param {string} value
 * @returns {Uint8Array}
 */
function decodeBase64urlBytes(value) {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * @param {string} value
 * @returns {string}
 */
function decodeBase64urlText(value) {
  return new TextDecoder().decode(decodeBase64urlBytes(value));
}

/**
 * Pull the payload out of a pairing link (`https://…/phone/#pair=<base64url json>`).
 * Typing a 43-character key on a phone is the step people get wrong, so the host
 * prints a link instead; this accepts the whole link or just the fragment.
 *
 * @param {string} text
 * @returns {Partial<Pairing> | null}
 */
function pairingPayloadFromLink(text) {
  const raw = String(text || '').trim();
  const marker = raw.indexOf('#pair=');
  if (marker === -1) return null;
  const encoded = raw.slice(marker + '#pair='.length).split(/[&#]/)[0];
  if (!encoded) return null;
  try {
    return parsePairingPayload(decodeBase64urlText(encoded));
  } catch {
    return null;
  }
}

/**
 * Accept either shape the host hands over: the JSON payload, or a pairing link
 * that carries it in the fragment.
 * @param {string} text
 * @returns {Partial<Pairing>}
 */
function parsePairingText(text) {
  return pairingPayloadFromLink(text) ?? parsePairingPayload(text);
}

/**
 * Accept the host's pairing payload: `{ baseUrl, deviceId, key }` or
 * `{ baseUrl, identity: { deviceId, key } }`.
 * @param {string} text
 * @returns {Partial<Pairing>}
 */
function parsePairingPayload(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('The pairing payload is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('The pairing payload must be a JSON object.');
  const identity = parsed.identity && typeof parsed.identity === 'object' ? parsed.identity : parsed;
  /** @type {Partial<Pairing>} */
  const out = {};
  const baseUrl = parsed.baseUrl ?? parsed.url;
  if (typeof baseUrl === 'string' && baseUrl.trim()) out.baseUrl = baseUrl.trim();
  if (typeof identity.deviceId === 'string' && identity.deviceId.trim()) out.deviceId = identity.deviceId.trim();
  if (typeof identity.key === 'string' && identity.key.trim()) out.key = identity.key.trim();
  if (typeof identity.deviceName === 'string' && identity.deviceName.trim()) out.deviceName = identity.deviceName.trim();
  // The host's VAPID public key: what lets this device subscribe to its own push
  // notifications. Optional, so a payload minted before push existed still pairs.
  const vapidPublicKey = parsed.vapidPublicKey ?? parsed.vapid?.publicKey;
  if (typeof vapidPublicKey === 'string' && vapidPublicKey.trim()) out.vapidPublicKey = vapidPublicKey.trim();
  return out;
}

/**
 * @returns {Pairing}
 */
function readForm() {
  /** @type {Partial<Pairing>} */
  let fromPayload = {};
  const payloadText = el.payload.value.trim();
  if (payloadText) fromPayload = parsePairingText(payloadText);

  const deviceId = (fromPayload.deviceId ?? el.deviceId.value).trim();
  const key = (fromPayload.key ?? el.key.value).trim();
  if (!deviceId) throw new Error('A device id is required (from the host pairing payload).');
  if (!key) throw new Error('A pairing key is required (from the host pairing payload).');
  if (!base64LooksValid(key)) throw new Error('The pairing key does not look like a host pairing key.');

  return {
    baseUrl: normalizeBaseUrl(fromPayload.baseUrl ?? el.baseUrl.value),
    deviceId,
    key,
    ...(fromPayload.vapidPublicKey ? { vapidPublicKey: fromPayload.vapidPublicKey } : {}),
    ...(fromPayload.deviceName ? { deviceName: fromPayload.deviceName } : {}),
  };
}

/** @returns {Pairing | null} */
function loadPairing() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const stored = JSON.parse(raw);
    if (!stored || typeof stored !== 'object') return null;
    const { baseUrl, deviceId, key, vapidPublicKey, deviceName } = stored;
    if (typeof baseUrl !== 'string' || typeof deviceId !== 'string' || typeof key !== 'string') return null;
    if (!base64LooksValid(key)) return null;
    return {
      baseUrl: normalizeBaseUrl(baseUrl),
      deviceId,
      key,
      ...(typeof vapidPublicKey === 'string' && base64LooksValid(vapidPublicKey) ? { vapidPublicKey } : {}),
      ...(typeof deviceName === 'string' && deviceName.trim() ? { deviceName: deviceName.trim() } : {}),
    };
  } catch {
    return null;
  }
}

/** @param {Pairing} value */
function savePairing(value) {
  try {
    const { baseUrl, deviceId, key, vapidPublicKey, deviceName } = value;
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ baseUrl, deviceId, key, vapidPublicKey, deviceName }));
  } catch {
    // Storage can be unavailable (private mode/quota); pairing still works for
    // this page load, it just will not survive a reload.
  }
}

function forgetPairing() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore: nothing to clean up.
  }
}

// ---------------------------------------------------------------------------
// ntfy subscription: one question topic, opened through EventSource
// ---------------------------------------------------------------------------

function disconnect() {
  if (stream) {
    stream.close();
    stream = null;
  }
  setLive(false);
}

/**
 * Subscribe to this device's question topic and keep the status line honest.
 *
 * `connect()` awaits topic derivation, so two quick connects (or a connect that
 * lands after the owner forgot the pairing) can overlap. The generation guard
 * makes the stale one bail after its `await` instead of orphaning an
 * `EventSource` and overwriting the live stream.
 * @returns {Promise<void>}
 */
async function connect() {
  const p = pairing;
  const gen = ++connectGeneration;
  disconnect();
  if (!p) return;
  if (!globalThis.crypto || !globalThis.crypto.subtle) {
    setStatus('This page needs HTTPS (or localhost) to use WebCrypto. Open it over a secure origin.', 'error');
    return;
  }

  setStatus(`Connecting to ${p.baseUrl}…`);
  let topic;
  try {
    topic = await topicFor('q', p.key);
  } catch (error) {
    if (gen !== connectGeneration) return;
    setStatus(`Could not derive the topic: ${error.message}`, 'error');
    return;
  }

  const source = new EventSource(questionStreamUrl(p.baseUrl, topic));
  // A newer connect (or a forget) superseded this one while the topic derived:
  // close the orphan we just opened and leave the live stream alone.
  if (gen !== connectGeneration || p !== pairing) {
    source.close();
    return;
  }
  stream = source;

  source.addEventListener('open', () => {
    if (stream !== source) return;
    setLive(true);
    const displayName = p.deviceName ? `${p.deviceName} (${p.deviceId})` : p.deviceId;
    setStatus(`Listening as ${displayName}`);
    // An ntfy stream only carries what is published after it attaches, so a
    // question that arrived while the app was closed (or while the stream was
    // reconnecting) would never be seen. Re-read the last couple of minutes on
    // every (re)connect; `seen` keeps it from rendering a question twice.
    void pollRecent(p, source).catch(() => {});
  });
  source.addEventListener('error', () => {
    if (stream !== source) return;
    setLive(false);
    // EventSource retries on its own; say so rather than pretending we are live.
    setStatus('Carrier connection lost — retrying…', 'warn');
  });
  source.addEventListener('message', (event) => {
    if (stream !== source) return;
    void handlePush(event);
  });
}

/**
 * Fetch the question topic's recent history once and feed it through the same
 * path as a live push. Failure is silent: the live stream is still attached, and
 * the owner is not helped by an error about a best-effort catch-up read.
 *
 * @param {Pairing} p the pairing this connect was made with
 * @param {EventSource} source the stream that triggered the read
 * @returns {Promise<void>}
 */
async function pollRecent(p, source) {
  const topic = await topicFor('q', p.key);
  if (stream !== source || p !== pairing) return;
  const response = await fetch(questionHistoryUrl(p.baseUrl, topic));
  if (!response.ok) return;
  const text = await response.text();
  if (stream !== source || p !== pairing) return;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim().length === 0) continue;
    await handlePayloadText(line);
  }
}

/**
 * A push is either the sealed wire itself (fake transports/tests) or ntfy's SSE
 * envelope whose `message` field carries the published body.
 * @param {MessageEvent} event
 * @returns {Promise<void>}
 */
async function handlePush(event) {
  await handlePayloadText(event.data);
}

/**
 * One carrier payload: either the sealed wire, or an ntfy event envelope whose
 * `message` field carries it. Shared by live pushes and the history catch-up.
 * @param {unknown} text
 * @returns {Promise<void>}
 */
async function handlePayloadText(text) {
  if (typeof text !== 'string' || text.length === 0) return;
  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return;
  }
  if (payload && typeof payload === 'object' && 'event' in payload) {
    const envelope = /** @type {{ event?: unknown, message?: unknown }} */ (payload);
    if (envelope.event !== 'message') return;
    if (typeof envelope.message !== 'string' || envelope.message.length === 0) return;
    try {
      payload = JSON.parse(envelope.message);
    } catch {
      return;
    }
  }
  await handleWire(payload);
}

/**
 * Open one sealed wire. A decryption failure is silent-on-the-carrier but loud
 * on the phone: the owner is told the push was ignored, never asked to approve
 * something this device could not authenticate.
 * @param {unknown} wire
 * @returns {Promise<void>}
 */
async function handleWire(wire) {
  if (!pairing) return;
  /** @type {{ requestId: string, toolName?: string, reason?: string }} */
  let question;
  try {
    question = await openQuestion(pairing.key, wire);
  } catch {
    setStatus('Ignored a question this device could not open (wrong key or tampered push).', 'error');
    return;
  }
  if (seen.has(question.requestId)) return;
  seen.add(question.requestId);
  renderQuestion(question, wire);
}

// ---------------------------------------------------------------------------
// Rendering: the owner sees the tool name and the agent's own justification
// ---------------------------------------------------------------------------

/**
 * @param {{ requestId: string, toolName?: string, reason?: string, expiresAt?: number }} question
 * @param {unknown} wire
 */
function renderQuestion(question, wire) {
  const sentAt = wire && typeof wire === 'object' ? /** @type {{ sentAt?: unknown }} */ (wire).sentAt : undefined;
  // The host seals its own deadline into the question; fall back to the wire
  // timestamp only for a host that predates it.
  const expiresAt = typeof question.expiresAt === 'number'
    ? question.expiresAt
    : typeof sentAt === 'number'
      ? sentAt + QUESTION_FRESH_MS
      : Date.now() + QUESTION_FRESH_MS;
  const expired = Date.now() > expiresAt;

  el.empty.hidden = true;

  const card = document.createElement('li');
  card.className = 'question';
  card.dataset.requestId = question.requestId;

  const meta = document.createElement('div');
  meta.className = 'meta';
  const kindLabel = document.createElement('span');
  const p = pairing;
  const deviceDisplay = p?.deviceName ? `${p.deviceName} (${p.deviceId})` : p?.deviceId ?? 'unknown device';
  kindLabel.textContent = `Sandbox escalation · ${deviceDisplay}`;
  const ageLabel = document.createElement('span');
  ageLabel.textContent = expired ? 'Expired' : 'Needs a decision';
  meta.append(kindLabel, ageLabel);

  const tool = document.createElement('p');
  tool.className = 'tool';
  // textContent, never innerHTML: the tool name and reason are agent-controlled text.
  tool.textContent = question.toolName || '(tool not named)';

  const reason = document.createElement('p');
  reason.className = 'reason';
  reason.textContent = question.reason || '(no reason given)';

  const outcome = document.createElement('p');
  outcome.className = 'outcome';

  card.append(meta, tool, reason);

  if (expired) {
    card.classList.add('expired');
    outcome.textContent = 'Expired before it reached the phone; the host already failed this request closed.';
    outcome.classList.add('expired');
    card.append(outcome);
  } else {
    const actions = document.createElement('div');
    actions.className = 'actions';

    const approve = document.createElement('button');
    approve.type = 'button';
    approve.className = 'approve';
    approve.textContent = 'Approve';

    const deny = document.createElement('button');
    deny.type = 'button';
    deny.className = 'deny';
    deny.textContent = 'Deny';

    approve.addEventListener('click', () => void decide(card, question, 'approve', [approve, deny], outcome));
    deny.addEventListener('click', () => void decide(card, question, 'deny', [approve, deny], outcome));

    // The card must stop offering a decision at the host's own deadline, not
    // whenever the owner last rendered it: a late tap is silently discarded by
    // the host, so sending one would only claim "sent" after the failure.
    const expireTimer = setTimeout(() => {
      card.classList.add('expired');
      card.classList.remove('sent');
      for (const button of [approve, deny]) button.disabled = true;
      ageLabel.textContent = 'Expired';
      outcome.className = 'outcome expired';
      outcome.textContent = 'Expired before a decision reached the host; nothing was sent.';
    }, Math.max(0, expiresAt - Date.now()) + 50);
    card.expiryTimer = expireTimer;

    actions.append(approve, deny);
    card.append(actions, outcome);
  }

  el.inbox.prepend(card);
}

/**
 * Sign a decision with the pairing key and POST the envelope to the decision
 * topic. The host verifies the signature, binds it to this request, and grants
 * at most once; the carrier only ever sees the envelope.
 *
 * @param {HTMLElement} card
 * @param {{ requestId: string, toolName?: string, reason?: string }} question
 * @param {'approve' | 'deny'} decision
 * @param {HTMLButtonElement[]} buttons
 * @param {HTMLElement} outcome
 * @returns {Promise<void>}
 */
async function decide(card, question, decision, buttons, outcome) {
  const p = pairing;
  if (!p) return;

  // Re-check the host's sealed deadline at tap time. The render check only
  // covers the moment the card appeared; a request that expired while the owner
  // was reaching for the button must not send a decision the host will discard.
  if (typeof question.expiresAt === 'number' && Date.now() > question.expiresAt) {
    if (card.expiryTimer) clearTimeout(card.expiryTimer);
    card.classList.add('expired');
    for (const button of buttons) button.disabled = true;
    outcome.className = 'outcome expired';
    outcome.textContent = 'Expired before a decision reached the host; nothing was sent.';
    return;
  }

  for (const button of buttons) button.disabled = true;
  outcome.className = 'outcome';
  outcome.textContent = decision === 'approve' ? 'Signing approval…' : 'Signing denial…';

  try {
    const envelope = await signEnvelope(p.key, { requestId: question.requestId, decision });
    const topic = await topicFor('d', p.key);
    const response = await fetch(decisionPublishUrl(p.baseUrl, topic), {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
      body: JSON.stringify(envelope),
    });
    if (!response.ok) throw new Error(`the carrier answered ${response.status}`);
    if (card.expiryTimer) clearTimeout(card.expiryTimer);
    card.classList.add('sent');
    outcome.classList.add('sent');
    outcome.textContent = decision === 'approve'
      ? 'Approved — a single-use grant was sent to the host.'
      : 'Denied — sent to the host.';
    setStatus(`Sent a signed ${decision} for ${question.requestId}`);
  } catch (error) {
    // The request may still be answerable: let the owner retry (a fresh nonce
    // and issuedAt are minted by signEnvelope), until the host times out.
    outcome.classList.add('error');
    outcome.textContent = `Decision was not sent: ${error.message}. Try again while the request is fresh.`;
    for (const button of buttons) button.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Push notifications: the approver waking a locked phone by itself
// ---------------------------------------------------------------------------

/**
 * Subscribe this browser to Web Push and publish the subscription to the host.
 *
 * The host cannot reach this device directly — there is no inbound server — so the
 * subscription travels the same way decisions do: a POST to a secret-derived ntfy
 * topic. It is republished on every load, which is what heals a stale endpoint after a
 * reinstall or a browser update: the newest subscription simply replaces the stored one.
 *
 * @param {Pairing} p
 * @returns {Promise<void>}
 */
async function subscribeToPush(p) {
  if (typeof p.vapidPublicKey !== 'string' || p.vapidPublicKey.length === 0) return;
  if (!('serviceWorker' in navigator) || !('PushManager' in globalThis)) return;

  const registration = await navigator.serviceWorker.ready;
  let subscription = await registration.pushManager.getSubscription();
  if (!subscription) {
    subscription = await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: decodeBase64urlBytes(p.vapidPublicKey),
    });
  }

  const topic = await topicFor('s', p.key);
  const response = await fetch(subscriptionPublishUrl(p.baseUrl, topic), {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
    body: JSON.stringify({ deviceId: p.deviceId, subscription: subscription.toJSON() }),
  });
  if (!response.ok) throw new Error(`the carrier answered ${response.status}`);
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

/**
 * Adopt a pairing, persist it, and start listening.
 * @param {Pairing} value
 */
function adoptPairing(value) {
  pairing = value;
  savePairing(value);
  el.baseUrl.value = value.baseUrl;
  el.deviceId.value = value.deviceId;
  el.key.value = '';
  el.payload.value = '';
  if (value.deviceName) {
    el.deviceName.value = value.deviceName;
    el.deviceNameLabel.hidden = false;
  } else {
    el.deviceNameLabel.hidden = true;
  }
  el.forget.hidden = false;
  void connect().catch((error) => {
    setStatus(`Could not start listening: ${error?.message ?? error}`, 'error');
  });
  // Notifications are a bonus, never a precondition: a browser without push, a denied
  // permission, or a flaky service worker must not stop the approver from working.
  void setupNotifications(value);
}

/**
 * Decide what to say about notifications, and only subscribe silently when the
 * permission already exists.
 *
 * The prompt cannot be raised from here: Chrome and Safari both require a user gesture,
 * and a page that has simply loaded has not had one. Asking without a gesture is refused
 * outright, which is why re-opening an already-paired approver used to leave push
 * silently off. Instead, offer a button and let the tap do it.
 *
 * @param {Pairing} p
 * @returns {Promise<void>}
 */
async function setupNotifications(p) {
  const section = el.notifySection;
  if (!section) return;

  // Say why, on the page. A hidden section is indistinguishable from a stale build,
  // which is exactly how this cost three rounds of guessing.
  if (!('Notification' in globalThis) || !('PushManager' in globalThis)) {
    showNotifyProblem('This browser has no Web Push support.');
    return;
  }
  if (!('serviceWorker' in navigator)) {
    showNotifyProblem('This browser has no service worker support.');
    return;
  }
  if (typeof p.vapidPublicKey !== 'string') {
    showNotifyProblem('This pairing has no push key. Open the pairing link from the host again to add it.');
    return;
  }

  if (Notification.permission === 'denied') {
    section.hidden = false;
    el.enableNotifications.hidden = true;
    el.notifyHint.textContent = 'Notifications are blocked for this app. Allow them in the browser site settings, then reload.';
    return;
  }

  if (Notification.permission === 'granted') {
    try {
      await subscribeToPush(p);
      section.hidden = true;
      return;
    } catch (error) {
      showNotifyProblem(`Could not enable notifications: ${error.message}`);
      return;
    }
  }

  section.hidden = false;
  el.enableNotifications.hidden = false;
}

/**
 * Put a reason on the page instead of hiding it silently.
 * @param {string} message
 */
function showNotifyProblem(message) {
  el.notifySection.hidden = false;
  el.enableNotifications.hidden = true;
  el.notifyOutcome.className = 'outcome error';
  el.notifyOutcome.textContent = message;
}

/**
 * The pairing link `scripts/pair.mjs` prints puts the payload in the fragment, so
 * the secret never reaches a server, a referrer header or a proxy log. Adopt it
 * and strip it from the address bar (and this history entry) straight away.
 * @returns {Pairing | null}
 */
function pairingFromLocation() {
  if (!location.hash.includes('#pair=')) return null;
  const linked = pairingPayloadFromLink(location.hash);
  if (!linked?.deviceId || !linked?.key || !base64LooksValid(linked.key)) return null;
  try {
    history.replaceState(null, '', `${location.pathname}${location.search}`);
  } catch {
    // A browser that refuses replaceState still pairs; the hash just stays put.
  }
  return {
    // Spread the parsed payload first, so any field it carries (vapidPublicKey today,
    // anything added later) survives adoption. Rebuilding this object field by field is
    // exactly how the push key got silently dropped between the link and the pairing.
    ...linked,
    baseUrl: normalizeBaseUrl(linked.baseUrl ?? 'https://ntfy.sh'),
    deviceId: linked.deviceId,
    key: linked.key,
  };
}

el.form.addEventListener('submit', (event) => {
  event.preventDefault();
  // Permission must be asked for inside the tap that submitted the form; after an
  // await the browser no longer counts the gesture and silently refuses.
  if ('Notification' in globalThis && Notification.permission === 'default') {
    void Notification.requestPermission();
  }
  let candidate;
  try {
    candidate = readForm();
  } catch (error) {
    setStatus(error.message, 'error');
    return;
  }
  adoptPairing(candidate);
});

el.enableNotifications?.addEventListener('click', () => {
  const p = pairing;
  if (!p) return;
  el.enableNotifications.disabled = true;
  void (async () => {
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        el.notifyOutcome.className = 'outcome error';
        el.notifyOutcome.textContent = permission === 'denied'
          ? 'Notifications are blocked for this app. Allow them in the browser site settings.'
          : 'Notifications were not enabled.';
        el.enableNotifications.disabled = false;
        return;
      }
      await subscribeToPush(p);
      el.notifySection.hidden = true;
    } catch (error) {
      el.notifyOutcome.className = 'outcome error';
      el.notifyOutcome.textContent = `Could not enable notifications: ${error.message}`;
      el.enableNotifications.disabled = false;
    }
  })();
});

el.forget.addEventListener('click', () => {
  pairing = null;
  forgetPairing();
  disconnect();
  seen.clear();
  el.inbox.textContent = '';
  el.empty.hidden = false;
  el.forget.hidden = true;
  el.key.value = '';
  el.deviceNameLabel.hidden = true;
  setStatus('Forget this device: pairing removed. Revoke it on the host too.');
});

const linkedPairing = pairingFromLocation();
const stored = linkedPairing ?? loadPairing();
if (stored) {
  setStatus(linkedPairing ? 'Paired from the host link. Connecting…' : 'Reconnecting with the saved pairing…');
  adoptPairing(stored);
} else {
  setStatus('Not paired. Paste the host pairing payload (or its link), or enter the details.');
}

const buildLabel = document.getElementById('build');
if (buildLabel) buildLabel.textContent = `build ${BUILD}`;

// Cache the shell so the PWA opens without a network round-trip. Registration
// failures (e.g. plain http on the LAN) are harmless: the page still works.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('./sw.js').catch((error) => {
    // Not user-blocking (the page still works online), but never hide it: a
    // failed registration means no offline shell until the cause is fixed.
    console.warn('Service worker registration failed (offline shell unavailable):', error);
  });
}
