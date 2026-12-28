import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { isAuthenticated, getRequiredUserId } from '../replitAuth';
import { storage } from '../storage';
import { auditService, AuditAction, RiskLevel } from '../services/auditService';
import {
  requireOrganization,
  requireOrganizationRole,
  type MultiTenantRequest,
} from '../middleware/multiTenant';
import {
  secureHandler,
  validateInput,
  validateQuery,
  NotFoundError,
  ValidationError,
  getClientIp,
} from '../utils/errorHandling';
import { paginationQuerySchema, type PaginationQueryInput } from '../validation/requestSchemas';

const approveControlSchema = z
  .object({
    approved: z.boolean(),
    comments: z.string().max(5000).optional().nullable(),
  })
  .strict();

export function registerControlsRoutes(app: Router) {
  const router = Router();

  /**
   * @openapi
   * /api/controls/approvals:
   *   get:
   *     tags: [Controls]
   *     summary: List pending control approvals for current organization
   *     security:
   *       - cookieAuth: []
   *     responses:
   *       200:
   *         description: List of pending approvals
   *       401:
   *         description: Unauthorized
   */
  router.get(
    '/approvals',
    isAuthenticated,
    requireOrganization,
    validateQuery(paginationQuerySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const query = (req.validatedQuery ?? paginationQuerySchema.parse(req.query)) as PaginationQueryInput;
      const page = query.page ?? Math.floor(query.offset / query.limit) + 1;
      const offset = (page - 1) * query.limit;

      const approvalsList = await storage.getDocumentApprovals('pending', organizationId, {
        limit: query.limit,
        page,
      });

      res.json({
        success: true,
        approvals: approvalsList,
        count: approvalsList.length,
        pagination: {
          limit: query.limit,
          offset,
        },
      });
    })
  );

  /**
   * @openapi
   * /api/controls/{id}/approve:
   *   post:
   *     tags: [Controls]
   *     summary: Approve or reject a control approval in current organization
   *     security:
   *       - cookieAuth: []
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: string
   *     responses:
   *       200:
   *         description: Control approval processed
   *       401:
   *         description: Unauthorized
   *       403:
   *         description: Insufficient organization role
   *       404:
   *         description: Approval not found
   */
  router.post(
    '/:id/approve',
    isAuthenticated,
    requireOrganization,
    requireOrganizationRole('owner', 'admin', 'compliance_officer'),
    validateInput(approveControlSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const userId = getRequiredUserId(req);
      const approvalId = String(req.params.id || '').trim();

      if (!approvalId) {
        throw new ValidationError('Invalid approval ID');
      }

      const { comments, approved } = req.body as z.infer<typeof approveControlSchema>;

      const existingApproval = await storage.getDocumentApproval(approvalId, organizationId);
      if (!existingApproval) {
        throw new NotFoundError('Approval not found');
      }

      const newStatus = approved ? 'approved' : 'rejected';
      const updatedApproval = await storage.updateDocumentApproval(
        approvalId,
        {
          status: newStatus,
          approvedAt: new Date(),
          comments: comments ?? null,
        },
        organizationId
      );

      if (!updatedApproval) {
        throw new NotFoundError('Approval not found');
      }

      await auditService.logAction({
        action: approved ? AuditAction.APPROVE : AuditAction.REJECT,
        resourceType: 'control_approval',
        resourceId: approvalId,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        riskLevel: RiskLevel.MEDIUM,
        oldValues: {
          status: existingApproval.status,
          comments: existingApproval.comments,
        },
        newValues: {
          status: updatedApproval.status,
          comments: updatedApproval.comments,
        },
        metadata: {
          documentId: existingApproval.documentId,
          approverRole: existingApproval.approverRole,
        },
      });

      res.json({
        success: true,
        approval: updatedApproval,
        message: `Control ${approved ? 'approved' : 'rejected'} successfully`,
      });
    })
  );

  app.use('/api/controls', router);
}
