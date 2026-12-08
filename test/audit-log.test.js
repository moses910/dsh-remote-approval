/**
 * Tests for AuditLogger class.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promises as fs } from 'node:fs';
import { AuditLogger } from '../src/audit-log.js';
import { withDeadline } from './helpers.js';

const TEST_TIMEOUT = 5000;

function createTempLogDir() {
  const dir = join(tmpdir(), `audit-log-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  return dir;
}

function createLogger(dir, options = {}) {
  return new AuditLogger({ path: join(dir, 'audit.log.jsonl'), ...options });
}

async function cleanupDir(dir) {
  try {
    await fs.rm(dir, { recursive: true, force: true });
  } catch {}
}

test('AuditLogger: basic log and query', async () => {
  const dir = createTempLogDir();
  const logger = createLogger(dir);

  try {
    const entry = {
      timestamp: new Date().toISOString(),
      requestId: 'req-1',
      toolName: 'test-tool',
      decision: 'approve',
      deviceId: 'device-1',
      deviceName: 'Test Device',
      outcome: 'allowed-once',
    };

    await withDeadline(logger.log(entry), TEST_TIMEOUT);
    const results = await withDeadline(logger.query(), TEST_TIMEOUT);

    assert.equal(results.length, 1);
    assert.deepEqual(results[0], entry);
  } finally {
    await cleanupDir(dir);
  }
});

test('AuditLogger: query filters by deviceId', async () => {
  const dir = createTempLogDir();
  const logger = createLogger(dir);

  try {
    const baseTime = new Date('2024-01-01T00:00:00.000Z');

    await withDeadline(logger.log({
      timestamp: new Date(baseTime.getTime() + 1000).toISOString(),
      requestId: 'req-1',
      decision: 'approve',
      deviceId: 'device-1',
      outcome: 'allowed-once',
    }), TEST_TIMEOUT);

    await withDeadline(logger.log({
      timestamp: new Date(baseTime.getTime() + 2000).toISOString(),
      requestId: 'req-2',
      decision: 'deny',
      deviceId: 'device-2',
      outcome: 'rejected',
    }), TEST_TIMEOUT);

    const results = await withDeadline(logger.query({ deviceId: 'device-1' }), TEST_TIMEOUT);
    assert.equal(results.length, 1);
    assert.equal(results[0].requestId, 'req-1');
  } finally {
    await cleanupDir(dir);
  }
});

test('AuditLogger: query filters by decision', async () => {
  const dir = createTempLogDir();
  const logger = createLogger(dir);

  try {
    const baseTime = new Date('2024-01-01T00:00:00.000Z');

    await withDeadline(logger.log({
      timestamp: new Date(baseTime.getTime() + 1000).toISOString(),
      requestId: 'req-1',
      decision: 'approve',
      deviceId: 'device-1',
      outcome: 'allowed-once',
    }), TEST_TIMEOUT);

    await withDeadline(logger.log({
      timestamp: new Date(baseTime.getTime() + 2000).toISOString(),
      requestId: 'req-2',
      decision: 'deny',
      deviceId: 'device-1',
      outcome: 'rejected',
    }), TEST_TIMEOUT);

    const results = await withDeadline(logger.query({ decision: 'deny' }), TEST_TIMEOUT);
    assert.equal(results.length, 1);
    assert.equal(results[0].decision, 'deny');
  } finally {
    await cleanupDir(dir);
  }
});

test('AuditLogger: query filters by toolName', async () => {
  const dir = createTempLogDir();
  const logger = createLogger(dir);

  try {
    const baseTime = new Date('2024-01-01T00:00:00.000Z');

    await withDeadline(logger.log({
      timestamp: new Date(baseTime.getTime() + 1000).toISOString(),
      requestId: 'req-1',
      toolName: 'tool-a',
      decision: 'approve',
      deviceId: 'device-1',
      outcome: 'allowed-once',
    }), TEST_TIMEOUT);

    await withDeadline(logger.log({
      timestamp: new Date(baseTime.getTime() + 2000).toISOString(),
      requestId: 'req-2',
      toolName: 'tool-b',
      decision: 'approve',
      deviceId: 'device-1',
      outcome: 'allowed-once',
    }), TEST_TIMEOUT);

    const results = await withDeadline(logger.query({ toolName: 'tool-a' }), TEST_TIMEOUT);
    assert.equal(results.length, 1);
    assert.equal(results[0].toolName, 'tool-a');
  } finally {
    await cleanupDir(dir);
  }
});

test('AuditLogger: query filters by since/until time range', async () => {
  const dir = createTempLogDir();
  const logger = createLogger(dir);

  try {
    const baseTime = new Date('2024-01-01T00:00:00.000Z');

    await withDeadline(logger.log({
      timestamp: new Date(baseTime.getTime() + 1000).toISOString(),
      requestId: 'req-1',
      decision: 'approve',
      deviceId: 'device-1',
      outcome: 'allowed-once',
    }), TEST_TIMEOUT);

    await withDeadline(logger.log({
      timestamp: new Date(baseTime.getTime() + 2000).toISOString(),
      requestId: 'req-2',
      decision: 'approve',
      deviceId: 'device-1',
      outcome: 'allowed-once',
    }), TEST_TIMEOUT);

    await withDeadline(logger.log({
      timestamp: new Date(baseTime.getTime() + 3000).toISOString(),
      requestId: 'req-3',
      decision: 'approve',
      deviceId: 'device-1',
      outcome: 'allowed-once',
    }), TEST_TIMEOUT);

    const since = new Date(baseTime.getTime() + 1500).toISOString();
    const until = new Date(baseTime.getTime() + 2500).toISOString();
    const results = await withDeadline(logger.query({ since, until }), TEST_TIMEOUT);

    assert.equal(results.length, 1);
    assert.equal(results[0].requestId, 'req-2');
  } finally {
    await cleanupDir(dir);
  }
});

test('AuditLogger: results sorted by timestamp ascending', async () => {
  const dir = createTempLogDir();
  const logger = createLogger(dir);

  try {
    const baseTime = new Date('2024-01-01T00:00:00.000Z');

    // Log in reverse order
    await withDeadline(logger.log({
      timestamp: new Date(baseTime.getTime() + 3000).toISOString(),
      requestId: 'req-3',
      decision: 'approve',
      deviceId: 'device-1',
      outcome: 'allowed-once',
    }), TEST_TIMEOUT);

    await withDeadline(logger.log({
      timestamp: new Date(baseTime.getTime() + 1000).toISOString(),
      requestId: 'req-1',
      decision: 'approve',
      deviceId: 'device-1',
      outcome: 'allowed-once',
    }), TEST_TIMEOUT);

    await withDeadline(logger.log({
      timestamp: new Date(baseTime.getTime() + 2000).toISOString(),
      requestId: 'req-2',
      decision: 'approve',
      deviceId: 'device-1',
      outcome: 'allowed-once',
    }), TEST_TIMEOUT);

    const results = await withDeadline(logger.query(), TEST_TIMEOUT);
    assert.equal(results.length, 3);
    assert.equal(results[0].requestId, 'req-1');
    assert.equal(results[1].requestId, 'req-2');
    assert.equal(results[2].requestId, 'req-3');
  } finally {
    await cleanupDir(dir);
  }
});

test('AuditLogger: size-based rotation', async () => {
  const dir = createTempLogDir();
  const logger = createLogger(dir, { maxSize: 100 }); // Very small for testing

  try {
    const baseTime = new Date('2024-01-01T00:00:00.000Z');

    // Write entries that will exceed maxSize
    for (let i = 0; i < 10; i++) {
      await withDeadline(logger.log({
        timestamp: new Date(baseTime.getTime() + i * 1000).toISOString(),
        requestId: `req-${i}`,
        decision: 'approve',
        deviceId: 'device-1',
        outcome: 'allowed-once',
        // Add some data to make entries larger
        data: 'x'.repeat(20),
      }), TEST_TIMEOUT);
    }

    const files = await withDeadline(logger.listFiles(), TEST_TIMEOUT);
    assert.ok(files.length >= 2, 'Should have rotated to at least 2 files');

    // Query should still return all entries from both files
    const results = await withDeadline(logger.query(), TEST_TIMEOUT);
    assert.equal(results.length, 10);
  } finally {
    await cleanupDir(dir);
  }
});

test('AuditLogger: rotated file naming pattern', async () => {
  const dir = createTempLogDir();
  const logger = createLogger(dir, { maxSize: 100 });

  try {
    const now = new Date();
    const baseTime = now;

    for (let i = 0; i < 5; i++) {
      await withDeadline(logger.log({
        timestamp: new Date(baseTime.getTime() + i * 1000).toISOString(),
        requestId: `req-${i}`,
        decision: 'approve',
        deviceId: 'device-1',
        outcome: 'allowed-once',
        data: 'x'.repeat(20),
      }), TEST_TIMEOUT);
    }

    const files = await withDeadline(logger.listFiles(), TEST_TIMEOUT);
    const rotatedFiles = files.filter(f => f !== logger.currentPath);

    for (const file of rotatedFiles) {
      const fileName = file.split(/[\\/]/).pop();
      assert.ok(AuditLogger.isRotatedFile(fileName), `File ${fileName} should match rotated pattern`);
      const date = AuditLogger.dateFromRotatedFile(fileName);
      assert.ok(date instanceof Date, `Should extract valid date from ${fileName}`);
      assert.equal(date.getFullYear(), now.getFullYear());
      assert.equal(date.getMonth(), now.getMonth());
      assert.equal(date.getDate(), now.getDate());
    }
  } finally {
    await cleanupDir(dir);
  }
});

test('AuditLogger: manual rotate()', async () => {
  const dir = createTempLogDir();
  const logger = createLogger(dir);

  try {
    const baseTime = new Date('2024-01-01T00:00:00.000Z');

    // Write an entry first so there's content to rotate
    await withDeadline(logger.log({
      timestamp: new Date(baseTime.getTime() + 1000).toISOString(),
      requestId: 'req-1',
      decision: 'approve',
      deviceId: 'device-1',
      outcome: 'allowed-once',
    }), TEST_TIMEOUT);

    // Verify current file exists before rotation
    const currentExists = await fs.access(logger.currentPath).then(() => true).catch(() => false);
    assert.ok(currentExists, 'Current log file should exist before rotation');

    await withDeadline(logger.rotate(), TEST_TIMEOUT);

    // After rotation, only rotated file exists. New current file is created on next log().
    const filesAfterRotate = await withDeadline(logger.listFiles(), TEST_TIMEOUT);
    const rotatedFiles = filesAfterRotate.filter(f => f !== logger.currentPath);
    assert.ok(rotatedFiles.length >= 1, 'Should have at least one rotated file');

    // New logs go to new current file
    await withDeadline(logger.log({
      timestamp: new Date(baseTime.getTime() + 2000).toISOString(),
      requestId: 'req-2',
      decision: 'approve',
      deviceId: 'device-1',
      outcome: 'allowed-once',
    }), TEST_TIMEOUT);

    const filesAfterNewLog = await withDeadline(logger.listFiles(), TEST_TIMEOUT);
    assert.ok(filesAfterNewLog.length >= 2, 'Should have current + rotated file after new log');

    const results = await withDeadline(logger.query(), TEST_TIMEOUT);
    assert.equal(results.length, 2);
  } finally {
    await cleanupDir(dir);
  }
});

test('AuditLogger: retention deletes old rotated files', async () => {
  const dir = createTempLogDir();
  const logger = createLogger(dir, { maxDays: 30 }); // Use 30 days to avoid flakiness

  try {
    const logDir = logger.logDirectory;
    // Ensure directory exists by writing a dummy entry first
    await withDeadline(logger.log({
      timestamp: new Date().toISOString(),
      requestId: 'req-init',
      decision: 'approve',
      deviceId: 'device-1',
      outcome: 'allowed-once',
    }), TEST_TIMEOUT);

    const now = new Date();
    const oldDate = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000); // 60 days ago (older than 30)
    const oldFileName = AuditLogger.rotatedFileName(oldDate);
    const oldFilePath = join(logDir, oldFileName);

    // Create an old rotated file manually
    await fs.writeFile(oldFilePath, `{"timestamp":"${oldDate.toISOString()}","requestId":"old","decision":"approve","deviceId":"d1","outcome":"allowed-once"}\n`, 'utf8');

    const recentDate = new Date(now.getTime() - 12 * 60 * 60 * 1000); // 12 hours ago (within 30 days)
    const recentFileName = AuditLogger.rotatedFileName(recentDate);
    const recentFilePath = join(logDir, recentFileName);
    await fs.writeFile(recentFilePath, `{"timestamp":"${recentDate.toISOString()}","requestId":"recent","decision":"approve","deviceId":"d1","outcome":"allowed-once"}\n`, 'utf8');

    // Trigger cleanup by rotating
    await withDeadline(logger.log({
      timestamp: new Date().toISOString(),
      requestId: 'req-new',
      decision: 'approve',
      deviceId: 'device-1',
      outcome: 'allowed-once',
    }), TEST_TIMEOUT);

    await withDeadline(logger.rotate(), TEST_TIMEOUT);

    const files = await withDeadline(logger.listFiles(), TEST_TIMEOUT);
    const fileNames = files.map(f => f.split(/[\\/]/).pop());

    // Old file should be deleted, recent should remain
    assert.ok(!fileNames.includes(oldFileName), `Old file ${oldFileName} should be deleted`);
    assert.ok(fileNames.includes(recentFileName), `Recent file ${recentFileName} should remain`);
  } finally {
    await cleanupDir(dir);
  }
});

test('AuditLogger: concurrent writes are serialized', async () => {
  const dir = createTempLogDir();
  const logger = createLogger(dir);

  try {
    const baseTime = new Date('2024-01-01T00:00:00.000Z');
    const promises = [];

    for (let i = 0; i < 50; i++) {
      promises.push(withDeadline(logger.log({
        timestamp: new Date(baseTime.getTime() + i * 1000).toISOString(),
        requestId: `req-${i}`,
        decision: 'approve',
        deviceId: 'device-1',
        outcome: 'allowed-once',
      }), TEST_TIMEOUT));
    }

    await Promise.all(promises);

    const results = await withDeadline(logger.query(), TEST_TIMEOUT);
    assert.equal(results.length, 50);

    // Verify all entries are valid JSON (no corruption)
    for (const entry of results) {
      assert.ok(entry.requestId.startsWith('req-'));
      assert.ok(['approve', 'deny', 'timeout', 'cancelled'].includes(entry.decision));
    }
  } finally {
    await cleanupDir(dir);
  }
});

test('AuditLogger: query returns empty array for non-existent directory', async () => {
  const dir = join(tmpdir(), `audit-log-empty-${Date.now()}`);
  const logger = createLogger(dir);

  try {
    const results = await withDeadline(logger.query(), TEST_TIMEOUT);
    assert.deepEqual(results, []);
  } finally {
    await cleanupDir(dir);
  }
});

test('AuditLogger: query handles malformed JSONL lines gracefully', async () => {
  const dir = createTempLogDir();
  const logger = createLogger(dir);

  try {
    // Write a valid entry
    await withDeadline(logger.log({
      timestamp: new Date('2024-01-01T00:00:00.000Z').toISOString(),
      requestId: 'req-1',
      decision: 'approve',
      deviceId: 'device-1',
      outcome: 'allowed-once',
    }), TEST_TIMEOUT);

    // Manually append a malformed line
    await fs.appendFile(logger.currentPath, 'not valid json\n', 'utf8');

    const results = await withDeadline(logger.query(), TEST_TIMEOUT);
    assert.equal(results.length, 1);
    assert.equal(results[0].requestId, 'req-1');
  } finally {
    await cleanupDir(dir);
  }
});

test('AuditLogger: static rotatedFileName and dateFromRotatedFile', () => {
  const date = new Date('2024-12-25T12:34:56.789Z');
  const fileName = AuditLogger.rotatedFileName(date);
  assert.equal(fileName, 'audit-2024-12-25.log.jsonl');

  const fileNameWithSeq = AuditLogger.rotatedFileName(date, 2);
  assert.equal(fileNameWithSeq, 'audit-2024-12-25-2.log.jsonl');

  const parsed = AuditLogger.dateFromRotatedFile(fileName);
  assert.ok(parsed instanceof Date);
  assert.equal(parsed.getFullYear(), 2024);
  assert.equal(parsed.getMonth(), 11); // December (0-indexed)
  assert.equal(parsed.getDate(), 25);

  const parsedWithSeq = AuditLogger.dateFromRotatedFile(fileNameWithSeq);
  assert.ok(parsedWithSeq instanceof Date);
  assert.equal(parsedWithSeq.getFullYear(), 2024);
  assert.equal(parsedWithSeq.getMonth(), 11);
  assert.equal(parsedWithSeq.getDate(), 25);

  assert.equal(AuditLogger.sequenceFromRotatedFile(fileName), 0);
  assert.equal(AuditLogger.sequenceFromRotatedFile(fileNameWithSeq), 2);

  assert.ok(AuditLogger.isRotatedFile('audit-2024-01-01.log.jsonl'));
  assert.ok(AuditLogger.isRotatedFile('audit-2024-01-01-1.log.jsonl'));
  assert.ok(AuditLogger.isRotatedFile('audit-2024-01-01-5.log.jsonl'));
  assert.ok(!AuditLogger.isRotatedFile('audit.log.jsonl'));
  assert.ok(!AuditLogger.isRotatedFile('other-file.txt'));
});

test('AuditLogger: default options', () => {
  const logger = new AuditLogger();
  assert.equal(logger.currentPath, resolve('./audit.log.jsonl'));
  assert.equal(logger.logDirectory, resolve('.'));
});

test('AuditLogger: custom path resolves correctly', () => {
  const logger = new AuditLogger({ path: './custom/path/audit.log.jsonl' });
  assert.equal(logger.currentPath, resolve('./custom/path/audit.log.jsonl'));
  assert.equal(logger.logDirectory, resolve('./custom/path'));
});