import { Request, Response, NextFunction } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import crypto from "crypto";
import { logger } from "../utils/logger";
import { performanceService } from '../services/performanceService';
import { threatDetectionService } from '../services/threatDetectionService';
import { isLocalMode } from '../config/runtime';
import {
  ForbiddenError,
  RateLimitError,
} from '../utils/errorHandling';
import { safeCompareStrings } from '../utils/cryptoCompare';

const CSRF_COOKIE_NAME = 'csrf-token';
const CSRF_HEADER_NAME = 'x-csrf-token';

// Authenticated logout routes are NOT exempt from CSRF protection (SEC-L03).
const CSRF_EXEMPT_PATHS = [
  '/health',
  '/ready',
  '/live',
  '/api/csrf-token',
  '/api/auth/callback',
  '/api/callback',
  '/api/login',
  '/api/__replit',
  '/api/auth/enterprise/login',
  '/api/auth/enterprise/verify-mfa-login',
  '/api/auth/enterprise/signup',
  '/api/auth/enterprise/forgot-password',
  '/api/auth/enterprise/reset-password',
  '/api/auth/enterprise/verify-email',
  '/api/enterprise-auth/login',
  '/api/enterprise-auth/verify-mfa-login',
  '/api/enterprise-auth/signup',
  '/api/enterprise-auth/forgot-password',
  '/api/enterprise-auth/reset-password',
  '/api/enterprise-auth/verify-email',
  '/api/auth/replit',
  '/api/auth/temp-login',
  // RUM / telemetry — uses sendBeacon which cannot send custom headers
  '/api/health/metrics',
  '/api/telemetry/web-vitals',
  // Public contact form — unauthenticated visitor submissions
  '/api/contact-messages',
  // Client-side error reporting — fire-and-forget, no session context required
  '/api/client-errors',
];

function isCsrfExemptPath(pathname: string): boolean {
  return CSRF_EXEMPT_PATHS.some((exemptPath) =>
    pathname === exemptPath || pathname.startsWith(`${exemptPath}/`)
  );
}

/**
 * Explicit static-asset prefix check — NEVER uses `req.path.includes('.')` which
 * would allow API paths like `/api/storage/files/doc.html` or `/api/users/a@b.com`
 * to bypass security headers or rate limiting (SEC-H05).
 */
function isExplicitStaticAssetPath(pathname: string): boolean {
  if (pathname.startsWith('/api')) {
    return false;
  }
  if (pathname === '/favicon.ico' || pathname.startsWith('/assets/')) {
    return true;
  }
  if (process.env.NODE_ENV !== 'production') {
    if (
      pathname.startsWith('/@') ||
      pathname.startsWith('/src/') ||
      pathname.startsWith('/node_modules/')
    ) {
      return true;
    }
  }
  return false;
}

function parsePositiveIntEnv(names: string[], fallback: number): number {
  for (const name of names) {
    const rawValue = Reflect.get(process.env, name);
    const raw = typeof rawValue === 'string' ? rawValue.trim() : undefined;
    if (raw) {
      const parsed = Number.parseInt(raw, 10);
      if (Number.isInteger(parsed) && parsed > 0) {
        return parsed;
      }
    }
  }
  return fallback;
}

function getNormalizedClientIp(req: Request): string {
  const rawIp = req.ip || req.socket?.remoteAddress || '127.0.0.1';
  try {
    return ipKeyGenerator(rawIp, 64);
  } catch {
    return rawIp;
  }
}

// Generate cryptographically secure CSRF token
export function generateCsrfToken(): string {
  return crypto.randomBytes(32).toString('hex');
}

// Session-bound CSRF token management
export function getOrCreateSessionCsrfToken(req: Request): string {
  const session = req.session;
  if (session && session.csrfToken) {
    return session.csrfToken;
  }
  const token = generateCsrfToken();
  if (session) {
    session.csrfToken = token;
  }
  return token;
}

