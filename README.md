# dsh-remote-approval

A DeepSeek Harness (DSH) host plugin plus a phone PWA. DSH occasionally asks the owner
to escalate one operation from the `workspace-write` sandbox to `danger-full-access`;
when that prompt appears on a machine the owner has stepped away from, work stalls or
the escalation fails closed. This plugin joins DSH's existing `approval/request`
waterfall as a phone answerer: the tool name and the agent's own stated justification
travel end-to-end encrypted over [ntfy.sh](https://ntfy.sh) to a paired phone, and a
signed, single-use **Approve** or **Deny** comes back. Away mode is the live switch:
`/away 2h`, `/back`, or the **Away mode** row in Settings → General, with an optional
deadline that turns it off by itself. Plain Node ESM, one runtime dependency (the DSH
Schemastery package) and no build step; Node >= 22 (verified on 26).

## What it looks like

```
1. the owner steps away and arms away mode (`/away`, or the Settings row)
2. a DSH agent raises a sandbox escalation (workspace-write -> danger-full-access)
3. the plugin, while away mode is on, seals the tool name + justification for the phone
4. ntfy.sh relays one opaque blob; the paired phone opens it
5. the phone shows the tool and the agent's stated reason
6. Approve / Deny is signed, bound to the request id, and posted back
7. the host verifies signature + TTL + single use -> allowed-once (silence -> rejected)
```

## Install the host plugin

The bundle installs straight from git: plain ESM, one runtime dependency (the DSH
Schemastery package) and no build step, so there is no build-script allowance to
approve.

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
   paste. Remote approval stays off until away mode is on: `/away`, the Settings
   switch, or the legacy `armed: true` seed while `away` has never been written.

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

The host also reads the retained subscription when it starts **and again on demand
whenever it is about to notify**, so a restarted host — or a phone that republished
while the live subscription stream was quiet — still gets its push. The relay keeps
recent messages, and the newest subscription on that topic is used.

If the page cannot offer notifications it says why instead of hiding the section: a
pairing minted before push existed has no push key, an installed copy may be running an
old build (the footer shows `build vN`), or the browser may have blocked the permission.

On Android, the system's battery policy can delay a push by minutes even though the push
service accepted it. If notifications arrive late or not at all, set both the browser and
the installed approver to **Unrestricted** in the app's battery settings, and remove them
from any "sleeping apps" list; the delay disappears.

Two other paths still matter:

- **The page itself** re-reads the last two minutes of its question topic on open, so a
  request raised while it was closed is still visible.
- **The ntfy mobile app** on the contentless ping topic is optional. It carries no tool
  name and no justification, and exists as a fallback for when Web Push cannot reach the
  device. It is on by default; set `ping: false` in the plugin config to leave only the
  approver's own notification.

Questions expire on the host's own deadline, sealed into the question, so a card older
than the configured `timeoutMs` is shown as **Expired** and offers no buttons. The card
flips to **Expired** at that deadline even if it was rendered earlier, and a tap after
the deadline is refused instead of being sent — the host has already failed the request
closed by then, so a late approval would only claim "sent" after the decision was
discarded.

## Away mode

Away mode is the live switch that decides who answers sandbox escalations: while it is
on they route to the paired phone, while it is off they prompt on this machine. It is a
DSH setting, not a startup constant, so it changes without editing the profile or
restarting DSH.

- **`/away [duration]`** arms it. With no argument the window is **one hour**; it also
  takes `30m`, `2h`, `1d`, a bare number of minutes, a clock time (`18:00`, `6pm`), or
  `forever` for no deadline. The reply names the deadline, the target device, and the
  fail-closed window, warns when no phone is paired, and says when the setting is
  runtime-only (the settings service cannot store it). Input it cannot parse leaves the
  switch exactly as it was.
- **`/back`** disarms it; escalations prompt locally again.
- **Settings → General → Away mode** is the same switch as a row: turning it on writes
  `away: true` and `awayUntil: now + 1h` together, turning it off writes `false` and
  `0`, and while it is on the row shows the deadline and the rule that unanswered
  requests are denied. The switch is disabled, with the reason shown, when the settings
  namespace is read-only or unavailable.

The deadline is a real expiry (a TTL): the plugin owns a timer, flips the switch off
when it passes, and persists the closed state once — so a stale `away: true` from a
previous run never routes a request, and a deadline that has already passed is treated
as off on load. `armed` survives as the legacy static seed, read only while `away` has
never been written; it is a volatile field too, so the row shows a legacy-seeded profile
as away instead of "off" while the host is routing. Writing `away` (from `/away`, `/back`,
or the row) takes over from then on.

While away, the model is told so through a runtime context (`remote-approval:away`): the
owner is away until the deadline, escalations are answered on the paired phone, a tap
may take up to `timeoutMs`, unanswered requests are denied, and no desktop prompt should
be expected. The context is removed when the switch goes back. The phone keeps its
existing role — it answers questions; it cannot flip the switch, and there is no "I'm
back" control on the phone.

The live setting is a Schemastery Config (`src/config.js`, re-exported by `index.js`).
That is why the bundle has one runtime dependency, `@deepseek-ai/schemastery`, the same
package the running DSH installation resolves.

## Testing

| Layer | Run | Proves | Cannot prove |
| --- | --- | --- | --- |
| Offline suite | `npm install`, then `npm test` | 171/171 tests: routing and outcomes at the DSH approval seam, the away switch (input parsing, expiry, persistence, and the Settings-config schema), pairing and revocation, HMAC signatures, TTL and replay rejection, sealed questions (including the host deadline), the ntfy carrier and its wake ping over a stub transport, and the phone's WebCrypto byte-for-byte against the host's Node crypto. | Any real network: no real relay, browser, or phone is involved — the Settings row is not exercised here. |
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
- **Away mode is a host-side switch.** `/away`, `/back`, and the Settings row run in
  DSH; the phone answers questions but cannot change the switch, and the switch is
  never inferred from idle time or a locked screen. An explicit command, a settings
  write, or the deadline is the only thing that flips it.
- **One host <-> one phone identity in v1**: no multi-user, no "remember this
  decision", no phone-initiated revoke-all.
- **The phone's clock matters**: a badly skewed clock can get in-TTL decisions
  rejected.

## Layout

```
index.js            host-bundle entry (re-exports the plugin and its Config)
dsh-plugin.json     host plugin manifest
cordis.patch.yml    loader row and shipped defaults
src/                host plugin: routing, delivery contract, pairing, sealing, decisions,
                    ntfy carrier, and away mode (away.js, commands.js, config.js)
client/             browser half: the Away mode row in Settings -> General (plain JS, no build)
locale/             bundle metadata (en/zh) for the plugin's Settings entry
phone/              self-contained PWA: WebCrypto, pairing + question UI, URL builders, service worker
test/               offline node:test suites (host, away mode, carrier, and host <-> phone crypto)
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
- [SESSIONS.md](./SESSIONS.md) — the project's session log: five working sessions, 24
  subagent sessions, and the bugs behind them, reconstructed from DSH's own traces.
- [CONTRACT.md](./CONTRACT.md) — the DSH approval seam and the delivery contract.
- [phone/README.md](./phone/README.md) — phone surface, crypto compatibility, serving
  and pairing details.

MIT. See [LICENSE](./LICENSE).
