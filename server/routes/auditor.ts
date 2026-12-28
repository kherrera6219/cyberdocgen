import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { isAuthenticated } from '../replitAuth';
import { db } from '../db';
import { documents, documentApprovals, gapAnalysisReports, companyProfiles } from '@shared/schema';
import { eq, desc, count, and, isNull } from 'drizzle-orm';
import { secureHandler, validateInput, ValidationError } from '../utils/errorHandling';
import { type MultiTenantRequest, requireOrganization } from '../middleware/multiTenant';

const FORMULA_TRIGGER_REGEX = /^[\s]*[=+\-@\t\r]/;

const auditorDocumentsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(10),
  offset: z.coerce.number().int().min(0).default(0),
  status: z.string().trim().max(64).optional(),
  framework: z.string().trim().max(128).optional(),
});

const auditorExportQuerySchema = z.object({
  format: z.enum(['json', 'csv']).default('json'),
  framework: z.string().trim().max(128).optional(),
});

/**
 * Neutralize CSV formula injection (SEC-M05) and properly quote RFC 4180 fields.
 */
function escapeCsvValue(value: unknown): string {
  let normalized = value === null || value === undefined ? '' : String(value);
  if (FORMULA_TRIGGER_REGEX.test(normalized)) {
    normalized = `'${normalized}`;
  }
  if (
    normalized.includes(',') ||
    normalized.includes('"') ||
    normalized.includes('\n') ||
    normalized.includes('\r')
  ) {
    return `"${normalized.replace(/"/g, '""')}"`;
  }
  return normalized;
}

function convertRowsToCsv(rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) {
    return '';
  }

  const headers = Object.keys(rows[0]);
  const lines = [headers.join(',')];
  for (const row of rows) {
    const rowMap = new Map<string, unknown>(Object.entries(row));
    lines.push(headers.map((header) => escapeCsvValue(rowMap.get(header))).join(','));
  }
  return lines.join('\n');
}

