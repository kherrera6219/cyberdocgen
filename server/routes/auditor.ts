import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { isAuthenticated } from '../replitAuth';
import { auditorRepository } from '../repositories/auditorRepository';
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

      const { documents: documentsList, total } = await auditorRepository.listDocuments({
        organizationId,
        limit,
        offset,
        status,
        framework,
      });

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

    const { documentStats, approvalStats, gapReportsCount, frameworkStats } =
      await auditorRepository.getOverviewData(organizationId);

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

      const { allDocuments, allApprovals } = await auditorRepository.getExportData(
        organizationId,
        framework
      );

      const statusCounts = new Map<string, number>();
      for (const doc of allDocuments) {
        statusCounts.set(doc.status, (statusCounts.get(doc.status) ?? 0) + 1);
      }

      const exportData = {
        exportDate: new Date().toISOString(),
        framework: framework || 'All',
        documents: allDocuments,
        approvals: allApprovals,
        summary: {
          totalDocuments: allDocuments.length,
          totalApprovals: allApprovals.length,
          documentsByStatus: Object.fromEntries(statusCounts),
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
