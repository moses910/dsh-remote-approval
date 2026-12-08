/**
 * Audit logging with daily rotation, size-based rotation, and retention.
 */

import { promises as fs } from 'node:fs';
import { dirname, basename, join, resolve } from 'node:path';

/**
 * @typedef {object} AuditEntry
 * @property {string} timestamp - ISO 8601 timestamp
 * @property {string} requestId - Unique request identifier
 * @property {string} [toolName] - Tool name associated with the request
 * @property {'approve'|'deny'|'timeout'|'cancelled'} decision - The decision made
 * @property {string} deviceId - Device identifier
 * @property {string} [deviceName] - Human-readable device name
 * @property {'allowed-once'|'rejected'|'cancelled'|'unavailable'} outcome - The outcome
 */

/**
 * @typedef {object} AuditLoggerOptions
 * @property {string} [path='./audit.log.jsonl'] - Path to the current log file
 * @property {number} [maxSize=10_000_000] - Maximum size in bytes before rotation
 * @property {number} [maxDays=30] - Maximum days to retain rotated logs
 */

/**
 * @typedef {object} QueryOptions
 * @property {string} [since] - ISO timestamp filter (inclusive)
 * @property {string} [until] - ISO timestamp filter (inclusive)
 * @property {string} [deviceId] - Filter by device ID
 * @property {'approve'|'deny'|'timeout'|'cancelled'} [decision] - Filter by decision
 * @property {string} [toolName] - Filter by tool name
 */

class AsyncMutex {
  #queue = Promise.resolve();

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  lock(fn) {
    let result;
    this.#queue = this.#queue.then(async () => {
      result = await fn();
    });
    return this.#queue.then(() => result);
  }
}

export class AuditLogger {
  /**
   * @param {AuditLoggerOptions} options
   */
  constructor({ path = './audit.log.jsonl', maxSize = 10_000_000, maxDays = 30 } = {}) {
    this.#path = resolve(path);
    this.#maxSize = maxSize;
    this.#maxDays = maxDays;
    this.#mutex = new AsyncMutex();
    this.#dir = dirname(this.#path);
    this.#currentFileName = basename(this.#path);
  }

  #path;
  #maxSize;
  #maxDays;
  #mutex;
  #dir;
  #currentFileName;

  /**
   * Get the current log file path.
   * @returns {string}
   */
  get currentPath() {
    return this.#path;
  }

  /**
   * Get the directory where log files are stored.
   * @returns {string}
   */
  get logDirectory() {
    return this.#dir;
  }

  /**
   * Generate a rotated file name for a given date.
   * For size-based rotations within the same day, a sequence number is appended.
   * @param {Date} date
   * @param {number} [sequence=0]
   * @returns {string}
   */
  static rotatedFileName(date, sequence = 0) {
    const yyyy = date.getFullYear();
    const mm = String(date.getMonth() + 1).padStart(2, '0');
    const dd = String(date.getDate()).padStart(2, '0');
    if (sequence === 0) {
      return `audit-${yyyy}-${mm}-${dd}.log.jsonl`;
    }
    return `audit-${yyyy}-${mm}-${dd}-${sequence}.log.jsonl`;
  }

  /**
   * Get the full path for a rotated file name.
   * @param {string} fileName
   * @returns {string}
   */
  #rotatedPath(fileName) {
    return join(this.#dir, fileName);
  }

  /**
   * Check if a file name is a rotated audit log file (including sequence variants).
   * @param {string} fileName
   * @returns {boolean}
   */
  static isRotatedFile(fileName) {
    return /^audit-\d{4}-\d{2}-\d{2}(-\d+)?\.log\.jsonl$/.test(fileName);
  }

  /**
   * Extract the date from a rotated file name.
   * @param {string} fileName
   * @returns {Date|null}
   */
  static dateFromRotatedFile(fileName) {
    const match = fileName.match(/^audit-(\d{4})-(\d{2})-(\d{2})(?:-\d+)?\.log\.jsonl$/);
    if (!match) return null;
    const [, yyyy, mm, dd] = match;
    return new Date(Number(yyyy), Number(mm) - 1, Number(dd));
  }

  /**
   * Get the sequence number from a rotated file name.
   * @param {string} fileName
   * @returns {number}
   */
  static sequenceFromRotatedFile(fileName) {
    const match = fileName.match(/^audit-\d{4}-\d{2}-\d{2}-(\d+)\.log\.jsonl$/);
    return match ? Number(match[1]) : 0;
  }

