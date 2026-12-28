import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { apiLimiter } from '../middleware/rateLimiter';
import { validateBody } from '../middleware/routeValidation';
import { getUserId } from '../replitAuth';
import { logger } from '../utils/logger';
import { captureException } from '../monitoring/sentry';
import { secureHandler } from '../utils/errorHandling';

const clientErrorSchema = z.object({
  message: z.string().min(1, 'Error message required'),
  stack: z.string().optional().nullable(),
  componentStack: z.string().optional().nullable(),
  errorId: z.string().optional().nullable(),
  timestamp: z.string().optional().nullable(),
  userAgent: z.string().optional().nullable(),
  url: z.string().optional().nullable(),
});

function truncate(value: string | null | undefined, maxLength: number): string | undefined {
  if (!value) {
    return undefined;
  }
  return value.length > maxLength ? `${value.slice(0, maxLength)}...` : value;
}

function sanitizeUrl(rawUrl: string | null | undefined): string | undefined {
  if (!rawUrl) {
    return undefined;
  }
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return truncate(rawUrl, 512);
  }
}

export function registerClientErrorRoutes(router: Router) {
  /**
   * Report client-side error for server-side logging & Sentry forwarding (OBS-13).
   * Forwards validated client errors (including sanitized stack) to Sentry server-side
   * while NEVER echoing stacks back in HTTP responses.
   */
  router.post(
    '/',
    apiLimiter,
    validateBody(clientErrorSchema),
    secureHandler(async (req: Request, res: Response) => {
      const userId = getUserId(req);
      const { message, stack, componentStack, errorId, timestamp, userAgent, url } = req.body;
      const sanitizedMessage = truncate(message, 1000) || 'Unknown client error';
      const sanitizedStack = truncate(stack, 4000);
      const sanitizedComponentStack = truncate(componentStack, 2000);
      const sanitizedErrorId = truncate(errorId, 128);
      const sanitizedTimestamp = truncate(timestamp, 128);
      const sanitizedUrl = sanitizeUrl(url);
      const sanitizedUserAgent = truncate(userAgent, 512);

      logger.error('Client error report', {
        userId,
        errorId: sanitizedErrorId,
        message: sanitizedMessage,
        stack: process.env.NODE_ENV === 'production' ? undefined : sanitizedStack,
        componentStack: process.env.NODE_ENV === 'production' ? undefined : sanitizedComponentStack,
        timestamp: sanitizedTimestamp,
        userAgent: sanitizedUserAgent,
        url: sanitizedUrl,
        ip: req.ip,
      });

      // Forward validated client error with stack to Sentry server-side (OBS-13)
      const clientError = new Error(`[ClientError] ${sanitizedMessage}`);
      clientError.name = 'ClientReportedError';
      if (sanitizedStack) {
        clientError.stack = sanitizedStack;
      }
      captureException(clientError, {
        source: 'client-error-endpoint',
        userId,
        errorId: sanitizedErrorId,
        componentStack: sanitizedComponentStack,
        url: sanitizedUrl,
        userAgent: sanitizedUserAgent,
        clientTimestamp: sanitizedTimestamp,
      });

      res.json({ success: true, message: 'Error reported' });
    })
  );
}
