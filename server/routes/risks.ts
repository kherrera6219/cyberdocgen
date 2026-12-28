import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { storage } from '../storage';
import { isAuthenticated, getRequiredUserId } from '../replitAuth';
import {
  secureHandler,
  validateInput,
  validateQuery,
  NotFoundError,
  getClientIp,
} from '../utils/errorHandling';
import { auditService, AuditAction, RiskLevel } from '../services/auditService';
import {
  requireOrganization,
  getDocumentWithOrgCheck,
  type MultiTenantRequest,
} from '../middleware/multiTenant';
import { idempotencyMiddleware } from '../middleware/idempotency';
import { controlTestsService } from '../services/controlTestsService';
import { policySyncService } from '../services/policySyncService';
import { paginationQuerySchema, type PaginationQueryInput } from '../validation/requestSchemas';

const createRiskPayloadSchema = z
  .object({
    title: z.string().trim().min(1, 'Risk title is required').max(255),
    description: z.string().max(5000).optional().nullable(),
    category: z.string().trim().min(1, 'Risk category is required').max(100).default('Security'),
    status: z
      .enum(['identified', 'open', 'mitigating', 'mitigated', 'accepted', 'transferred', 'closed'])
      .optional()
      .default('identified'),
    inherentLikelihood: z.coerce.number().int().min(1).max(5),
    inherentImpact: z.coerce.number().int().min(1).max(5),
    inherentScore: z.coerce.number().int().min(1).max(25).optional(),
    residualLikelihood: z.coerce.number().int().min(1).max(5),
    residualImpact: z.coerce.number().int().min(1).max(5),
    residualScore: z.coerce.number().int().min(1).max(25).optional(),
    mitigatingControls: z.array(z.string().max(255)).max(100).optional().default([]),
    treatmentPlan: z.string().max(5000).optional().nullable(),
  })
  .strict();

const updateRiskPayloadSchema = createRiskPayloadSchema.partial().strict();

const policySyncProposeSchema = z
  .object({
    documentId: z.string().min(1, 'documentId is required'),
    signalType: z.string().trim().min(1, 'signalType is required').max(200),
    evidenceText: z.string().trim().min(1, 'evidenceText is required').max(50000),
  })
  .strict();

