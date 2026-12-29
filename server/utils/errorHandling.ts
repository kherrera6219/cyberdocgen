/**
 * Enhanced Error Handling Utilities (EHR-01, OBS-03, API-01, API-04, API-15)
 *
 * Provides standardized error handling, production message sanitization,
 * PostgreSQL error mapping, request validation, and audit logging.
 */

import { Request, Response, NextFunction, RequestHandler } from 'express';
import { z, ZodError, ZodSchema } from 'zod';
import { logger } from './logger';
import { auditService } from '../services/auditService';
import { getUserId } from '../replitAuth';
import { getRequestId } from './requestContext';
import { captureException } from '../monitoring/sentry';
import { reportGcpError } from '../monitoring/googleCloud';
import {
  AppError,
  ValidationError,
  NotFoundError,
  UnauthorizedError,
  ForbiddenError,
} from './routeHelpers';

/**
 * Standard error response format
 */
interface ErrorResponse {
  success: false;
  error: {
    code: string;
    message: string;
    requestId?: string;
    details?: unknown;
  };
}

/**
 * Standard success response format
 */
interface SuccessResponse<T> {
  success: true;
  data: T;
  requestId?: string;
}

/**
 * Handler options for secureHandler
 */
interface SecureHandlerOptions {
  /** Log this action to audit trail */
  audit?: {
    action: 'create' | 'read' | 'update' | 'delete' | 'view';
    entityType: string;
    getEntityId?: (req: Request) => string;
  };
  /** Rate limit identifier */
  rateLimit?: string;
  /** Skip authentication (for public endpoints) */
  skipAuth?: boolean;
}

interface NormalizedErrorInfo {
  statusCode: number;
  code: string;
  message: string;
  details?: unknown;
}

function normalizeError(error: unknown): NormalizedErrorInfo {
  const isProduction = process.env.NODE_ENV === 'production';

  if (error instanceof AppError) {
    const statusCode = error.statusCode || 500;
    const code = error.code || error.name.toUpperCase().replace(/ERROR$/, '_ERROR');
    const isServerError = statusCode >= 500;
    const message = isProduction && isServerError
      ? (statusCode === 502
          ? 'Upstream service error'
          : statusCode === 503
            ? 'Service temporarily unavailable'
            : 'Internal server error')
      : error.message;

    return {
      statusCode,
      code,
      message,
      details: isProduction && isServerError ? undefined : error.details,
    };
  }

  if (error instanceof ZodError) {
    return {
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Invalid request data',
      details: error.errors.map((e) => ({
        path: e.path.join('.'),
        message: e.message,
      })),
    };
  }

  if (error && typeof error === 'object') {
    const errObj = error as {
      code?: string;
      type?: string;
      name?: string;
      status?: number;
      statusCode?: number;
      message?: string;
      details?: unknown;
    };

    if (errObj.code === 'EBADCSRFTOKEN') {
      return {
        statusCode: 403,
        code: 'CSRF_INVALID',
        message: 'Invalid CSRF token',
      };
    }

    if (errObj.type === 'entity.too.large') {
      return {
        statusCode: 413,
        code: 'PAYLOAD_TOO_LARGE',
        message: 'Request entity too large',
      };
    }

    // PostgreSQL error code mapping (EHR-01)
    if (typeof errObj.code === 'string') {
      if (errObj.code === '23505') {
        return {
          statusCode: 409,
          code: 'CONFLICT',
          message: 'Resource already exists',
        };
      }
      if (errObj.code === '23503') {
        return {
          statusCode: 400,
          code: 'FOREIGN_KEY_VIOLATION',
          message: 'Referenced resource does not exist',
        };
      }
      if (errObj.code === '22P02') {
        return {
          statusCode: 400,
          code: 'INVALID_INPUT',
          message: 'Invalid input identifier or format',
        };
      }
      if (errObj.code.startsWith('23')) {
        return {
          statusCode: 400,
          code: 'DATABASE_CONSTRAINT',
          message: 'Invalid request data',
        };
      }
    }

    // Explicit non-AppError HTTP status codes (e.g. body-parser SyntaxError 400)
    const explicitStatus = errObj.statusCode ?? errObj.status;
    if (typeof explicitStatus === 'number' && explicitStatus >= 400 && explicitStatus < 500) {
      return {
        statusCode: explicitStatus,
        code: errObj.code || (explicitStatus === 400 ? 'BAD_REQUEST' : 'CLIENT_ERROR'),
        message: isProduction && explicitStatus === 400 ? 'Bad request' : (errObj.message || 'Bad request'),
      };
    }
  }

  return {
    statusCode: 500,
    code: 'INTERNAL_ERROR',
    message: 'An unexpected error occurred',
  };
}

/**
 * Create a standardized error response
 */
export function createErrorResponse(
  error: Error | AppError | unknown,
  requestId?: string
): ErrorResponse {
  const normalized = normalizeError(error);
  const resolvedRequestId = requestId || getRequestId();

  return {
    success: false,
    error: {
      code: normalized.code,
      message: normalized.message,
      ...(resolvedRequestId ? { requestId: resolvedRequestId } : {}),
      ...(normalized.details !== undefined ? { details: normalized.details } : {}),
    },
  };
}

