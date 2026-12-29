/**
 * Privacy, GDPR DSAR & Data Residency Routes (CMP-C02, CMP-H01, CMP-M05)
 *
 * Exposes:
 * - GET    /api/privacy/export                 (GDPR Art. 15 / Art. 20 portability export)
 * - POST   /api/privacy/erasure                (GDPR Art. 17 right-to-erasure request & execution)
 * - GET    /api/privacy/erasure/requests       (Admin: list persisted DSAR deletion requests)
 * - GET    /api/privacy/residency              (Admin: list organization data residency policies)
 * - POST   /api/privacy/residency              (Admin: create data residency policy)
 * - PATCH  /api/privacy/residency/:policyId    (Admin: update data residency policy status)
 * - DELETE /api/privacy/residency/:policyId    (Admin: deactivate data residency policy)
 */

import { Router, Response } from "express";
import { z } from "zod";
import { isAuthenticated, getRequiredUserId, requireOrganizationRole } from "../replitAuth";
import { requireOrganization, type MultiTenantRequest } from "../middleware/multiTenant";
import {
  secureHandler,
  validateInput,
  ValidationError,
  getClientIp,
} from "../utils/errorHandling";
import { dataRetentionService } from "../services/dataRetentionAutomation";
import { dataResidencyService } from "../services/dataResidencyService";
import { auditService, AuditAction, RiskLevel } from "../services/auditService";
import { logger } from "../utils/logger";
import { isLocalMode } from "../config/runtime";

const router = Router();

const erasureRequestSchema = z.object({
  confirm: z.literal(true, {
    errorMap: () => ({ message: "Explicit confirmation (confirm: true) is required for GDPR erasure" }),
  }),
  immediate: z.boolean().optional().default(true),
  reason: z.string().trim().max(500).optional(),
});

const createResidencyPolicySchema = z.object({
  policyName: z.string().trim().min(1).max(150),
  region: z.string().trim().min(2).max(64),
  dataTypes: z.array(z.string().trim().min(1).max(64)).min(1).max(50),
  enforceStrict: z.boolean().optional().default(true),
  allowedRegions: z.array(z.string().trim().min(2).max(64)).max(50).optional().default([]),
  blockedRegions: z.array(z.string().trim().min(2).max(64)).max(50).optional().default([]),
});

const updateResidencyStatusSchema = z.object({
  status: z.enum(["active", "inactive", "pending"]),
});

function sanitizeFilenameSegment(raw: string): string {
  return String(raw || "user").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);
}

/**
 * GET /api/privacy/export
 * GDPR Articles 15 & 20: Right of Access & Data Portability export for the authenticated user.
 */