export function registerAuditorRoutes(app: Router) {
  const router = Router();

  /**
   * @openapi
   * /api/auditor/documents:
   *   get:
   *     tags: [Auditor]
   *     summary: Get documents for auditor workspace
   *     security:
   *       - cookieAuth: []
   *     responses:
   *       200:
   *         description: List of documents for audit
   *       401:
   *         description: Unauthorized
   */
  router.get(
    '/documents',
    isAuthenticated,
    requireOrganization,
    validateInput(auditorDocumentsQuerySchema, { source: 'query' }),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const validated = (res.locals.validated?.query ?? req.query) as z.infer<
        typeof auditorDocumentsQuerySchema
      >;
      const limit = validated.limit ?? 10;
      const offset = validated.offset ?? 0;
      const { status, framework } = validated;
      const organizationId = req.organizationId!;

      const conditions = [
        eq(companyProfiles.organizationId, organizationId),
        isNull(documents.deletedAt),
      ];
      if (status) {
        conditions.push(eq(documents.status, status));
      }
      if (framework) {
        conditions.push(eq(documents.framework, framework));
      }

      const documentsList = await db
        .select({ documents })
        .from(documents)
        .innerJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
        .where(and(...conditions))
        .orderBy(desc(documents.updatedAt))
        .limit(limit)
        .offset(offset)
        .then((results) => results.map((r) => r.documents));

      const totalRows = await db
        .select({ total: count() })
        .from(documents)
        .innerJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
        .where(and(...conditions));
      const total = Number(totalRows[0]?.total ?? 0);

      res.json({
        success: true,
        data: {
          documents: documentsList,
          pagination: {
            total,
            limit,
            offset,
            hasMore: offset + documentsList.length < total,
          },
        },
      });
    })
  );

  /**
   * @openapi
   * /api/auditor/overview:
   *   get:
   *     tags: [Auditor]
   *     summary: Get compliance overview for auditor
   *     security:
   *       - cookieAuth: []
   *     responses:
   *       200:
   *         description: Compliance overview
   *       401:
   *         description: Unauthorized
   */
  router.get('/overview', isAuthenticated, requireOrganization, secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const organizationId = req.organizationId!;

    const documentStats = await db
      .select({
        status: documents.status,
        count: count(),
      })
      .from(documents)
      .innerJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
      .where(and(eq(companyProfiles.organizationId, organizationId), isNull(documents.deletedAt)))
      .groupBy(documents.status);

    const approvalStats = await db
      .select({
        status: documentApprovals.status,
        count: count(),
      })
      .from(documentApprovals)
      .innerJoin(documents, eq(documentApprovals.documentId, documents.id))
      .innerJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
      .where(and(eq(companyProfiles.organizationId, organizationId), isNull(documents.deletedAt)))
      .groupBy(documentApprovals.status);

    const gapReportRows = await db
      .select({ gapReportsCount: count() })
      .from(gapAnalysisReports)
      .where(eq(gapAnalysisReports.organizationId, organizationId));
    const gapReportsCount = Number(gapReportRows[0]?.gapReportsCount ?? 0);

    const frameworkStats = await db
      .select({
        framework: documents.framework,
        count: count(),
      })
      .from(documents)
      .innerJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
      .where(and(eq(companyProfiles.organizationId, organizationId), isNull(documents.deletedAt)))
      .groupBy(documents.framework);

    const totalDocs = documentStats.reduce((sum, stat) => sum + stat.count, 0);
    const approvedDocs = documentStats.find((s) => s.status === 'approved')?.count || 0;
    const compliancePercentage = totalDocs > 0 ? Math.round((approvedDocs / totalDocs) * 100) : 0;

    res.json({
      success: true,
      data: {
        compliancePercentage,
        totalDocuments: totalDocs,
        documentsByStatus: documentStats,
        approvalsByStatus: approvalStats,
        gapAnalysisReports: gapReportsCount,
        documentsByFramework: frameworkStats,
      },
    });
  }));

  /**
   * @openapi
   * /api/auditor/export:
   *   get:
   *     tags: [Auditor]
   *     summary: Export audit reports
   *     security:
   *       - cookieAuth: []
   *     responses:
   *       200:
   *         description: Audit report exported
   *       401:
   *         description: Unauthorized
   */
  router.get(
    '/export',
    isAuthenticated,
    requireOrganization,
    validateInput(auditorExportQuerySchema, { source: 'query' }),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const validated = (res.locals.validated?.query ?? req.query) as z.infer<
        typeof auditorExportQuerySchema
      >;
      const format = validated.format ?? 'json';
      const framework = validated.framework;
      const organizationId = req.organizationId!;

      const docConditions = [
        eq(companyProfiles.organizationId, organizationId),
        isNull(documents.deletedAt),
      ];
      if (framework) {
        docConditions.push(eq(documents.framework, framework));
      }

      const allDocuments = await db
        .select({ documents })
        .from(documents)
        .innerJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
        .where(and(...docConditions))
        .orderBy(desc(documents.updatedAt))
        .then((results) => results.map((r) => r.documents));

      const allApprovals = await db
        .select({ document_approvals: documentApprovals })
        .from(documentApprovals)
        .innerJoin(documents, eq(documentApprovals.documentId, documents.id))
        .innerJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
        .where(and(eq(companyProfiles.organizationId, organizationId), isNull(documents.deletedAt)))
        .orderBy(desc(documentApprovals.createdAt))
        .then((results) => results.map((r) => r.document_approvals));

      const exportData = {
        exportDate: new Date().toISOString(),
        framework: framework || 'All',
        documents: allDocuments,
        approvals: allApprovals,
        summary: {
          totalDocuments: allDocuments.length,
          totalApprovals: allApprovals.length,
          documentsByStatus: allDocuments.reduce((acc, doc) => {
            acc[doc.status] = (acc[doc.status] || 0) + 1;
            return acc;
          }, {} as Record<string, number>),
        },
      };

      if (format === 'json') {
        res.json({
          success: true,
          data: exportData,
        });
      } else if (format === 'csv') {
        const documentRows = allDocuments.map((doc) => ({
          id: doc.id,
          title: doc.title,
          framework: doc.framework,
          category: doc.category,
          status: doc.status,
          aiGenerated: doc.aiGenerated,
          updatedAt: doc.updatedAt ? new Date(doc.updatedAt).toISOString() : '',
        }));
        const approvalRows = allApprovals.map((approval) => ({
          id: approval.id,
          documentId: approval.documentId,
          status: approval.status,
          requestedBy: approval.requestedBy,
          approvedAt: approval.approvedAt ? new Date(approval.approvedAt).toISOString() : '',
          createdAt: approval.createdAt ? new Date(approval.createdAt).toISOString() : '',
        }));

        const csvPayload = [
          '# Audit Export',
          `exportDate,${escapeCsvValue(exportData.exportDate)}`,
          `framework,${escapeCsvValue(exportData.framework)}`,
          `totalDocuments,${exportData.summary.totalDocuments}`,
          `totalApprovals,${exportData.summary.totalApprovals}`,
          '',
          '# Documents',
          convertRowsToCsv(documentRows),
          '',
          '# Approvals',
          convertRowsToCsv(approvalRows),
        ]
          .filter((line) => line.length > 0)
          .join('\n');

        const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="audit-export-${timestamp}.csv"`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.send(csvPayload);
      } else {
        throw new ValidationError(`Export format '${format}' is not supported`);
      }
    })
  );

  app.use('/api/auditor', router);
}
