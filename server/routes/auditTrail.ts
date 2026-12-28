import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { isAuthenticated, getRequiredUserId, requireOrganizationRole } from '../replitAuth';
import {
  secureHandler,
  validateInput,
  NotFoundError,
  ValidationError,
} from '../utils/errorHandling';
import { auditService } from '../services/auditService';
import { requireOrganization, type MultiTenantRequest } from '../middleware/multiTenant';

const auditTrailQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  entityType: z.string().trim().max(100).optional(),
  action: z.string().trim().max(100).optional(),
  search: z.string().trim().max(200).optional(),
  dateFrom: z.string().optional(),
  dateTo: z.string().optional(),
});

const verifyChainQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(1000).default(100),
});

export function registerAuditTrailRoutes(router: Router) {
  router.get(
    '/',
    isAuthenticated,
    requireOrganization,
    validateInput(auditTrailQuerySchema, { source: 'query' }),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const validated = (res.locals.validated?.query ?? req.query) as z.infer<
        typeof auditTrailQuerySchema
      >;
      const { page = 1, limit = 50, entityType, action, search, dateFrom, dateTo } = validated;
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;

      const parsedDateFrom = dateFrom ? new Date(dateFrom) : undefined;
      const parsedDateTo = dateTo ? new Date(dateTo) : undefined;

      const auditQuery = {
        page,
        limit,
        ...(entityType && { entityType }),
        ...(action && { action }),
        ...(search && { search }),
        ...(parsedDateFrom && !isNaN(parsedDateFrom.getTime()) && { dateFrom: parsedDateFrom }),
        ...(parsedDateTo && !isNaN(parsedDateTo.getTime()) && { dateTo: parsedDateTo }),
      };

      const result = await auditService.getAuditLogs(organizationId, auditQuery);

      await auditService.logAction({
        action: 'view',
        entityType: 'audit_trail',
        entityId: 'system',
        userId,
        organizationId,
        ipAddress: req.ip ?? '',
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        metadata: { filters: auditQuery },
      });

      res.json({
        success: true,
        data: result,
      });
    })
  );

  router.get(
    '/stats',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;

      const stats = await auditService.getAuditStats(organizationId);
      res.json({
        success: true,
        data: stats,
      });
    })
  );

  /**
   * GET /api/audit-trail/verify-chain (CMP-M04)
   * Admin endpoint to verify cryptographic HMAC hash-chain integrity of audit logs.
   */
  router.get(
    '/verify-chain',
    isAuthenticated,
    requireOrganization,
    requireOrganizationRole('owner', 'admin'),
    validateInput(verifyChainQuerySchema, { source: 'query' }),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const validated = (res.locals.validated?.query ?? req.query) as z.infer<
        typeof verifyChainQuerySchema
      >;
      const limit = validated.limit ?? 100;

      const verification = await auditService.verifyChain(limit, organizationId);

      await auditService.logAction({
        action: 'view',
        entityType: 'audit_chain_verification',
        entityId: organizationId,
        userId,
        organizationId,
        ipAddress: req.ip ?? '',
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        metadata: { limit, valid: verification.valid, checkedCount: verification.count },
      });

      res.json({
        success: true,
        data: verification,
      });
    })
  );

  router.get(
    '/:id',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { id } = req.params;
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;

      if (!id) {
        throw new ValidationError('Audit entry ID is required');
      }

      const auditEntry = await auditService.getAuditById(id, organizationId);

      if (!auditEntry) {
        throw new NotFoundError('Audit entry not found');
      }

      await auditService.logAction({
        action: 'view',
        entityType: 'audit_log',
        entityId: id,
        userId,
        organizationId,
        ipAddress: req.ip ?? '',
        details: { message: `Viewed audit entry ${id}`, auditId: id },
      });

      res.json({
        success: true,
        data: auditEntry,
      });
    })
  );
}