router.get(
  "/export",
  isAuthenticated,
  requireOrganization,
  secureHandler(async (req: MultiTenantRequest, res: Response) => {
    const userId = getRequiredUserId(req);
    const organizationId = req.organizationId!;
    const ipAddress = getClientIp(req);

    const exportData = await dataRetentionService.exportUserData(userId, organizationId);

    await auditService.logAuditEvent({
      userId,
      organizationId,
      action: AuditAction.DATA_EXPORT,
      resourceType: "gdpr_dsar_export",
      resourceId: userId,
      ipAddress,
      userAgent: req.get("User-Agent"),
      riskLevel: RiskLevel.MEDIUM,
      additionalContext: {
        articles: ["GDPR-15", "GDPR-20"],
        documentCount: exportData.documents.length,
        aiSessionCount: exportData.aiSessions.length,
      },
    });

    if (req.query.download === "true") {
      const safeId = sanitizeFilenameSegment(userId);
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="dsar-export-${safeId}-${timestamp}.json"`
      );
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.send(JSON.stringify(exportData, null, 2));
      return;
    }

    res.json({
      success: true,
      data: exportData,
    });
  })
);

/**
 * POST /api/privacy/erasure
 * GDPR Article 17: Persisted deletion request + Right-to-Erasure execution for the authenticated user.
 */
router.post(
  "/erasure",
  isAuthenticated,
  requireOrganization,
  validateInput(erasureRequestSchema),
  secureHandler(async (req: MultiTenantRequest, res: Response) => {
    const userId = getRequiredUserId(req);
    const organizationId = req.organizationId!;
    const ipAddress = getClientIp(req);
    const { immediate, reason } = req.body as z.infer<typeof erasureRequestSchema>;

    const scheduledRequests = await dataRetentionService.processUserDeletionRequest(userId, {
      organizationId,
      immediate,
    });

    if (!immediate) {
      await auditService.logAuditEvent({
        userId,
        organizationId,
        action: AuditAction.CREATE,
        resourceType: "gdpr_erasure_request",
        resourceId: userId,
        ipAddress,
        userAgent: req.get("User-Agent"),
        riskLevel: RiskLevel.HIGH,
        additionalContext: {
          article: "GDPR-17",
          immediate: false,
          requestCount: scheduledRequests.length,
          hasReason: Boolean(reason),
        },
      });

      res.status(202).json({
        success: true,
        data: {
          status: "scheduled",
          requests: scheduledRequests,
        },
      });
      return;
    }

    const receipt = await dataRetentionService.executeUserErasure(userId, organizationId);
    const completedRequests = await dataRetentionService.markRequestsCompleted(
      scheduledRequests.map((r) => r.id)
    );

    await auditService.logAuditEvent({
      userId,
      organizationId,
      action: AuditAction.DELETE,
      resourceType: "gdpr_erasure",
      resourceId: receipt.receiptId,
      ipAddress,
      userAgent: req.get("User-Agent"),
      riskLevel: RiskLevel.HIGH,
      additionalContext: {
        article: "GDPR-17",
        receiptId: receipt.receiptId,
        counts: receipt.counts,
        hasReason: Boolean(reason),
      },
    });

    // Destroy active session after self-erasure completes
    if (req.session && typeof req.session.destroy === "function") {
      await new Promise<void>((resolve) => {
        req.session.destroy((err) => {
          if (err) {
            logger.warn("Failed to destroy session after GDPR erasure", {
              userId,
              error: err.message,
            });
          }
          resolve();
        });
      });
    }

    res.clearCookie("connect.sid", {
      path: "/",
      httpOnly: true,
      secure: process.env.NODE_ENV === "production" && !isLocalMode(),
      sameSite: "lax",
    });

    res.json({
      success: true,
      data: {
        status: "completed",
        receipt,
        requests: completedRequests.length > 0 ? completedRequests : scheduledRequests,
      },
    });
  })
);

/**
 * GET /api/privacy/erasure/requests
 * Admin endpoint to inspect persisted DSAR deletion requests for the active organization.
 */
router.get(
  "/erasure/requests",
  isAuthenticated,
  requireOrganization,
  requireOrganizationRole("owner", "admin"),
  secureHandler(async (req: MultiTenantRequest, res: Response) => {
    const organizationId = req.organizationId!;
    const allRequests = await dataRetentionService.syncRequestsFromDatabase();
    const orgRequests = allRequests.filter((r) => r.organizationId === organizationId);

    res.json({
      success: true,
      data: orgRequests,
    });
  })
);

/**
 * GET /api/privacy/residency
 * Admin: List data residency policies for the active organization.
 */
router.get(
  "/residency",
  isAuthenticated,
  requireOrganization,
  requireOrganizationRole("owner", "admin"),
  secureHandler(async (req: MultiTenantRequest, res: Response) => {
    const organizationId = req.organizationId!;
    const policies = await dataResidencyService.getPoliciesByOrganization(organizationId);
    res.json({
      success: true,
      data: policies,
    });
  })
);

/**
 * POST /api/privacy/residency
 * Admin: Create a new organization-scoped data residency policy.
 */
router.post(
  "/residency",
  isAuthenticated,
  requireOrganization,
  requireOrganizationRole("owner", "admin"),
  validateInput(createResidencyPolicySchema),
  secureHandler(async (req: MultiTenantRequest, res: Response) => {
    const userId = getRequiredUserId(req);
    const organizationId = req.organizationId!;
    const ipAddress = getClientIp(req);
    const body = req.body as z.infer<typeof createResidencyPolicySchema>;

    const policy = await dataResidencyService.createPolicy({
      organizationId,
      policyName: body.policyName,
      region: body.region,
      dataTypes: body.dataTypes,
      enforceStrict: body.enforceStrict,
      allowedRegions: body.allowedRegions,
      blockedRegions: body.blockedRegions,
      createdBy: userId,
    });

    res.locals.auditEntityId = policy.id;

    await auditService.logAuditEvent({
      userId,
      organizationId,
      action: AuditAction.CREATE,
      resourceType: "data_residency_policy",
      resourceId: policy.id,
      ipAddress,
      userAgent: req.get("User-Agent"),
      riskLevel: RiskLevel.HIGH,
      additionalContext: {
        policyName: policy.policyName,
        region: policy.region,
        enforceStrict: policy.enforceStrict,
      },
    });

    res.status(201).json({
      success: true,
      data: policy,
    });
  })
);

/**
 * PATCH /api/privacy/residency/:policyId
 * Admin: Update status of an organization-scoped data residency policy.
 */
router.patch(
  "/residency/:policyId",
  isAuthenticated,
  requireOrganization,
  requireOrganizationRole("owner", "admin"),
  validateInput(updateResidencyStatusSchema),
  secureHandler(async (req: MultiTenantRequest, res: Response) => {
    const userId = getRequiredUserId(req);
    const organizationId = req.organizationId!;
    const { policyId } = req.params;
    if (!policyId) {
      throw new ValidationError("policyId is required");
    }

    const { status } = req.body as z.infer<typeof updateResidencyStatusSchema>;
    await dataResidencyService.updatePolicyStatus(policyId, status, organizationId);

    await auditService.logAuditEvent({
      userId,
      organizationId,
      action: AuditAction.UPDATE,
      resourceType: "data_residency_policy",
      resourceId: policyId,
      ipAddress: getClientIp(req),
      userAgent: req.get("User-Agent"),
      riskLevel: RiskLevel.HIGH,
      additionalContext: { status },
    });

    res.json({
      success: true,
      data: { policyId, status },
    });
  })
);

/**
 * DELETE /api/privacy/residency/:policyId
 * Admin: Deactivate an organization-scoped data residency policy.
 */
router.delete(
  "/residency/:policyId",
  isAuthenticated,
  requireOrganization,
  requireOrganizationRole("owner", "admin"),
  secureHandler(async (req: MultiTenantRequest, res: Response) => {
    const userId = getRequiredUserId(req);
    const organizationId = req.organizationId!;
    const { policyId } = req.params;
    if (!policyId) {
      throw new ValidationError("policyId is required");
    }

    await dataResidencyService.deletePolicy(policyId, organizationId);

    await auditService.logAuditEvent({
      userId,
      organizationId,
      action: AuditAction.DELETE,
      resourceType: "data_residency_policy",
      resourceId: policyId,
      ipAddress: getClientIp(req),
      userAgent: req.get("User-Agent"),
      riskLevel: RiskLevel.HIGH,
      additionalContext: { deactivated: true },
    });

    res.json({
      success: true,
      message: "Data residency policy deactivated",
    });
  })
);

export default router;
