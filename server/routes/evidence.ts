import { Router, Response } from 'express';
import { z } from 'zod';
import { eq, desc, and, sql } from 'drizzle-orm';
import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { isAuthenticated, getRequiredUserId } from '../replitAuth';
import { db } from '../db';
import { storage } from '../storage';
import {
  cloudFiles,
  evidenceControlMappings,
  evidenceSnapshots,
  insertEvidenceControlMappingSchema,
} from '@shared/schema';
import { objectStorageService } from '../services/objectStorageService';
import { auditService, AuditAction } from '../services/auditService';
import { snapshotService } from '../services/snapshotService';
import { ingestionService } from '../services/ingestionService';
import { aiGuardrailsService } from '../services/aiGuardrailsService';
import { idempotencyMiddleware } from '../middleware/idempotency';
import {
  secureHandler,
  validateInput,
  validateQuery,
  ValidationError,
  AppError,
  NotFoundError,
  getClientIp,
} from '../utils/errorHandling';
import { type MultiTenantRequest, requireOrganization } from '../middleware/multiTenant';
import { paginationQuerySchema } from '../validation/requestSchemas';

const MAX_EVIDENCE_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MB

const ALLOWED_EVIDENCE_EXTENSIONS = new Set([
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.txt',
  '.json',
  '.xml',
  '.csv',
  '.md',
  '.zip',
]);

const ALLOWED_EVIDENCE_MIME_TYPES = new Set([
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'text/plain',
  'text/markdown',
  'application/json',
  'application/xml',
  'text/xml',
  'text/csv',
  'application/zip',
  'application/octet-stream',
]);

const uploadEvidenceSchema = z.object({
  fileName: z.string().trim().min(1, 'fileName is required').max(255),
  fileData: z.string().min(1, 'fileData is required'),
  snapshotId: z.string().min(1, 'snapshotId is required'),
  category: z
    .enum(['Company Profile', 'Product & System', 'Security Program', 'Evidence'])
    .optional()
    .default('Evidence'),
  mimeType: z.string().max(128).optional(),
});

const listEvidenceQuerySchema = paginationQuerySchema.extend({
  snapshotId: z.string().min(1).optional(),
});

const listMappingsQuerySchema = paginationQuerySchema.extend({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  framework: z.string().trim().max(64).optional(),
  controlId: z.string().trim().max(128).optional(),
  evidenceId: z.string().trim().min(1).optional(),
});

const auditVisionBodySchema = z.object({
  framework: z.string().max(64).optional(),
  controlId: z.string().max(128).optional(),
  prompt: z.string().max(4000).optional(),
});

/**
 * Confine local evidence file reads strictly inside approved storage roots using path.relative + realpath (SEC-H11).
 */
async function readConfinedLocalEvidenceFile(filePath: string): Promise<Buffer | null> {
  const allowedRoots = [
    path.resolve(process.cwd(), 'local-storage'),
    path.resolve(process.cwd(), 'uploads'),
    path.resolve(process.cwd(), 'data'),
  ];

  const candidates = [
    path.resolve(process.cwd(), filePath),
    path.resolve(process.cwd(), 'uploads', path.basename(filePath)),
  ];

  for (const candidate of candidates) {
    for (const root of allowedRoots) {
      const rel = path.relative(root, candidate);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        continue;
      }

      try {
        const [realRoot, realCandidate] = await Promise.all([
          fs.realpath(root),
          fs.realpath(candidate),
        ]);
        const realRel = path.relative(realRoot, realCandidate);
        if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
          continue;
        }
        return await fs.readFile(realCandidate);
      } catch {
        // Not present or inaccessible under this root; check next candidate
      }
    }
  }

  return null;
}

