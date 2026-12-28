/**
 * Centralized API Error Parser & User-Friendly Error Formatter
 *
 * Parses structured API error envelopes, strips raw HTML/JSON/stack strings,
 * and maps HTTP status codes to clear, actionable human-readable messages.
 */

export interface ParsedApiError {
  status: number;
  code?: string;
  message: string;
  details?: unknown;
  requestId?: string;
}

const HTTP_STATUS_MESSAGES: Record<number, string> = {
  400: "The request could not be processed. Please review your input and try again.",
  401: "Your session has expired or you are not signed in. Please sign in and try again.",
  403: "You do not have permission to perform this action.",
  404: "The requested resource could not be found.",
  408: "The request timed out. Please check your connection and try again.",
  409: "This action conflicts with the current state of the resource. Please refresh and try again.",
  413: "The uploaded file or payload is too large. Please reduce the size and try again.",
  422: "Some submitted fields are invalid. Please correct the highlighted details and try again.",
  429: "Too many requests were sent in a short period. Please wait a moment and try again.",
  500: "An internal server error occurred. Please try again in a moment.",
  502: "The service is temporarily unavailable. Please try again shortly.",
  503: "The service is currently unavailable or undergoing maintenance. Please try again shortly.",
  504: "The server took too long to respond. Please try again shortly.",
};

const TECHNICAL_PATTERNS: RegExp[] = [
  /^\s*</, // Raw HTML proxy/error pages
  /^\s*[[{]/, // Raw unparsed JSON blobs
  /\b(TypeError|ReferenceError|SyntaxError|RangeError|URIError|EvalError)\b/i,
  /\bCannot read propert(?:y|ies) of (?:undefined|null)\b/i,
  /\bis not a function\b/i,
  /\bis not defined\b/i,
  /\bUnexpected token\b/i,
  /\bJSON\.parse\b/i,
  /\bat\s+\S+\s+\([^)]+:\d+:\d+\)/, // Stack trace frames
  /\bSQLSTATE\b|\bdrizzle\b|\bpg_|\bSELECT\s+.+\s+FROM\b/i,
  /[A-Za-z]:\\[\w\\.-]+|\/(?:usr|var|etc|home|app|opt)\/[\w/.-]+/, // Filesystem paths
];

function isSafeHumanMessage(text: string | undefined | null): text is string {
  if (!text) return false;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 300) return false;
  if (trimmed.includes("\n    at ") || trimmed.includes("\r\n    at ")) return false;
  return !TECHNICAL_PATTERNS.some((pattern) => pattern.test(trimmed));
}

function getStatusFallbackMessage(status: number): string {
  if (HTTP_STATUS_MESSAGES[status]) {
    return HTTP_STATUS_MESSAGES[status];
  }
  if (status >= 500) {
    return HTTP_STATUS_MESSAGES[500];
  }
  if (status >= 400) {
    return HTTP_STATUS_MESSAGES[400];
  }
  return "An unexpected error occurred. Please try again.";
}

function extractMessageFromEnvelope(parsed: Record<string, unknown>): {
  code?: string;
  message?: string;
  details?: unknown;
  requestId?: string;
} {
  const requestId =
    typeof parsed.requestId === "string" ? parsed.requestId : undefined;

  // Envelope: { success: false, error: { code, message, details, requestId } }
  if (parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)) {
    const nested = parsed.error as Record<string, unknown>;
    return {
      code: typeof nested.code === "string" ? nested.code : undefined,
      message: typeof nested.message === "string" ? nested.message : undefined,
      details: nested.details,
      requestId:
        typeof nested.requestId === "string" ? nested.requestId : requestId,
    };
  }

  // Envelope: { message, code, errors }
  if (typeof parsed.message === "string") {
    return {
      code: typeof parsed.code === "string" ? parsed.code : undefined,
      message: parsed.message,
      details: parsed.details ?? parsed.errors,
      requestId,
    };
  }

  // Envelope: { error: "..." }
  if (typeof parsed.error === "string") {
    return {
      code: typeof parsed.code === "string" ? parsed.code : undefined,
      message: parsed.error,
      details: parsed.details,
      requestId,
    };
  }

  // Validation array: { errors: [{ message }] }
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    const first = parsed.errors[0] as Record<string, unknown> | string;
    const firstMsg =
      typeof first === "string"
        ? first
        : typeof first?.message === "string"
          ? first.message
          : undefined;
    return {
      code: typeof parsed.code === "string" ? parsed.code : "VALIDATION_ERROR",
      message: firstMsg,
      details: parsed.errors,
      requestId,
    };
  }

  return { requestId };
}