export function csrfProtection(req: Request, res: Response, next: NextFunction) {
  if (process.env.NODE_ENV === 'test' || isExplicitStaticAssetPath(req.path)) {
    return next();
  }

  if (isCsrfExemptPath(req.path)) {
    return next();
  }

  // For GET requests, ensure CSRF cookie is set with session-bound token
  if (req.method === 'GET') {
    const session = req.session;
    if (session) {
      const token = getOrCreateSessionCsrfToken(req);
      const isProduction = process.env.NODE_ENV === 'production';
      res.cookie(CSRF_COOKIE_NAME, token, {
        httpOnly: false,
        sameSite: 'strict',
        secure: isProduction && !isLocalMode(),
        path: '/',
        maxAge: 24 * 60 * 60 * 1000,
      });
    }
    return next();
  }

  // Validate CSRF for ALL state-changing requests (POST, PUT, PATCH, DELETE)
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const session = req.session;
    const sessionToken = session?.csrfToken;
    const csrfCookieEntry = Object.entries(req.cookies ?? {}).find(([name]) => name === CSRF_COOKIE_NAME);
    const cookieToken = typeof csrfCookieEntry?.[1] === 'string' ? csrfCookieEntry[1] : undefined;
    const headerToken = req.get(CSRF_HEADER_NAME);

    if (!sessionToken || !cookieToken || !headerToken) {
      logger.warn('CSRF token missing', {
        path: req.path,
        method: req.method,
        hasSession: Boolean(sessionToken),
        hasCookie: Boolean(cookieToken),
        hasHeader: Boolean(headerToken),
        ip: req.ip,
      });
      return next(new ForbiddenError('CSRF token missing', 'CSRF_TOKEN_MISSING'));
    }

    const headerMatchesSession = safeCompareStrings(sessionToken, headerToken);
    const cookieMatchesSession = safeCompareStrings(sessionToken, cookieToken);

    if (!headerMatchesSession || !cookieMatchesSession) {
      logger.warn('CSRF token mismatch', {
        path: req.path,
        method: req.method,
        ip: req.ip,
      });
      return next(new ForbiddenError('CSRF token invalid', 'CSRF_TOKEN_INVALID'));
    }
  }

  next();
}

// Lightweight audit logger (debug-level to prevent duplicate INFO log inflation with tracingMiddleware, OBS-11)
export const auditLogger = (req: Request, _res: Response, next: NextFunction) => {
  logger.debug(`${req.method} ${req.url}`, {
    method: req.method,
    url: req.url,
    ip: req.ip,
    userAgent: req.get('User-Agent'),
  });
  next();
};

function getRateLimitKey(req: Request): string {
  const userId = req.user?.claims?.sub || (req.user?.id !== undefined ? String(req.user.id) : undefined) || req.session?.userId;
  const ip = getNormalizedClientIp(req);
  return userId ? `user:${userId}:${ip}` : `ip:${ip}`;
}

const GENERAL_WINDOW_MS = parsePositiveIntEnv(['RATE_LIMIT_WINDOW_MS'], 15 * 60 * 1000);
const GENERAL_MAX = parsePositiveIntEnv(['RATE_LIMIT_GENERAL', 'RATE_LIMIT_MAX'], 1000);
const AUTH_WINDOW_MS = parsePositiveIntEnv(['RATE_LIMIT_AUTH_WINDOW_MS'], 15 * 60 * 1000);
const AUTH_MAX_PER_ACCOUNT = parsePositiveIntEnv(['RATE_LIMIT_AUTH'], 5);
const AUTH_MAX_PER_IP = parsePositiveIntEnv(['RATE_LIMIT_AUTH_IP'], 25);
const GENERATION_WINDOW_MS = parsePositiveIntEnv(['RATE_LIMIT_GENERATION_WINDOW_MS'], 60 * 60 * 1000);
const GENERATION_MAX = parsePositiveIntEnv(['RATE_LIMIT_GENERATION'], 10);
const AI_WINDOW_MS = parsePositiveIntEnv(['RATE_LIMIT_AI_WINDOW_MS'], 60 * 60 * 1000);
const AI_MAX = parsePositiveIntEnv(['RATE_LIMIT_AI'], 50);

