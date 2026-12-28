import { Router, Response, NextFunction } from 'express';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import multer from 'multer';
import { z } from 'zod';
import { storage } from '../storage';
import { isAuthenticated, getRequiredUserId, getUserId } from '../replitAuth';
import { logger } from '../utils/logger';
import { insertDocumentSchema } from '@shared/schema';
import { versionService } from '../services/versionService';
import { encryptionService } from '../services/encryption';
import { auditService, AuditAction, RiskLevel } from '../services/auditService';
import { buildDocumentTemplateVariables, DocumentTemplateService } from '../services/documentTemplates';
import { companyDataExtractionService } from '../services/companyDataExtractionService';
import type { AIModel } from '../services/aiOrchestrator';
import { cache } from '../middleware/production';
import { idempotencyMiddleware } from '../middleware/idempotency';
import {
  type MultiTenantRequest,
  requireOrganization,
  requireOrganizationRole,
  getDocumentWithOrgCheck,
  getCompanyProfileWithOrgCheck,
} from '../middleware/multiTenant';
import {
  secureHandler,
  validateInput,
  validateQuery,
  validateParams,
  ValidationError,
  NotFoundError,
  getClientIp,
} from '../utils/errorHandling';
import { paginationQuerySchema } from '../validation/requestSchemas';

const listDocumentsQuerySchema = paginationQuerySchema.extend({
  companyProfileId: z.string().min(1).optional(),
  framework: z.string().min(1).max(100).optional(),
  includeContent: z.enum(['true', 'false']).optional(),
  aiGenerated: z.enum(['true', 'false']).optional(),
});

const ALLOWED_UPLOAD_EXTENSIONS = new Set(['.pdf', '.doc', '.docx', '.txt', '.md']);
const MAX_UPLOAD_EXTRACT_BYTES = 10 * 1024 * 1024; // 10 MB per file

const documentUploadMiddleware = multer({
  dest: path.join(os.tmpdir(), 'cyberdocgen-doc-extract'),
  limits: {
    fileSize: MAX_UPLOAD_EXTRACT_BYTES,
    files: 5,
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_UPLOAD_EXTENSIONS.has(ext)) {
      cb(new ValidationError(`Unsupported file format '${ext || '(none)'}'. Supported: .pdf, .doc, .docx, .txt, .md`));
      return;
    }
    cb(null, true);
  },
}).fields([
  { name: 'file', maxCount: 1 },
  { name: 'documents', maxCount: 5 },
]);

function optionalMultipartUpload(req: MultiTenantRequest, res: Response, next: NextFunction): void {
  const contentType = (req.headers['content-type'] || '').toLowerCase();
  if (!contentType.includes('multipart/form-data')) {
    next();
    return;
  }
  documentUploadMiddleware(req, res, (err) => {
    if (err) {
      next(err);
      return;
    }
    next();
  });
}

async function extractTextFromUploadedFile(filePath: string, originalName: string): Promise<string> {
  const ext = path.extname(originalName).toLowerCase();
  const buffer = await fs.readFile(filePath);

  if (ext === '.txt' || ext === '.md') {
    return buffer.toString('utf-8').trim();
  }

  if (ext === '.pdf') {
    const pdfModule = (await import('pdf-parse')) as unknown as {
      PDFParse?: new (opts: { data: Buffer }) => {
        getText: () => Promise<{ text?: string }>;
        destroy?: () => Promise<void>;
      };
      default?: (buf: Buffer) => Promise<{ text?: string }>;
    };
    if (typeof pdfModule.PDFParse === 'function') {
      const parser = new pdfModule.PDFParse({ data: buffer });
      try {
        const parsed = await parser.getText();
        return (parsed?.text || '').trim();
      } finally {
        await parser.destroy?.().catch(() => undefined);
      }
    }
    if (typeof pdfModule.default === 'function') {
      const parsed = await pdfModule.default(buffer);
      return (parsed?.text || '').trim();
    }
    throw new ValidationError('PDF text extraction is unavailable');
  }

  if (ext === '.docx' || ext === '.doc') {
    const mammothModule = (await import('mammoth')) as unknown as {
      extractRawText?: (opts: { buffer: Buffer }) => Promise<{ value?: string }>;
      default?: { extractRawText?: (opts: { buffer: Buffer }) => Promise<{ value?: string }> };
    };
    const extractFn = mammothModule.extractRawText ?? mammothModule.default?.extractRawText;
    if (typeof extractFn === 'function') {
      const result = await extractFn({ buffer });
      return (result?.value || '').trim();
    }
    return buffer.toString('utf-8').replace(/\0/g, ' ').trim();
  }

  throw new ValidationError(`Unsupported file extension: ${ext}`);
}

