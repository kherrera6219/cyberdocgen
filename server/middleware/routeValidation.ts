import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { logger } from '../utils/logger';
import {
  validateInput,
  validateQuery,
  validateParams,
} from '../utils/errorHandling';

export interface ValidationError {
  field: string;
  message: string;
  code?: string;
}

export function formatZodErrors(error: ZodError): ValidationError[] {
  return error.errors.map((err) => ({
    field: err.path.join('.'),
    message: err.message,
    code: err.code,
  }));
}

// Re-export canonical validation middlewares from errorHandling.ts (API-15)
export const validateBody = validateInput;
export { validateQuery, validateParams };

export interface RouteInfo {
  path: string;
  method: string;
  requiresAuth: boolean;
  requiresMfa: boolean;
  rateLimitTier: 'low' | 'medium' | 'high' | 'critical';
  validationSchema?: unknown;
}

export const API_ROUTES: RouteInfo[] = [
  { path: '/health', method: 'GET', requiresAuth: false, requiresMfa: false, rateLimitTier: 'low' },
  { path: '/ready', method: 'GET', requiresAuth: false, requiresMfa: false, rateLimitTier: 'low' },
  { path: '/live', method: 'GET', requiresAuth: false, requiresMfa: false, rateLimitTier: 'low' },
  { path: '/metrics', method: 'GET', requiresAuth: false, requiresMfa: false, rateLimitTier: 'low' },
  { path: '/api-docs*', method: 'GET', requiresAuth: false, requiresMfa: false, rateLimitTier: 'low' },
  { path: '/api/config', method: 'GET', requiresAuth: false, requiresMfa: false, rateLimitTier: 'low' },
  { path: '/api/csrf-token', method: 'GET', requiresAuth: false, requiresMfa: false, rateLimitTier: 'low' },
  { path: '/api/login', method: 'ALL', requiresAuth: false, requiresMfa: false, rateLimitTier: 'high' },
  { path: '/api/logout', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'low' },
  { path: '/api/callback', method: 'ALL', requiresAuth: false, requiresMfa: false, rateLimitTier: 'high' },
  { path: '/api/auth/user', method: 'GET', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/auth/mfa/*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'high' },
  { path: '/api/auth/enterprise*', method: 'ALL', requiresAuth: false, requiresMfa: false, rateLimitTier: 'high' },
  { path: '/api/enterprise-auth*', method: 'ALL', requiresAuth: false, requiresMfa: false, rateLimitTier: 'high' },
  { path: '/api/auth/microsoft*', method: 'ALL', requiresAuth: false, requiresMfa: false, rateLimitTier: 'high' },
  { path: '/api/auth/temp-login', method: 'POST', requiresAuth: false, requiresMfa: false, rateLimitTier: 'high' },
  { path: '/api/auth/temp-logout', method: 'POST', requiresAuth: true, requiresMfa: false, rateLimitTier: 'low' },
  { path: '/api/contact', method: 'POST', requiresAuth: false, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/v1/*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/organizations*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/company-profiles*', method: 'ALL', requiresAuth: true, requiresMfa: true, rateLimitTier: 'high' },
  { path: '/api/documents/generate', method: 'POST', requiresAuth: true, requiresMfa: true, rateLimitTier: 'critical' },
  { path: '/api/documents/generate-single', method: 'POST', requiresAuth: true, requiresMfa: true, rateLimitTier: 'high' },
  { path: '/api/documents*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/ai/health', method: 'GET', requiresAuth: false, requiresMfa: false, rateLimitTier: 'low' },
  { path: '/api/ai/stats', method: 'GET', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/ai/*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'high' },
  { path: '/api/storage/backups*', method: 'ALL', requiresAuth: true, requiresMfa: true, rateLimitTier: 'high' },
  { path: '/api/storage*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/admin/*', method: 'ALL', requiresAuth: true, requiresMfa: true, rateLimitTier: 'critical' },
  { path: '/api/audit-trail*', method: 'ALL', requiresAuth: true, requiresMfa: true, rateLimitTier: 'high' },
  { path: '/api/audit-logs*', method: 'ALL', requiresAuth: true, requiresMfa: true, rateLimitTier: 'high' },
  { path: '/api/gap-analysis*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'high' },
  { path: '/api/document-templates*', method: 'GET', requiresAuth: false, requiresMfa: false, rateLimitTier: 'low' },
  { path: '/api/frameworks*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/export-document', method: 'POST', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/analyze-document-quality', method: 'POST', requiresAuth: true, requiresMfa: false, rateLimitTier: 'high' },
  { path: '/api/generate-document', method: 'POST', requiresAuth: true, requiresMfa: false, rateLimitTier: 'high' },
  { path: '/api/save-document', method: 'POST', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/compliance-chat', method: 'POST', requiresAuth: true, requiresMfa: false, rateLimitTier: 'high' },
  { path: '/api/analytics*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/evidence*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/controls*', method: 'ALL', requiresAuth: true, requiresMfa: true, rateLimitTier: 'high' },
  { path: '/api/auditor-vault*', method: 'ALL', requiresAuth: true, requiresMfa: true, rateLimitTier: 'high' },
  { path: '/api/auditor*', method: 'ALL', requiresAuth: true, requiresMfa: true, rateLimitTier: 'high' },
  { path: '/api/notifications*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/approvals*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/health*', method: 'ALL', requiresAuth: false, requiresMfa: false, rateLimitTier: 'low' },
  { path: '/api/local*', method: 'ALL', requiresAuth: false, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/mcp*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'high' },
  { path: '/api/vendors*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/risks*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/dashboard*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/oscal*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/drift*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/diagrams*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/policy-as-code*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/cloud*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/connectors*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/web-import*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/repository*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/projects*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/roles*', method: 'ALL', requiresAuth: true, requiresMfa: true, rateLimitTier: 'medium' },
  { path: '/api/profile*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/ai-sessions*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/generation-jobs*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/questionnaire-solver*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/git-pr*', method: 'ALL', requiresAuth: true, requiresMfa: true, rateLimitTier: 'medium' },
  { path: '/api/trust-center*', method: 'ALL', requiresAuth: false, requiresMfa: false, rateLimitTier: 'low' },
  { path: '/api/digital-twin*', method: 'ALL', requiresAuth: true, requiresMfa: false, rateLimitTier: 'medium' },
  { path: '/api/client-errors', method: 'POST', requiresAuth: false, requiresMfa: false, rateLimitTier: 'low' },
];

export const validateRouteAccess = (req: Request, _res: Response, next: NextFunction) => {
  const pathname = req.path;
  const method = req.method.toUpperCase();

  const isApiOrHealthRoute =
    pathname.startsWith('/api') ||
    pathname === '/health' ||
    pathname === '/ready' ||
    pathname === '/live' ||
    pathname === '/metrics';

  if (!isApiOrHealthRoute) {
    return next();
  }

  const route = API_ROUTES.find((r) => {
    if (r.method === 'ALL' || r.method === method) {
      const prefix = r.path.replace('*', '');
      return pathname === prefix || pathname.startsWith(prefix);
    }
    return false;
  });

  if (!route) {
    logger.warn('Unknown API route accessed', { path: pathname, method, ip: req.ip });
    return next();
  }

  // Logged at debug level to avoid triple per-request INFO log inflation (OBS-11)
  logger.debug('API route accessed', {
    path: pathname,
    method,
    requiresAuth: route.requiresAuth,
    requiresMfa: route.requiresMfa,
    rateLimitTier: route.rateLimitTier,
  });

  req.routeInfo = route;
  next();
};

export const logRoutePerformance = (req: Request, res: Response, next: NextFunction) => {
  const start = Date.now();

  res.on('finish', () => {
    const duration = Date.now() - start;
    const route = req.routeInfo;

    if (route && duration > 1000) {
      logger.warn('Slow API response', {
        path: req.path,
        method: req.method,
        duration,
        statusCode: res.statusCode,
        rateLimitTier: route.rateLimitTier,
      });
    }
  });

  next();
};
