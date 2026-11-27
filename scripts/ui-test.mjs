#!/usr/bin/env node
/**
 * Browser-level end-to-end test: the real `phone/` page, in a real Chrome, over the
 * real ntfy relay.
 *
 * The offline suite proves crypto compatibility and the dry run proves the wire, but
 * neither touches the DOM. This drives the page a person actually uses — pair from a
 * link, receive a sealed question, read the tool and the agent's reason, tap Approve,
 * and watch the host grant it. It closes the "render → tap → POST is composition-only"
 * gap recorded in SPEC.md.
 *
 * Needs Google Chrome installed (it is launched through `playwright-core` with
 * `channel: 'chrome'`; no browser is downloaded) and outbound HTTPS to ntfy.
 *
 * Usage:
 *   npm run ui-test
 *   NTFY_BASE_URL=https://ntfy.example npm run ui-test
 */

import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { chromium } from 'playwright-core';

import { createPhoneAnswerer } from '../src/answerer.js';
import { createHttpTransport, createNtfyCarrier } from '../src/carrier-ntfy.js';
import { InMemoryDelivery } from '../src/delivery.js';
import { AcceptedDecisions } from '../src/ledger.js';
import { DeviceRegistry } from '../src/pairing.js';
import { startPhoneServer } from './serve-phone.mjs';

const BASE_URL = (process.env.NTFY_BASE_URL ?? 'https://ntfy.sh').replace(/\/+$/, '');
const TOOL_NAME = 'fs.write';
const REASON = 'escalate sandbox to danger-full-access: write the release artifact outside the workspace';
const QUESTION_TIMEOUT_MS = 20_000;
const UI_TIMEOUT_MS = 20_000;

/**
 * @param {unknown} condition
 * @param {string} message
 * @returns {asserts condition}
 */
function assert(condition, message) {
  if (!condition) throw new Error(message);
}

/** @param {string} title */
const step = (title) => process.stdout.write(`\n${title}\n`);
/** @param {string} text */
const log = (text) => process.stdout.write(`        ${text}\n`);

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The installed Chrome, for Connect-over-CDP. @returns {string[]} candidate paths */
function chromeCandidates() {
  return [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : null,
  ].filter((candidate) => candidate !== null && existsSync(candidate));
}

/**
 * Launch Chrome with a DevTools port and attach over CDP.
 *
 * Playwright's own launcher talks to the browser over a named pipe, which a confined
 * Windows sandbox refuses (`spawn EPERM`). A DevTools port is an ordinary TCP socket,
 * and the browser process is spawned with `stdio: 'ignore'`, so nothing here needs a
 * pipe. `--remote-debugging-port=0` writes the real port into `DevToolsActivePort`.
 *
 * @returns {Promise<{ browser: import('playwright-core').Browser, close: () => Promise<void> }>}
 */
