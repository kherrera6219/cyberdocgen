/**
 * Sentry Error Monitoring - Backend Initialization (OBS-02)
 *
 * Captures unhandled exceptions and provides error tracking for the server.
 * Configure SENTRY_DSN environment variable to enable.
 */
import * as Sentry from "@sentry/node";
import type { Express, ErrorRequestHandler, RequestHandler } from "express";
import { logger } from "../utils/logger";
import { AppError } from "../utils/routeHelpers";
import { sanitizeObject } from "../utils/logSanitizer";

let sentryInitialized = false;

const SENSITIVE_HEADER_NAMES = [
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-csrf-token",
  "x-metrics-key",
  "x-local-ipc-token",
];

function scrubSentryEvent<T extends { request?: { headers?: Record<string, unknown>; data?: unknown; cookies?: unknown }; extra?: Record<string, unknown> }>(event: T): T {
  if (event.request) {
    if (event.request.headers) {
      const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);
      const cleanedHeaders = Object.create(null) as Record<string, unknown>;
      for (const [key, value] of Object.entries(event.request.headers)) {
        if (forbiddenKeys.has(key)) {
          continue;
        }
        const safeValue = SENSITIVE_HEADER_NAMES.includes(key.toLowerCase()) ? "[REDACTED]" : value;
        Reflect.set(cleanedHeaders, key, safeValue);
      }
      event.request.headers = cleanedHeaders;
    }
    if (event.request.cookies) {
      event.request.cookies = "[REDACTED]";
    }
    if (event.request.data !== undefined) {
      event.request.data = sanitizeObject(event.request.data);
    }
  }
  if (event.extra) {
    event.extra = sanitizeObject(event.extra);
  }
  return event;
}

export function initializeSentry(): void {
  if (sentryInitialized) {
    return;
  }

  const dsn = process.env.SENTRY_DSN?.trim();
  if (!dsn) {
    logger.info("Sentry DSN not configured, error monitoring disabled");
    return;
  }

  Sentry.init({
    dsn,
    environment: process.env.NODE_ENV || "development",
    release: process.env.APP_VERSION || process.env.npm_package_version || "2.4.0",

    tracesSampleRate: process.env.NODE_ENV === "production" ? 0.1 : 1.0,

    // Narrow filter: only drop expected typed AppError 401/404 responses (never drop ECONNRESET or upstream errors)
    beforeSend(event, hint) {
      const error = hint?.originalException;
      if (error instanceof AppError && (error.statusCode === 401 || error.statusCode === 404)) {
        return null;
      }
      return scrubSentryEvent(event);
    },

    beforeSendTransaction(event) {
      return scrubSentryEvent(event);
    },
  });

  sentryInitialized = true;

  logger.info("Sentry error monitoring initialized", {
    environment: process.env.NODE_ENV,
    release: process.env.APP_VERSION || process.env.npm_package_version || "2.4.0",
  });
}

/**
 * Mount Sentry's Express error handler AFTER all routes and BEFORE the final JSON error handler.
 */
export function setupSentryExpressErrorHandler(app: Express): void {
  if (!process.env.SENTRY_DSN?.trim()) {
    return;
  }
  Sentry.setupExpressErrorHandler(app);
}

/**
 * Capture an exception manually
 */
export function captureException(error: Error, context?: Record<string, unknown>): void {
  if (!process.env.SENTRY_DSN?.trim()) return;

  Sentry.captureException(error, {
    extra: context ? sanitizeObject(context) : undefined,
  });
}

/**
 * Capture a message for tracking
 */
export function captureMessage(
  message: string,
  level: "info" | "warning" | "error" = "info"
): void {
  if (!process.env.SENTRY_DSN?.trim()) return;

  Sentry.captureMessage(message, level);
}

/**
 * Set user context for error tracking
 */
export function setUserContext(userId: string, email?: string, organizationId?: string): void {
  if (!process.env.SENTRY_DSN?.trim()) return;

  Sentry.setUser({
    id: userId,
    email,
    ...(organizationId ? { segment: organizationId } : {}),
  });
}

/**
 * Clear user context (on logout)
 */
export function clearUserContext(): void {
  if (!process.env.SENTRY_DSN?.trim()) return;

  Sentry.setUser(null);
}

/**
 * Flush pending Sentry events during graceful shutdown.
 */
export async function closeSentry(timeoutMs: number = 2000): Promise<boolean> {
  if (!sentryInitialized) return true;
  try {
    return await Sentry.close(timeoutMs);
  } catch {
    return false;
  }
}

/**
 * Express error handler middleware compatible with @sentry/node v10 and Express 4.
 */
export const sentryErrorHandler: ErrorRequestHandler =
  Sentry.expressErrorHandler() as unknown as ErrorRequestHandler;

/**
 * Express request handler middleware (kept for backward compatibility; Sentry v10 instruments automatically).
 */
export const sentryRequestHandler: RequestHandler = (_req, _res, next) => {
  next();
};

export { Sentry };
