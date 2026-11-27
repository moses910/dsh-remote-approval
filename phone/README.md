# DSH Remote Approval — phone surface

A self-contained phone PWA for reviewing **DeepSeek Harness sandbox escalations** and
returning a signed **Approve** or **Deny**. The page listens on a secret-derived
[ntfy](https://ntfy.sh) topic, opens the end-to-end-sealed question, shows the tool
name and the agent's own justification, and posts a signed decision envelope back.

No build step, no npm install, no third-party script. Files:

| File | Purpose |
| --- | --- |
| `crypto.js` | WebCrypto helpers, byte-compatible with the Node host (`src/seal.js`, `src/decision.js`) |
| `urls.js` | DOM-free ntfy URL builders (`questionStreamUrl`, `decisionPublishUrl`) over the shared topics |
| `app.js` | UI wiring: pairing, `EventSource` subscribe, render, sign + POST the decision |
| `index.html` | The shell (pairing form, question list, Approve/Deny buttons) |
| `sw.js` / `manifest.webmanifest` / `icon.svg` | PWA offline shell + install metadata |
| `README.md` | This file |

## Crypto compatibility (why it works offline)

Everything is standard browser WebCrypto; `test/phone.test.js` proves byte
compatibility with the Node host using Node's `crypto.subtle`:

- **Topics** — `topicFor(kind, key)` is the T5 formula:
  `'dsh-ra-' + kind + '-' + base64url(sha256('remote-approval-topic|' + kind + '|' + key)).slice(0, 22)`.
  `'q'` is the host → phone question topic, `'d'` the phone → host decision topic.
- **Question key** — HKDF-SHA256 over the pairing key, empty salt, info
  `remote-approval-question-v1`, 256 bits.
- **Opening** — AES-256-GCM with the 12-byte IV, tag length 128, and
  `additionalData = '<v>|<kind>|<sentAt>'`. A wrong key, tampered ciphertext, or
  rewritten metadata throws.
- **Signing** — hex HMAC-SHA256 over exactly
  `JSON.stringify({ requestId, decision, nonce, issuedAt })` (fixed order), exactly
  like `src/decision.js`.

## Serve it

`crypto.subtle` (and `crypto.randomUUID`) require a **secure context**: `https://`
or `http://localhost`. Plain `http://` over the LAN will show an error and no crypto.

### Localhost (desktop browser, quick check)

```sh
npm run serve
# open http://localhost:8080
```

`scripts/serve-phone.mjs` is a 90-line static server with no dependencies; it exists
only to get the folder onto a secure origin. Any static server works.

### On the phone (HTTPS required)

The intended host is **GitHub Pages**: push the repository, set Settings → Pages →
Deploy from branch `main`, folder `/ (root)`, and open
`https://<owner>.github.io/<repo>/phone/`. Relative paths mean it also works under any
other static host or subpath. If you would rather tunnel from this machine:

```sh
npm run serve
# in another terminal, pick one:
cloudflared tunnel --url http://localhost:8080
# or: ngrok http 8080
```

Open the `https://…` URL on the phone and install it to the home screen ("Add to
Home Screen" / "Install app"). For a trusted-LAN setup, a self-signed TLS reverse proxy
works too — but never plain `http://` over the LAN.

## Pair it

Pairing is **out of band**: the host never sends the key over the carrier.

1. On the host, mint an identity:

   ```sh
   npm run pair -- --approver https://<owner>.github.io/<repo>/phone/
   ```

   `scripts/pair.mjs` writes `pairing.json` (gitignored) and prints a **pairing link**,
   the payload, the wake-ping topic, and the config row for the DSH profile. The
   loader discards `apply()`'s return value, so the runtime `pair()` control surface is
   not reachable from a real profile; a pre-provisioned identity in
   `config.pairing` is the only path that works in production.

2. Open the printed link on the phone. The payload rides in the URL **fragment**
   (`#pair=…`), so it never reaches a server, a referrer header or a proxy log; the
   page adopts it and strips it from the address bar. To pair by hand instead, expand
   **"Or paste the host pairing payload"** and paste either the JSON or the link.

3. The status line switches to **Listening as …** when the ntfy stream is open.

To unpair on the phone, tap **Forget this device** (clears `localStorage`). That is
local hygiene only — also revoke the device on the host, which is what actually stops
delivery and invalidates the device's decisions.

## Waking the phone

The page cannot run in the background, so a second, contentless topic wakes the owner:

- the host also publishes `topicFor('p', key)` for every question — a fixed title and
  body from `src/carrier-ntfy.js`, no tool name, no justification, no request id;
- install the [ntfy mobile app](https://ntfy.sh), subscribe to that topic, and tap the
  notification: its `Click` header opens the approver page (set `approvalUrl` in the
  plugin config, which `npm run pair` bakes in);
- when the page opens it reads the question topic's last two minutes
  (`questionHistoryUrl`, `poll=1&since=2m`), so a question that arrived while the app
  was closed still appears — the same path renders it, and `seen` prevents duplicates.

Without the ntfy app you can still test end to end: keep the page open, the SSE stream
delivers the question directly.

## Host-side wiring the phone expects

The phone is the other end of the T5 carrier:

- host publishes each sealed question wire to `topicFor('q', key)` (per-device) —
  `src/carrier-ntfy.js` host mode with `createHttpTransport({ baseUrl })`;
- host subscribes to `topicFor('d', key)` for each paired device and feeds the
  parsed envelope into `InMemoryDelivery`;
- the phone subscribes to `topicFor('q', key) + '/sse'` and posts the signed
  envelope to `topicFor('d', key)` (both URLs built by `phone/urls.js`).

For a real phone, pass `config.ntfy = { baseUrl: 'https://ntfy.sh' }` to
`apply(ctx, config)` (or `config.carrier` to inject your own carrier); the plugin
then builds the ntfy carrier, starts it after pairing, and stops it on dispose.
Without either option it keeps the offline `InMemoryCarrier` demo. The payloads
are opaque to the carrier either way.

## Threat model / limits (v1)

- The question body is E2E-encrypted; the relay sees only a random-looking topic and
  `{ v, kind, sentAt, iv, tag, data }`. The tool name and the host's deadline are
  sealed too.
- A wake ping is published to its own topic and carries a fixed title/body plus a
  `Click` URL. It is a doorbell: it tells anyone who has the topic that *an* approval
  is pending, never which tool or why.
- The decision envelope is signed with the pairing key; the host verifies it and
  accepts a given `requestId` at most once. Approve is always a one-shot grant.
- The host decision TTL defaults to the delivery window plus 5 s of clock skew, so a
  tap at the last second still verifies; an explicit `ttlMs` overrides it. A phone
  whose clock is badly wrong can still have decisions rejected — sync the phone clock.
- The question carries the host's own `expiresAt`, so the phone marks it **Expired** on
  the host's deadline rather than guessing from its own clock.
- The pairing key is stored in `localStorage` for the origin. Serve the phone page
  from a trusted HTTPS origin you control; anyone who can read that storage on the
  device (or XSS the origin) can sign decisions.
- No background push from the page itself, no multi-user, no "remember this decision":
  one page, one paired identity, single-use approvals.

## Tests

The cross-implementation proof runs offline in Node, alongside the host suites:

```sh
node --test --test-isolation=none test/phone.test.js
node --test --test-isolation=none test/
```

`test/phone.test.js` seals with `src/seal.js` and opens with `phone/crypto.js`,
signs with `phone/crypto.js` and verifies with `src/decision.js`, and compares
`topicFor` (q, d and the wake-ping p) against `src/carrier-ntfy.js` (a static
cross-implementation import; no conditional skip). It guards that the host deadline
crosses implementations and stays out of the wire, and that the phone's
`QUESTION_FRESH_MS` fallback still matches the host's `DEFAULT_TIMEOUT_MS`.

The page's own render → tap → POST path is covered by `npm run ui-test`
(`scripts/ui-test.mjs`), which drives the real page in an installed Chrome over the
real ntfy relay.