// General API rate limiter — never skips based on `req.path.includes('.')` (SEC-H05)
export const generalLimiter = rateLimit({
  windowMs: GENERAL_WINDOW_MS,
  limit: GENERAL_MAX,
  message: "Too many requests, please try again later.",
  standardHeaders: true,
  legacyHeaders: true,
  keyGenerator: getRateLimitKey,
  validate: {
    xForwardedForHeader: false,
    trustProxy: false,
    default: true,
  },
  skip: (req) => process.env.NODE_ENV === 'test' || isExplicitStaticAssetPath(req.path),
  handler: (req: Request, res: Response, next: NextFunction) => {
    logger.warn('Rate limit exceeded', {
      ip: req.ip,
      userId: req.user?.claims?.sub || 'anonymous',
      path: req.path,
      method: req.method,
    });
    next(new RateLimitError('Too many requests, please try again later', {
      retryAfter: res.getHeader('Retry-After'),
    }));
  },
});

// Independent IP-only auth rate limiter to prevent password spraying across distinct accounts (SEC-M01)
export const authIpLimiter = rateLimit({
  windowMs: AUTH_WINDOW_MS,
  limit: AUTH_MAX_PER_IP,
  message: "Too many authentication attempts from this IP, please try again later.",
  standardHeaders: true,
  legacyHeaders: true,
  keyGenerator: (req) => `auth-ip:${getNormalizedClientIp(req)}`,
  validate: {
    xForwardedForHeader: false,
    trustProxy: false,
    default: true,
  },
  skip: () => process.env.NODE_ENV === 'test',
  skipSuccessfulRequests: true,
  handler: (req: Request, res: Response, next: NextFunction) => {
    logger.warn('IP auth rate limit exceeded (possible password spray)', {
      ip: req.ip,
      path: req.path,
    });
    next(new RateLimitError('Too many authentication attempts, please try again later', {
      code: 'AUTH_RATE_LIMIT_EXCEEDED',
      retryAfter: res.getHeader('Retry-After'),
    }));
  },
});

// Account + IP auth rate limiter
const authAccountLimiter = rateLimit({
  windowMs: AUTH_WINDOW_MS,
  limit: AUTH_MAX_PER_ACCOUNT,
  message: "Too many authentication attempts, please try again later.",
  standardHeaders: true,
  legacyHeaders: true,
  keyGenerator: (req) => {
    const ip = getNormalizedClientIp(req);
    const identifier = req.body?.email || req.body?.username;
    return typeof identifier === 'string' && identifier.trim()
      ? `auth:${identifier.trim().toLowerCase()}:${ip}`
      : `auth:ip:${ip}`;
  },
  validate: {
    xForwardedForHeader: false,
    trustProxy: false,
    default: true,
  },
  skip: () => process.env.NODE_ENV === 'test',
  skipSuccessfulRequests: true,
  handler: (req: Request, res: Response, next: NextFunction) => {
    logger.warn('Auth rate limit exceeded', {
      ip: req.ip,
      path: req.path,
    });
    next(new RateLimitError('Too many authentication attempts, please try again later', {
      code: 'AUTH_RATE_LIMIT_EXCEEDED',
      retryAfter: res.getHeader('Retry-After'),
    }));
  },
});

// Composed auth limiter applying BOTH IP-only spray protection and account+IP brute-force protection (SEC-M01)
export function authLimiter(req: Request, res: Response, next: NextFunction): void {
  authIpLimiter(req, res, (ipErr?: unknown) => {
    if (ipErr) {
      return next(ipErr);
    }
    authAccountLimiter(req, res, next);
  });
}

