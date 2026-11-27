#!/usr/bin/env node
/**
 * Serve `phone/` on http://localhost:8080 for a desktop-browser check.
 *
 * Why a server at all: `crypto.subtle` needs a secure context, and `localhost`
 * counts as one while plain `http://` over the LAN does not. This is the
 * smallest thing that makes the real page run against the real crypto — no npm
 * install, no build step, no third-party package.
 *
 * Usage:
 *   node scripts/serve-phone.mjs
 *   node scripts/serve-phone.mjs 8090
 */

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'phone');

/** @type {Record<string, string>} */
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * Resolve a URL path inside the phone directory, refusing anything that escapes.
 * @param {string} urlPath
 * @returns {string}
 */
function resolveInsideRoot(urlPath) {
  const decoded = decodeURIComponent(urlPath.split('?')[0]);
  const relative = decoded.endsWith('/') ? `${decoded}index.html` : decoded;
  const target = resolve(ROOT, `.${relative}`);
  if (target !== ROOT && !target.startsWith(ROOT + sep)) {
    throw new Error('path escapes the phone directory');
  }
  return target;
}

/**
 * Start the static server for `phone/`. Port 0 picks a free one, which is what the
 * browser test uses so parallel runs do not collide.
 *
 * @param {{ port?: number, host?: string }} [opts]
 * @returns {Promise<{ url: string, port: number, close: () => Promise<void> }>}
 */
export function startPhoneServer({ port = 8080, host = '127.0.0.1' } = {}) {
  const server = createServer(async (req, res) => {
    let target;
    try {
      target = resolveInsideRoot(req.url ?? '/');
    } catch {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('forbidden\n');
      return;
    }

    let info;
    try {
      info = await stat(target);
      if (info.isDirectory()) {
        target = join(target, 'index.html');
        info = await stat(target);
      }
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found\n');
      return;
    }

    res.writeHead(200, {
      'Content-Type': TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream',
      'Content-Length': info.size,
      // Always fresh: this exists to see the current files, not a cached shell.
      'Cache-Control': 'no-store',
      // The service worker is same-origin only; nothing else is needed.
      'Service-Worker-Allowed': '/',
    });
    createReadStream(target).pipe(res);
  });

  return new Promise((resolveStart, rejectStart) => {
    server.once('error', rejectStart);
    server.listen(port, host, () => {
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      resolveStart({
        url: `http://localhost:${actualPort}`,
        port: actualPort,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

// Run as a script: node scripts/serve-phone.mjs [port]
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] ?? 8080);
  const running = await startPhoneServer({ port });
  process.stdout.write(`Serving ${ROOT}\n\n  ${running.url}/\n\n`);
  process.stdout.write('Secure context, so crypto.subtle works. Ctrl+C to stop.\n');
}
