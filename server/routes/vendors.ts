import { Router, Response, NextFunction } from "express";
import { z } from "zod";
import { storage } from "../storage";
import { isAuthenticated, getRequiredUserId } from "../replitAuth";
import { auditService, AuditAction, RiskLevel } from "../services/auditService";
import { requireOrganization, type MultiTenantRequest } from "../middleware/multiTenant";
import { idempotencyMiddleware } from "../middleware/idempotency";
import {
  secureHandler,
  validateInput,
  validateQuery,
  NotFoundError,
  getClientIp,
} from "../utils/errorHandling";
import { paginationQuerySchema, type PaginationQueryInput } from "../validation/requestSchemas";

const router = Router();

// All vendor routes require authentication and tenant context (SEC-C06)
router.use(isAuthenticated);
router.use(requireOrganization);

// ─── Strict Validation Schemas (SEC-H17 — block id/organizationId/createdBy mass assignment) ─
const createVendorSchema = z
  .object({
    name: z.string().trim().min(1, "Vendor name is required").max(200),
    serviceDescription: z.string().max(2000).optional().nullable(),
    dataClassification: z
      .enum(["public", "standard", "confidential", "restricted"])
      .optional()
      .default("standard"),
    securityStatus: z
      .enum(["pending", "approved", "requires_review", "rejected"])
      .optional()
      .default("pending"),
    soc2Status: z.enum(["reviewed", "not_provided", "na"]).optional().default("not_provided"),
    iso27001Status: z.enum(["reviewed", "not_provided", "na"]).optional().default("not_provided"),
    lastAssessmentDate: z.string().datetime().optional().nullable(),
  })
  .strict();

const updateVendorSchema = createVendorSchema.partial().strict();

const createVendorQuestionnaireSchema = z
  .object({
    status: z.enum(["draft", "dispatched", "submitted", "reviewed"]).optional().default("draft"),
    score: z.coerce.number().int().min(0).max(100).optional().nullable(),
    questionsJson: z.array(z.record(z.unknown())).optional().default([]),
    sentAt: z.string().datetime().optional().nullable(),
    receivedAt: z.string().datetime().optional().nullable(),
    reviewedAt: z.string().datetime().optional().nullable(),
  })
  .strict();

const updateVendorQuestionnaireSchema = createVendorQuestionnaireSchema.partial().strict();

// ─── GET /api/vendors ─────────────────────────────────────────────────────────
router.get(
  "/",
  validateQuery(paginationQuerySchema),
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const organizationId = req.organizationId!;
    const query = (req.validatedQuery ?? paginationQuerySchema.parse(req.query)) as PaginationQueryInput;
    const page = query.page ?? Math.floor(query.offset / query.limit) + 1;

    const vendors = await storage.getVendors(organizationId, { limit: query.limit, page });
    res.json(vendors);
  })
);

// ─── GET /api/vendors/:id ─────────────────────────────────────────────────────
router.get(
  "/:id",
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const organizationId = req.organizationId!;
    const vendor = await storage.getVendor(req.params.id, organizationId);
    if (!vendor) {
      throw new NotFoundError("Vendor not found");
    }
    res.json(vendor);
  })
);

// ─── POST /api/vendors ────────────────────────────────────────────────────────
router.post(
  "/",
  idempotencyMiddleware(),
  validateInput(createVendorSchema),
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const organizationId = req.organizationId!;
    const userId = getRequiredUserId(req);
    const validated = req.body as z.infer<typeof createVendorSchema>;

    const vendor = await storage.createVendor({
      name: validated.name,
      serviceDescription: validated.serviceDescription ?? null,
      dataClassification: validated.dataClassification,
      securityStatus: validated.securityStatus,
      soc2Status: validated.soc2Status,
      iso27001Status: validated.iso27001Status,
      lastAssessmentDate: validated.lastAssessmentDate ? new Date(validated.lastAssessmentDate) : null,
      organizationId,
      createdBy: userId,
    });

    await auditService.logAction({
      action: AuditAction.CREATE,
      resourceType: "vendor",
      resourceId: vendor.id,
      userId,
      organizationId,
      ipAddress: getClientIp(req),
      userAgent: req.get("User-Agent"),
      sessionId: req.sessionID,
      riskLevel: RiskLevel.LOW,
      newValues: {
        name: vendor.name,
        dataClassification: vendor.dataClassification,
        securityStatus: vendor.securityStatus,
      },
    });

    res.status(201).json(vendor);
  })
);