export const generationLimiter = rateLimit({
  windowMs: GENERATION_WINDOW_MS,
  limit: GENERATION_MAX,
  message: "Generation limit exceeded. Please wait before generating more documents.",
  standardHeaders: true,
  legacyHeaders: true,
  keyGenerator: getRateLimitKey,
  validate: {
    xForwardedForHeader: false,
    trustProxy: false,
    default: true,
  },
  skip: () => process.env.NODE_ENV === 'test',
  handler: (req: Request, res: Response) => {
    logger.warn('Generation rate limit exceeded', { ip: req.ip });
    res.status(429).json({
      success: false,
      error: {
        code: 'AI_RATE_LIMIT_EXCEEDED',
        message: "Too many AI requests, please slow down.",
        details: {
          retryAfter: res.getHeader('Retry-After'),
        },
      },
    });
  },
});

export const aiLimiter = rateLimit({
  windowMs: AI_WINDOW_MS,
  limit: AI_MAX,
  message: "AI usage limit exceeded. Please wait before issuing more requests.",
  standardHeaders: true,
  legacyHeaders: true,
  keyGenerator: getRateLimitKey,
  validate: {
    xForwardedForHeader: false,
    trustProxy: false,
    default: true,
  },
  skip: () => process.env.NODE_ENV === 'test',
  handler: (req: Request, res: Response) => {
    logger.warn('AI general rate limit exceeded', { ip: req.ip });
    res.status(429).json({
      success: false,
      error: {
        code: 'AI_RATE_LIMIT_EXCEEDED',
        message: "Too many AI requests, please slow down.",
        details: {
          retryAfter: res.getHeader('Retry-After'),
        },
      },
    });
  },
});

/**
 * @deprecated Use route-specific Zod validation (`validateInput` from `../utils/errorHandling`).
 */
export function sanitizeInput(req: Request, _res: Response, next: NextFunction) {
  const sanitize = (obj: unknown): unknown => {
    if (typeof obj === 'string') {
      return obj
        // eslint-disable-next-line security/detect-unsafe-regex -- bounded scrub pattern for input sanitization
        .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
        // eslint-disable-next-line security/detect-unsafe-regex -- bounded scrub pattern for input sanitization
        .replace(/<iframe\b[^<]*(?:(?!<\/iframe>)<[^<]*)*<\/iframe>/gi, '')
        .replace(/javascript:/gi, '')
        .replace(/on\w+\s*=\s*["'][^"']*["']/gi, '')
        .trim();
    } else if (Array.isArray(obj)) {
      return obj.map((item) => sanitize(item));
    } else if (typeof obj === 'object' && obj !== null) {
      const sanitizedEntries: Array<[string, unknown]> = [];
      for (const [key, value] of Object.entries(obj)) {
        sanitizedEntries.push([key, sanitize(value)]);
      }
      return Object.fromEntries(sanitizedEntries);
    }
    return obj;
  };

  if (req.body) {
    req.body = sanitize(req.body);
  }

  next();
}

// Request Content-Type validation middleware (SEC-L03)
export function validateRequest(req: Request, res: Response, next: NextFunction) {
  if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
    const contentLengthHeader = req.headers['content-length'];
    const contentLength = typeof contentLengthHeader === 'string' ? Number.parseInt(contentLengthHeader, 10) : 0;
    const hasBody = (Number.isFinite(contentLength) && contentLength > 0) || Boolean(req.headers['transfer-encoding']);
    const hasContentType = typeof req.headers['content-type'] === 'string' && req.headers['content-type'].trim().length > 0;

    const isAllowedContentType =
      req.is('application/json') ||
      req.is('application/*+json') ||
      req.is('multipart/form-data') ||
      req.is('application/x-www-form-urlencoded');

    if ((hasContentType && !isAllowedContentType) || (hasBody && !hasContentType)) {
      return res.status(400).json({
        success: false,
        error: {
          code: 'INVALID_CONTENT_TYPE',
          message: 'Content-Type must be JSON, multipart/form-data, or application/x-www-form-urlencoded',
        },
      });
    }
  }

  next();
}

