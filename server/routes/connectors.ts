import { Router, Response, NextFunction } from "express";
import { z } from "zod";
import { connectorService } from "../services/connectorService";
import { snapshotService } from "../services/snapshotService";
import { isAuthenticated, getRequiredUserId } from "../replitAuth";
import { requireOrganization, type MultiTenantRequest } from "../middleware/multiTenant";
import { idempotencyMiddleware } from "../middleware/idempotency";
import { NotFoundError, getClientIp } from "../utils/errorHandling";
import {
  connectorImportLimiter,
  connectorReadLimiter,
  connectorWriteLimiter,
} from "../middleware/rateLimiter";

export const connectorRouter = Router();
const connectorTypeSchema = z.enum(["sharepoint", "jira", "notion"] as const);

const createConnectorRequestSchema = z
  .object({
    integrationId: z.string().min(1, "integrationId is required"),
    name: z.string().min(1, "name is required").max(200),
    connectorType: connectorTypeSchema,
    scopeConfig: z.record(z.string(), z.unknown()),
  })
  .strict();

const runImportRequestSchema = z
  .object({
    snapshotId: z.string().min(1, "snapshotId is required"),
  })
  .strict();

// Middleware to ensure user is authenticated and scoped to an organization
connectorRouter.use(isAuthenticated);
connectorRouter.use(requireOrganization);

// Get all connectors for the current organization
connectorRouter.get(
  "/",
  connectorReadLimiter,
  async (req: MultiTenantRequest, res: Response, next: NextFunction) => {
    try {
      const organizationId = req.organizationId!;
      const configs = await connectorService.getConfigs(organizationId);
      res.json({ data: configs });
    } catch (error) {
      next(error);
    }
  }
);

// Create a new connector configuration (API-05 idempotency, EHR-06 error delegation)
connectorRouter.post(
  "/",
  connectorWriteLimiter,
  idempotencyMiddleware(),
  async (req: MultiTenantRequest, res: Response, next: NextFunction) => {
    try {
      const validatedData = createConnectorRequestSchema.parse(req.body);
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;

      const config = await connectorService.createConfig(
        userId,
        organizationId,
        validatedData.integrationId,
        validatedData.name,
        validatedData.connectorType,
        validatedData.scopeConfig,
        getClientIp(req)
      );
      res.status(201).json({ data: config });
    } catch (error) {
      next(error);
    }
  }
);

// Trigger an import (Run Snapshot)
connectorRouter.post(
  "/:id/import",
  connectorImportLimiter,
  idempotencyMiddleware(),
  async (req: MultiTenantRequest, res: Response, next: NextFunction) => {
    try {
      const configId = req.params.id;
      const { snapshotId } = runImportRequestSchema.parse(req.body);
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;

      // Verify snapshotId belongs to req.organizationId (SEC-M11) via snapshotService (ARCH-06)
      const orgSnapshots = await snapshotService.getSnapshots(organizationId);
      const ownsSnapshot = orgSnapshots.some((s) => s.id === snapshotId);
      if (!ownsSnapshot) {
        return next(new NotFoundError("Evidence snapshot not found"));
      }

      await connectorService.runImport(
        userId,
        organizationId,
        configId,
        snapshotId,
        getClientIp(req)
      );

      res.json({ message: "Import completed successfully" });
    } catch (error) {
      next(error);
    }
  }
);