async function launchChrome() {
  const profile = await mkdtemp(join(tmpdir(), 'dsh-ra-ui-'));
  const candidates = chromeCandidates();
  /** @type {Error | null} */
  let lastError = null;

  for (const executable of candidates) {
    /** @type {import('node:child_process').ChildProcess | null} */
    let child = null;
    try {
      child = spawn(
        executable,
        [
          '--headless=new',
          '--remote-debugging-port=0',
          `--user-data-dir=${profile}`,
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-extensions',
          '--disable-background-networking',
          '--disable-sync',
          '--mute-audio',
          '--no-sandbox',
          'about:blank',
        ],
        { stdio: 'ignore' },
      );
      // spawn() reports a missing binary as an async 'error' event, not a throw.
      const exited = new Promise((resolve) => {
        child.once('error', (error) => resolve(error));
        child.once('exit', (code) => resolve(new Error(`${executable} exited with ${code}`)));
      });
      exited.catch(() => {});

      const portFile = join(profile, 'DevToolsActivePort');
      /** @type {number} */
      let port = 0;
      for (let attempt = 0; attempt < 100 && port === 0; attempt += 1) {
        try {
          const text = await readFile(portFile, 'utf8');
          port = Number(text.split('\n')[0]);
        } catch {
          await sleep(100);
        }
      }
      if (!port) throw new Error(`${executable} never exposed a DevTools port`);

      const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
      const chrome = child;
      return {
        browser,
        close: async () => {
          await browser.close().catch(() => {});
          chrome.kill();
          await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
        },
      };
    } catch (error) {
      lastError = /** @type {Error} */ (error);
      child?.kill();
      await rm(join(profile, 'DevToolsActivePort'), { force: true }).catch(() => {});
    }
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
  throw new Error(`no usable Chrome: ${lastError?.message ?? 'none found'}`);
}

async function main() {
  process.stdout.write(`\nDSH remote approval — browser tap test (Chrome over ${BASE_URL})\n`);

  // ---- host side: the real answerer behind the real carrier ----
  const key = randomBytes(32).toString('base64url');
  const deviceId = `ui-${randomBytes(3).toString('hex')}`;
  const registry = new DeviceRegistry();
  registry.register({ deviceId, key });
  const carrier = createNtfyCarrier({
    transport: createHttpTransport({ baseUrl: BASE_URL }),
    registry,
    ping: false, // the notification path is proven by npm run e2e; this test is about the page
  });
  const delivery = new InMemoryDelivery({
    carrier,
    registry,
    ledger: new AcceptedDecisions(),
    ttlMs: QUESTION_TIMEOUT_MS + 5_000,
  });
  delivery.arm();
  const answerer = createPhoneAnswerer({ delivery, timeoutMs: QUESTION_TIMEOUT_MS });
  const stopCarrier = carrier.start();

  const server = await startPhoneServer({ port: 0 });
  const payload = Buffer.from(JSON.stringify({ deviceId, key, baseUrl: BASE_URL }), 'utf8').toString('base64url');
  const pairingLink = `${server.url}/#pair=${payload}`;

  let chrome;
  try {
    step('1. open the phone page with a pairing link');
    chrome = await launchChrome();
    const context = chrome.browser.contexts()[0] ?? (await chrome.browser.newContext());
    const page = await context.newPage();
    await page.setViewportSize({ width: 420, height: 900 });
    const consoleErrors = [];
    page.on('pageerror', (error) => consoleErrors.push(error.message));

    await page.goto(pairingLink, { waitUntil: 'domcontentloaded' });
    log(`served from ${server.url}`);
    log('Chrome is driving the page; waiting for the ntfy stream');

    await page.waitForFunction(
      () => document.getElementById('status')?.textContent?.includes('Listening as') ?? false,
      undefined,
      { timeout: UI_TIMEOUT_MS },
    );
    assert(
      !page.url().includes('#pair='),
      'the pairing link must be stripped from the address bar once adopted',
    );
    log('paired from the link; hash cleared; stream open');

    step('2. raise an armed escalation on the host');
    const outcomePromise = answerer({ callId: `ui-${randomUUID()}`, toolName: TOOL_NAME, reason: REASON }, async () => 'rejected');

    await page.waitForSelector('.question', { timeout: UI_TIMEOUT_MS });
    const renderedTool = await page.locator('.question .tool').innerText();
    const renderedReason = await page.locator('.question .reason').innerText();
    const meta = await page.locator('.question .meta span').nth(1).innerText();
    assert(renderedTool.trim() === TOOL_NAME, `expected the tool name on the card, got "${renderedTool}"`);
    assert(renderedReason.includes('danger-full-access'), 'the agent\'s stated reason must be on the card');
    assert(meta !== 'Expired', 'a fresh question must not render as expired');
    assert(
      (await page.locator('.question .approve').count()) === 1 && (await page.locator('.question .deny').count()) === 1,
      'a live question must offer both Approve and Deny',
    );
    log(`card shows "${renderedTool.trim()}" / "${meta.trim()}"`);

    step('3. tap Approve in the page');
    const bodyText = await page.locator('body').innerText();
    assert(!bodyText.includes(key), 'the pairing key must never be rendered into the page');
    await page.locator('.question .approve').click();
    await page.waitForSelector('.question.sent', { timeout: UI_TIMEOUT_MS });
    const sentText = await page.locator('.question .outcome').innerText();
    log(`page says: "${sentText.trim()}"`);

    step('4. the host receives a valid, single-use grant');
    const outcome = await outcomePromise;
    assert(outcome === 'allowed-once', `expected allowed-once, got ${outcome}`);
    log(`host returned ${outcome}`);

    assert(consoleErrors.length === 0, `the page raised errors: ${consoleErrors.join('; ')}`);
    assert(!sentText.includes('not sent'), 'the decision reported a carrier failure');

    process.stdout.write('\nBrowser tap test passed: render -> tap -> signed POST -> allowed-once.\n\n');
  } finally {
    await chrome?.close();
    stopCarrier();
    await server.close();
  }
}

main().catch((error) => {
  process.stderr.write(`\nBROWSER TAP TEST FAILED: ${error?.stack ?? error}\n\n`);
  process.exitCode = 1;
});