export function registerRisksRoutes(router: Router) {
  /**
   * Get all risks for current organization (paginated)
   */
  router.get(
    '/',
    isAuthenticated,
    requireOrganization,
    validateQuery(paginationQuerySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const query = (req.validatedQuery ?? paginationQuerySchema.parse(req.query)) as PaginationQueryInput;
      const page = query.page ?? Math.floor(query.offset / query.limit) + 1;
      const offset = (page - 1) * query.limit;

      const risks = await storage.getRisks(organizationId, { limit: query.limit, page });
      res.json({
        success: true,
        data: risks,
        pagination: { limit: query.limit, offset },
      });
    })
  );

  /**
   * Run and fetch all Continuous Control Test results
   */
  router.get(
    '/control-tests',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const results = await controlTestsService.runAllTests(organizationId);
      res.json({ success: true, data: results });
    })
  );

  /**
   * AI policy proposal generation from codebase signal
   */
  router.post(
    '/policy-sync/propose',
    isAuthenticated,
    requireOrganization,
    idempotencyMiddleware(),
    validateInput(policySyncProposeSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const { documentId, signalType, evidenceText } = req.body as z.infer<
        typeof policySyncProposeSchema
      >;

      const { authorized } = await getDocumentWithOrgCheck(documentId, organizationId);
      if (!authorized) {
        throw new NotFoundError('Document not found');
      }

      const proposal = await policySyncService.generatePolicyProposal(
        documentId,
        signalType,
        evidenceText,
        userId,
        organizationId
      );

      res.status(201).json({ success: true, data: proposal });
    })
  );

  /**
   * Fetch all pending AI self-healing policy proposals scoped by req.organizationId (SEC-C06)
   */
  router.get(
    '/policy-sync/proposals',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const proposals = policySyncService.getPendingProposals(organizationId);
      res.json({ success: true, data: proposals });
    })
  );

  /**
   * 1-Click Approve AI policy proposal and commit new version (scoped by req.organizationId)
   */
  router.post(
    '/policy-sync/approve/:proposalId',
    isAuthenticated,
    requireOrganization,
    idempotencyMiddleware(),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const proposalId = req.params.proposalId;

      const existingProposal = policySyncService.getProposal(proposalId, organizationId);
      if (!existingProposal) {
        throw new NotFoundError('AI proposal not found');
      }

      const newVersion = await policySyncService.approveProposal(
        proposalId,
        userId,
        organizationId
      );

      await auditService.logAction({
        action: AuditAction.APPROVE,
        resourceType: 'policy_version',
        resourceId: newVersion.id,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        riskLevel: RiskLevel.MEDIUM,
        oldValues: { status: 'pending' },
        newValues: { status: 'approved', versionNumber: newVersion.versionNumber },
        metadata: {
          action: 'policy_proposal_approval',
          proposalId,
          documentId: newVersion.documentId,
          versionNumber: newVersion.versionNumber,
        },
      });

      res.json({
        success: true,
        message: 'AI policy proposal approved and version committed successfully.',
        data: newVersion,
      });
    })
  );

  /**
   * Reject and discard AI policy proposal (scoped by req.organizationId)
   */
  router.post(
    '/policy-sync/reject/:proposalId',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const proposalId = req.params.proposalId;

      const success = policySyncService.rejectProposal(proposalId, organizationId);
      if (!success) {
        throw new NotFoundError('AI proposal not found or already processed');
      }

      await auditService.logAction({
        action: AuditAction.REJECT,
        resourceType: 'policy_proposal',
        resourceId: proposalId,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        riskLevel: RiskLevel.LOW,
        oldValues: { status: 'pending' },
        newValues: { status: 'rejected' },
        metadata: {
          action: 'policy_proposal_rejection',
          proposalId,
        },
      });

      res.json({ success: true, message: 'AI policy proposal rejected and discarded.' });
    })
  );

  /**
   * Get specific risk details
   */
  router.get(
    '/:id',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const risk = await storage.getRisk(req.params.id, organizationId);

      if (!risk || risk.organizationId !== organizationId) {
        throw new NotFoundError('Risk not found');
      }

      res.json({ success: true, data: risk });
    })
  );

  /**
   * Create new risk entry (strict Zod validation — SEC-H17)
   */
  router.post(
    '/',
    isAuthenticated,
    requireOrganization,
    idempotencyMiddleware(),
    validateInput(createRiskPayloadSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const validated = req.body as z.infer<typeof createRiskPayloadSchema>;

      const inherentScore =
        validated.inherentScore ?? validated.inherentLikelihood * validated.inherentImpact;
      const residualScore =
        validated.residualScore ?? validated.residualLikelihood * validated.residualImpact;

      const newRisk = await storage.createRisk({
        title: validated.title,
        description: validated.description ?? null,
        category: validated.category,
        status: validated.status,
        inherentLikelihood: validated.inherentLikelihood,
        inherentImpact: validated.inherentImpact,
        inherentScore,
        residualLikelihood: validated.residualLikelihood,
        residualImpact: validated.residualImpact,
        residualScore,
        mitigatingControls: validated.mitigatingControls,
        treatmentPlan: validated.treatmentPlan ?? null,
        organizationId,
        createdBy: userId,
      });

      await auditService.logAction({
        action: AuditAction.CREATE,
        resourceType: 'risk',
        resourceId: newRisk.id,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        riskLevel: RiskLevel.LOW,
        newValues: {
          title: newRisk.title,
          status: newRisk.status,
          inherentScore: newRisk.inherentScore,
          residualScore: newRisk.residualScore,
        },
        metadata: {
          action: 'risk_creation',
        },
      });

      res.status(201).json({ success: true, data: newRisk });
    })
  );

  /**
   * Update existing risk entry (strict Zod validation — SEC-H17)
   */
  router.put(
    '/:id',
    isAuthenticated,
    requireOrganization,
    validateInput(updateRiskPayloadSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const riskId = req.params.id;

      const existingRisk = await storage.getRisk(riskId, organizationId);
      if (!existingRisk || existingRisk.organizationId !== organizationId) {
        throw new NotFoundError('Risk not found');
      }

      const validated = req.body as z.infer<typeof updateRiskPayloadSchema>;
      const updates: Record<string, unknown> = { ...validated };
      if (
        validated.inherentScore === undefined &&
        (validated.inherentLikelihood !== undefined || validated.inherentImpact !== undefined)
      ) {
        const l = validated.inherentLikelihood ?? existingRisk.inherentLikelihood;
        const i = validated.inherentImpact ?? existingRisk.inherentImpact;
        updates.inherentScore = l * i;
      }
      if (
        validated.residualScore === undefined &&
        (validated.residualLikelihood !== undefined || validated.residualImpact !== undefined)
      ) {
        const l = validated.residualLikelihood ?? existingRisk.residualLikelihood;
        const i = validated.residualImpact ?? existingRisk.residualImpact;
        updates.residualScore = l * i;
      }

      const updatedRisk = await storage.updateRisk(riskId, updates, organizationId);
      if (!updatedRisk) {
        throw new NotFoundError('Risk not found');
      }

      await auditService.logAction({
        action: AuditAction.UPDATE,
        resourceType: 'risk',
        resourceId: updatedRisk.id,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        riskLevel: RiskLevel.MEDIUM,
        oldValues: {
          title: existingRisk.title,
          status: existingRisk.status,
          inherentScore: existingRisk.inherentScore,
          residualScore: existingRisk.residualScore,
        },
        newValues: {
          title: updatedRisk.title,
          status: updatedRisk.status,
          inherentScore: updatedRisk.inherentScore,
          residualScore: updatedRisk.residualScore,
        },
        metadata: {
          action: 'risk_update',
        },
      });

      res.json({ success: true, data: updatedRisk });
    })
  );

  /**
   * Delete risk entry
   */
  router.delete(
    '/:id',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const riskId = req.params.id;

      const existingRisk = await storage.getRisk(riskId, organizationId);
      if (!existingRisk || existingRisk.organizationId !== organizationId) {
        throw new NotFoundError('Risk not found');
      }

      const deleted = await storage.deleteRisk(riskId, organizationId);
      if (!deleted) {
        throw new NotFoundError('Risk not found');
      }

      await auditService.logAction({
        action: AuditAction.DELETE,
        resourceType: 'risk',
        resourceId: riskId,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        riskLevel: RiskLevel.HIGH,
        oldValues: {
          title: existingRisk.title,
          status: existingRisk.status,
        },
        metadata: {
          action: 'risk_deletion',
        },
      });

      res.json({ success: true, message: 'Risk deleted successfully' });
    })
  );
}