/**
 * Parses an HTTP error response body (JSON envelope, plain text, or HTML proxy page)
 * into a clean, safe, user-facing ParsedApiError.
 */
export function parseApiErrorBody(status: number, bodyText: string): ParsedApiError {
  const fallbackMessage = getStatusFallbackMessage(status);
  const trimmed = (bodyText || "").trim();

  if (!trimmed) {
    return { status, message: fallbackMessage };
  }

  // Attempt JSON envelope parsing first
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const extracted = extractMessageFromEnvelope(parsed as Record<string, unknown>);
        const candidate = extracted.message;

        // Never leak raw 5xx internal error messages directly to end users
        const safeMessage =
          status < 500 && isSafeHumanMessage(candidate)
            ? candidate.trim()
            : fallbackMessage;

        return {
          status,
          code: extracted.code,
          message: safeMessage,
          details: extracted.details,
          requestId: extracted.requestId,
        };
      }
    } catch {
      // Malformed JSON -> fall back to status message
      return { status, message: fallbackMessage };
    }
  }

  // Plain text body (reject HTML, stack traces, internal errors, and 5xx internals)
  if (status < 500 && isSafeHumanMessage(trimmed)) {
    return { status, message: trimmed };
  }

  return { status, message: fallbackMessage };
}

/**
 * Converts any caught error (ApiError, Error, Response-like, string, unknown)
 * into a clear, user-friendly message without exposing raw JSON, HTML, or JS stacks.
 */
export function getUserFriendlyErrorMessage(
  error: unknown,
  fallback = "An unexpected error occurred. Please try again."
): string {
  if (!error) {
    return fallback;
  }

  // Handle ApiError or objects carrying numeric HTTP status
  if (typeof error === "object" && error !== null) {
    const errObj = error as {
      name?: unknown;
      status?: unknown;
      message?: unknown;
      code?: unknown;
    };

    if (errObj.name === "AbortError") {
      return "The request was cancelled.";
    }

    if (typeof errObj.status === "number") {
      if (typeof errObj.message === "string" && errObj.message.trim()) {
        // Re-parse in case a raw JSON string was placed in error.message
        const parsed = parseApiErrorBody(errObj.status, errObj.message);
        return parsed.message;
      }
      return getStatusFallbackMessage(errObj.status);
    }

    if (typeof errObj.message === "string") {
      const raw = errObj.message.trim();

      if (
        raw === "Failed to fetch" ||
        raw === "Load failed" ||
        raw.includes("NetworkError") ||
        raw.includes("Network request failed")
      ) {
        return "Unable to connect to the server. Please check your network connection and try again.";
      }

      // Check for status-prefixed legacy errors like "403: {...}"
      const statusPrefixMatch = raw.match(/^(\d{3})\s*:\s*([\s\S]+)$/);
      if (statusPrefixMatch) {
        const parsedStatus = Number.parseInt(statusPrefixMatch[1], 10);
        if (parsedStatus >= 400 && parsedStatus < 600) {
          return parseApiErrorBody(parsedStatus, statusPrefixMatch[2]).message;
        }
      }

      // Check if message itself is a JSON envelope
      if (raw.startsWith("{")) {
        return parseApiErrorBody(400, raw).message;
      }

      if (isSafeHumanMessage(raw)) {
        return raw;
      }
    }

    return fallback;
  }

  if (typeof error === "string") {
    const trimmed = error.trim();
    if (!trimmed) return fallback;
    if (trimmed.startsWith("{")) {
      return parseApiErrorBody(400, trimmed).message;
    }
    return isSafeHumanMessage(trimmed) ? trimmed : fallback;
  }

  return fallback;
}