/**
 * Create a standardized success response
 */
export function createSuccessResponse<T>(
  data: T,
  requestId?: string
): SuccessResponse<T> {
  const resolvedRequestId = requestId || getRequestId();
  return {
    success: true,
    data,
    ...(resolvedRequestId ? { requestId: resolvedRequestId } : {}),
  };
}

export function getClientIp(req: Request): string {
  const xForwardedFor = req.headers['x-forwarded-for'];
  const forwardedIp = Array.isArray(xForwardedFor) ? xForwardedFor[0] : xForwardedFor?.split(',')[0];
  return forwardedIp?.trim() || (req.headers['x-real-ip'] as string) || req.ip || 'unknown';
}

/**
 * Secure async handler wrapper.
 *
 * CRITICAL FIX (OBS-03, API-01):
 * Audit logging now runs whenever the handler succeeds (`statusCode >= 200 && statusCode < 400`),
 * using `res.locals.auditEntityId` as fallback when creating new resources, rather than the
 * unreachable `!res.headersSent` check.
 */
export function secureHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>,
  options: SecureHandlerOptions = {}
): RequestHandler {
  return async (req: Request, res: Response, next: NextFunction) => {
    const requestId = req.requestId || (req.headers?.['x-request-id'] as string) || getRequestId();
    const startTime = Date.now();

    try {
      await fn(req, res, next);

      // Trigger audit logging on successful responses (2xx/3xx), including after headers were sent!
      const statusCode = typeof res.statusCode === 'number' ? res.statusCode : 200;
      if (options.audit && statusCode >= 200 && statusCode < 400) {
        const userId = getUserId(req);
        const localsEntityId = typeof res.locals?.auditEntityId === 'string' ? res.locals.auditEntityId : undefined;
        const entityId = options.audit.getEntityId?.(req) || localsEntityId || req.params?.id;

        await auditService.logAction({
          action: options.audit.action,
          entityType: options.audit.entityType,
          entityId,
          userId,
          ipAddress: getClientIp(req),
          userAgent: req.get('User-Agent'),
          sessionId: req.sessionID,
          metadata: {
            duration: Date.now() - startTime,
            requestId,
            statusCode,
          },
        }).catch((err) => {
          logger.warn('Failed to write audit log', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    } catch (error) {
      const normalized = normalizeError(error);
      const isClientError = normalized.statusCode < 500;

      if (!isClientError) {
        const errorObj = error instanceof Error ? error : new Error(String(error));
        logger.error('Request failed', {
          requestId,
          path: req.path,
          method: req.method,
          error: errorObj.message,
          stack: errorObj.stack,
          userId: getUserId(req),
          duration: Date.now() - startTime,
        });
        // BE-H04: Forward 5xx errors directly to Sentry and GCP Error Reporting so routes
        // wrapped in secureHandler are never invisible to observability backends.
        captureException(errorObj, {
          requestId,
          path: req.path,
          method: req.method,
          statusCode: normalized.statusCode,
          code: normalized.code,
          userId: getUserId(req),
        });
        reportGcpError(errorObj);
      }

      if (!res.headersSent) {
        const response = createErrorResponse(error, requestId);
        res.status(normalized.statusCode).json(response);
      } else {
        next(error);
      }
    }
  };
}

/**
 * Canonical Global Express Error Handler (EHR-01, API-04)
 *
 * Mount LAST in server/index.ts (after all routes, static middleware, Sentry, and GCP error middleware).
 * Always guards `res.headersSent`, sanitizes 5xx messages in production, maps Zod/AppError/PG codes,
 * and returns the uniform `{ success: false, error: { code, message, requestId, details? } }` envelope.
 */
export function globalErrorHandler(
  error: Error,
  req: Request,
  res: Response,
  next: NextFunction
): void {
  if (res.headersSent) {
    return next(error);
  }

  const requestId = req.requestId || (req.headers?.['x-request-id'] as string) || getRequestId();
  const normalized = normalizeError(error);
  const isClientError = normalized.statusCode < 500;

  if (!isClientError) {
    logger.error('Unhandled application error', {
      requestId,
      path: req.path,
      method: req.method,
      code: normalized.code,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      userId: getUserId(req),
    });
  } else {
    logger.warn('Client request error', {
      requestId,
      path: req.path,
      method: req.method,
      statusCode: normalized.statusCode,
      code: normalized.code,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const response = createErrorResponse(error, requestId);
  res.status(normalized.statusCode).json(response);
}

/**
 * Input validation middleware factory (API-15)
 *
 * Validates body, query, or params against a Zod schema and writes coerced/defaulted
 * values back to `req` and `res.locals.validated` so downstream handlers observe them.
 */
export function validateInput<T extends ZodSchema>(
  schema: T,
  options: { source?: 'body' | 'query' | 'params' } = {}
): RequestHandler {
  const { source = 'body' } = options;

  return (req: Request, res: Response, next: NextFunction) => {
    const requestId = req.requestId || (req.headers?.['x-request-id'] as string) || getRequestId();

    try {
      const data = source === 'body'
        ? req.body
        : source === 'query'
          ? req.query
          : req.params;

      const parsed = schema.parse(data);

      if (!res.locals) {
        (res as { locals: Record<string, unknown> }).locals = {};
      }
      const existingValidated = (res.locals.validated && typeof res.locals.validated === 'object')
        ? (res.locals.validated as Record<string, unknown>)
        : {};
      if (source === 'body') {
        existingValidated.body = parsed;
      } else if (source === 'query') {
        existingValidated.query = parsed;
      } else {
        existingValidated.params = parsed;
      }
      res.locals.validated = existingValidated;

      if (source === 'body') {
        req.body = parsed;
        req.validatedBody = parsed;
      } else if (source === 'query') {
        req.validatedQuery = parsed;
        try {
          req.query = parsed as Request['query'];
        } catch {
          // Express 5/readonly query getters fall back to req.validatedQuery & res.locals.validated.query
        }
      } else if (source === 'params') {
        req.validatedParams = parsed;
        try {
          req.params = parsed as Request['params'];
        } catch {
          // Fallback to req.validatedParams & res.locals.validated.params
        }
      }

      next();
    } catch (error) {
      if (error instanceof ZodError) {
        const response = createErrorResponse(error, requestId);
        return res.status(400).json(response);
      }
      next(error);
    }
  };
}

/**
 * Validate path parameters
 */
export function validateParams<T extends ZodSchema>(schema: T): RequestHandler {
  return validateInput(schema, { source: 'params' });
}

/**
 * Validate query parameters
 */
export function validateQuery<T extends ZodSchema>(schema: T): RequestHandler {
  return validateInput(schema, { source: 'query' });
}

/**
 * Common validation schemas
 */
export const commonSchemas = {
  /** UUID parameter validation */
  uuid: z.object({
    id: z.string().uuid('Invalid ID format'),
  }),

  /** Pagination query parameters */
  pagination: z.object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    offset: z.coerce.number().int().min(0).optional(),
    cursor: z.string().optional(),
    sortBy: z.string().max(64).optional(),
    sortOrder: z.enum(['asc', 'desc']).default('desc'),
  }),

  /** Search query */
  search: z.object({
    q: z.string().min(1).max(200).optional(),
    filters: z.record(z.string()).optional(),
  }),
};

/**
 * Ensure user is authenticated - throws UnauthorizedError if not
 */
export function requireAuth(req: Request): string {
  const userId = getUserId(req);
  if (!userId) {
    throw new UnauthorizedError('Authentication required');
  }
  return userId;
}

/**
 * Ensure resource exists - throws NotFoundError if not
 */
export function requireResource<T>(
  resource: T | null | undefined,
  resourceName: string = 'Resource'
): asserts resource is T {
  if (!resource) {
    throw new NotFoundError(`${resourceName} not found`);
  }
}

/**
 * Ensure user has permission - throws ForbiddenError if not
 */
export function requirePermission(
  hasPermission: boolean,
  message: string = 'Access denied'
): asserts hasPermission is true {
  if (!hasPermission) {
    throw new ForbiddenError(message);
  }
}

/**
 * Wrap existing handler to use secureHandler pattern
 */
export function wrapHandler(
  handler: (req: Request, res: Response) => Promise<void>,
  options: SecureHandlerOptions = {}
): RequestHandler {
  return secureHandler(async (req, res, _next) => {
    await handler(req, res);
  }, options);
}

/**
 * Rate limit error (429)
 */
export class RateLimitError extends AppError {
  constructor(message: string = 'Too many requests', details?: {
    retryAfter?: string | number | string[];
    code?: string;
    [key: string]: any;
  }) {
    super(message, 429, details?.code || 'RATE_LIMIT_EXCEEDED', details);
  }
}

/**
 * Conflict error (409)
 */
export class ConflictError extends AppError {
  constructor(message: string = 'Resource conflict', details?: unknown) {
    super(message, 409, 'CONFLICT', details);
  }
}

/**
 * Service unavailable error (503)
 */
export class ServiceUnavailableError extends AppError {
  constructor(message: string = 'Service temporarily unavailable', details?: unknown) {
    super(message, 503, 'SERVICE_UNAVAILABLE', details);
  }
}

/**
 * Bad gateway error (502) - for upstream failures
 */
export class BadGatewayError extends AppError {
  constructor(message: string = 'Upstream service error', details?: unknown) {
    super(message, 502, 'BAD_GATEWAY', details);
  }
}

/**
 * AI Service error (502/503)
 */
export class AIServiceError extends AppError {
  constructor(message: string = 'AI service error', details?: unknown) {
    super(message, 502, 'AI_SERVICE_ERROR', details);
  }
}

export {
  AppError,
  ValidationError,
  NotFoundError,
  UnauthorizedError,
  ForbiddenError,
};
