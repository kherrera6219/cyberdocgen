/**
 * Startup Logger for Electron Desktop App
 *
 * Purpose: Capture server startup logs and errors to disk for debugging without
 * blocking Electron's main/UI thread and without leaking PII or secrets.
 *
 * Security & Reliability:
 * - Async buffered fs.WriteStream (zero synchronous fs calls on stdout/stderr chunks)
 * - Safe async log rotation with bounded in-memory queue
 * - Comprehensive PII & secret redaction before disk persistence
 * - Graceful `close()` flush hook for clean app shutdown
 */

import fs from 'fs';
import path from 'path';
import { app } from 'electron';

const MAX_LOG_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_LOG_FILES = 5;
const MAX_QUEUED_CHUNKS = 4096;
const STREAM_CLOSE_TIMEOUT_MS = 2000;

const SENSITIVE_KEY_PATTERN =
  /^(?:password|passwd|pwd|secret|token|apikey|api_key|access_token|refresh_token|authorization|cookie|set-cookie|privatekey|private_key|clientsecret|client_secret|encryption_key|encryptionkey|data_integrity_secret|audit_log_secret|local_ipc_token|x-local-ipc-token|x-api-key|ssn|social_security)$/i;

interface ScrubRule {
  pattern: RegExp;
  replacement: string;
}

const LOG_SCRUB_RULES: ScrubRule[] = [
  // Anthropic API keys (must precede generic sk- rule)
  { pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g, replacement: '[REDACTED_ANTHROPIC_KEY]' },
  // OpenAI / Stripe / generic sk- keys (including sk-proj-...)
  { pattern: /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, replacement: '[REDACTED_API_KEY]' },
  // Google API keys (AIza...)
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replacement: '[REDACTED_GOOGLE_KEY]' },
  // JWTs (header.payload.signature starting with eyJ)
  { pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b/g, replacement: '[REDACTED_JWT]' },
  // Bearer tokens
  { pattern: /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, replacement: 'Bearer [REDACTED_TOKEN]' },
  // Key-value assignments in query strings, headers, logs, or JSON
  {
    pattern: /((?:password|passwd|pwd|secret|token|api_?key|access_token|refresh_token|client_?secret|authorization|x-local-ipc-token|x-api-key|cookie)\s*[:=]\s*["']?)([^"'\s,&;}\]]+)/gi,
    replacement: '$1[REDACTED]',
  },
  // US SSNs (XXX-XX-XXXX)
  { pattern: /\b\d{3}-\d{2}-\d{4}\b/g, replacement: '[REDACTED_SSN]' },
  // Email addresses
  { pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replacement: '[REDACTED_EMAIL]' },
];

/**
 * Scrub PII and credentials from a log string before writing to disk.
 */
export function scrubLogText(input: string): string {
  let scrubbed = input;
  for (const rule of LOG_SCRUB_RULES) {
    scrubbed = scrubbed.replace(rule.pattern, rule.replacement);
  }
  return scrubbed;
}

/**
 * Recursively scrub PII and sensitive keys from structured log metadata with cycle protection.
 */
export function scrubLogData(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    return scrubLogText(value);
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: scrubLogText(value.message),
      stack: value.stack ? scrubLogText(value.stack) : undefined,
    };
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => scrubLogData(item, seen));
  }

  const entries: Array<[string, unknown]> = [];
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      entries.push([key, '[REDACTED]']);
    } else {
      entries.push([key, scrubLogData(entry, seen)]);
    }
  }
  return Object.fromEntries(entries);
}

let customLogDir: string | null = null;
let writeStream: fs.WriteStream | null = null;
let currentLogPath: string | null = null;
let currentFileSize = 0;
let openingPromise: Promise<void> | null = null;
let rotatingPromise: Promise<void> | null = null;
let droppedChunks = 0;
let isClosed = false;
const pendingQueue: string[] = [];

function getLogDir(): string {
  if (customLogDir) {
    return customLogDir;
  }
  return path.join(app.getPath('userData'), 'logs');
}

function getStartupLogPath(): string {
  return path.join(getLogDir(), 'startup.log');
}

