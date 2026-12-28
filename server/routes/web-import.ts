import { Router, Response, NextFunction } from "express";
import { z } from "zod";
import { webCrawlerService } from "../services/webCrawlerService";
import { snapshotService } from "../services/snapshotService";
import { isAuthenticated, getRequiredUserId } from "../replitAuth";
import { requireOrganization, type MultiTenantRequest } from "../middleware/multiTenant";
import { idempotencyMiddleware } from "../middleware/idempotency";
import { NotFoundError, getClientIp } from "../utils/errorHandling";

export const webImportRouter = Router();

webImportRouter.use(isAuthenticated);
webImportRouter.use(requireOrganization);

const crawlSchema = z
  .object({
    url: z.string().url(),
    maxDepth: z.number().int().min(0).max(3).default(1),
    maxPages: z.number().int().min(1).max(50).default(10),
    snapshotId: z.string().min(1, "snapshotId is required"),
  })
  .strict();

webImportRouter.post(
  "/crawl",
  idempotencyMiddleware(),
  async (req: MultiTenantRequest, res: Response, next: NextFunction) => {
    try {
      const { url, maxDepth, maxPages, snapshotId } = crawlSchema.parse(req.body);
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;

      // Verify snapshotId belongs to req.organizationId (SEC-M11) via snapshotService (ARCH-06)
      const orgSnapshots = await snapshotService.getSnapshots(organizationId);
      const ownsSnapshot = orgSnapshots.some((s) => s.id === snapshotId);
      if (!ownsSnapshot) {
        return next(new NotFoundError("Evidence snapshot not found"));
      }

      const result = await webCrawlerService.crawl(
        userId,
        organizationId,
        snapshotId,
        { url, maxDepth, maxPages },
        getClientIp(req)
      );

      res.json({ message: "Crawl completed", result });
    } catch (error) {
      // Delegate all errors (including ZodError and 500s) to globalErrorHandler (EHR-06)
      next(error);
    }
  }
);