function getConfiguredSentryConnectOrigins(): string[] {
  const candidates = [
    process.env.SENTRY_DSN,
    process.env.SENTRY_DSN_PUBLIC,
    process.env.VITE_SENTRY_DSN,
  ];
  const origins = new Set<string>();
  for (const raw of candidates) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        origins.add(parsed.origin);
      }
    } catch {
      // Ignore malformed DSN strings
    }
  }
  return Array.from(origins);
}

// Enhanced security headers middleware with nonce-based CSP (SEC-H05, SEC-L05, SEC-H2, BE-H10)
export function securityHeaders(req: Request, res: Response, next: NextFunction) {
  // Only skip for explicit non-API dev Vite HMR prefixes (NEVER skip based on req.path.includes('.'))
  if (
    process.env.NODE_ENV !== 'production' &&
    (req.path.startsWith('/@') || req.path.startsWith('/src/') || req.path.startsWith('/node_modules/'))
  ) {
    return next();
  }

  // Generate per-request CSP nonce shared with server/static.ts
  const nonce = crypto.randomBytes(16).toString('base64');
  res.locals.cspNonce = nonce;

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  const permissionsPolicy = [
    'accelerometer=()',
    'ambient-light-sensor=()',
    'autoplay=()',
    'battery=()',
    'camera=()',
    'display-capture=()',
    'document-domain=()',
    'encrypted-media=()',
    'geolocation=()',
    'gyroscope=()',
    'magnetometer=()',
    'microphone=()',
    'midi=()',
    'payment=()',
    'picture-in-picture=()',
    'usb=()',
    'web-share=()',
  ].join(', ');
  res.setHeader('Permissions-Policy', permissionsPolicy);

  const isProduction = process.env.NODE_ENV === 'production';
  const localMode = isLocalMode();
  const sentryOrigins = getConfiguredSentryConnectOrigins();
  const sentryConnectSuffix = sentryOrigins.length > 0 ? ` ${sentryOrigins.join(' ')}` : '';

  if (isProduction) {
    res.setHeader('Cross-Origin-Embedder-Policy', 'credentialless');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  } else {
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  }

  // Tightened CSP: removes *.replit.* and unused ws:/wss: in production (SEC-H05, SEC-L05, API-13),
  // allows configured Sentry ingest origin (BE-H10), and omits upgrade-insecure-requests/HSTS in plain-HTTP local mode (SEC-H2).
  const cspDirectives = [
    "default-src 'self'",
    isProduction
      ? `script-src 'self' 'nonce-${nonce}'`
      : `script-src 'self' 'unsafe-inline' 'unsafe-eval'`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "img-src 'self' data: blob:",
    isProduction
      ? `connect-src 'self'${sentryConnectSuffix}`
      : `connect-src 'self' ws://localhost:* ws://127.0.0.1:*${sentryConnectSuffix}`,
    "font-src 'self' https://fonts.gstatic.com data:",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    isProduction && !localMode ? "upgrade-insecure-requests" : "",
  ].filter(Boolean);

  res.setHeader('Content-Security-Policy', cspDirectives.join('; '));

  if (isProduction && !localMode) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  }

  if (req.path.includes('/logout')) {
    res.setHeader('Clear-Site-Data', '"cache", "cookies", "storage"');
  }

  next();
}

// Threat detection middleware
export const threatDetection = (req: Request, res: Response, next: NextFunction) => {
  const startTime = Date.now();

  const threat = threatDetectionService.analyzeRequest(req);

  if (threat && threatDetectionService.shouldBlockRequest(threat)) {
    logger.error('Request blocked due to security threat', {
      ip: req.ip,
      url: req.url,
      threat: threat.type,
      severity: threat.severity,
    });

    return res.status(403).json({
      success: false,
      error: {
        code: 'SECURITY_THREAT_DETECTED',
        message: 'Request blocked for security reasons',
      },
    });
  }

  res.on('finish', () => {
    const responseTime = Date.now() - startTime;
    const isError = res.statusCode >= 500;
    performanceService.recordRequest(responseTime, isError);
  });

  next();
};