// ─── PATCH /api/vendors/:id ───────────────────────────────────────────────────
router.patch(
  "/:id",
  validateInput(updateVendorSchema),
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const organizationId = req.organizationId!;
    const userId = getRequiredUserId(req);
    const existingVendor = await storage.getVendor(req.params.id, organizationId);
    if (!existingVendor) {
      throw new NotFoundError("Vendor not found");
    }

    const validated = req.body as z.infer<typeof updateVendorSchema>;
    const updates: Record<string, unknown> = { ...validated };
    if (validated.lastAssessmentDate !== undefined) {
      updates.lastAssessmentDate = validated.lastAssessmentDate
        ? new Date(validated.lastAssessmentDate)
        : null;
    }

    const vendor = await storage.updateVendor(req.params.id, updates, organizationId);
    if (!vendor) {
      throw new NotFoundError("Vendor not found");
    }

    await auditService.logAction({
      action: AuditAction.UPDATE,
      resourceType: "vendor",
      resourceId: vendor.id,
      userId,
      organizationId,
      ipAddress: getClientIp(req),
      userAgent: req.get("User-Agent"),
      sessionId: req.sessionID,
      riskLevel: RiskLevel.MEDIUM,
      oldValues: {
        name: existingVendor.name,
        securityStatus: existingVendor.securityStatus,
        dataClassification: existingVendor.dataClassification,
      },
      newValues: {
        name: vendor.name,
        securityStatus: vendor.securityStatus,
        dataClassification: vendor.dataClassification,
      },
    });

    res.json(vendor);
  })
);

// ─── DELETE /api/vendors/:id ──────────────────────────────────────────────────
router.delete(
  "/:id",
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const organizationId = req.organizationId!;
    const userId = getRequiredUserId(req);
    const existingVendor = await storage.getVendor(req.params.id, organizationId);
    if (!existingVendor) {
      throw new NotFoundError("Vendor not found");
    }

    const deleted = await storage.deleteVendor(req.params.id, organizationId);
    if (!deleted) {
      throw new NotFoundError("Vendor not found");
    }

    await auditService.logAction({
      action: AuditAction.DELETE,
      resourceType: "vendor",
      resourceId: req.params.id,
      userId,
      organizationId,
      ipAddress: getClientIp(req),
      userAgent: req.get("User-Agent"),
      sessionId: req.sessionID,
      riskLevel: RiskLevel.HIGH,
      oldValues: {
        name: existingVendor.name,
        securityStatus: existingVendor.securityStatus,
      },
    });

    res.json({ success: true });
  })
);

// ─── GET /api/vendors/:id/questionnaires ──────────────────────────────────────
router.get(
  "/:id/questionnaires",
  validateQuery(paginationQuerySchema),
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const organizationId = req.organizationId!;
    const vendor = await storage.getVendor(req.params.id, organizationId);
    if (!vendor) {
      throw new NotFoundError("Vendor not found");
    }

    const query = (req.validatedQuery ?? paginationQuerySchema.parse(req.query)) as PaginationQueryInput;
    const page = query.page ?? Math.floor(query.offset / query.limit) + 1;

    const questionnaires = await storage.getVendorQuestionnaires(vendor.id, {
      limit: query.limit,
      page,
    });
    res.json(questionnaires);
  })
);

// ─── POST /api/vendors/:id/questionnaires ─────────────────────────────────────
router.post(
  "/:id/questionnaires",
  idempotencyMiddleware(),
  validateInput(createVendorQuestionnaireSchema),
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const organizationId = req.organizationId!;
    const vendor = await storage.getVendor(req.params.id, organizationId);
    if (!vendor) {
      throw new NotFoundError("Vendor not found");
    }

    const validated = req.body as z.infer<typeof createVendorQuestionnaireSchema>;
    const questionnaire = await storage.createVendorQuestionnaire({
      vendorId: vendor.id,
      organizationId,
      status: validated.status,
      score: validated.score ?? null,
      questionsJson: validated.questionsJson,
      sentAt: validated.sentAt ? new Date(validated.sentAt) : null,
      receivedAt: validated.receivedAt ? new Date(validated.receivedAt) : null,
      reviewedAt: validated.reviewedAt ? new Date(validated.reviewedAt) : null,
    });

    res.status(201).json(questionnaire);
  })
);

// ─── PATCH /api/vendors/questionnaires/:qId ───────────────────────────────────
router.patch(
  "/questionnaires/:qId",
  validateInput(updateVendorQuestionnaireSchema),
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const organizationId = req.organizationId!;
    const validated = req.body as z.infer<typeof updateVendorQuestionnaireSchema>;
    const updates: Record<string, unknown> = { ...validated };
    if (validated.sentAt !== undefined) {
      updates.sentAt = validated.sentAt ? new Date(validated.sentAt) : null;
    }
    if (validated.receivedAt !== undefined) {
      updates.receivedAt = validated.receivedAt ? new Date(validated.receivedAt) : null;
    }
    if (validated.reviewedAt !== undefined) {
      updates.reviewedAt = validated.reviewedAt ? new Date(validated.reviewedAt) : null;
    }

    const questionnaire = await storage.updateVendorQuestionnaire(
      req.params.qId,
      updates,
      organizationId
    );
    if (!questionnaire) {
      throw new NotFoundError("Questionnaire not found");
    }
    res.json(questionnaire);
  })
);

// ─── DELETE /api/vendors/questionnaires/:qId ──────────────────────────────────
router.delete(
  "/questionnaires/:qId",
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const organizationId = req.organizationId!;
    const deleted = await storage.deleteVendorQuestionnaire(req.params.qId, organizationId);
    if (!deleted) {
      throw new NotFoundError("Questionnaire not found");
    }
    res.json({ success: true });
  })
);

export default router;
