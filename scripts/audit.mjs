#!/usr/bin/env node
/**
 * Audit log query CLI for dsh-remote-approval.
 *
 * Usage:
 *   npm run audit -- --since 2026-12-01 --until 2026-12-08 --device device-1 --decision approve
 *   node scripts/audit.mjs --format json --since "2026-12-01T00:00:00Z"
 */

import { AuditLogger } from '../src/audit-log.js';
import { resolve } from 'node:path';

function parseArgs(argv) {
  const args = {
    since: undefined,
    until: undefined,
    deviceId: undefined,
    decision: undefined,
    toolName: undefined,
    format: 'table',
    path: './audit.log.jsonl',
    maxSize: 10_000_000,
    maxDays: 30,
  };

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      console.error(`Unknown argument: ${token}`);
      process.exit(1);
    }
    const name = token.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) {
      console.error(`--${name} requires a value`);
      process.exit(1);
    }
    i++;
    if (name in args) {
      args[name] = value;
    } else {
      console.error(`Unknown option: --${name}`);
      process.exit(1);
    }
  }
  return args;
}

function formatTable(entries) {
  if (entries.length === 0) {
    return 'No matching entries.';
  }

  const cols = [
    { key: 'timestamp', header: 'Timestamp', width: 24 },
    { key: 'requestId', header: 'Request ID', width: 36 },
    { key: 'toolName', header: 'Tool', width: 16 },
    { key: 'decision', header: 'Decision', width: 10 },
    { key: 'deviceId', header: 'Device', width: 12 },
    { key: 'deviceName', header: 'Name', width: 16 },
    { key: 'outcome', header: 'Outcome', width: 14 },
  ];

  const header = cols.map(c => c.header.padEnd(c.width)).join(' | ');
  const separator = cols.map(c => '-'.repeat(c.width)).join('-+-');
  const rows = entries.map(e =>
    cols.map(c => {
      const val = e[c.key] ?? '';
      return String(val).padEnd(c.width);
    }).join(' | ')
  );

  return [header, separator, ...rows].join('\n');
}

function formatJSON(entries) {
  return JSON.stringify(entries, null, 2);
}

function formatCSV(entries) {
  if (entries.length === 0) {
    return '';
  }
  const headers = ['timestamp', 'requestId', 'toolName', 'decision', 'deviceId', 'deviceName', 'outcome'];
  const rows = entries.map(e => headers.map(h => {
    const val = e[h] ?? '';
    // Escape CSV
    if (String(val).includes(',') || String(val).includes('"') || String(val).includes('\n')) {
      return `"${String(val).replace(/"/g, '""')}"`;
    }
    return String(val);
  }).join(','));
  return [headers.join(','), ...rows].join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  const logger = new AuditLogger({
    path: resolve(args.path),
    maxSize: Number(args.maxSize),
    maxDays: Number(args.maxDays),
  });

  const queryOpts = {};
  if (args.since) queryOpts.since = args.since;
  if (args.until) queryOpts.until = args.until;
  if (args.deviceId) queryOpts.deviceId = args.deviceId;
  if (args.decision) queryOpts.decision = args.decision;
  if (args.toolName) queryOpts.toolName = args.toolName;

  try {
    const entries = await logger.query(queryOpts);

    let output;
    switch (args.format) {
      case 'json':
        output = formatJSON(entries);
        break;
      case 'csv':
        output = formatCSV(entries);
        break;
      case 'table':
      default:
        output = formatTable(entries);
        break;
    }

    console.log(output);
    process.exit(0);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
}

main();