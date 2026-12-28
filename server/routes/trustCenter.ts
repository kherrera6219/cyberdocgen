import { Router, Response } from "express";
import fs from "fs";
import { pipeline } from "stream/promises";
import { isAuthenticated } from "../replitAuth";
import { trustCenterService } from "../services/trustCenterService";
import {
  secureHandler,
  ValidationError,
  NotFoundError,
} from "../utils/errorHandling";
import {
  type MultiTenantRequest,
  requireOrganization,
} from "../middleware/multiTenant";
import { storage } from "../storage";

function sanitizeDownloadFilename(rawName: string): string {
  const base = rawName.split("/").pop()?.split("\\").pop() || "document.pdf";
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  return cleaned.slice(0, 180) || "document.pdf";
}

export function registerTrustCenterRoutes(app: Router) {
  const router = Router();

  /**
   * GET /api/trust-center/documents
   * List all downloadable security documents
   */
  router.get(
    "/documents",
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const result = await trustCenterService.getTrustCenterDocuments(organizationId);
      res.json({ success: true, data: result });
    })
  );

  /**
   * POST /api/trust-center/sign
   * Sign Gated NDA agreement for security document access
   */
  router.post(
    "/sign",
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const { fullName, email, companyName } = req.body;

      if (!fullName || !email || !companyName) {
        throw new ValidationError("Missing required field parameters: fullName, email, companyName");
      }

      const nda = await trustCenterService.signNda({
        organizationId,
        fullName,
        email,
        companyName,
      });

      res.status(201).json({ success: true, data: nda });
    })
  );

  /**
   * POST /api/trust-center/check-nda
   * Verify if a buyer has a signed NDA
   */
  router.post(
    "/check-nda",
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const { email } = req.body;

      if (!email) {
        throw new ValidationError("Email parameter is required");
      }

      const nda = await trustCenterService.checkNdaStatus(organizationId, email);
      const signed = Boolean(nda);
      res.json({
        success: true,
        data: {
          signed,
          nda: nda || null,
        },
        signed,
        nda: nda || null,
      });
    })
  );

  /**
   * GET /api/trust-center/download/:id
   * Secure, watermark, and stream security document with deterministic cleanup (CRM-04, SEC-H09, API-04, EHR-06).
   * Lets NotFoundError / AppError propagate cleanly into secureHandler so 404/403 status codes are preserved.
   */
  router.get(
    "/download/:id",
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const { id } = req.params;
      const { ndaId, type = "file" } = req.query;

      if (!ndaId || typeof ndaId !== "string") {
        throw new ValidationError(
          "Valid signed NDA ID (ndaId) parameter is required to access restricted files"
        );
      }

      if (type !== "file" && type !== "policy") {
        throw new ValidationError("Invalid download document type. Allowed: 'file', 'policy'");
      }

      const result = await trustCenterService.secureAndDownloadFile({
        organizationId,
        ndaId,
        targetId: id,
        targetType: type,
        ipAddress: req.ip || "unknown",
      });

      try {
        const safeFileName = sanitizeDownloadFilename(result.fileName);
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `attachment; filename="${safeFileName}"`);
        res.setHeader("X-Content-Type-Options", "nosniff");

        if (result.buffer && Buffer.isBuffer(result.buffer)) {
          res.send(result.buffer);
          return;
        }

        if (!result.filePath || !fs.existsSync(result.filePath)) {
          throw new NotFoundError("Secured PDF file could not be mapped on disk");
        }

        await pipeline(fs.createReadStream(result.filePath), res);
      } finally {
        if (typeof result.cleanup === "function") {
          await result.cleanup().catch(() => {});
        }
      }
    })
  );

  /**
   * GET /api/trust-center/downloads-audit
   * Retrieve continuous downloads transaction logs for admin audits
   */
  router.get(
    "/downloads-audit",
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const auditLogs = await storage.getTrustCenterDownloadsByOrg(organizationId);
      res.json({ success: true, data: auditLogs });
    })
  );

  app.use("/api/trust-center", router);
}