// Enhanced error handling middleware (retained for legacy callers/tests; canonical runtime uses globalErrorHandler)
export const errorHandler = (err: any, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    return next(err);
  }

  const errorId = crypto.randomBytes(8).toString('hex');
  const isProduction = process.env.NODE_ENV === 'production';

  logger.error('Error occurred', {
    errorId,
    error: err?.message,
    stack: err?.stack,
    url: req.url,
    method: req.method,
    ip: req.ip,
    userAgent: req.get('User-Agent'),
    userId: req.user?.claims?.sub || 'anonymous',
  }, req);

  if (err?.code === 'EBADCSRFTOKEN') {
    return res.status(403).json({
      message: 'Invalid CSRF token',
      code: 'CSRF_INVALID',
      errorId,
    });
  }

  if (err?.type === 'entity.too.large') {
    return res.status(413).json({
      message: 'Request entity too large',
      code: 'PAYLOAD_TOO_LARGE',
      maxSize: '10MB',
      errorId,
    });
  }

  if (err?.name === 'ValidationError') {
    return res.status(400).json({
      message: 'Validation failed',
      code: 'VALIDATION_ERROR',
      ...(isProduction
        ? { fields: err.fields?.map((f: any) => f.field) }
        : { details: err.details }),
      errorId,
    });
  }

  if (err?.name === 'UnauthorizedError') {
    return res.status(401).json({
      message: 'Authentication required',
      code: 'UNAUTHORIZED',
      errorId,
    });
  }

  if (err?.name === 'ForbiddenError') {
    return res.status(403).json({
      message: 'Insufficient permissions',
      code: 'FORBIDDEN',
      errorId,
    });
  }

  if (err?.code && typeof err.code === 'string' && err.code.startsWith('23')) {
    return res.status(err.code === '23505' ? 409 : 400).json({
      message: isProduction
        ? 'Invalid request data'
        : `Database constraint violation: ${err.message}`,
      code: err.code === '23505' ? 'CONFLICT' : 'DATABASE_CONSTRAINT',
      errorId,
    });
  }

  const statusCode = err?.statusCode || err?.status || 500;
  let message: string;
  if (isProduction) {
    const sanitizedMessages = new Map<number, string>([
      [400, 'Bad request'],
      [401, 'Authentication required'],
      [403, 'Access denied'],
      [404, 'Resource not found'],
      [409, 'Conflict with existing resource'],
      [422, 'Invalid input data'],
      [429, 'Too many requests'],
      [500, 'Internal server error'],
      [502, 'Bad gateway'],
      [503, 'Service temporarily unavailable'],
    ]);
    message = sanitizedMessages.get(statusCode) || 'An error occurred';
  } else {
    message = err?.message || 'An error occurred';
  }

  res.status(statusCode).json({
    message,
    code: err?.code || 'INTERNAL_ERROR',
    errorId,
    timestamp: new Date().toISOString(),
    ...(!isProduction && {
      stack: err?.stack,
      details: err?.details,
    }),
  });
};

// Request logging middleware
export function requestLogger(req: Request, res: Response, next: NextFunction) {
  const start = Date.now();

  res.on('finish', () => {
    const duration = Date.now() - start;
    logger.info(`${new Date().toISOString()} - ${req.method} ${req.url} ${res.statusCode} - ${duration}ms - ${req.ip}`);
  });

  next();
}

// MFA enforcement middleware
export function requireMFA(req: Request, res: Response, next: NextFunction) {
  const user = req.user;

  if (!user) {
    return res.status(401).json({ message: 'Authentication required' });
  }

  const mfaRequired = user.organization?.requireMFA ||
    ['admin', 'compliance_officer'].includes(user.role || '');

  if (mfaRequired && !user.mfaVerified && !req.session?.mfaVerified) {
    return res.status(403).json({
      success: false,
      error: {
        code: 'MFA_REQUIRED',
        message: 'MFA verification required',
        details: { mfaChallenge: true },
      },
    });
  }

  next();
}

