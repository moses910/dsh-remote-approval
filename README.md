# dsh-remote-approval

A DeepSeek Harness (DSH) host plugin plus a phone PWA. DSH occasionally asks the owner
to escalate one operation from the `workspace-write` sandbox to `danger-full-access`;
when that prompt appears on a machine the owner has stepped away from, work stalls or
the escalation fails closed. This plugin joins DSH's existing `approval/request`
waterfall as a phone answerer: the tool name and the agent's own stated justification
travel end-to-end encrypted over [ntfy.sh](https://ntfy.sh) to a paired phone, and a
signed, single-use **Approve** or **Deny** comes back. Plain Node ESM, zero runtime
dependencies, no build step; Node >= 22 (verified on 26).

## What it looks like

```
1. a DSH agent raises a sandbox escalation (workspace-write -> danger-full-access)
2. the plugin, only while armed, seals the tool name + justification for the phone
3. ntfy.sh relays one opaque blob; the paired phone opens it
4. the phone shows the tool and the agent's stated reason
5. Approve / Deny is signed, bound to the request id, and posted back
6. the host verifies signature + TTL + single use -> allowed-once (silence -> rejected)
```

## Install the host plugin

The bundle installs straight from git: plain ESM, no runtime dependencies, no build
step, so there is no build-script allowance to approve.

1. In the DSH Web app, open **Plugins** in the sidebar, choose **Add plugin**, and
   install this target:

   ```
   github:moses910/dsh-remote-approval
   ```

2. If the result says `restart-required`, restart the DSH runtime and reopen the Web
   app; the plugin is not live until then.
3. The plugin is configured through the DSH profile's `cordis.patch.yml`; the bundle
   ships its default row in [cordis.patch.yml](./cordis.patch.yml) and
   [SPEC.md](./SPEC.md) lists every option. `npm run pair` (below) prints the row to
   paste. Remote approval stays off while `armed: false`, so the phone is never asked
   until you arm it.

Then put the app on the phone and pair it (below).

## Put the app on the phone

`phone/` is static, self-contained, and uses relative paths, so GitHub Pages can serve
it from a subpath.

1. Make the repository public (Pages serves public repositories on a free account).
2. **Settings -> Pages -> Source: Deploy from a branch -> branch `main`, folder
   `/ (root)`**, then save.
3. Open `https://moses910.github.io/dsh-remote-approval/phone/` on the
   phone. The repository root holds a small `index.html` that redirects to `./phone/`,
   so `https://moses910.github.io/dsh-remote-approval/` works too.
4. Install it: Android Chrome offers **Install app**; iOS Safari uses **Share -> Add to
   Home Screen**.

The page must be served over HTTPS or `http://localhost`: it uses `crypto.subtle`,
which is unavailable on plain `http://` over the LAN. GitHub Pages supplies the HTTPS.

## Pair the phone

Pairing is out of band; the key never crosses ntfy. On the host machine, from a
checkout of this repository, run (with your Pages URL so the script can print a
pairing link):

```sh
npm run pair -- --approver https://moses910.github.io/dsh-remote-approval/phone/
```

It mints a fresh 32-byte device identity, writes `pairing.json` (gitignored, never
commit it), and prints:

- a pairing link to open on the phone (with `--approver`; without it, use the payload
  it prints under "Payload, if you are pairing by hand"),
- the ping topic URL to subscribe to in the ntfy app (see below), and
- the YAML snippet to paste into the DSH profile's `cordis.patch.yml`.

Open the printed link on the phone; it pairs and strips the key from the address bar.
Otherwise expand **Or paste the host pairing payload** on the page and paste the
payload. Then paste the printed YAML into the profile patch and restart DSH. `--ntfy`
and `--device` override the ntfy server and the device id if you need to.

The page clears the pairing-key field once it is paired, and the status line reads
**Listening as …** with a green dot — that, not a filled-in key, is the success state.
To confirm the device end to end before involving DSH, run `npm run test-question`: it
sends one harmless question that authorizes nothing and reports the decision it gets
back.

## How you get notified

The approver raises its own notification through **Web Push**, so it reaches a locked
phone with no second app installed. The tool name and the agent's reason are in the
notification, encrypted end to end to that device's push keys — the push service carries
the message but cannot read it.

Notification permission has to be granted once, from the page: open the approver and tap
**Turn on notifications** in the **Notifications** section. The prompt cannot be raised
on page load, because browsers only allow it from a user gesture. Once granted, the page
republishes its subscription on every load, which is what heals a stale endpoint after a
reinstall or a cleared-data event.

If the page cannot offer notifications it says why instead of hiding the section: a
pairing minted before push existed has no push key, an installed copy may be running an
old build (the footer shows `build vN`), or the browser may have blocked the permission.

Two other paths still matter:

- **The page itself** re-reads the last two minutes of its question topic on open, so a
  request raised while it was closed is still visible.
- **The ntfy mobile app** on the contentless ping topic is optional. It carries no tool
  name and no justification, and exists as a fallback for when Web Push cannot reach the
  device. It is on by default; set `ping: false` in the plugin config to leave only the
  approver's own notification.

Questions expire on the host's own deadline, sealed into the question, so a card older
than the configured `timeoutMs` is shown as **Expired** and offers no buttons.

## Testing

| Layer | Run | Proves | Cannot prove |
| --- | --- | --- | --- |
| Offline suite | `npm test` | 115/115 tests: routing and outcomes at the DSH approval seam, pairing and revocation, HMAC signatures, TTL and replay rejection, sealed questions (including the host deadline), the ntfy carrier and its wake ping over a stub transport, and the phone's WebCrypto byte-for-byte against the host's Node crypto. | Any real network: no real relay, browser, or phone is involved. |
| Dry run over the real relay | `npm run e2e` (needs outbound HTTPS) | The full host -> real ntfy.sh -> `phone/crypto.js` -> host loop, headless: topics, sealing, signing, verification, a wake ping with no operation detail, and a single-use grant. | The DOM, a human tap, the PWA install, the ntfy mobile app, or a physical device. |
| Your phone, without DSH | `npm run test-question` | That the device you paired can open a sealed question, render it, sign a decision, and have the host verify it — using the identity in `pairing.json`, with nothing granted that outlives the run. | DSH's own routing: the self-test question never touches the approval waterfall. |
| Real page, real tap | `npm run ui-test` (needs Chrome; launches it and drives it) | The actual `phone/` page: pairing from a link, the live stream, the rendered tool + reason, the Approve tap, the signed POST, and `allowed-once` on the host. | Phone OS behaviour: home-screen install, storage on that device, the notification app. |
| By hand in a browser | `npm run serve`, then open `http://localhost:8080` | The same page without any tooling, for looking at it. | Anything a scripted run would catch. |
| Physical phone | Manual, against `https://moses910.github.io/dsh-remote-approval/phone/` | The whole chain from a pocket: ntfy app ping -> approver tap -> signed decision -> `allowed-once` on the host. | Nothing automated: this is the manual demo, not a regression test. |

`npm test` runs `node --test --test-isolation=none test/`. Plain `node --test test/`
hits an `EPERM` child-process boundary under the Windows sandbox; the isolation flag
runs the same suite in-process and is the supported form.

## Security model / limits

- **End-to-end encrypted question.** Each device gets an AES-256-GCM key via
  HKDF-SHA256 from the pairing key; the relay sees only an opaque
  `{ v, kind, sentAt, iv, tag, data }` blob on an unguessable topic. The tool name and
  justification are inside the ciphertext.
- **Pairing key on the phone** lives in `localStorage` for that origin. Anyone who can
  read that storage (or XSS the origin) can sign decisions, so serve the page from an
  HTTPS origin you control.
- **Signed, bound, single-use decisions.** HMAC-SHA256 over
  `(requestId, decision, nonce, issuedAt)`, TTL-bound (by default the delivery window
  plus 5 s of clock skew, so a tap at the last second still verifies; an explicit
  `ttlMs` wins), accepted at most once via a ledger. Replay, stale, tampered,
  wrong-key, and cross-request decisions are rejected.
- **Approval is always `allowed-once`**: one operation, never a standing grant.
- **Fail closed**: timeout (60 s default), no paired phone, an unreadable or malformed
  decision, or a revoked device all yield `rejected`, never a hang.
- **One host <-> one phone identity in v1**: no background push, no multi-user, no
  "remember this decision", no phone-initiated revoke-all.
- **The phone's clock matters**: a badly skewed clock can get in-TTL decisions
  rejected.

## Layout

```
index.js            host-bundle entry (re-exports the plugin)
dsh-plugin.json     host plugin manifest
cordis.patch.yml    loader row and shipped defaults
src/                host plugin: routing, delivery contract, pairing, sealing, decisions, ntfy carrier
phone/              self-contained PWA: WebCrypto, pairing + question UI, URL builders, service worker
test/               offline node:test suites (host, carrier, and host <-> phone crypto)
scripts/            pair (mint identity + print payload), e2e dry run, local static server
index.html          GitHub Pages landing redirect to phone/
phone/README.md     phone surface details
remote-approval*.html  architecture and sequence diagrams (open in a browser)
SPEC.md             problem, seams, decisions, scope
BUILD-LOG.md        per-slice build log and review outcomes
CONTRACT.md         the approval seam and delivery contract
```

## Docs

- [SPEC.md](./SPEC.md) — problem, seams, implementation and testing decisions, scope.
- [BUILD-LOG.md](./BUILD-LOG.md) — what was built per slice, review findings, test
  counts.
- [CONTRACT.md](./CONTRACT.md) — the DSH approval seam and the delivery contract.
- [phone/README.md](./phone/README.md) — phone surface, crypto compatibility, serving
  and pairing details.

MIT. See [LICENSE](./LICENSE).
