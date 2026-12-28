import { Router, Response } from "express";
import { isAuthenticated, getRequiredUserId } from "../replitAuth";
import { digitalTwinService } from "../services/digitalTwinService";
import {
  secureHandler,
  validateQuery,
  ValidationError,
  NotFoundError,
} from "../utils/errorHandling";
import { type MultiTenantRequest, requireOrganization } from "../middleware/multiTenant";
import { idempotencyMiddleware } from "../middleware/idempotency";
import { paginationQuerySchema, type PaginationQueryInput } from "../validation/requestSchemas";
import { storage } from "../storage";
import { logger } from "../utils/logger";

export function registerDigitalTwinRoutes(app: Router) {
  const router = Router();

  /**
   * POST /api/digital-twin/start
   * Spin up a new AI digital twin mock audit simulation session
   */
  router.post(
    "/start",
    isAuthenticated,
    requireOrganization,
    idempotencyMiddleware(),
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const userId = getRequiredUserId(req);
      const { framework, auditorPersonality = "strict" } = req.body;

      if (!framework) {
        throw new ValidationError("Framework parameter is required (e.g. 'SOC2', 'ISO27001')");
      }

      const audit = await storage.createMockAudit({
        organizationId,
        framework,
        auditorPersonality,
        status: "pending",
        transcript: [],
        createdBy: userId,
      });

      // Fire and forget run simulation with safe inner try/catch on failure status update (EHR-08)
      void digitalTwinService
        .runSimulation(audit.id, organizationId, userId)
        .catch(async (err: unknown) => {
          logger.error("[DigitalTwinRoutes] Simulation execution worker crashed", {
            auditId: audit.id,
            organizationId,
            error: err instanceof Error ? err.message : String(err),
          });
          try {
            await storage.updateMockAudit(audit.id, { status: "failed" }, organizationId);
          } catch (updateErr: unknown) {
            logger.error("[DigitalTwinRoutes] Failed to mark mock audit as failed", {
              auditId: audit.id,
              error: updateErr instanceof Error ? updateErr.message : String(updateErr),
            });
          }
        });

      res.status(202).json({
        success: true,
        message: "AI digital twin audit simulation queued in background.",
        data: audit,
      });
    })
  );

  /**
   * GET /api/digital-twin/status/:id
   * Poll status, transcript stream, and final report of an audit run
   */
  router.get(
    "/status/:id",
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const { id } = req.params;

      const audit = await storage.getMockAudit(id, organizationId);
      if (!audit || audit.organizationId !== organizationId) {
        throw new NotFoundError("Mock audit run session not found");
      }

      res.json({ success: true, data: audit });
    })
  );

  /**
   * GET /api/digital-twin/history
   * Retrieve paginated list of past digital twin mock audits (API-06)
   */
  router.get(
    "/history",
    isAuthenticated,
    requireOrganization,
    validateQuery(paginationQuerySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const query = (req.validatedQuery ?? paginationQuerySchema.parse(req.query)) as PaginationQueryInput;
      const page = query.page ?? Math.floor(query.offset / query.limit) + 1;
      const offset = (page - 1) * query.limit;

      const history = await storage.getMockAudits(organizationId, {
        limit: query.limit,
        page,
      });
      res.json({
        success: true,
        data: history,
        pagination: { limit: query.limit, offset },
      });
    })
  );

  app.use("/api/digital-twin", router);
}
