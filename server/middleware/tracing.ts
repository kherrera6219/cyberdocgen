import { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'crypto';
import { logger } from '../utils/logger';
import {
  formatTraceparent,
  generateW3CSpanId,
  generateW3CTraceId,
  parseTraceparent,
  runWithRequestContext,
  updateRequestContext,
} from '../utils/requestContext';

/**
 * Tracing & Correlation Middleware (OBS-05, OBS-10, OBS-11)
 *
 * 1. Parses incoming W3C `traceparent`, `X-Trace-ID`, and `X-Request-ID` headers.
 * 2. Populates `AsyncLocalStorage<RequestContext>` so every downstream logger call
 *    and outbound `resilientFetch` automatically correlates with `requestId` & `traceId`.
 * 3. Returns `X-Request-ID`, `X-Trace-ID`, `X-Span-ID`, and `traceparent` headers.
 * 4. Emits a single canonical `request_end` access log at INFO / WARN / ERROR level.
 */

export interface TraceContext {
  requestId: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startTime: number;
}

function isHealthPath(pathname: string): boolean {
  return (
    pathname === '/health' ||
    pathname === '/ready' ||
    pathname === '/live' ||
    pathname.startsWith('/health/')
  );
}

/**
 * Create tracing and correlation middleware.
 */
export function tracingMiddleware() {
  return function tracingRequestHandler(req: Request, res: Response, next: NextFunction) {
    // BE-H05 / OPS-H6: Prevent duplicate tracing contexts or double `request_end` logs if mounted more than once
    const traceableReq = req as Request & { __tracingAttached?: boolean };
    if (traceableReq.__tracingAttached) {
      return next();
    }
    traceableReq.__tracingAttached = true;

    const incomingTraceparent = parseTraceparent(
      typeof req.headers['traceparent'] === 'string' ? req.headers['traceparent'] : undefined
    );

    const incomingRequestId =
      (typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'].trim() : undefined) ||
      req.requestId;

    const requestId = incomingRequestId || randomUUID();
    const traceId =
      incomingTraceparent?.traceId ||
      (typeof req.headers['x-trace-id'] === 'string' ? req.headers['x-trace-id'].trim() : undefined) ||
      generateW3CTraceId();
    const spanId = generateW3CSpanId();
    const parentSpanId =
      incomingTraceparent?.parentSpanId ||
      (typeof req.headers['x-parent-span-id'] === 'string' ? req.headers['x-parent-span-id'].trim() : undefined);

    req.requestId = requestId;
    req.traceId = traceId;
    req.spanId = spanId;
    req.parentSpanId = parentSpanId;

    const traceContext: TraceContext = {
      requestId,
      traceId,
      spanId,
      parentSpanId,
      startTime: Date.now(),
    };

    res.locals.traceContext = traceContext;

    res.setHeader('X-Request-ID', requestId);
    res.setHeader('X-Trace-ID', traceId);
    res.setHeader('X-Span-ID', spanId);
    if (parentSpanId) {
      res.setHeader('X-Parent-Span-ID', parentSpanId);
    }
    const outboundTraceparent = formatTraceparent({
      traceId,
      spanId,
      traceFlags: incomingTraceparent?.traceFlags || '01',
    });
    if (outboundTraceparent) {
      res.setHeader('traceparent', outboundTraceparent);
    }

    const requestContext = {
      requestId,
      traceId,
      spanId,
      parentSpanId,
      traceFlags: incomingTraceparent?.traceFlags || '01',
    };

    runWithRequestContext(requestContext, () => {
      if (!isHealthPath(req.path)) {
        logger.debug('request_start', {
          type: 'request_start',
          requestId,
          traceId,
          spanId,
          method: req.method,
          path: req.path,
        });
      }

      res.on('finish', () => {
        const durationMs = Date.now() - traceContext.startTime;
        const userId =
          req.user?.claims?.sub ||
          (req.user?.id !== undefined ? String(req.user.id) : undefined) ||
          req.session?.userId;

        updateRequestContext({
          userId,
          organizationId: req.organizationId,
        });

        if (isHealthPath(req.path) && res.statusCode < 400) {
          return;
        }

        const routeTemplate = req.route?.path ? `${req.baseUrl || ''}${req.route.path}` : req.path;
        const responseLog = {
          type: 'request_end',
          requestId,
          traceId,
          spanId,
          method: req.method,
          route: routeTemplate,
          statusCode: res.statusCode,
          durationMs,
          userId,
          organizationId: req.organizationId,
        };

        if (res.statusCode >= 500) {
          logger.error('request_end', responseLog);
        } else if (res.statusCode >= 400 || durationMs > 1000) {
          logger.warn('request_end', responseLog);
        } else {
          logger.info('request_end', responseLog);
        }
      });

      next();
    });
  };
}

/**
 * Get trace context from response locals
 */
export function getTraceContext(res: Response): TraceContext | undefined {
  return res.locals.traceContext as TraceContext | undefined;
}

/**
 * Create a child span for nested operations
 */
export function createChildSpan(parentContext: TraceContext): TraceContext {
  return {
    requestId: parentContext.requestId,
    traceId: parentContext.traceId,
    spanId: generateW3CSpanId(),
    parentSpanId: parentContext.spanId,
    startTime: Date.now(),
  };
}

/**
 * Log with trace context at the requested severity level (fixes OBS-10).
 */
export function logWithTrace(
  level: 'info' | 'warn' | 'error' | 'debug',
  message: string,
  context: TraceContext,
  data?: Record<string, unknown>
) {
  const payload = {
    requestId: context.requestId,
    traceId: context.traceId,
    spanId: context.spanId,
    parentSpanId: context.parentSpanId,
    ...data,
  };

  switch (level) {
    case 'error':
      logger.error(message, payload);
      break;
    case 'warn':
      logger.warn(message, payload);
      break;
    case 'info':
      logger.info(message, payload);
      break;
    case 'debug':
      logger.debug(message, payload);
      break;
  }
}
