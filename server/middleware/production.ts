import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { LRUCache } from 'lru-cache';
import { logger } from '../utils/logger';
import { globalErrorHandler as canonicalGlobalErrorHandler } from '../utils/errorHandling';
import { healthCheckHandler } from '../utils/health';
import { securityHeaders as canonicalSecurityHeaders } from './security';

/**
 * Sanitize error messages for production responses.
 */
export function sanitizeError(error: any): { message: string; code?: string } {
  const isDevelopment = process.env.NODE_ENV === 'development';

  if (isDevelopment) {
    return {
      message: error?.message || 'Internal server error',
      code: error?.code,
    };
  }

  const safeErrors = new Map<string, string>([
    ['ValidationError', 'Invalid input data'],
    ['UnauthorizedError', 'Authentication required'],
    ['ForbiddenError', 'Access denied'],
    ['NotFoundError', 'Resource not found'],
    ['ConflictError', 'Resource already exists'],
    ['RateLimitError', 'Too many requests'],
  ]);

  const errorType = error?.constructor?.name || '';
  return {
    message: safeErrors.get(errorType) || 'Internal server error',
    code: error?.code && ['VALIDATION_ERROR', 'AUTH_ERROR'].includes(error.code) ? error.code : undefined,
  };
}

/**
 * Delegates directly to canonical sanitized `globalErrorHandler` without logging raw req.body/req.headers (OBS-08, EHR-01).
 */
export const globalErrorHandler = canonicalGlobalErrorHandler;

/**
 * Request ID middleware using cryptographically secure `crypto.randomUUID()` (SEC-L02).
 */
export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const headerId = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'].trim() : '';
  const requestId = req.requestId || headerId || crypto.randomUUID();

  req.requestId = requestId;
  req.headers['x-request-id'] = requestId;
  res.setHeader('X-Request-ID', requestId);

  next();
}

/**
 * Bounded LRU response cache preventing heap exhaustion & cross-tenant poisoning (PS-H4, CRM-07).
 */
class SimpleCache {
  private store = new LRUCache<string, { value: unknown }>({
    max: 500,
    ttl: 5 * 60 * 1000, // default 5 minutes
  });

  get(key: string): any {
    const entry = this.store.get(key);
    return entry === undefined ? null : entry.value;
  }

  set(key: string, data: any, ttlSeconds: number): void {
    const ttlMs = Math.max(1, Math.floor(ttlSeconds * 1000));
    this.store.set(key, { value: data }, { ttl: ttlMs });
  }

  invalidateByPattern(pattern: string): number {
    let invalidated = 0;
    for (const key of this.store.keys()) {
      if (key.includes(pattern)) {
        this.store.delete(key);
        invalidated++;
      }
    }
    return invalidated;
  }

  invalidate(key: string): boolean {
    return this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  getStats(): { size: number; max: number; keys: string[] } {
    return {
      size: this.store.size,
      max: this.store.max,
      keys: Array.from(this.store.keys()),
    };
  }
}

const cache = new SimpleCache();

/**
 * Tenant-isolated response caching middleware (PS-H4).
 * Includes `organizationId` and `userId` in every cache key so multi-org users
 * switching `X-Organization-Id` can never receive cross-tenant cached responses.
 */
export function cacheMiddleware(duration: number = 300) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (req.method !== 'GET') {
      return next();
    }

    const orgId = req.organizationId || 'no-org';
    const userId = req.user?.claims?.sub || (req.user?.id !== undefined ? String(req.user.id) : undefined) || req.session?.userId || 'anonymous';
    const cacheKey = `${orgId}:${userId}:${req.originalUrl}`;

    const cachedResponse = cache.get(cacheKey);
    if (cachedResponse !== null) {
      res.setHeader('X-Cache', 'HIT');
      res.json(cachedResponse);
      return;
    }

    const originalJson = res.json;
    res.json = function (data: any) {
      if (res.statusCode === 200) {
        cache.set(cacheKey, data, duration);
        res.setHeader('X-Cache', 'MISS');
      }
      return originalJson.call(this, data);
    };

    next();
  };
}

export { cache };

/**
 * Delegates to canonical health check handler (removes hardcoded stub).
 */
export const healthCheck = healthCheckHandler;

/**
 * Delegates to canonical security headers middleware.
 */
export const securityHeaders = canonicalSecurityHeaders;

/**
 * Kept as compatibility export; primary shutdown coordination lives in `server/index.ts`.
 */
export function setupGracefulShutdown(server: { close: (cb?: () => void) => void }): void {
  const shutdown = (signal: string) => {
    logger.info(`Received ${signal}, shutting down gracefully`);
    server.close(() => {
      logger.info('Server closed');
      process.exit(0);
    });

    const forceTimer = setTimeout(() => {
      logger.error('Forced shutdown after timeout');
      process.exit(1);
    }, 25_000);
    forceTimer.unref?.();
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
}