  /**
   * Ensure the log directory exists.
   * @returns {Promise<void>}
   */
  async #ensureDir() {
    await fs.mkdir(this.#dir, { recursive: true });
  }

  /**
   * Get the size of the current log file.
   * @returns {Promise<number>}
   */
  async #currentFileSize() {
    try {
      const stat = await fs.stat(this.#path);
      return stat.size;
    } catch {
      return 0;
    }
  }

  /**
   * Rotate the current log file to a dated file.
   * @returns {Promise<void>}
   */
  async #rotate() {
    const now = new Date();
    // Find the next available sequence number for today
    let sequence = 0;
    let rotatedName;
    let rotatedPath;
    do {
      rotatedName = AuditLogger.rotatedFileName(now, sequence);
      rotatedPath = this.#rotatedPath(rotatedName);
      try {
        await fs.access(rotatedPath);
        sequence++;
      } catch {
        break; // File doesn't exist, use this name
      }
    } while (true);

    // Rename current file to rotated name
    try {
      await fs.rename(this.#path, rotatedPath);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }

    // Run retention cleanup after rotation
    await this.#cleanupOldFiles();
  }

  /**
   * Delete rotated log files older than maxDays.
   * @returns {Promise<void>}
   */
  async #cleanupOldFiles() {
    const cutoff = Date.now() - this.#maxDays * 24 * 60 * 60 * 1000;

    try {
      const files = await fs.readdir(this.#dir);
      for (const file of files) {
        if (!AuditLogger.isRotatedFile(file)) continue;
        const date = AuditLogger.dateFromRotatedFile(file);
        if (!date) continue;
        if (date.getTime() < cutoff) {
          await fs.unlink(this.#rotatedPath(file)).catch(() => {});
        }
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  /**
   * Check if rotation is needed and perform it.
   * @returns {Promise<void>}
   */
  async #maybeRotate() {
    const size = await this.#currentFileSize();
    if (size >= this.#maxSize) {
      await this.#rotate();
    }
  }

  /**
   * Write a single audit entry to the log.
   * @param {AuditEntry} entry
   * @returns {Promise<void>}
   */
  async log(entry) {
    await this.#mutex.lock(async () => {
      await this.#ensureDir();
      await this.#maybeRotate();

      const line = JSON.stringify(entry) + '\n';
      await fs.appendFile(this.#path, line, 'utf8');
    });
  }

  /**
   * Query audit entries with optional filters.
   * @param {QueryOptions} options
   * @returns {Promise<AuditEntry[]>}
   */
  async query({ since, until, deviceId, decision, toolName } = {}) {
    const sinceTime = since ? new Date(since).getTime() : -Infinity;
    const untilTime = until ? new Date(until).getTime() : Infinity;

    const results = [];

    try {
      const files = await fs.readdir(this.#dir);

      // Collect all log files (current + rotated)
      const logFiles = [];
      for (const file of files) {
        if (file === this.#currentFileName || AuditLogger.isRotatedFile(file)) {
          logFiles.push(this.#rotatedPath(file));
        }
      }

      // Read and parse each file
      for (const filePath of logFiles) {
        try {
          const content = await fs.readFile(filePath, 'utf8');
          const lines = content.trim().split('\n').filter(Boolean);

          for (const line of lines) {
            try {
              const entry = JSON.parse(line);

              // Apply filters
              const entryTime = new Date(entry.timestamp).getTime();
              if (entryTime < sinceTime || entryTime > untilTime) continue;
              if (deviceId && entry.deviceId !== deviceId) continue;
              if (decision && entry.decision !== decision) continue;
              if (toolName && entry.toolName !== toolName) continue;

              results.push(entry);
            } catch {
              // Skip malformed lines
            }
          }
        } catch {
          // Skip unreadable files
        }
      }
    } catch {
      // Return empty array if directory doesn't exist
    }

    // Sort by timestamp ascending
    results.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());
    return results;
  }

  /**
   * Manually trigger rotation and cleanup.
   * @returns {Promise<void>}
   */
  async rotate() {
    await this.#mutex.lock(async () => {
      await this.#rotate();
    });
  }

  /**
   * Get list of all log files (current + rotated).
   * @returns {Promise<string[]>}
   */
  async listFiles() {
    try {
      const files = await fs.readdir(this.#dir);
      return files
        .filter(f => f === this.#currentFileName || AuditLogger.isRotatedFile(f))
        .map(f => this.#rotatedPath(f))
        .sort();
    } catch {
      return [];
    }
  }
}