export function registerEvidenceRoutes(app: Router) {
  const router = Router();

  /**
   * SNAPSHOT ROUTES
   */

  // Create Snapshot
  router.post(
    '/snapshots',
    isAuthenticated,
    requireOrganization,
    idempotencyMiddleware(),
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const { name } = req.body;

      if (!name || typeof name !== 'string' || !name.trim()) {
        throw new ValidationError('Snapshot name is required');
      }

      const result = await snapshotService.createSnapshot(organizationId, name.trim());
      res.status(201).json({ success: true, data: result });
    })
  );

  // List Snapshots (paginated)
  router.get(
    '/snapshots',
    isAuthenticated,
    requireOrganization,
    validateQuery(paginationQuerySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const query = (req.validatedQuery ?? paginationQuerySchema.parse(req.query)) as {
        limit: number;
        offset: number;
        page?: number;
      };
      const offset = query.page ? (query.page - 1) * query.limit : query.offset;

      const allSnapshots = await snapshotService.getSnapshots(organizationId);
      const paged = allSnapshots.slice(offset, offset + query.limit);

      res.json({
        success: true,
        data: paged,
        pagination: {
          limit: query.limit,
          offset,
          total: allSnapshots.length,
        },
      });
    })
  );

  // Lock Snapshot
  router.post(
    '/snapshots/:id/lock',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const { id } = req.params;

      const result = await snapshotService.lockSnapshot(id, organizationId);
      res.json({ success: true, data: result });
    })
  );

  // Get Snapshot Manifest
  router.get(
    '/snapshots/:id/manifest',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const { id } = req.params;

      const manifest = await snapshotService.getManifest(id, organizationId);
      res.json({ success: true, data: manifest });
    })
  );

  // Verify Snapshot Manifest + file hashes
  router.post(
    '/snapshots/:id/verify',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const { id } = req.params;

      const verification = await snapshotService.verifyManifest(id, organizationId);
      res.status(verification.valid ? 200 : 409).json({
        success: verification.valid,
        data: verification,
      });
    })
  );

  // Package Snapshot Evidence
  router.post(
    '/snapshots/:id/package',
    isAuthenticated,
    requireOrganization,
    idempotencyMiddleware(),
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const { id } = req.params;
      const includeSourceFiles = req.body?.includeSourceFiles === true;

      const result = await snapshotService.packageSnapshotEvidence(id, organizationId, {
        includeSourceFiles,
      });

      res.json({
        success: true,
        data: result,
      });
    })
  );

  /**
   * INGESTION ROUTES
   */

  // Upload Evidence (SEC-M11 snapshot ownership check, SEC-H10 extension/MIME/size validation)
  router.post(
    '/upload',
    isAuthenticated,
    requireOrganization,
    idempotencyMiddleware(),
    validateInput(uploadEvidenceSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const { fileName, fileData, snapshotId, category, mimeType } = req.body as z.infer<
        typeof uploadEvidenceSchema
      >;

      // SEC-M11: Verify snapshotId belongs to req.organizationId
      const [snapshot] = await db
        .select({ id: evidenceSnapshots.id })
        .from(evidenceSnapshots)
        .where(
          and(
            eq(evidenceSnapshots.id, snapshotId),
            eq(evidenceSnapshots.organizationId, organizationId)
          )
        )
        .limit(1);

      if (!snapshot) {
        throw new NotFoundError('Evidence snapshot not found');
      }

      // SEC-H10: Validate safe filename, extension, optional MIME type, and decoded size
      const safeFileName = path.basename(fileName);
      const ext = path.extname(safeFileName).toLowerCase();
      if (!ALLOWED_EVIDENCE_EXTENSIONS.has(ext)) {
        throw new ValidationError(
          `Unsupported file extension '${ext || '(none)'}'. Allowed evidence formats: ${Array.from(ALLOWED_EVIDENCE_EXTENSIONS).join(', ')}`
        );
      }
      if (mimeType && !ALLOWED_EVIDENCE_MIME_TYPES.has(mimeType.toLowerCase())) {
        throw new ValidationError(`Unsupported MIME type '${mimeType}'`);
      }

      const fileBuffer = Buffer.from(fileData, 'base64');
      if (fileBuffer.length === 0) {
        throw new ValidationError('Uploaded file is empty or contains invalid base64 data');
      }
      if (fileBuffer.length > MAX_EVIDENCE_UPLOAD_BYTES) {
        throw new ValidationError('Uploaded file exceeds maximum allowed size of 50MB');
      }

      const result = await ingestionService.ingestFile({
        organizationId,
        userId,
        snapshotId,
        file: fileBuffer,
        fileName: safeFileName,
        category,
      });

      await auditService.logAction({
        action: AuditAction.CREATE,
        resourceType: 'evidence',
        resourceId: result.id,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        metadata: {
          action: 'evidence_ingestion',
          fileName: safeFileName,
          snapshotId,
          category,
          fileSize: fileBuffer.length,
        },
      });

      res.status(201).json({ success: true, data: result });
    })
  );

  // List all evidence (API-06: strict bounded paginationQuerySchema + real SQL total count)
  router.get(
    '/',
    isAuthenticated,
    requireOrganization,
    validateQuery(listEvidenceQuerySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const query = (req.validatedQuery ?? listEvidenceQuerySchema.parse(req.query)) as z.infer<
        typeof listEvidenceQuerySchema
      >;
      const offset = query.page ? (query.page - 1) * query.limit : query.offset;

      const filters = [eq(cloudFiles.organizationId, organizationId)];
      if (query.snapshotId && query.snapshotId.trim().length > 0) {
        filters.push(eq(cloudFiles.snapshotId, query.snapshotId.trim()));
      }

      const whereClause = and(...filters);
      const [evidenceFiles, countRows] = await Promise.all([
        db
          .select()
          .from(cloudFiles)
          .where(whereClause)
          .orderBy(desc(cloudFiles.createdAt))
          .limit(query.limit)
          .offset(offset),
        db
          .select({ total: sql<number>`count(*)::int` })
          .from(cloudFiles)
          .where(whereClause),
      ]);

      const total = Number(countRows[0]?.total ?? evidenceFiles.length);

      res.json({
        success: true,
        data: {
          evidence: evidenceFiles,
          count: evidenceFiles.length,
          total,
          limit: query.limit,
          offset,
        },
      });
    })
  );

  /**
   * EVIDENCE-TO-CONTROL MAPPING ROUTES
   */

  // Map Evidence to a Framework Control
  router.post(
    '/mappings',
    isAuthenticated,
    requireOrganization,
    idempotencyMiddleware(),
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const userId = getRequiredUserId(req);

      const rawBody = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
        string,
        unknown
      >;
      if (
        typeof rawBody.organizationId === 'string' &&
        rawBody.organizationId.trim().length > 0 &&
        rawBody.organizationId !== organizationId
      ) {
        throw new AppError('Cross-organization mapping is not allowed', 403, 'FORBIDDEN');
      }

      const payload = insertEvidenceControlMappingSchema.parse({
        ...rawBody,
        organizationId,
      });

      // Verify evidence file belongs to current organization
      const evidenceFile = await db.query.cloudFiles.findFirst({
        where: and(eq(cloudFiles.id, payload.evidenceId), eq(cloudFiles.organizationId, organizationId)),
      });
      if (!evidenceFile) {
        throw new NotFoundError('Evidence file not found');
      }

      const existing = await db.query.evidenceControlMappings.findFirst({
        where: and(
          eq(evidenceControlMappings.organizationId, organizationId),
          eq(evidenceControlMappings.evidenceId, payload.evidenceId),
          sql`LOWER(${evidenceControlMappings.framework}) = LOWER(${payload.framework})`,
          eq(evidenceControlMappings.controlId, payload.controlId)
        ),
      });

      if (existing) {
        res.status(200).json({ success: true, data: existing, message: 'Mapping already exists' });
        return;
      }

      const [mapping] = await db
        .insert(evidenceControlMappings)
        .values({
          ...payload,
          organizationId,
          mappedBy: userId,
        })
        .returning();

      if (!mapping) {
        throw new AppError('Failed to create evidence mapping', 500, 'INTERNAL_ERROR');
      }

      await auditService.logAction({
        action: AuditAction.CREATE,
        resourceType: 'evidence_mapping',
        resourceId: mapping.id,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        metadata: { evidenceId: mapping.evidenceId, controlId: mapping.controlId },
      });

      res.status(201).json({ success: true, data: mapping });
    })
  );

  // List Evidence Mappings (paginated)
  router.get(
    '/mappings',
    isAuthenticated,
    requireOrganization,
    validateQuery(listMappingsQuerySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const query = (req.validatedQuery ?? listMappingsQuerySchema.parse(req.query)) as z.infer<
        typeof listMappingsQuerySchema
      >;
      const offset = query.page ? (query.page - 1) * query.limit : query.offset;

      const filters = [eq(evidenceControlMappings.organizationId, organizationId)];
      if (query.framework) {
        filters.push(sql`LOWER(${evidenceControlMappings.framework}) = LOWER(${query.framework})`);
      }
      if (query.controlId) filters.push(eq(evidenceControlMappings.controlId, query.controlId));
      if (query.evidenceId) filters.push(eq(evidenceControlMappings.evidenceId, query.evidenceId));

      const mappings = await db.query.evidenceControlMappings.findMany({
        where: and(...filters),
        with: { evidence: true },
        orderBy: (m, { desc: descOrder }) => [descOrder(m.createdAt)],
        limit: query.limit,
        offset,
      });

      res.json({
        success: true,
        data: mappings,
        pagination: { limit: query.limit, offset },
      });
    })
  );

  // Delete Evidence Mapping
  router.delete(
    '/mappings/:id',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const userId = getRequiredUserId(req);
      const { id } = req.params;

      const [deleted] = await db
        .delete(evidenceControlMappings)
        .where(
          and(
            eq(evidenceControlMappings.id, id),
            eq(evidenceControlMappings.organizationId, organizationId)
          )
        )
        .returning();

      if (!deleted) throw new NotFoundError('Mapping not found');

      await auditService.logAction({
        action: AuditAction.DELETE,
        resourceType: 'evidence_mapping',
        resourceId: id,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
      });

      res.json({ success: true, message: 'Mapping deleted successfully' });
    })
  );

  // Trigger AI screenshot/evidence vision audit (SEC-H11 path confinement, CMP-C01 AI guardrails)
  router.post(
    '/:id/audit-vision',
    isAuthenticated,
    requireOrganization,
    validateInput(auditVisionBodySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const userId = getRequiredUserId(req);
      const { id } = req.params;
      const { framework, controlId, prompt } = req.body as z.infer<typeof auditVisionBodySchema>;

      const fileRecord = await db.query.cloudFiles.findFirst({
        where: and(eq(cloudFiles.id, id), eq(cloudFiles.organizationId, organizationId)),
      });

      if (!fileRecord) {
        throw new NotFoundError('Evidence file not found');
      }

      const fileExt = fileRecord.fileName.split('.').pop()?.toLowerCase();
      const isImage = ['png', 'jpg', 'jpeg', 'webp'].includes(fileExt || '');
      if (!isImage) {
        throw new ValidationError(
          'Evidence Vision auditing is only supported for image files (PNG, JPEG, WebP)'
        );
      }

      const rawPrompt =
        prompt ||
        `Verify that this screenshot shows compliance proof for control ${controlId || 'general'}.`;

      // CMP-C01: Run AI guardrails before vision egress
      const guardrailCheck = await aiGuardrailsService.checkGuardrails(rawPrompt, null, {
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        modelProvider: 'gemini',
        modelName: 'gemini-vision',
        requestId: req.requestId || crypto.randomUUID(),
      });

      if (!guardrailCheck.allowed) {
        throw new ValidationError('Request blocked by AI safety guardrails');
      }

      const safePrompt = guardrailCheck.sanitizedPrompt || rawPrompt;

      // Load file buffer via objectStorageService or strictly confined local storage root (SEC-H11)
      let fileBuffer: Buffer | null = null;
      const storageRes = await objectStorageService.downloadFileAsBytes(fileRecord.filePath);
      if (storageRes.success && storageRes.data) {
        fileBuffer = Buffer.isBuffer(storageRes.data)
          ? storageRes.data
          : Buffer.from(storageRes.data);
      } else {
        fileBuffer = await readConfinedLocalEvidenceFile(fileRecord.filePath);
      }

      if (!fileBuffer) {
        throw new NotFoundError('Evidence screenshot file not found');
      }

      const base64Image = fileBuffer.toString('base64');

      const { analyzeImage } = await import('../services/geminiVision');
      const analysisResult = await analyzeImage(base64Image, {
        prompt: safePrompt,
        framework: framework || 'SOC2',
        analysisType: 'compliance',
      });

      const isVerified =
        analysisResult.analysis.toLowerCase().includes('verify') ||
        analysisResult.analysis.toLowerCase().includes('compliant') ||
        (!analysisResult.analysis.toLowerCase().includes('not compliant') &&
          !analysisResult.analysis.toLowerCase().includes('violation'));

      const analysis = await storage.createEvidenceAnalysis({
        evidenceId: id,
        organizationId,
        verified: isVerified,
        confidenceScore: analysisResult.confidence || 85,
        analysisText: analysisResult.analysis,
        auditorNotes:
          analysisResult.complianceRelevance?.recommendations?.join('\n') ||
          'Verification completed successfully.',
        reviewedBy: userId,
        reviewedAt: new Date(),
      });

      await auditService.logAction({
        action: AuditAction.ANALYZE,
        resourceType: 'evidence_vision',
        resourceId: id,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        metadata: {
          framework: framework || 'SOC2',
          controlId: controlId || null,
          verified: isVerified,
          analysisId: analysis.id,
        },
      });

      res.status(201).json({ success: true, data: { analysis, isVerified, result: analysisResult } });
    })
  );

  app.use('/api/evidence', router);
}
