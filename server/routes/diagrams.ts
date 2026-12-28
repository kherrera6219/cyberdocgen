/**
 * Architecture Diagram Analysis API Routes
 */

import { Router, Response, NextFunction } from "express";
import multer from "multer";
import fs from "fs/promises";
import os from "os";
import path from "path";
import crypto from "crypto";
import { isAuthenticated, getRequiredUserId } from "../replitAuth";
import { requireOrganization, type MultiTenantRequest } from "../middleware/multiTenant";
import { secureHandler, ValidationError, getClientIp } from "../utils/errorHandling";
import { diagramArchitectureService } from "../services/diagramArchitectureService";
import { aiGuardrailsService } from "../services/aiGuardrailsService";
import { auditService, AuditAction } from "../services/auditService";

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const ALLOWED_IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
]);

const diagramTempDir = path.join(os.tmpdir(), "cyberdocgen", "diagram-uploads");

// CRM-09 & SEC-H10: Disk-backed temp storage with strict image MIME/extension allowlist
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      let called = false;
      const once = (err: Error | null, dest: string) => {
        if (!called) {
          called = true;
          cb(err, dest);
        }
      };
      fs.mkdir(diagramTempDir, { recursive: true })
        .then(() => once(null, diagramTempDir))
        .catch((error) => once(error as Error, ""));
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || ".png";
      cb(null, `${Date.now()}-${crypto.randomUUID()}${ext}`);
    },
  }),
  limits: {
    fileSize: 15 * 1024 * 1024, // 15 MB
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const mime = (file.mimetype || "").toLowerCase();
    if (ALLOWED_IMAGE_MIME_TYPES.has(mime) && ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
      cb(null, true);
    } else {
      cb(
        new ValidationError(
          "Only PNG, JPEG, WebP, and GIF image files are allowed for diagram analysis."
        )
      );
    }
  },
});

function hasValidImageMagicBytes(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47
  ) {
    return true;
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return true;
  }
  // GIF: GIF87a or GIF89a
  if (buf.subarray(0, 4).toString("ascii") === "GIF8") {
    return true;
  }
  // WebP: RIFF....WEBP
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return true;
  }
  return false;
}

function ensureDiagramTempCleanup(req: MultiTenantRequest, res: Response, next: NextFunction): void {
  const tempPath = req.file?.path;
  if (tempPath) {
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      void fs.unlink(tempPath).catch(() => undefined);
    };
    res.on("finish", cleanup);
    res.on("close", cleanup);
  }
  next();
}

export function registerDiagramRoutes(app: Router) {
  const router = Router();

  // SEC-H10: Authentication and tenant checks execute BEFORE Multer
  router.use(isAuthenticated);
  router.use(requireOrganization);

  /**
   * POST /api/diagrams/analyze
   * Accepts uploaded architecture diagram image and extracts graph & NIST narratives
   */
  router.post(
    "/analyze",
    isAuthenticated,
    requireOrganization,
    upload.single("diagram"),
    ensureDiagramTempCleanup,
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const file = req.file;
      const organizationId = req.organizationId!;
      const userId = getRequiredUserId(req);
      const { systemName, environment } = req.body;

      if (!file || !file.path) {
        throw new ValidationError(
          "Diagram image file must be provided under field 'diagram'."
        );
      }

      const tempFilePath = file.path;
      try {
        // CMP-C01: Enforce AI guardrails before sending diagram & metadata to external AI
        const guardrailInput = [
          `Architecture diagram analysis`,
          systemName ? `System: ${String(systemName)}` : "",
          environment ? `Environment: ${String(environment)}` : "",
          `Filename: ${path.basename(file.originalname)}`,
        ]
          .filter(Boolean)
          .join("\n");

        const guardrailResult = await aiGuardrailsService.checkGuardrails(
          guardrailInput,
          null,
          {
            userId,
            organizationId,
            ipAddress: getClientIp(req),
            modelProvider: "gemini",
            modelName: "diagram-vision",
            requestId: req.requestId || crypto.randomUUID(),
          }
        );

        if (!guardrailResult.allowed) {
          throw new ValidationError("Diagram analysis request blocked by AI guardrails");
        }

        const fileBuffer = await fs.readFile(tempFilePath);
        if (!hasValidImageMagicBytes(fileBuffer)) {
          throw new ValidationError(
            "Uploaded file content does not match a valid PNG, JPEG, WebP, or GIF image."
          );
        }

        const graph = await diagramArchitectureService.extractArchitectureFromImage(
          fileBuffer,
          file.mimetype || "image/png",
          {
            systemName: typeof systemName === "string" ? systemName : undefined,
            environment: typeof environment === "string" ? environment : undefined,
          }
        );

        await auditService.logAction({
          action: AuditAction.ANALYZE,
          resourceType: "architecture_diagram",
          userId,
          organizationId,
          ipAddress: getClientIp(req),
          userAgent: req.get("User-Agent"),
          sessionId: req.sessionID,
          metadata: {
            fileName: path.basename(file.originalname),
            mimeType: file.mimetype,
            fileSize: fileBuffer.length,
          },
        });

        res.json({
          success: true,
          data: graph,
        });
      } finally {
        await fs.unlink(tempFilePath).catch(() => undefined);
      }
    })
  );

  app.use("/api/diagrams", router);
}
