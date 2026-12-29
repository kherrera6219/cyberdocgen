import { Request } from "express";
import crypto from 'crypto';
import winston from 'winston';
import 'winston-daily-rotate-file';
import path from 'path';
import fs from 'fs';
import { sanitizeObject, sanitizeString } from './logSanitizer';
import { getRequestContext } from './requestContext';

export enum LogLevel {
  ERROR = "error",
  WARN = "warn",
  INFO = "info",
  DEBUG = "debug",
}

const LOG_LEVEL_WEIGHT = new Map<LogLevel, number>([
  [LogLevel.ERROR, 0],
  [LogLevel.WARN, 1],
  [LogLevel.INFO, 2],
  [LogLevel.DEBUG, 3],
]);

function getEffectiveLogLevel(): LogLevel {
  const envLevel = process.env.LOG_LEVEL?.toLowerCase();
  if (envLevel === 'error' || envLevel === 'warn' || envLevel === 'info' || envLevel === 'debug') {
    return envLevel as LogLevel;
  }
  return process.env.NODE_ENV === 'development' ? LogLevel.DEBUG : LogLevel.INFO;
}

function shouldEnableFileLogging(): boolean {
  if (process.env.LOG_TO_FILE === 'false' || process.env.NODE_ENV === 'test') {
    return false;
  }
  if (process.env.LOG_TO_FILE === 'true') {
    return true;
  }
  // Only enable local rotating log files in desktop local mode; cloud containers log pure JSON to stdout/stderr.
  return process.env.DEPLOYMENT_MODE?.toLowerCase() === 'local';
}

let fileLogger: winston.Logger | null = null;
let fileLoggerInitialized = false;

function getFileLogger(): winston.Logger | null {
  if (fileLoggerInitialized) {
    return fileLogger;
  }
  fileLoggerInitialized = true;

  if (!shouldEnableFileLogging()) {
    return null;
  }

  try {
    const logDir = process.env.LOCAL_DATA_PATH
      ? path.resolve(process.env.LOCAL_DATA_PATH, 'logs')
      : path.resolve(process.cwd(), 'logs');

    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }

    fileLogger = winston.createLogger({
      level: getEffectiveLogLevel(),
      format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.json()
      ),
      transports: [
        new winston.transports.DailyRotateFile({
          filename: path.join(logDir, 'cyberdocgen-%DATE%.log'),
          datePattern: 'YYYY-MM-DD',
          maxSize: '10m',
          maxFiles: '5',
          zippedArchive: true,
        }),
      ],
    });
  } catch (err) {
    // Read-only container filesystems or restricted permissions must never crash startup (OPS-03).
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `${JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'warn',
        service: 'cyberdocgen',
        message: 'File logging disabled due to filesystem error; falling back to stdout/stderr',
        error: msg,
      })}\n`
    );
    fileLogger = null;
  }

  return fileLogger;
}

function safeJsonStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(value, (_key, val) => {
    if (typeof val === 'bigint') return val.toString();
    if (typeof val === 'object' && val !== null) {
      if (seen.has(val)) return '[Circular]';
      seen.add(val);
    }
    return val;
  });
}

class Logger {
  private getColorCode(level: LogLevel): string {
    switch (level) {
      case LogLevel.ERROR: return '\x1b[31m';
      case LogLevel.WARN: return '\x1b[33m';
      case LogLevel.INFO: return '\x1b[32m';
      case LogLevel.DEBUG: return '\x1b[36m';
      default: return '';
    }
  }