// High-risk operation middleware (SEC-M04: expanded coverage)
const HIGH_RISK_OPERATION_PREFIXES = [
  '/documents/generate',
  '/company-profile',
  '/organizations',
  '/roles',
  '/audit-trail',
  '/audit-logs',
  '/storage',
  '/cloud',
  '/connectors',
  '/git-pr',
  '/auditor-vault',
  '/admin',
];

export function requireMFAForHighRisk(req: Request, res: Response, next: NextFunction) {
  const user = req.user;
  const session = req.session;
  if (isLocalMode()) {
    return next();
  }

  const normalizedPath = req.path.startsWith('/api')
    ? req.path.slice('/api'.length)
    : req.path;

  const isHighRisk = HIGH_RISK_OPERATION_PREFIXES.some((prefix) => normalizedPath.startsWith(prefix));

  const sessionUserId = typeof session?.userId === 'string' ? session.userId : undefined;
  const userId = sessionUserId || user?.claims?.sub || (user?.id !== undefined ? String(user.id) : undefined);
  if (!isHighRisk || !userId) {
    return next();
  }

  const enforceRecentMfa = () => {
    const mfaVerified = session?.mfaVerified === true || user?.mfaVerified === true;
    const rawVerifiedAt = session?.mfaVerifiedAt || user?.mfaVerifiedAt;
    const mfaVerifiedAt = rawVerifiedAt ? Date.parse(String(rawVerifiedAt)) : NaN;
    const hasRecentMfa =
      mfaVerified &&
      Number.isFinite(mfaVerifiedAt) &&
      (Date.now() - mfaVerifiedAt) <= 30 * 60 * 1000;

    if (!hasRecentMfa) {
      res.status(403).json({
        success: false,
        error: {
          code: 'MFA_VERIFICATION_EXPIRED',
          message: 'Recent MFA verification required for this operation',
        },
      });
      return;
    }

    next();
  };

  // BE-C05: Only enforce recent MFA when the user has MFA enabled/enrolled OR org policy mandates MFA.
  const userWithMfa = user as (Express.User & { twoFactorEnabled?: boolean }) | undefined;
  const orgMandatesMfa = user?.organization?.requireMFA === true;
  const userHasMfaSignals = Boolean(
    orgMandatesMfa ||
    session?.mfaEnabled === true ||
    session?.mfaVerified === true ||
    session?.mfaVerifiedAt ||
    userWithMfa?.twoFactorEnabled === true ||
    user?.mfaVerified === true ||
    user?.mfaVerifiedAt
  );

  if (userHasMfaSignals) {
    return enforceRecentMfa();
  }

  if (
    session?.mfaEnabled === false ||
    process.env.NODE_ENV === 'test' ||
    process.env.VITEST === 'true'
  ) {
    return next();
  }

  // Fallback for cloud sessions (e.g. OIDC) where `session.mfaEnabled` was not populated at login:
  // inspect stored user/mfaSettings once and cache on the session so non-MFA users are never locked out.
  void (async () => {
    try {
      const [{ storage }, { mfaService }] = await Promise.all([
        import('../storage'),
        import('../services/mfaService'),
      ]);
      const userRecord = typeof storage.getUser === 'function'
        ? await storage.getUser(userId)
        : undefined;
      let hasEnrolledMfa = Boolean(userRecord?.twoFactorEnabled);

      if (!hasEnrolledMfa && typeof mfaService.getAllMFASettings === 'function') {
        const settings = await mfaService.getAllMFASettings(userId);
        hasEnrolledMfa = settings.some((s) => Boolean(s.isEnabled && s.isVerified));
      }

      if (session) {
        session.mfaEnabled = hasEnrolledMfa;
      }

      if (hasEnrolledMfa) {
        enforceRecentMfa();
        return;
      }
      next();
    } catch (error) {
      logger.warn('Failed to evaluate user MFA enrollment for high-risk check', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      next();
    }
  })();
}
