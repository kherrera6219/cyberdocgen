/**
 * Sentry Error Monitoring - Frontend Initialization
 *
 * Captures unhandled exceptions and provides error tracking for the React app.
 * Supports runtime configuration via GET /api/config (`sentryDsn`) with
 * fallback to build-time `VITE_SENTRY_DSN`.
 */
import * as Sentry from "@sentry/react";

const SENSITIVE_HEADER_KEYS = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "x-csrf-token",
  "x-api-key",
  "x-metrics-key",
  "x-mfa-token",
]);

const SENSITIVE_FIELD_PATTERN =
  /password|passwd|secret|token|apikey|api_key|authorization|cookie|ssn|credit.?card/i;

let sentryInitialized = false;

export interface SentryRuntimeOptions {
  dsn?: string | null;
  environment?: string;
  release?: string;
}

function scrubRecord(input: unknown, depth = 0): unknown {
  if (depth > 4 || input === null || input === undefined) {
    return input;
  }

  if (typeof input === "string") {
    return input
      .replace(/(token|secret|password|apikey|api_key)=[^&\s]+/gi, "$1=[REDACTED]")
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
  }

  if (Array.isArray(input)) {
    return input.map((item) => scrubRecord(item, depth + 1));
  }

  if (typeof input === "object") {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
      if (
        SENSITIVE_HEADER_KEYS.has(key.toLowerCase()) ||
        SENSITIVE_FIELD_PATTERN.test(key)
      ) {
        result[key] = "[REDACTED]";
      } else {
        result[key] = scrubRecord(value, depth + 1);
      }
    }
    return result;
  }

  return input;
}

export function initializeSentry(runtimeOptions?: SentryRuntimeOptions): void {
  if (sentryInitialized) {
    return;
  }

  const dsn =
    (runtimeOptions?.dsn && runtimeOptions.dsn.trim()) ||
    import.meta.env.VITE_SENTRY_DSN;

  if (!dsn) {
    if (import.meta.env.DEV) {
      console.info("[Sentry] DSN not configured, error monitoring disabled");
    }
    return;
  }

  Sentry.init({
    dsn,
    environment: runtimeOptions?.environment || import.meta.env.MODE || "development",
    release: runtimeOptions?.release || import.meta.env.VITE_APP_VERSION || "2.4.0",

    // Performance monitoring
    tracesSampleRate: import.meta.env.PROD ? 0.1 : 1.0,

    // Session replay for debugging with strict privacy masking
    replaysSessionSampleRate: 0.1,
    replaysOnErrorSampleRate: 1.0,

    integrations: [
      Sentry.browserTracingIntegration(),
      Sentry.replayIntegration({
        maskAllText: true,
        blockAllMedia: true,
      }),
    ],

    // Filter out non-critical errors and scrub auth cookies, headers, and PII
    beforeSend(event, hint) {
      const error = hint?.originalException;

      if (error instanceof Error) {
        if (
          error.message.includes("Network Error") ||
          error.message.includes("ResizeObserver loop") ||
          error.message.includes("Script error")
        ) {
          return null;
        }
      }

      if (event.request) {
        if (event.request.headers) {
          event.request.headers = scrubRecord(event.request.headers) as Record<
            string,
            string
          >;
        }
        if (event.request.cookies) {
          event.request.cookies = {};
        }
        if (event.request.data) {
          event.request.data = scrubRecord(event.request.data);
        }
        if (typeof event.request.url === "string") {
          event.request.url = scrubRecord(event.request.url) as string;
        }
      }

      if (event.extra) {
        event.extra = scrubRecord(event.extra) as Record<string, unknown>;
      }

      if (event.user) {
        // Minimize PII: keep only opaque user ID
        event.user = event.user.id ? { id: String(event.user.id) } : undefined;
      }

      return event;
    },

    beforeBreadcrumb(breadcrumb) {
      if (breadcrumb.data) {
        breadcrumb.data = scrubRecord(breadcrumb.data) as Record<string, unknown>;
      }
      if (breadcrumb.message) {
        breadcrumb.message = scrubRecord(breadcrumb.message) as string;
      }
      return breadcrumb;
    },
  });

  sentryInitialized = true;
}

/**
 * Capture an exception manually
 */
export function captureException(
  error: Error,
  context?: Record<string, unknown>
): void {
  if (!sentryInitialized) return;

  Sentry.captureException(error, {
    extra: context ? (scrubRecord(context) as Record<string, unknown>) : undefined,
  });
}

/**
 * Set opaque user context for error tracking (PII-minimized: ID only)
 */
export function setUserContext(userId: string, _email?: string): void {
  if (!sentryInitialized || !userId) return;

  Sentry.setUser({
    id: userId,
  });
}

/**
 * Clear user context (on logout)
 */
export function clearUserContext(): void {
  if (!sentryInitialized) return;

  Sentry.setUser(null);
}

/**
 * React Error Boundary wrapper with Sentry integration
 */
export const SentryErrorBoundary = Sentry.ErrorBoundary;

export { Sentry };