  private emit(level: LogLevel, message: string, meta?: unknown, req?: Request): void {
    try {
      const effectiveLevel = getEffectiveLogLevel();
      if ((LOG_LEVEL_WEIGHT.get(level) ?? 0) > (LOG_LEVEL_WEIGHT.get(effectiveLevel) ?? 0)) {
        return;
      }

      const timestamp = new Date().toISOString();
      const logId = crypto.randomBytes(4).toString('hex');
      const isProduction = process.env.NODE_ENV === 'production';

      // Scrub PII and secrets with circular-reference safety
      const scrubbedMessage = sanitizeString(String(message));
      const scrubbedMeta = meta !== undefined ? sanitizeObject(meta) : undefined;

      // Merge AsyncLocalStorage correlation context with optional explicit req
      const asyncCtx = getRequestContext();
      const headerReqId = req?.headers?.['x-request-id'];
      const requestId =
        req?.requestId ||
        (Array.isArray(headerReqId) ? headerReqId[0] : headerReqId) ||
        asyncCtx?.requestId;
      const traceId = req?.traceId || asyncCtx?.traceId;
      const spanId = req?.spanId || asyncCtx?.spanId;
      const userId =
        req?.user?.claims?.sub ||
        (req?.user?.id !== undefined ? String(req.user.id) : undefined) ||
        req?.session?.userId ||
        asyncCtx?.userId;
      const organizationId = req?.organizationId || asyncCtx?.organizationId;
      const ip = req ? (isProduction ? '[IP_REDACTED]' : req.ip) : undefined;

      // Write to rotating file logger when enabled (local mode / opt-in)
      const activeFileLogger = getFileLogger();
      if (activeFileLogger) {
        activeFileLogger.log(level, scrubbedMessage, {
          logId,
          requestId,
          traceId,
          spanId,
          userId,
          organizationId,
          ...(scrubbedMeta !== undefined ? { meta: scrubbedMeta } : {}),
        });
      }

      // Forward to external logger (e.g. Google Cloud Logging) if configured.
      // When external logger is active in cloud production, skip duplicate stdout write to avoid amplification.
      const externalLogger = (global as Record<string, unknown>).__externalLogger as
        | { log: (lvl: string, msg: string, meta?: unknown) => void }
        | undefined;

      if (externalLogger) {
        externalLogger.log(level, scrubbedMessage, {
          logId,
          requestId,
          traceId,
          spanId,
          userId,
          organizationId,
          ...(scrubbedMeta !== undefined && typeof scrubbedMeta === 'object' && scrubbedMeta !== null
            ? (scrubbedMeta as Record<string, unknown>)
            : scrubbedMeta !== undefined
              ? { meta: scrubbedMeta }
              : {}),
        });
        if (isProduction) {
          return;
        }
      }

      // Production container/cloud output: pure single-line structured JSON (no ANSI escape codes)
      if (isProduction) {
        const jsonPayload: Record<string, unknown> = {
          timestamp,
          level,
          service: 'cyberdocgen',
          logId,
          message: scrubbedMessage,
          ...(requestId ? { requestId } : {}),
          ...(traceId ? { traceId } : {}),
          ...(spanId ? { spanId } : {}),
          ...(userId ? { userId } : {}),
          ...(organizationId ? { organizationId } : {}),
          ...(scrubbedMeta !== undefined ? { meta: scrubbedMeta } : {}),
        };
        const serialized = safeJsonStringify(jsonPayload);
        if (level === LogLevel.ERROR) {
          console.error(serialized);
        } else if (level === LogLevel.WARN) {
          console.warn(serialized);
        } else {
          console.info(serialized);
        }
        return;
      }

      // Development / Test human-readable console output
      let logMessage = `${timestamp} [${level.toUpperCase()}] ${scrubbedMessage}`;
      if (requestId) logMessage += ` [${requestId}]`;
      if (traceId && traceId !== requestId) logMessage += ` [Trace: ${traceId}]`;
      if (organizationId) logMessage += ` [Org: ${organizationId}]`;
      if (userId) logMessage += ` [User: ${userId}]`;
      if (ip) logMessage += ` [IP: ${ip}]`;

      if (
        scrubbedMeta !== undefined &&
        (typeof scrubbedMeta !== 'object' ||
          scrubbedMeta === null ||
          Object.keys(scrubbedMeta as Record<string, unknown>).length > 0)
      ) {
        logMessage += ` ${safeJsonStringify(scrubbedMeta)}`;
      }

      const colorCode = this.getColorCode(level);
      const coloredMessage = `${colorCode}${logMessage}\x1b[0m`;

      switch (level) {
        case LogLevel.ERROR:
          console.error(coloredMessage);
          break;
        case LogLevel.WARN:
          console.warn(coloredMessage);
          break;
        case LogLevel.INFO:
          console.info(coloredMessage);
          break;
        case LogLevel.DEBUG:
          console.debug(coloredMessage);
          break;
      }
    } catch {
      console.error(`Error logging failed: ${String(message)}`);
    }
  }

  error(message: string, meta?: unknown, req?: Request): void {
    this.emit(LogLevel.ERROR, message, meta, req);
  }

  warn(message: string, context?: unknown, req?: Request): void {
    this.emit(LogLevel.WARN, message, context, req);
  }

  info(message: string, context?: unknown, req?: Request): void {
    this.emit(LogLevel.INFO, message, context, req);
  }

  debug(message: string, context?: unknown, req?: Request): void {
    this.emit(LogLevel.DEBUG, message, context, req);
  }

  audit(action: string, resource: string, userId: string, details?: Record<string, unknown>, req?: Request): void {
    this.emit(LogLevel.INFO, `AUDIT: ${action} on ${resource}`, {
      action,
      resource,
      userId,
      ...details,
    }, req);
  }

  security(event: string, severity: "low" | "medium" | "high", details?: Record<string, unknown>, req?: Request): void {
    const level = severity === "high" ? LogLevel.ERROR : severity === "medium" ? LogLevel.WARN : LogLevel.INFO;
    this.emit(level, `SECURITY: ${event}`, {
      event,
      severity,
      ...details,
    }, req);
  }
}

export const logger = new Logger();

export const setExternalLogger = (extLogger: unknown) => {
  (global as Record<string, unknown>).__externalLogger = extLogger;
};

/**
 * Flush and close any open Winston file/external transports cleanly on shutdown.
 */
export async function flushLogger(): Promise<void> {
  const closeTransport = (winstonInstance: winston.Logger | null | undefined): Promise<void> => {
    if (!winstonInstance) return Promise.resolve();
    return new Promise((resolve) => {
      const timeout = setTimeout(resolve, 1500);
      timeout.unref?.();
      winstonInstance.once('finish', () => {
        clearTimeout(timeout);
        resolve();
      });
      try {
        winstonInstance.end();
      } catch {
        clearTimeout(timeout);
        resolve();
      }
    });
  };

  await closeTransport(fileLogger);
  fileLogger = null;
  fileLoggerInitialized = false;
}