function endStreamGracefully(stream: fs.WriteStream): Promise<void> {
  return new Promise<void>((resolve) => {
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve();
    };

    const timer = setTimeout(done, STREAM_CLOSE_TIMEOUT_MS);
    timer.unref?.();

    stream.once('finish', done);
    stream.once('close', done);
    stream.once('error', done);

    try {
      stream.end();
    } catch {
      done();
    }
  });
}

async function openStreamIfNeeded(): Promise<void> {
  const targetLogPath = getStartupLogPath();
  if (writeStream && !writeStream.destroyed && currentLogPath === targetLogPath) {
    return;
  }

  if (openingPromise) {
    await openingPromise;
    return;
  }

  openingPromise = (async () => {
    try {
      const logDir = path.dirname(targetLogPath);
      await fs.promises.mkdir(logDir, { recursive: true });

      if (writeStream && !writeStream.destroyed) {
        const previous = writeStream;
        writeStream = null;
        await endStreamGracefully(previous);
      }

      try {
        const stats = await fs.promises.stat(targetLogPath);
        currentFileSize = stats.size;
      } catch {
        currentFileSize = 0;
      }

      const stream = fs.createWriteStream(targetLogPath, {
        flags: 'a',
        encoding: 'utf8',
        mode: 0o600,
      });

      stream.on('error', (err) => {
        console.error('[Startup Logger] WriteStream error:', err.message);
        if (writeStream === stream) {
          writeStream = null;
        }
      });

      writeStream = stream;
      currentLogPath = targetLogPath;
      isClosed = false;
    } catch (error) {
      console.error('[Startup Logger] Failed to initialize log stream:', error);
    } finally {
      openingPromise = null;
    }
  })();

  await openingPromise;
}

async function rotateLogsAsync(): Promise<void> {
  if (rotatingPromise) {
    await rotatingPromise;
    return;
  }

  rotatingPromise = (async () => {
    try {
      const logDir = getLogDir();
      const logPath = getStartupLogPath();

      if (writeStream) {
        const oldStream = writeStream;
        writeStream = null;
        await endStreamGracefully(oldStream);
      }

      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const archiveName = path.join(logDir, `startup-${timestamp}.log`);

      try {
        await fs.promises.rename(logPath, archiveName);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') {
          console.error('[Startup Logger] Failed to rename log for rotation:', err);
        }
      }

      currentFileSize = 0;

      // Prune old archive files asynchronously
      try {
        const entries = await fs.promises.readdir(logDir);
        const archives = entries.filter((f) => f.startsWith('startup-') && f.endsWith('.log'));
        const withStats = await Promise.all(
          archives.map(async (name) => {
            const fullPath = path.join(logDir, name);
            try {
              const stat = await fs.promises.stat(fullPath);
              return { path: fullPath, mtimeMs: stat.mtimeMs };
            } catch {
              return null;
            }
          }),
        );

        const sorted = withStats
          .filter((item): item is { path: string; mtimeMs: number } => item !== null)
          .sort((a, b) => b.mtimeMs - a.mtimeMs);

        await Promise.all(
          sorted.slice(MAX_LOG_FILES - 1).map(async (entry) => {
            try {
              await fs.promises.unlink(entry.path);
            } catch {
              // Ignore deletion errors for already-removed files
            }
          }),
        );
      } catch (err) {
        console.error('[Startup Logger] Failed to prune rotated logs:', err);
      }

      if (!isClosed) {
        await openStreamIfNeeded();
      }
    } finally {
      rotatingPromise = null;
    }
  })();

  await rotatingPromise;
}

function flushQueue(): void {
  if (isClosed || rotatingPromise || openingPromise) {
    return;
  }

  if (!writeStream || writeStream.destroyed) {
    void openStreamIfNeeded().then(() => {
      if (!isClosed && pendingQueue.length > 0) {
        flushQueue();
      }
    });
    return;
  }

  if (droppedChunks > 0) {
    const notice = `[${new Date().toISOString()}] [WARN] Startup logger dropped ${droppedChunks} buffered entries due to backpressure\n`;
    droppedChunks = 0;
    pendingQueue.unshift(notice);
  }

  while (pendingQueue.length > 0 && writeStream && !writeStream.destroyed) {
    const chunk = pendingQueue.shift()!;
    const chunkBytes = Buffer.byteLength(chunk, 'utf8');
    writeStream.write(chunk, 'utf8');
    currentFileSize += chunkBytes;

    if (currentFileSize >= MAX_LOG_SIZE_BYTES) {
      void rotateLogsAsync().then(() => {
        if (!isClosed && pendingQueue.length > 0) {
          flushQueue();
        }
      });
      return;
    }
  }
}

