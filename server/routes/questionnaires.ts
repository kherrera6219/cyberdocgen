import { Router, Response, NextFunction } from "express";
import path from "path";
import fs from "fs";
import multer from "multer";
import { storage } from "../storage";
import { isAuthenticated, getRequiredUserId } from "../replitAuth";
import { requireOrganization, type MultiTenantRequest } from "../middleware/multiTenant";
import { idempotencyMiddleware } from "../middleware/idempotency";
import { questionnaireSolverService } from "../services/questionnaireSolverService";
import {
  secureHandler,
  validateQuery,
  NotFoundError,
  ValidationError,
  ConflictError,
} from "../utils/errorHandling";
import { paginationQuerySchema, type PaginationQueryInput } from "../validation/requestSchemas";
import { logger } from "../utils/logger";

const router = Router();

// Enforce authentication and tenant context BEFORE any Multer upload handling (SEC-C06, SEC-H10, EHR-07)
router.use(isAuthenticated);
router.use(requireOrganization);

// ─── Multer – local upload directory ─────────────────────────────────────────
const uploadDir = path.resolve(process.cwd(), "data", "questionnaire-uploads");
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });

const ALLOWED_EXTENSIONS = new Set([".csv", ".xlsx", ".xls"]);
const ALLOWED_MIME_TYPES = new Set([
  "text/csv",
  "application/csv",
  "text/plain",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/octet-stream",
]);

const upload = multer({
  dest: uploadDir,
  limits: { fileSize: 20 * 1024 * 1024, files: 1 }, // 20 MB
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const mime = (file.mimetype || "").toLowerCase();
    if (ALLOWED_EXTENSIONS.has(ext) && (!mime || ALLOWED_MIME_TYPES.has(mime))) {
      cb(null, true);
    } else {
      cb(new ValidationError(`Unsupported file type: ${ext}. Allowed: CSV, XLSX, XLS`));
    }
  },
});

async function safeUnlinkTempFile(filePath?: string | null): Promise<void> {
  if (!filePath) return;
  try {
    const resolved = path.resolve(filePath);
    const rel = path.relative(uploadDir, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      logger.warn("[QuestionnaireRoutes] Refusing to unlink path outside uploadDir", { filePath });
      return;
    }
    await fs.promises.unlink(resolved);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") {
      logger.warn("[QuestionnaireRoutes] Failed to unlink temp file", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * Neutralize CSV formula injection (SEC-M05).
 * Prefixes cells beginning with =, +, -, @, \t, or \r with a single quote before CSV escaping.
 */
function sanitizeCsvCell(value: unknown): string {
  let str = String(value ?? "");
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  return `"${str.replace(/"/g, '""')}"`;
}

// ─── GET /api/questionnaire-solver ───────────────────────────────────────────
router.get(
  "/",
  validateQuery(paginationQuerySchema),
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const organizationId = req.organizationId!;
    const query = (req.validatedQuery ?? paginationQuerySchema.parse(req.query)) as PaginationQueryInput;
    const page = query.page ?? Math.floor(query.offset / query.limit) + 1;

    const jobs = await storage.getQuestionnaireSolvers(organizationId, {
      limit: query.limit,
      page,
    });
    res.json(jobs);
  })
);

// ─── GET /api/questionnaire-solver/:id ───────────────────────────────────────
router.get(
  "/:id",
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const organizationId = req.organizationId!;
    const job = await storage.getQuestionnaireSolver(req.params.id, organizationId);
    if (!job || job.organizationId !== organizationId) {
      throw new NotFoundError("Solver job not found");
    }
    res.json(job);
  })
);

// ─── POST /api/questionnaire-solver/upload ────────────────────────────────────
// isAuthenticated + requireOrganization run BEFORE Multer upload.single("file")
router.post(
  "/upload",
  isAuthenticated,
  requireOrganization,
  idempotencyMiddleware(),
  upload.single("file"),
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const uploadedPath = req.file?.path;
    try {
      const organizationId = req.organizationId!;
      const userId = getRequiredUserId(req);

      if (!req.file) {
        throw new ValidationError("No file uploaded");
      }

      const job = await storage.createQuestionnaireSolver({
        organizationId,
        createdBy: String(userId),
        fileName: path.basename(req.file.originalname),
        filePath: req.file.path,
        status: "pending",
        totalQuestionsCount: 0,
        completedQuestionsCount: 0,
        questionsData: [],
      });

      logger.info(`[QuestionnaireRoutes] Created solver job ${job.id}`, {
        organizationId,
        fileName: job.fileName,
      });

      // Fire-and-forget – wrap errors cleanly and mark job failed safely (EHR-08)
      void questionnaireSolverService.solveQuestionnaire(job.id, userId).catch(async (err: unknown) => {
        logger.error(`[QuestionnaireRoutes] Background solver job ${job.id} failed`, {
          jobId: job.id,
          organizationId,
          error: err instanceof Error ? err.message : String(err),
        });
        try {
          await storage.updateQuestionnaireSolver(
            job.id,
            { status: "failed" },
            organizationId
          );
        } catch (updateErr: unknown) {
          logger.error(`[QuestionnaireRoutes] Failed to mark solver job ${job.id} as failed`, {
            jobId: job.id,
            error: updateErr instanceof Error ? updateErr.message : String(updateErr),
          });
        }
      });

      res.status(202).json({
        message: "Questionnaire uploaded and solver started",
        jobId: job.id,
        status: "pending",
      });
    } catch (error) {
      // Unlink uploaded temp file on ANY error (EHR-07)
      await safeUnlinkTempFile(uploadedPath);
      throw error;
    }
  })
);

// ─── GET /api/questionnaire-solver/:id/download ───────────────────────────────
router.get(
  "/:id/download",
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const organizationId = req.organizationId!;
    const job = await storage.getQuestionnaireSolver(req.params.id, organizationId);
    if (!job || job.organizationId !== organizationId) {
      throw new NotFoundError("Solver job not found");
    }
    if (job.status !== "completed") {
      throw new ConflictError(`Job is not completed yet (status: ${job.status})`);
    }

    const rows = (job.questionsData as Array<Record<string, unknown>>) || [];
    const csvLines = [
      "Question,Answer,Confidence,Citation",
      ...rows.map((r) => {
        const confidence = typeof r.confidence === "number" && Number.isFinite(r.confidence) ? r.confidence : 0;
        return `${sanitizeCsvCell(r.question)},${sanitizeCsvCell(r.response)},${confidence},${sanitizeCsvCell(r.citation)}`;
      }),
    ];

    const csvContent = csvLines.join("\n");
    const safeId = String(job.id).replace(/[^a-zA-Z0-9._-]/g, "_");
    const filename = `solved-questionnaire-${safeId}.csv`;

    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(csvContent);
  })
);

// ─── DELETE /api/questionnaire-solver/:id ────────────────────────────────────
router.delete(
  "/:id",
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const organizationId = req.organizationId!;
    const job = await storage.getQuestionnaireSolver(req.params.id, organizationId);
    if (!job || job.organizationId !== organizationId) {
      throw new NotFoundError("Solver job not found");
    }

    await safeUnlinkTempFile(job.filePath);
    await storage.deleteQuestionnaireSolver(req.params.id, organizationId);
    res.json({ success: true });
  })
);

export default router;