type ExtractionDocType = 'incorporation' | 'registration' | 'profile' | 'org_chart' | 'policy';

function normalizeExtractionDocumentType(raw: unknown): ExtractionDocType {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (
    value === 'incorporation' ||
    value === 'registration' ||
    value === 'profile' ||
    value === 'org_chart' ||
    value === 'policy'
  ) {
    return value;
  }
  return 'profile';
}

const restoreVersionParamsSchema = z.object({
  id: z.string().min(1),
  versionId: z.coerce.number().int().positive('versionId must be a positive integer'),
});

const compareVersionsParamsSchema = z.object({
  id: z.string().min(1),
  version1: z.coerce.number().int().positive('version1 must be a positive integer'),
  version2: z.coerce.number().int().positive('version2 must be a positive integer'),
});

const createApprovalBodySchema = z.object({
  approverRole: z
    .enum(['ciso', 'compliance_officer', 'legal_counsel', 'ceo', 'manager'])
    .optional()
    .default('compliance_officer'),
  assignedTo: z.string().min(1).optional().nullable(),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).optional().default('medium'),
  comments: z.string().max(5000).optional().default(''),
});

const fromTemplateBodySchema = z.object({
  framework: z.string().min(1, 'framework is required').max(100),
  category: z.string().min(1, 'category is required').max(100),
  title: z.string().min(1, 'title is required').max(255),
  description: z.string().max(5000).optional(),
  companyProfileId: z.string().min(1, 'companyProfileId is required'),
});

const updateDocumentBodySchema = insertDocumentSchema
  .omit({
    organizationId: true,
    createdBy: true,
  } as any)
  .partial();

function stripProtectedDocumentFields(body: Record<string, unknown>): Record<string, unknown> {
  const sanitized = { ...body };
  delete sanitized.id;
  delete sanitized.organizationId;
  delete sanitized.createdBy;
  delete sanitized.createdAt;
  delete sanitized.updatedAt;
  return sanitized;
}