function enqueueChunk(chunk: string): void {
  if (isClosed) {
    return;
  }

  if (pendingQueue.length >= MAX_QUEUED_CHUNKS) {
    droppedChunks += 1;
    return;
  }

  pendingQueue.push(chunk);
  flushQueue();
}

function formatMessage(level: string, message: string, data?: unknown): string {
  const timestamp = new Date().toISOString();
  const safeMessage = scrubLogText(message);
  let formatted = `[${timestamp}] [${level}] ${safeMessage}`;

  if (data !== undefined) {
    try {
      const scrubbedData = scrubLogData(data);
      formatted += '\n' + JSON.stringify(scrubbedData, null, 2);
    } catch {
      formatted += '\n' + scrubLogText(String(data));
    }
  }

  return formatted + '\n';
}

function writeLog(level: string, message: string, data?: unknown): void {
  try {
    const formatted = formatMessage(level, message, data);
    enqueueChunk(formatted);

    if (process.env.NODE_ENV === 'development') {
      console.log(`[Startup] ${formatted.trim()}`);
    }
  } catch (error) {
    console.error('[Startup Logger] Failed to write log:', error);
  }
}

export const startupLogger = {
  /**
   * Optional override for log directory (e.g., after canonicalizing userData path).
   */
  setLogDir(dirPath: string): void {
    customLogDir = path.resolve(dirPath);
  },

  info(message: string, data?: unknown): void {
    writeLog('INFO', message, data);
  },

  warn(message: string, data?: unknown): void {
    writeLog('WARN', message, data);
  },

  error(message: string, data?: unknown): void {
    writeLog('ERROR', message, data);
    console.error('[Startup Error]', scrubLogText(message), data !== undefined ? scrubLogData(data) : '');
  },

  debug(message: string, data?: unknown): void {
    if (process.env.NODE_ENV === 'development') {
      writeLog('DEBUG', message, data);
    }
  },

  serverOutput(data: Buffer | string): void {
    const message = data.toString().trim();
    if (message) {
      writeLog('SERVER', message);
    }
  },

  serverError(data: Buffer | string): void {
    const message = data.toString().trim();
    if (message) {
      writeLog('SERVER_ERROR', message);
    }
  },

  getLogPath(): string {
    return getStartupLogPath();
  },

  async clear(): Promise<void> {
    try {
      if (openingPromise) {
        await openingPromise;
      }
      if (rotatingPromise) {
        await rotatingPromise;
      }
      if (writeStream) {
        const stream = writeStream;
        writeStream = null;
        await endStreamGracefully(stream);
      }
      pendingQueue.length = 0;
      currentFileSize = 0;
      const logPath = getStartupLogPath();
      try {
        await fs.promises.unlink(logPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err;
        }
      }
    } catch (error) {
      console.error('[Startup Logger] Failed to clear log:', error);
    }
  },

  startSession(): void {
    isClosed = false;
    const separator = '\n' + '='.repeat(80) + '\n';
    const header = `NEW SESSION STARTED: ${new Date().toISOString()}`;
    enqueueChunk(separator + header + separator);
  },

  /**
   * Flush all pending buffered log writes and close the underlying WriteStream cleanly.
   */
  async close(): Promise<void> {
    try {
      if (openingPromise) {
        await openingPromise;
      }
      if (rotatingPromise) {
        await rotatingPromise;
      }
      if (!writeStream && pendingQueue.length > 0 && !isClosed) {
        await openStreamIfNeeded();
      }

      // Drain remaining buffered chunks before closing
      while (pendingQueue.length > 0 && writeStream && !writeStream.destroyed) {
        const chunk = pendingQueue.shift()!;
        writeStream.write(chunk, 'utf8');
        currentFileSize += Buffer.byteLength(chunk, 'utf8');
      }

      isClosed = true;

      if (writeStream) {
        const stream = writeStream;
        writeStream = null;
        await endStreamGracefully(stream);
      }
    } catch (error) {
      console.error('[Startup Logger] Failed to close log stream cleanly:', error);
    }
  },
};
