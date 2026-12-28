import crypto from 'crypto';
import type { Request, Response, NextFunction, RequestHandler } from 'express';
import { LRUCache } from 'lru-cache';
import { stableStringify } from '../utils/dataIntegrity';
import { ConflictError, ValidationError } from '../utils/errorHandling';
import { logger } from '../utils/logger';

/**
 * Idempotency-Key Middleware (API-05)
 *
 * Prevents duplicate document creation, batch generation jobs, PR creation,
 * or approval mutations on client retries and network replays.
 *
 * Keyed by: `(organizationId, userId, method, path, idempotencyKey)`
 * - Validates request payload SHA-256 hash; returns 409 Conflict on payload mismatch.
 * - Returns 409 Conflict if an identical key is already in-flight.
 * - Stores completed 2xx/3xx/4xx responses in a bounded LRU/TTL store (default 24h, max 2000).
 */

interface IdempotencyRecord {
  status: 'in_progress' | 'completed';
  requestHash: string;
  statusCode?: number;
  body?: unknown;
  contentType?: string;
  createdAt: number;
}

export interface IdempotencyOptions {
  /** Maximum entries in the bounded store (default: 2000) */
  maxEntries?: number;
  /** Time-to-live in milliseconds (default: 24 hours) */
  ttlMs?: number;
  /** Whether to require the Idempotency-Key header on protected routes (default: false — opt-in when header present) */
  required?: boolean;
}

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 2000;
const MAX_KEY_LENGTH = 255;

const sharedIdempotencyStore = new LRUCache<string, IdempotencyRecord>({
  max: DEFAULT_MAX_ENTRIES,
  ttl: DEFAULT_TTL_MS,
});

function hashRequestBody(body: unknown): string {
  const canonical = stableStringify(body ?? null);
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function buildCompositeKey(req: Request, rawKey: string): string {
  const orgId = req.organizationId || 'global';
  const userId =
    req.user?.claims?.sub ||
    (req.user?.id !== undefined ? String(req.user.id) : undefined) ||
    req.session?.userId ||
    'anonymous';
  const method = req.method.toUpperCase();
  const normalizedPath = `${req.baseUrl || ''}${req.path || ''}`;
  return `${orgId}:${userId}:${method}:${normalizedPath}:${rawKey}`;
}

export function clearIdempotencyStore(): void {
  sharedIdempotencyStore.clear();
}

export function idempotencyMiddleware(options: IdempotencyOptions = {}): RequestHandler {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const store =
    options.maxEntries || options.ttlMs
      ? new LRUCache<string, IdempotencyRecord>({
          max: options.maxEntries ?? DEFAULT_MAX_ENTRIES,
          ttl: ttlMs,
        })
      : sharedIdempotencyStore;

  return (req: Request, res: Response, next: NextFunction) => {
    const method = req.method.toUpperCase();
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      return next();
    }

    const rawHeader = req.get('Idempotency-Key') ?? req.get('X-Idempotency-Key');
    if (!rawHeader || !rawHeader.trim()) {
      if (options.required) {
        return next(new ValidationError('Idempotency-Key header is required for this operation'));
      }
      return next();
    }

    const idempotencyKey = rawHeader.trim();
    if (idempotencyKey.length > MAX_KEY_LENGTH) {
      return next(new ValidationError(`Idempotency-Key must not exceed ${MAX_KEY_LENGTH} characters`));
    }

    const compositeKey = buildCompositeKey(req, idempotencyKey);
    const requestHash = hashRequestBody(req.body);

    const existing = store.get(compositeKey);
    if (existing) {
      if (existing.requestHash !== requestHash) {
        logger.warn('Idempotency-Key reused with mismatched payload', {
          path: req.path,
          method,
          organizationId: req.organizationId,
        });
        return next(
          new ConflictError(
            'Idempotency-Key has already been used with a different request payload',
            { code: 'IDEMPOTENCY_KEY_CONFLICT' }
          )
        );
      }

      if (existing.status === 'in_progress') {
        return next(
          new ConflictError(
            'A request with this Idempotency-Key is currently in progress',
            { code: 'IDEMPOTENCY_IN_PROGRESS' }
          )
        );
      }

      res.setHeader('Idempotency-Replayed', 'true');
      if (existing.contentType) {
        res.setHeader('Content-Type', existing.contentType);
      }
      res.status(existing.statusCode ?? 200).json(existing.body);
      return;
    }

    // Reserve key while request executes
    store.set(
      compositeKey,
      {
        status: 'in_progress',
        requestHash,
        createdAt: Date.now(),
      },
      { ttl: ttlMs }
    );

    let capturedBody: unknown = undefined;
    let bodyCaptured = false;
    const originalJson = res.json.bind(res);

    res.json = ((body: unknown) => {
      capturedBody = body;
      bodyCaptured = true;
      return originalJson(body);
    }) as Response['json'];

    res.on('finish', () => {
      // Do not cache 5xx server failures so clients can safely retry transient errors
      if (res.statusCode >= 500 || !bodyCaptured) {
        store.delete(compositeKey);
        return;
      }

      store.set(
        compositeKey,
        {
          status: 'completed',
          requestHash,
          statusCode: res.statusCode,
          body: capturedBody,
          contentType: String(res.getHeader('Content-Type') || 'application/json'),
          createdAt: Date.now(),
        },
        { ttl: ttlMs }
      );
    });

    res.on('close', () => {
      if (!res.writableEnded) {
        const current = store.get(compositeKey);
        if (current?.status === 'in_progress') {
          store.delete(compositeKey);
        }
      }
    });

    next();
  };
}
