import http from 'http';
import https from 'https';
import { getOutboundTraceHeaders } from './requestContext';
import { logger } from './logger';

/**
 * Shared bounded keep-alive HTTP/HTTPS agents for outbound Axios / Node HTTP calls (CRM-14).
 */
export const sharedHttpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 50,
  maxFreeSockets: 10,
  timeout: 15_000,
});

export const sharedHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 15_000,
  maxSockets: 50,
  maxFreeSockets: 10,
  timeout: 15_000,
});

export interface RetryOptions {
  /** Maximum number of attempts including the initial attempt (default: 3) */
  maxAttempts?: number;
  /** Base delay in ms for exponential backoff (default: 250) */
  baseDelayMs?: number;
  /** Maximum backoff cap in ms (default: 10_000) */
  maxDelayMs?: number;
  /** Optional abort signal to cancel pending retry sleeps */
  signal?: AbortSignal;
  /** Custom classifier overriding default retryability rules */
  shouldRetry?: (error: unknown, attempt: number) => boolean;
  /** Optional label for structured warning logs */
  operationName?: string;
}

export interface ResilientFetchOptions extends RequestInit {
  /** Per-attempt timeout in ms (default: 15_000) */
  timeoutMs?: number;
  /** Retry configuration (set maxAttempts: 1 to disable retries) */
  retry?: RetryOptions;
  /** Automatically propagate X-Request-ID and W3C traceparent headers (default: true) */
  propagateTrace?: boolean;
}

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 502, 503, 504]);

const RETRYABLE_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

export class RetryableHttpError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = 'RetryableHttpError';
  }
}

/**
 * Parse HTTP Retry-After header (delta-seconds or HTTP-date) into milliseconds.
 */
export function parseRetryAfterMs(headerValue: string | null | undefined, maxCapMs = 60_000): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.round(seconds * 1000), maxCapMs);
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const delta = parsedDate - Date.now();
    return delta > 0 ? Math.min(delta, maxCapMs) : 0;
  }
  return undefined;
}

/**
 * Determine whether an error is transient/retryable.
 * Never retries 400/401/403/404/422 client errors or caller-initiated aborts.
 */
export function isRetryableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }

  if (error instanceof RetryableHttpError) {
    return RETRYABLE_HTTP_STATUSES.has(error.status);
  }

  const err = error as {
    name?: string;
    code?: string;
    status?: number;
    statusCode?: number;
    cause?: { code?: string };
    response?: { status?: number };
  };

  if (err.name === 'TimeoutError') {
    return true;
  }

  const status = err.statusCode ?? err.status ?? err.response?.status;
  if (typeof status === 'number') {
    return RETRYABLE_HTTP_STATUSES.has(status);
  }

  const code = err.code ?? err.cause?.code;
  if (typeof code === 'string' && RETRYABLE_NETWORK_CODES.has(code)) {
    return true;
  }

  // Node native fetch throws TypeError("fetch failed") wrapping a network cause
  if (err.name === 'TypeError' && err.cause) {
    return isRetryableError(err.cause);
  }

  return false;
}

/**
 * Compute capped exponential backoff with full jitter: random(0, min(cap, base * 2^(attempt-1))).
 */
export function computeFullJitterDelayMs(attempt: number, baseDelayMs = 250, maxDelayMs = 10_000): number {
  const exponential = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, Math.max(0, attempt - 1)));
  return Math.floor(Math.random() * exponential);
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Operation aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();

    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('Operation aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Execute an async function with retryable error classification and capped full-jitter backoff.
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryOptions = {}
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const baseDelayMs = options.baseDelayMs ?? 250;
  const maxDelayMs = options.maxDelayMs ?? 10_000;
  const shouldRetry = options.shouldRetry ?? isRetryableError;

  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error('Operation aborted');
    }

    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;

      if (attempt >= maxAttempts || options.signal?.aborted || !shouldRetry(error, attempt)) {
        throw error;
      }

      const retryAfterMs = error instanceof RetryableHttpError ? error.retryAfterMs : undefined;
      const delayMs =
        retryAfterMs !== undefined
          ? Math.min(retryAfterMs, maxDelayMs)
          : computeFullJitterDelayMs(attempt, baseDelayMs, maxDelayMs);

      logger.warn('Retrying transient failure', {
        operation: options.operationName || 'withRetry',
        attempt,
        maxAttempts,
        delayMs,
        error: error instanceof Error ? error.message : String(error),
      });

      await sleepWithAbort(delayMs, options.signal);
    }
  }

  throw lastError;
}

function combineSignals(timeoutMs: number, callerSignal?: AbortSignal | null): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) {
    return timeoutSignal;
  }
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any([callerSignal, timeoutSignal]);
  }
  return timeoutSignal;
}

/**
 * Resilient outbound fetch with per-attempt AbortSignal.timeout, W3C traceparent/X-Request-ID
 * propagation, Retry-After handling, and capped exponential backoff with full jitter.
 */
export async function resilientFetch(
  url: string | URL,
  options: ResilientFetchOptions = {}
): Promise<globalThis.Response> {
  const {
    timeoutMs = 15_000,
    retry = {},
    propagateTrace = true,
    headers: rawHeaders,
    signal: callerSignal,
    ...fetchInit
  } = options;

  const headers = new Headers(rawHeaders);
  if (propagateTrace) {
    const traceHeaders = getOutboundTraceHeaders();
    for (const [k, v] of Object.entries(traceHeaders)) {
      if (!headers.has(k)) {
        headers.set(k, v);
      }
    }
  }

  const maxAttempts = Math.max(1, retry.maxAttempts ?? 3);

  return withRetry(
    async (attempt) => {
      const attemptSignal = combineSignals(timeoutMs, callerSignal);
      const response = await globalThis.fetch(url, {
        ...fetchInit,
        headers,
        signal: attemptSignal,
      });

      if (RETRYABLE_HTTP_STATUSES.has(response.status) && attempt < maxAttempts) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
        // Drain body so underlying connection can be reused cleanly
        try {
          await response.body?.cancel();
        } catch {
          // ignore body cancel error
        }
        throw new RetryableHttpError(
          `Upstream returned retryable HTTP ${response.status}`,
          response.status,
          retryAfterMs
        );
      }

      return response;
    },
    {
      ...retry,
      maxAttempts,
      signal: callerSignal ?? retry.signal,
      operationName: retry.operationName ?? `fetch:${typeof url === 'string' ? url.split('?')[0] : url.origin}`,
    }
  );
}
