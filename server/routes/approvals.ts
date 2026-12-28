import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { storage } from '../storage';
import { isAuthenticated, getRequiredUserId } from '../replitAuth';
import { auditService, AuditAction, RiskLevel } from '../services/auditService';
import {
  secureHandler,
  validateInput,
  validateQuery,
  NotFoundError,
  getClientIp,
} from '../utils/errorHandling';
import {
  type MultiTenantRequest,
  requireOrganization,
  requireOrganizationRole,
  getDocumentWithOrgCheck,
} from '../middleware/multiTenant';
import { paginationQuerySchema } from '../validation/requestSchemas';

const approvalActionSchema = z
  .object({
    comment: z.string().max(5000).optional().default(''),
  })
  .strict();

const listApprovalsQuerySchema = paginationQuerySchema.extend({
  status: z.enum(['all', 'pending', 'approved', 'rejected']).optional(),
});

export function registerApprovalsRoutes(router: Router) {
  router.get(
    '/',
    isAuthenticated,
    requireOrganization,
    validateQuery(listApprovalsQuerySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const query = (req.validatedQuery ?? listApprovalsQuerySchema.parse(req.query)) as z.infer<
        typeof listApprovalsQuerySchema
      >;
      const page = query.page ?? Math.floor(query.offset / query.limit) + 1;
      const offset = (page - 1) * query.limit;

      const approvals = await storage.getDocumentApprovals(query.status, organizationId, {
        limit: query.limit,
        page,
      });

      const enrichedApprovals = await Promise.all(
        approvals.map(async (approval) => {
          const { document, authorized } = await getDocumentWithOrgCheck(
            approval.documentId,
            organizationId
          );
          if (!authorized || !document) {
            return null;
          }
          return {
            ...approval,
            documentTitle: document.title,
            documentFramework: document.framework,
          };
        })
      );

      res.json({
        success: true,
        data: enrichedApprovals.filter(Boolean),
        pagination: { limit: query.limit, offset },
      });
    })
  );

  router.get(
    '/:id',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { id } = req.params;
      const organizationId = req.organizationId!;
      const approval = await storage.getDocumentApproval(id, organizationId);

      if (!approval) {
        throw new NotFoundError('Approval not found');
      }

      const { document, authorized } = await getDocumentWithOrgCheck(
        approval.documentId,
        organizationId
      );
      if (!authorized || !document) {
        throw new NotFoundError('Approval not found');
      }

      res.json({
        success: true,
        data: {
          ...approval,
          documentTitle: document.title,
          documentFramework: document.framework,
        },
      });
    })
  );

  router.post(
    '/:id/approve',
    isAuthenticated,
    requireOrganization,
    requireOrganizationRole('owner', 'admin', 'compliance_officer'),
    validateInput(approvalActionSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { id } = req.params;
      const organizationId = req.organizationId!;
      const userId = getRequiredUserId(req);
      const validated = req.body as z.infer<typeof approvalActionSchema>;

      const existing = await storage.getDocumentApproval(id, organizationId);
      if (!existing) {
        throw new NotFoundError('Approval not found');
      }

      const { authorized } = await getDocumentWithOrgCheck(existing.documentId, organizationId);
      if (!authorized) {
        throw new NotFoundError('Approval not found');
      }

      const approval = await storage.updateDocumentApproval(
        id,
        {
          status: 'approved',
          comments: validated.comment || existing.comments,
          approvedAt: new Date(),
        },
        organizationId
      );

      await auditService.logAction({
        action: AuditAction.APPROVE,
        resourceType: 'approval',
        resourceId: id,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        riskLevel: RiskLevel.MEDIUM,
        oldValues: { status: existing.status, comments: existing.comments },
        newValues: { status: 'approved', comments: approval?.comments },
      });

      res.json({ success: true, data: approval });
    })
  );

  router.post(
    '/:id/reject',
    isAuthenticated,
    requireOrganization,
    requireOrganizationRole('owner', 'admin', 'compliance_officer'),
    validateInput(approvalActionSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { id } = req.params;
      const organizationId = req.organizationId!;
      const userId = getRequiredUserId(req);
      const validated = req.body as z.infer<typeof approvalActionSchema>;

      const existing = await storage.getDocumentApproval(id, organizationId);
      if (!existing) {
        throw new NotFoundError('Approval not found');
      }

      const { authorized } = await getDocumentWithOrgCheck(existing.documentId, organizationId);
      if (!authorized) {
        throw new NotFoundError('Approval not found');
      }

      const approval = await storage.updateDocumentApproval(
        id,
        {
          status: 'rejected',
          comments: validated.comment || existing.comments,
          rejectedAt: new Date(),
        },
        organizationId
      );

      await auditService.logAction({
        action: AuditAction.REJECT,
        resourceType: 'approval',
        resourceId: id,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        riskLevel: RiskLevel.MEDIUM,
        oldValues: { status: existing.status, comments: existing.comments },
        newValues: { status: 'rejected', comments: approval?.comments },
      });

      res.json({ success: true, data: approval });
    })
  );
}