export async function registerDocumentsRoutes(router: Router) {
  const { requireMFA, enforceMFATimeout } = await import('../middleware/mfa');

  /**
   * GET /api/documents (PS-C3 SQL tenant-scoped framework query, API-06 pagination)
   */
  router.get(
    '/',
    isAuthenticated,
    requireOrganization,
    validateQuery(listDocumentsQuerySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const query = (req.validatedQuery ?? listDocumentsQuerySchema.parse(req.query)) as z.infer<
        typeof listDocumentsQuerySchema
      >;
      const organizationId = req.organizationId!;
      const page = query.page ?? Math.floor(query.offset / query.limit) + 1;
      const offset = (page - 1) * query.limit;
      const pagination = { limit: query.limit, page };
      const omitContent = query.includeContent !== 'true';

      let documents;
      if (query.companyProfileId) {
        const { authorized } = await getCompanyProfileWithOrgCheck(
          query.companyProfileId,
          organizationId
        );
        if (!authorized) {
          throw new NotFoundError('Company profile not found');
        }
        documents = await storage.getDocumentsByCompanyProfile(query.companyProfileId, pagination);
        if (omitContent) {
          documents = documents.map((doc) => ({ ...doc, content: '' }));
        }
      } else if (query.framework) {
        // PS-C3: Push tenant filtering & pagination into SQL (eliminates 1 + 2N N+1 storm & tenant starvation)
        documents = await storage.getDocumentsByFramework(query.framework, organizationId, pagination, {
          omitContent,
        });
      } else {
        documents = await storage.getDocuments(organizationId, pagination, { omitContent });
      }

      if (query.aiGenerated !== undefined) {
        const wantAiGenerated = query.aiGenerated === 'true';
        documents = documents.filter((doc) => Boolean(doc.aiGenerated) === wantAiGenerated);
      }

      res.json({
        success: true,
        data: documents,
        pagination: {
          limit: query.limit,
          offset,
        },
      });
    })
  );

  /**
   * @swagger
   * /api/documents/acknowledgments:
   *   get:
   *     summary: Retrieve policy acknowledgment and e-signature histories
   *     tags: [Documents]
   *     security:
   *       - cookieAuth: []
   *     parameters:
   *       - in: query
   *         name: documentId
   *         schema:
   *           type: string
   *     responses:
   *       200:
   *         description: Acknowledgments list retrieved successfully
   *       401:
   *         description: Unauthorized
   */
  router.get(
    '/acknowledgments',
    isAuthenticated,
    requireOrganization,
    validateQuery(paginationQuerySchema.extend({ documentId: z.string().optional() })),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const userId = getRequiredUserId(req);
      const query = (req.validatedQuery ?? req.query) as {
        documentId?: string;
        limit?: number;
        offset?: number;
        page?: number;
      };
      const limit = Number(query.limit) || 25;
      const page = query.page ?? Math.floor((Number(query.offset) || 0) / limit) + 1;

      let data;
      if (query.documentId) {
        const { document, authorized } = await getDocumentWithOrgCheck(
          query.documentId,
          req.organizationId!
        );
        if (!authorized || !document) {
          throw new NotFoundError('Document not found');
        }
        data = await storage.getPolicyAcknowledgmentsByDocument(query.documentId, { limit, page });
      } else {
        data = await storage.getPolicyAcknowledgmentsByUser(userId, { limit, page });
      }

      res.json({ success: true, data });
    })
  );

  router.get(
    '/:id',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { document, authorized } = await getDocumentWithOrgCheck(
        req.params.id,
        req.organizationId!
      );

      if (!authorized || !document) {
        logger.warn('Document access denied - cross-tenant attempt', {
          documentId: req.params.id,
          organizationId: req.organizationId,
          userId: getUserId(req),
          ip: req.ip,
        });
        throw new NotFoundError('Document not found');
      }
      res.json({ success: true, data: document });
    })
  );

  router.post(
    '/',
    isAuthenticated,
    requireOrganization,
    requireMFA,
    enforceMFATimeout,
    idempotencyMiddleware(),
    validateInput(insertDocumentSchema),
    secureHandler(
      async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
        const organizationId = req.organizationId!;
        const userId = getRequiredUserId(req);
        const validatedData = stripProtectedDocumentFields(req.body);

        if (validatedData.companyProfileId) {
          const { authorized } = await getCompanyProfileWithOrgCheck(
            String(validatedData.companyProfileId),
            organizationId
          );
          if (!authorized) {
            logger.warn('Document creation denied - cross-tenant company profile', {
              companyProfileId: validatedData.companyProfileId,
              organizationId,
              userId,
              ip: req.ip,
            });
            throw new ValidationError('Invalid company profile');
          }
        }

        const document = await storage.createDocument({
          ...(validatedData as any),
          organizationId,
          createdBy: userId,
        });
        cache.invalidateByPattern('/api/documents');

        await auditService.logAction({
          action: AuditAction.CREATE,
          resourceType: 'document',
          resourceId: document.id,
          userId,
          organizationId,
          ipAddress: getClientIp(req),
          userAgent: req.get('User-Agent'),
          sessionId: req.sessionID,
          riskLevel: RiskLevel.LOW,
          newValues: {
            title: document.title,
            framework: document.framework,
            category: document.category,
            status: document.status,
          },
        });

        res.status(201).json({ success: true, data: document });
      }
    )
  );

  router.put(
    '/:id',
    isAuthenticated,
    requireOrganization,
    requireMFA,
    enforceMFATimeout,
    validateInput(updateDocumentBodySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const userId = getRequiredUserId(req);
      const { document: existingDoc, authorized } = await getDocumentWithOrgCheck(
        req.params.id,
        organizationId
      );

      if (!authorized || !existingDoc) {
        logger.warn('Document update denied - cross-tenant attempt', {
          documentId: req.params.id,
          organizationId,
          userId,
          ip: req.ip,
        });
        throw new NotFoundError('Document not found');
      }

      const validatedData = stripProtectedDocumentFields(req.body);

      if (
        validatedData.companyProfileId &&
        validatedData.companyProfileId !== existingDoc.companyProfileId
      ) {
        const { authorized: newProfileAuthorized } = await getCompanyProfileWithOrgCheck(
          String(validatedData.companyProfileId),
          organizationId
        );
        if (!newProfileAuthorized) {
          logger.warn('Document update denied - cross-tenant reassignment attempt', {
            documentId: req.params.id,
            newCompanyProfileId: validatedData.companyProfileId,
            organizationId,
            userId,
            ip: req.ip,
          });
          throw new ValidationError('Invalid company profile');
        }
      }

      const document = await storage.updateDocument(req.params.id, validatedData as any);
      if (!document) {
        throw new NotFoundError('Document not found');
      }

      cache.invalidateByPattern('/api/documents');

      await auditService.logAction({
        action: AuditAction.UPDATE,
        resourceType: 'document',
        resourceId: document.id,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        riskLevel: RiskLevel.MEDIUM,
        oldValues: {
          title: existingDoc.title,
          status: existingDoc.status,
          framework: existingDoc.framework,
          category: existingDoc.category,
          version: existingDoc.version,
        },
        newValues: {
          title: document.title,
          status: document.status,
          framework: document.framework,
          category: document.category,
          version: document.version,
        },
      });

      res.json({ success: true, data: document });
    })
  );

  // RBAC (SEC-C14): restrict document deletion to owner/admin/editor organization roles
  router.delete(
    '/:id',
    isAuthenticated,
    requireOrganization,
    requireOrganizationRole('owner', 'admin', 'editor'),
    requireMFA,
    enforceMFATimeout,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const userId = getRequiredUserId(req);
      const { document: existingDoc, authorized } = await getDocumentWithOrgCheck(
        req.params.id,
        organizationId
      );

      if (!authorized || !existingDoc) {
        logger.warn('Document delete denied - cross-tenant attempt', {
          documentId: req.params.id,
          organizationId,
          userId,
          ip: req.ip,
        });
        throw new NotFoundError('Document not found');
      }

      const success = await storage.deleteDocument(req.params.id);
      if (!success) {
        throw new NotFoundError('Document not found');
      }

      cache.invalidateByPattern('/api/documents');

      await auditService.logAction({
        action: AuditAction.DELETE,
        resourceType: 'document',
        resourceId: req.params.id,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        riskLevel: RiskLevel.HIGH,
        oldValues: {
          title: existingDoc.title,
          status: existingDoc.status,
          framework: existingDoc.framework,
          category: existingDoc.category,
        },
      });

      res.status(204).end();
    })
  );

  /**
   * POST /api/documents/upload-and-extract (FE-C12: supports BOTH multipart/form-data file uploads
   * with auth+org BEFORE Multer and guaranteed finally unlink, AND JSON { documentContent | content })
   */
  router.post(
    '/upload-and-extract',
    isAuthenticated,
    requireOrganization,
    optionalMultipartUpload,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const userId = getRequiredUserId(req);
      const documentType = normalizeExtractionDocumentType(req.body?.documentType);

      const filesRecord = req.files as Record<string, Express.Multer.File[]> | undefined;
      const uploadedFiles: Express.Multer.File[] = [
        ...(filesRecord?.file ?? []),
        ...(filesRecord?.documents ?? []),
      ];

      if (uploadedFiles.length > 0) {
        const extractedData: Array<Record<string, unknown>> = [];
        try {
          for (const uploadedFile of uploadedFiles) {
            const filename = path.basename(uploadedFile.originalname || 'uploaded-document.txt');
            const extractedText = await extractTextFromUploadedFile(uploadedFile.path, filename);
            if (!extractedText) {
              throw new ValidationError(`Could not extract readable text from '${filename}'`);
            }
            const extracted = await companyDataExtractionService.extractFromDocument({
              documentContent: extractedText,
              documentType,
              filename,
              organizationId,
              userId,
            });
            extractedData.push({
              ...extracted,
              filename,
            });
          }
        } finally {
          await Promise.all(
            uploadedFiles.map((f) =>
              fs.unlink(f.path).catch((unlinkErr) => {
                logger.warn('Failed to unlink temporary upload file', {
                  path: f.path,
                  error: unlinkErr instanceof Error ? unlinkErr.message : String(unlinkErr),
                });
              })
            )
          );
        }

        res.json({
          success: true,
          extractedData,
          data: {
            extractedData,
            message: `Successfully extracted data from ${extractedData.length} document(s)`,
          },
        });
        return;
      }

      const documentContent =
        typeof req.body?.documentContent === 'string'
          ? req.body.documentContent.trim()
          : typeof req.body?.content === 'string'
            ? req.body.content.trim()
            : '';

      if (!documentContent) {
        res.status(501).json({
          success: false,
          error: {
            code: 'NOT_IMPLEMENTED',
            message:
              'Document text extraction requires either multipart uploaded file(s) ("file" or "documents") or documentContent in the request body.',
          },
        });
        return;
      }

      const filename =
        typeof req.body?.filename === 'string' && req.body.filename.trim()
          ? path.basename(req.body.filename.trim())
          : 'uploaded-document.txt';

      const extracted = await companyDataExtractionService.extractFromDocument({
        documentContent,
        documentType,
        filename,
        organizationId,
        userId,
      });

      const extractedData = [{ ...extracted, filename }];

      res.json({
        success: true,
        extractedData,
        data: {
          extractedData,
          message: 'Document extracted successfully',
        },
      });
    })
  );

  /**
   * POST /api/documents/from-template (API-02: renamed from /generate so async generateDocumentsRouter is no longer shadowed!)
   */
  router.post(
    '/from-template',
    isAuthenticated,
    requireOrganization,
    requireMFA,
    enforceMFATimeout,
    idempotencyMiddleware(),
    validateInput(fromTemplateBodySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const userId = getRequiredUserId(req);
      const { framework, category, title, description, companyProfileId } = req.body as z.infer<
        typeof fromTemplateBodySchema
      >;

      const { authorized } = await getCompanyProfileWithOrgCheck(companyProfileId, organizationId);
      if (!authorized) {
        logger.warn('Document generation denied - cross-tenant company profile', {
          companyProfileId,
          organizationId,
          userId,
          ip: req.ip,
        });
        throw new ValidationError('Invalid company profile');
      }

      const companyProfile = await storage.getCompanyProfile(companyProfileId);
      if (!companyProfile) {
        throw new NotFoundError('Company profile not found');
      }

      const templates = DocumentTemplateService.getTemplatesByFramework(framework);
      const template =
        templates.find(
          (t) =>
            t.title.toLowerCase().includes(title.toLowerCase()) ||
            title.toLowerCase().includes(t.title.toLowerCase())
        ) ||
        templates.find((t) => t.category === category) ||
        templates[0];

      let generatedContent = '';
      let selectedModel = 'offline-deterministic';

      // QUAL-02: Reuse shared buildDocumentTemplateVariables mapper
      const variables = buildDocumentTemplateVariables(companyProfile);

      if (template) {
        const genResult = DocumentTemplateService.generateDeterministicDocument({
          templateId: template.id,
          variables,
          includeToc: true,
          includeMetadata: true,
          version: '1.0.0',
        });
        if (genResult.success && genResult.content) {
          generatedContent = genResult.content;
        }
      }

      if (!generatedContent) {
        selectedModel = 'offline-fallback';
        generatedContent = `# ${title}

## Executive Summary
This comprehensive ${category} policy document establishes the regulatory compliance standards for ${variables.companyName} to satisfy the ${framework} framework.

${description ? `## 1. Scope & Objective\n${description}\n` : '## 1. Scope & Objective\nThis policy defines the management framework and technical controls required to support our security requirements.\n'}

## 2. Technical Control Guidelines
In alignment with ${framework} guidelines, ${variables.companyName} enforces strict security policies across all cloud environments (${variables.cloudInfrastructure}) and critical corporate applications (${variables.businessApplications}).

## 3. Roles and Responsibilities
- **Management Oversight**: Establishes information security budgets, approves risk tolerance levels, and reviews audit findings.
- **Security Operations**: Implements system configurations, executes technical controls, and monitors log outputs.
- **Staff Compliance**: Adheres to all physical and technological security guidelines.

## 4. Policy Enforcement and Reviews
Regular compliance checks and gap analysis audits are conducted. Security reviews are scheduled at least annually.

---
**Approved By:** ${variables.approvedBy}
**Effective Date:** ${variables.effectiveDate}
**Framework Compliance:** ${framework}
**Document Category:** ${category}`;
      }

      const document = await storage.createDocument({
        organizationId,
        companyProfileId,
        createdBy: userId,
        title,
        description,
        framework,
        category,
        content: generatedContent,
        documentType: 'text',
        status: 'draft',
        aiGenerated: true,
        aiModel: selectedModel,
        generationPrompt: `Generate a ${category} document for ${framework} compliance`,
      });

      cache.invalidateByPattern('/api/documents');

      await auditService.logAction({
        action: AuditAction.CREATE,
        resourceType: 'document',
        resourceId: document.id,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        riskLevel: RiskLevel.LOW,
        newValues: {
          title: document.title,
          framework: document.framework,
          category: document.category,
          aiModel: selectedModel,
        },
      });

      res.status(201).json({ success: true, data: document });
    })
  );

  router.get(
    '/:id/versions',
    isAuthenticated,
    requireOrganization,
    secureHandler(
      async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
        const documentId = req.params.id;
        const userId = getUserId(req);

        const { document, authorized } = await getDocumentWithOrgCheck(
          documentId,
          req.organizationId!
        );
        if (!authorized || !document) {
          logger.warn('Document versions access denied - cross-tenant attempt', {
            documentId,
            organizationId: req.organizationId,
            userId,
            ip: req.ip,
          });
          throw new NotFoundError('Document not found');
        }

        const versions = await versionService.getVersionHistory(documentId);
        res.json({ success: true, data: versions });
      },
      { audit: { action: 'view', entityType: 'document', getEntityId: (req) => req.params.id } }
    )
  );

  router.post(
    '/:id/versions',
    isAuthenticated,
    requireOrganization,
    idempotencyMiddleware(),
    secureHandler(
      async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
        const { title, content, changes, changeType = 'minor' } = req.body;
        const documentId = req.params.id;
        const userId = getRequiredUserId(req);

        if (!title || !content) {
          throw new ValidationError('Title and content are required');
        }

        const { document: existingDoc, authorized } = await getDocumentWithOrgCheck(
          documentId,
          req.organizationId!
        );
        if (!authorized || !existingDoc) {
          logger.warn('Document version creation denied - cross-tenant attempt', {
            documentId,
            organizationId: req.organizationId,
            userId,
            ip: req.ip,
          });
          throw new NotFoundError('Document not found');
        }

        const version = await versionService.createVersion({
          documentId,
          title,
          content,
          changes,
          changeType,
          createdBy: userId,
        });

        res.status(201).json({
          success: true,
          data: {
            message: 'Version created successfully',
            version,
          },
        });
      },
      { audit: { action: 'create', entityType: 'document', getEntityId: (req) => req.params.id } }
    )
  );

  // QUAL-10: strictly validate numeric versionId parameter (never pass NaN)
  router.post(
    '/:id/versions/:versionId/restore',
    isAuthenticated,
    requireOrganization,
    validateParams(restoreVersionParamsSchema),
    secureHandler(
      async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
        const params = (req.validatedParams ?? restoreVersionParamsSchema.parse(req.params)) as z.infer<
          typeof restoreVersionParamsSchema
        >;
        const userId = getRequiredUserId(req);

        const { document, authorized } = await getDocumentWithOrgCheck(
          params.id,
          req.organizationId!
        );
        if (!authorized || !document) {
          logger.warn('Document version restore denied - cross-tenant attempt', {
            documentId: params.id,
            organizationId: req.organizationId,
            userId,
            ip: req.ip,
          });
          throw new NotFoundError('Document not found');
        }

        const restoredVersion = await versionService.restoreVersion(
          params.id,
          params.versionId,
          userId
        );

        res.json({
          success: true,
          data: {
            message: 'Document restored to selected version',
            version: restoredVersion,
          },
        });
      },
      { audit: { action: 'update', entityType: 'document', getEntityId: (req) => req.params.id } }
    )
  );

  // QUAL-10: strictly validate numeric version1 & version2 parameters (never pass NaN)
  router.get(
    '/:id/versions/:version1/compare/:version2',
    isAuthenticated,
    requireOrganization,
    validateParams(compareVersionsParamsSchema),
    secureHandler(
      async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
        const params = (req.validatedParams ?? compareVersionsParamsSchema.parse(req.params)) as z.infer<
          typeof compareVersionsParamsSchema
        >;

        const { document, authorized } = await getDocumentWithOrgCheck(
          params.id,
          req.organizationId!
        );
        if (!authorized || !document) {
          throw new NotFoundError('Document not found');
        }

        const comparison = await versionService.compareVersions(
          params.id,
          params.version1,
          params.version2
        );

        res.json({ success: true, data: comparison });
      },
      { audit: { action: 'view', entityType: 'document', getEntityId: (req) => req.params.id } }
    )
  );

  router.get(
    '/:id/approvals',
    isAuthenticated,
    requireOrganization,
    validateQuery(paginationQuerySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { document, authorized } = await getDocumentWithOrgCheck(
        req.params.id,
        req.organizationId!
      );
      if (!authorized || !document) {
        throw new NotFoundError('Document not found');
      }

      const query = (req.validatedQuery ?? paginationQuerySchema.parse(req.query)) as {
        limit: number;
        offset: number;
        page?: number;
      };
      const page = query.page ?? Math.floor(query.offset / query.limit) + 1;

      const approvals = await storage.getDocumentApprovalsByDocumentId(req.params.id, {
        limit: query.limit,
        page,
      });
      res.json({ success: true, data: approvals });
    })
  );

  // API-10: stop hardcoding assignedTo: "compliance-officer-1"; validate org member or null
  router.post(
    '/:id/approvals',
    isAuthenticated,
    requireOrganization,
    idempotencyMiddleware(),
    validateInput(createApprovalBodySchema),
    secureHandler(
      async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
        const organizationId = req.organizationId!;
        const { document, authorized } = await getDocumentWithOrgCheck(
          req.params.id,
          organizationId
        );
        if (!authorized || !document) {
          throw new NotFoundError('Document not found');
        }

        const userId = getRequiredUserId(req);
        const { approverRole, assignedTo, priority, comments } = req.body as z.infer<
          typeof createApprovalBodySchema
        >;

        let validatedAssignedTo: string | null = null;
        if (assignedTo) {
          const assigneeOrgs = await storage.getUserOrganizations(assignedTo);
          const isMember = assigneeOrgs.some((m) => m.organizationId === organizationId);
          if (!isMember) {
            throw new ValidationError('Assigned user is not a member of this organization');
          }
          validatedAssignedTo = assignedTo;
        }

        const approval = await storage.createDocumentApproval({
          documentId: req.params.id,
          organizationId,
          versionId: null,
          requestedBy: userId,
          approverRole,
          assignedTo: validatedAssignedTo,
          status: 'pending',
          comments: comments || 'Requesting review and compliance validation.',
          priority,
          dueDate: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        });

        res.locals.auditEntityId = approval.id;
        res.status(201).json({
          success: true,
          data: {
            message: 'Approval request submitted successfully',
            approvalId: approval.id,
          },
        });
      },
      { audit: { action: 'create', entityType: 'approval', getEntityId: (req) => req.params.id } }
    )
  );

  router.post(
    '/generate-single',
    isAuthenticated,
    requireOrganization,
    requireMFA,
    enforceMFATimeout,
    idempotencyMiddleware(),
    secureHandler(
      async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
        const { aiOrchestrator } = await import('../services/aiOrchestrator');
        const {
          companyProfileId,
          framework,
          template,
          model = 'auto',
          includeQualityAnalysis = false,
        } = req.body;
        const userId = getRequiredUserId(req);
        const organizationId = req.organizationId!;

        if (!companyProfileId || !framework || !template) {
          throw new ValidationError('Company profile ID, framework, and template are required');
        }

        const { authorized } = await getCompanyProfileWithOrgCheck(companyProfileId, organizationId);
        if (!authorized) {
          throw new NotFoundError('Company profile not found');
        }

        const companyProfile = await storage.getCompanyProfile(companyProfileId);
        if (!companyProfile) {
          throw new NotFoundError('Company profile not found');
        }

        const result = await aiOrchestrator.generateDocument(template, companyProfile, framework, {
          model: model as AIModel,
          includeQualityAnalysis,
          guardrailContext: {
            userId,
            organizationId,
            ipAddress: getClientIp(req),
          },
        });

        const document = await storage.createDocument({
          organizationId,
          companyProfileId,
          createdBy: userId,
          title: template.title,
          description: template.description,
          framework,
          category: template.category,
          content: result.content,
          status: 'draft',
          aiGenerated: true,
          aiModel: result.model,
          generationPrompt: `Single document generation using ${result.model}`,
        });

        res.locals.auditEntityId = document.id;
        res.status(201).json({
          success: true,
          data: {
            document,
            quality: result.qualityScore
              ? {
                  score: result.qualityScore,
                  feedback: result.feedback,
                  suggestions: result.suggestions,
                }
              : null,
          },
        });
      },
      { audit: { action: 'create', entityType: 'document' } }
    )
  );

  /**
   * @openapi
   * /api/documents/{id}/history:
   *   get:
   *     tags: [Documents]
   *     summary: Get document change history
   *     security:
   *       - cookieAuth: []
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: string
   *     responses:
   *       200:
   *         description: Document history retrieved
   *       401:
   *         description: Unauthorized
   */
  router.get(
    '/:id/history',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const documentId = req.params.id;

      if (!documentId) {
        throw new ValidationError('Invalid document ID');
      }

      const { document, authorized } = await getDocumentWithOrgCheck(
        documentId,
        req.organizationId!
      );
      if (!authorized || !document) {
        logger.warn('Document history access denied - cross-tenant attempt', {
          documentId,
          organizationId: req.organizationId,
          userId: getUserId(req),
          ip: req.ip,
        });
        throw new NotFoundError('Document not found');
      }

      const versions = await storage.getDocumentVersions(documentId);

      if (!versions || versions.length === 0) {
        res.json({
          success: true,
          data: {
            documentId,
            versions: [],
            message: 'No version history found for this document',
          },
        });
        return;
      }

      res.json({
        success: true,
        data: {
          documentId,
          versions,
          currentVersion: versions[0],
          totalVersions: versions.length,
        },
      });
    })
  );

  /**
   * @swagger
   * /api/documents/{id}/acknowledge:
   *   post:
   *     summary: Acknowledge and cryptographically e-sign a compliance document/policy
   *     tags: [Documents]
   *     security:
   *       - cookieAuth: []
   *     parameters:
   *       - in: path
   *         name: id
   *         required: true
   *         schema:
   *           type: string
   *     responses:
   *       201:
   *         description: Document acknowledged successfully
   *       401:
   *         description: Unauthorized
   *       404:
   *         description: Document not found
   */
  router.post(
    '/:id/acknowledge',
    isAuthenticated,
    requireOrganization,
    idempotencyMiddleware(),
    secureHandler(
      async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
        const documentId = req.params.id;
        const userId = getRequiredUserId(req);
        const organizationId = req.organizationId!;
        const ipAddress = getClientIp(req);

        const { document, authorized } = await getDocumentWithOrgCheck(documentId, organizationId);
        if (!authorized || !document) {
          logger.warn('Document acknowledgment access denied - cross-tenant attempt', {
            documentId,
            organizationId,
            userId,
            ip: req.ip,
          });
          throw new NotFoundError('Document not found');
        }

        const existing = await storage.getPolicyAcknowledgment(userId, documentId);
        if (existing) {
          res.json({ success: true, data: existing, message: 'Policy already acknowledged' });
          return;
        }

        const signedAt = new Date().toISOString();
        const signatureEnvelope = await encryptionService.generateSignatureEnvelope(
          userId,
          documentId,
          signedAt,
          ipAddress
        );

        const ack = await storage.createPolicyAcknowledgment({
          organizationId,
          userId,
          documentId,
          signatureEnvelope,
        });

        logger.info('Policy e-signed and cryptographically sealed', {
          userId,
          documentId,
          organizationId,
          envelopeHash: signatureEnvelope.hash,
        });

        res.status(201).json({ success: true, data: ack });
      },
      { audit: { action: 'update', entityType: 'policy_acknowledgment' } }
    )
  );
}
