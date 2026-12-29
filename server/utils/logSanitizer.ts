/**
 * Log Sanitizer Utility
 *
 * Masks PII, credentials, API keys, and sensitive fields in log messages and objects
 * with circular-reference protection to ensure compliance and prevent logger crashes.
 */

export interface SanitizeOptions {
  /** Mask email addresses */
  maskEmails?: boolean;
  /** Mask IP addresses */
  maskIPs?: boolean;
  /** Mask phone numbers */
  maskPhones?: boolean;
  /** Mask SSN patterns */
  maskSSN?: boolean;
  /** Mask credit card patterns */
  maskCreditCards?: boolean;
  /** Custom patterns to mask */
  customPatterns?: Array<{ pattern: RegExp; replacement: string }>;
}

const DEFAULT_OPTIONS: SanitizeOptions = {
  maskEmails: true,
  maskIPs: true,
  maskPhones: true,
  maskSSN: true,
  maskCreditCards: true,
};

// PII & Secret Detection Patterns
const PATTERNS = {
  // Email: user@domain.com
  email: /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g,

  // IPv4: 192.168.1.1
  // eslint-disable-next-line security/detect-unsafe-regex -- bounded segments used only for log masking
  ipv4: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,

  // IPv6 (full and compressed forms)
  // eslint-disable-next-line security/detect-unsafe-regex -- bounded groups used only for log masking
  ipv6: /\b(?:[a-fA-F0-9]{1,4}:){7}[a-fA-F0-9]{1,4}\b/g,
  // eslint-disable-next-line security/detect-unsafe-regex -- bounded groups used only for log masking
  ipv6Compressed: /\b(?:[0-9a-fA-F]{1,4}:){1,7}:\b|::(?:[0-9a-fA-F]{1,4}:){0,5}[0-9a-fA-F]{1,4}\b/g,

  // US Phone: (123) 456-7890, 123-456-7890, etc.
  // eslint-disable-next-line security/detect-unsafe-regex -- bounded pattern used only for log masking
  phone: /\b(?:\+1[-.\s]?)?(?:\(?\d{3}\)?[-.\s]?)?\d{3}[-.\s]?\d{4}\b/g,

  // SSN: 123-45-6789
  ssn: /\b\d{3}-\d{2}-\d{4}\b/g,

  // Credit Card: 4111-1111-1111-1111 or 4111111111111111
  // eslint-disable-next-line security/detect-unsafe-regex -- bounded pattern used only for log masking
  creditCard: /\b(?:\d{4}[-\s]?){3}\d{4}\b/g,

  // JWT token
  jwt: /eyJ[a-zA-Z0-9_-]*\.eyJ[a-zA-Z0-9_-]*\.[a-zA-Z0-9_-]*/g,

  // OpenAI, Anthropic, Google AI, Stripe, GitHub, and generic API Keys
  apiKey: /\b(?:sk-ant-[a-zA-Z0-9_-]{12,}|sk-[a-zA-Z0-9_-]{16,}|pk_[a-zA-Z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|api[_-]?key[_-]?[a-zA-Z0-9]{16,})\b/gi,

  // Authorization headers
  authHeader: /Bearer\s+[a-zA-Z0-9._~+/-]+=*/gi,

  // Inline credential key=value / key:value strings
  inlineCredential: /(?:password|passwd|pwd|secret|token|apikey|api_key|x-api-key|client_secret|clientsecret|private_key|privatekey|cookie|set-cookie|authorization)\s*[:=]\s*["']?[^"'\s,;}{]{4,}/gi,
};

const REPLACEMENTS = {
  email: '[EMAIL_REDACTED]',
  ipv4: '[IP_REDACTED]',
  ipv6: '[IP_REDACTED]',
  phone: '[PHONE_REDACTED]',
  ssn: '[SSN_REDACTED]',
  creditCard: '[CC_REDACTED]',
  jwt: '[TOKEN_REDACTED]',
  apiKey: '[API_KEY_REDACTED]',
  authHeader: 'Bearer [TOKEN_REDACTED]',
  inlineCredential: '[CREDENTIAL_REDACTED]',
};

// Keys that should be completely redacted
const SENSITIVE_KEYS = [
  'password',
  'passwd',
  'pwd',
  'secret',
  'token',
  'apikey',
  'api_key',
  'x-api-key',
  'authorization',
  'bearer',
  'cookie',
  'set-cookie',
  'session',
  'jwt',
  'privatekey',
  'private_key',
  'clientsecret',
  'client_secret',
  'refresh_token',
  'access_token',
  'prompt',
  'creditcard',
  'credit_card',
  'ssn',
  'socialsecurity',
  'social_security',
];

function isSensitiveKey(key: string): boolean {
  const lowercaseKey = key.toLowerCase();
  return SENSITIVE_KEYS.some((k) => lowercaseKey.includes(k));
}

function replaceIpv4Addresses(input: string): string {
  return input.replace(PATTERNS.ipv4, (match, offset: number, full: string) => {
    const before = full.slice(Math.max(0, offset - 20), offset);
    // Preserve version strings like Version="1.1.0.1", version=1.2.3.4, version: 1.2.3.4, or v1.2.3.4 (OPS-M1)
    if (/(?:version\s*[:=]\s*["']?|(?<![a-zA-Z0-9])[vV])$/i.test(before)) {
      return match;
    }
    const octets = match.split('.');
    if (octets.some((octet) => Number(octet) > 255)) {
      return match;
    }
    return REPLACEMENTS.ipv4;
  });
}

/**
 * Sanitize a string by masking PII and secrets
 */
export function sanitizeString(
  input: string,
  options: SanitizeOptions = DEFAULT_OPTIONS
): string {
  if (!input || typeof input !== 'string') {
    return input;
  }

  let result = input;

  // Always mask security-sensitive tokens/keys first (before email/phone regexes alter them)
  result = result.replace(PATTERNS.authHeader, REPLACEMENTS.authHeader);
  result = result.replace(PATTERNS.jwt, REPLACEMENTS.jwt);
  result = result.replace(PATTERNS.apiKey, REPLACEMENTS.apiKey);
  result = result.replace(PATTERNS.inlineCredential, REPLACEMENTS.inlineCredential);

  if (options.maskEmails) {
    result = result.replace(PATTERNS.email, REPLACEMENTS.email);
  }

  if (options.maskIPs) {
    result = replaceIpv4Addresses(result);
    result = result.replace(PATTERNS.ipv6, REPLACEMENTS.ipv6);
    result = result.replace(PATTERNS.ipv6Compressed, REPLACEMENTS.ipv6);
  }

  if (options.maskSSN) {
    result = result.replace(PATTERNS.ssn, REPLACEMENTS.ssn);
  }

  if (options.maskCreditCards) {
    result = result.replace(PATTERNS.creditCard, REPLACEMENTS.creditCard);
  }

  if (options.maskPhones) {
    result = result.replace(PATTERNS.phone, REPLACEMENTS.phone);
  }

  if (options.customPatterns) {
    for (const { pattern, replacement } of options.customPatterns) {
      result = result.replace(pattern, replacement);
    }
  }

  return result;
}

const MAX_SANITIZE_DEPTH = 12;

function sanitizeObjectInternal(
  obj: unknown,
  options: SanitizeOptions,
  seen: WeakSet<object>,
  depth: number
): unknown {
  if (obj === null || obj === undefined) {
    return obj;
  }

  if (typeof obj === 'string') {
    return sanitizeString(obj, options);
  }

  if (typeof obj === 'number' || typeof obj === 'boolean') {
    return obj;
  }

  if (typeof obj === 'bigint') {
    return obj.toString();
  }

  if (obj instanceof Date) {
    return obj.toISOString();
  }

  if (Buffer.isBuffer(obj)) {
    return `[Buffer(${obj.length} bytes)]`;
  }

  if (depth > MAX_SANITIZE_DEPTH) {
    return '[MaxDepthExceeded]';
  }

  if (obj instanceof Error) {
    if (seen.has(obj)) {
      return '[Circular]';
    }
    seen.add(obj);
    const errorWithCode = obj as Error & { code?: unknown; status?: unknown; statusCode?: unknown };
    return {
      name: obj.name,
      message: sanitizeString(obj.message, options),
      ...(errorWithCode.code !== undefined ? { code: errorWithCode.code } : {}),
      ...(errorWithCode.statusCode !== undefined ? { statusCode: errorWithCode.statusCode } : {}),
      ...(errorWithCode.status !== undefined ? { status: errorWithCode.status } : {}),
      ...(obj.stack ? { stack: sanitizeString(obj.stack, options) } : {}),
    };
  }

  if (typeof obj === 'object') {
    if (seen.has(obj)) {
      return '[Circular]';
    }
    seen.add(obj);

    if (Array.isArray(obj)) {
      return obj.map((item) => sanitizeObjectInternal(item, options, seen, depth + 1));
    }

    const sanitizedEntries: Array<[string, unknown]> = [];
    for (const [key, value] of Object.entries(obj)) {
      if (isSensitiveKey(key)) {
        sanitizedEntries.push([key, '[REDACTED]']);
      } else {
        sanitizedEntries.push([key, sanitizeObjectInternal(value, options, seen, depth + 1)]);
      }
    }

    return Object.fromEntries(sanitizedEntries);
  }

  return obj;
}

/**
 * Sanitize an object recursively with cycle detection (WeakSet)
 */
export function sanitizeObject<T>(
  obj: T,
  options: SanitizeOptions = DEFAULT_OPTIONS
): T {
  return sanitizeObjectInternal(obj, options, new WeakSet<object>(), 0) as T;
}

/**
 * Create a sanitized logger wrapper
 */
export function createSanitizedLogger(
  targetLogger: {
    info: (msg: string, meta?: object) => void;
    warn: (msg: string, meta?: object) => void;
    error: (msg: string, meta?: object) => void;
    debug: (msg: string, meta?: object) => void;
  },
  options: SanitizeOptions = DEFAULT_OPTIONS
) {
  const sanitize = (msg: string, meta?: object) => ({
    message: sanitizeString(msg, options),
    meta: meta ? sanitizeObject(meta, options) : undefined,
  });

  return {
    info: (msg: string, meta?: object) => {
      const { message, meta: sanitizedMeta } = sanitize(msg, meta);
      targetLogger.info(message, sanitizedMeta);
    },
    warn: (msg: string, meta?: object) => {
      const { message, meta: sanitizedMeta } = sanitize(msg, meta);
      targetLogger.warn(message, sanitizedMeta);
    },
    error: (msg: string, meta?: object) => {
      const { message, meta: sanitizedMeta } = sanitize(msg, meta);
      targetLogger.error(message, sanitizedMeta);
    },
    debug: (msg: string, meta?: object) => {
      const { message, meta: sanitizedMeta } = sanitize(msg, meta);
      targetLogger.debug(message, sanitizedMeta);
    },
  };
}

/**
 * Sanitize request payload parts for safe logging
 */
export function sanitizeRequestForLogging(req: {
  body?: unknown;
  query?: unknown;
  params?: unknown;
  headers?: Record<string, string | string[] | undefined>;
}): {
  body?: unknown;
  query?: unknown;
  params?: unknown;
  headers?: Record<string, string | string[] | undefined>;
} {
  const sanitizedHeaderEntries: Array<[string, string | undefined]> = [];

  if (req.headers) {
    for (const [key, value] of Object.entries(req.headers)) {
      const lowercaseKey = key.toLowerCase();
      if (
        lowercaseKey === 'authorization' ||
        lowercaseKey === 'cookie' ||
        lowercaseKey === 'set-cookie' ||
        lowercaseKey === 'x-api-key' ||
        lowercaseKey === 'x-csrf-token' ||
        lowercaseKey === 'x-metrics-key' ||
        lowercaseKey === 'x-local-ipc-token'
      ) {
        sanitizedHeaderEntries.push([key, '[REDACTED]']);
      } else if (Array.isArray(value)) {
        sanitizedHeaderEntries.push([key, value.map((v) => sanitizeString(v)).join(', ')]);
      } else if (typeof value === 'string') {
        sanitizedHeaderEntries.push([key, sanitizeString(value)]);
      }
    }
  }

  return {
    body: req.body ? sanitizeObject(req.body) : undefined,
    query: req.query ? sanitizeObject(req.query) : undefined,
    params: req.params ? sanitizeObject(req.params) : undefined,
    headers: Object.fromEntries(sanitizedHeaderEntries),
  };
}
