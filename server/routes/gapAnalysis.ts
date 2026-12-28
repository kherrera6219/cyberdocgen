import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { db } from '../db';
import { storage } from '../storage';
import { isAuthenticated } from '../replitAuth';
import { logger } from '../utils/logger';
import {
  gapAnalysisFindings,
  gapAnalysisReports,
  remediationRecommendations,
  type RemediationRecommendation,
} from '@shared/schema';
import {
  secureHandler,
  validateInput,
  validateQuery,
  ValidationError,
  NotFoundError,
} from '../utils/errorHandling';
import { type MultiTenantRequest, requireOrganization } from '../middleware/multiTenant';
import { idempotencyMiddleware } from '../middleware/idempotency';
import { complianceGapAnalysisService } from '../services/complianceGapAnalysis';
import { paginationQuerySchema, type PaginationQueryInput } from '../validation/requestSchemas';

const updateRecommendationSchema = z
  .object({
    status: z.enum(['pending', 'in_progress', 'completed', 'deferred']),
  })
  .strict();

const generateGapAnalysisSchema = z.object({
  framework: z.string().trim().min(1, 'Framework is required').max(100),
  includeMaturityAssessment: z.boolean().optional().default(false),
  focusAreas: z.array(z.string().max(200)).max(50).optional().default([]),
});

export function registerGapAnalysisRoutes(router: Router) {
  /**
   * Shared async gap-analysis generation handler (API-05, API-08, API-12, PS-M5).
   * Returns 202 Accepted and persists findings + deduplicated recommendations inside a single DB transaction.
   */
  const startGapAnalysisGeneration = secureHandler(
    async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const { framework, includeMaturityAssessment, focusAreas } = req.body as z.infer<
        typeof generateGapAnalysisSchema
      >;

      const companyProfiles = await storage.getCompanyProfiles(organizationId, { limit: 1, page: 1 });
      if (companyProfiles.length === 0) {
        throw new ValidationError(
          'No company profile found. Please create a company profile first.'
        );
      }

      const report = await storage.createGapAnalysisReport({
        organizationId,
        framework: framework as any,
        overallScore: 0,
        status: 'in_progress',
        metadata: {
          includeMaturityAssessment,
          focusAreas: focusAreas || [],
        },
      });

      res.locals.auditEntityId = report.id;

      const profile = companyProfiles[0];

      // Background processing with transactional batched inserts & no Cartesian recommendation duplication (PS-M5)
      void (async () => {
        try {
          const result = await complianceGapAnalysisService.analyzeComplianceGaps(
            organizationId,
            profile,
            {
              framework: framework as any,
              includeMaturityAssessment: !!includeMaturityAssessment,
              focusAreas: focusAreas || [],
            }
          );

          await db.transaction(async (tx) => {
            let insertedFindings: Array<typeof gapAnalysisFindings.$inferSelect> = [];

            if (result.findings.length > 0) {
              insertedFindings = await tx
                .insert(gapAnalysisFindings)
                .values(
                  result.findings.map((findingData) => ({
                    reportId: report.id,
                    controlId: findingData.controlId,
                    controlTitle: findingData.controlTitle,
                    currentStatus: findingData.currentStatus,
                    riskLevel: findingData.riskLevel,
                    gapDescription: findingData.gapDescription,
                    businessImpact: findingData.businessImpact,
                    evidenceRequired:
                      findingData.evidenceRequired ||
                      'Documentation and evidence of implementation',
                    complianceScore: findingData.complianceScore,
                    priority: findingData.priority,
                    estimatedEffort: findingData.estimatedEffort,
                  }))
                )
                .returning();
            }

            // PS-M5: Map recommendations strictly by explicit findingId (attach unlinked recs ONCE to first finding, never Cartesian!)
            if (insertedFindings.length > 0 && result.recommendations.length > 0) {
              const sourceIdToInsertedId = new Map<string, string>();
              result.findings.forEach((sourceFinding, idx) => {
                const inserted = insertedFindings.at(idx);
                if (inserted && sourceFinding.id) {
                  sourceIdToInsertedId.set(sourceFinding.id, inserted.id);
                }
              });

              const fallbackFindingId = insertedFindings[0].id;
              const recRows = result.recommendations.map((rec) => {
                const mappedFindingId =
                  (rec.findingId && sourceIdToInsertedId.get(rec.findingId)) || fallbackFindingId;
                return {
                  findingId: mappedFindingId,
                  title: rec.title,
                  description: rec.description,
                  implementation: rec.implementation,
                  resources: rec.resources,
                  timeframe: rec.timeframe,
                  cost: rec.cost,
                  priority: rec.priority,
                  status: 'pending' as const,
                  assignedTo: null,
                  dueDate: null,
                  completedDate: null,
                };
              });

              if (recRows.length > 0) {
                await tx.insert(remediationRecommendations).values(recRows);
              }
            }

            await tx
              .update(gapAnalysisReports)
              .set({
                status: 'completed',
                overallScore: result.report.overallScore ?? 0,
                metadata: result.report.metadata,
                updatedAt: new Date(),
              })
              .where(eq(gapAnalysisReports.id, report.id));
          });

          if (includeMaturityAssessment && result.maturityAssessment) {
            await storage.createComplianceMaturityAssessment({
              organizationId,
              framework: result.maturityAssessment.framework,
              maturityLevel: result.maturityAssessment.maturityLevel,
              assessmentData: result.maturityAssessment.assessmentData,
              recommendations: result.maturityAssessment.recommendations,
              nextReviewDate: result.maturityAssessment.nextReviewDate,
            });
          }

          logger.info('Gap analysis completed dynamically', {
            reportId: report.id,
            organizationId,
            overallScore: result.report.overallScore,
          });
        } catch (error) {
          logger.error('Error in gap analysis background processing', {
            reportId: report.id,
            organizationId,
            error: error instanceof Error ? error.message : String(error),
          });

          try {
            await storage.updateGapAnalysisReport(report.id, { status: 'failed' });
          } catch (updateError) {
            logger.error('Failed to mark gap analysis report as failed', {
              reportId: report.id,
              error: updateError instanceof Error ? updateError.message : String(updateError),
            });
          }
        }
      })();

      // API-12: Return 202 Accepted for async job creation
      res.status(202).json({
        success: true,
        data: {
          message: 'Gap analysis started',
          reportId: report.id,
        },
      });
    },
    { audit: { action: 'create', entityType: 'gapAnalysis' } }
  );

  /**
   * Update recommendation status
   */
  router.patch(
    '/recommendations/:id',
    isAuthenticated,
    requireOrganization,
    validateInput(updateRecommendationSchema),
    secureHandler(
      async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
        const { id } = req.params;
        const { status } = req.body as z.infer<typeof updateRecommendationSchema>;
        const organizationId = req.organizationId!;

        const recommendation = await storage.getRemediationRecommendation(id);
        if (!recommendation) {
          throw new NotFoundError('Recommendation not found');
        }

        const finding = await storage.getGapAnalysisFinding(recommendation.findingId);
        if (!finding) {
          throw new NotFoundError('Recommendation finding not found');
        }
        const report = await storage.getGapAnalysisReport(finding.reportId);
        if (!report || report.organizationId !== organizationId) {
          throw new NotFoundError('Recommendation not found');
        }

        const updates: Partial<RemediationRecommendation> = { status };
        if (status === 'completed') {
          updates.completedDate = new Date();
        }

        const updated = await storage.updateRemediationRecommendation(id, updates);

        res.json({ success: true, data: updated });
      },
      { audit: { action: 'update', entityType: 'recommendation', getEntityId: (req) => req.params.id } }
    )
  );

  /**
   * Get gap analysis reports (API-06 paginated)
   */
  router.get(
    '/',
    isAuthenticated,
    requireOrganization,
    validateQuery(paginationQuerySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const query = (req.validatedQuery ?? paginationQuerySchema.parse(req.query)) as PaginationQueryInput;
      const page = query.page ?? Math.floor(query.offset / query.limit) + 1;
      const offset = (page - 1) * query.limit;

      const reports = await storage.getGapAnalysisReports(organizationId, {
        limit: query.limit,
        page,
      });

      res.json({
        success: true,
        data: reports,
        pagination: { limit: query.limit, offset },
      });
    })
  );

  /**
   * Get gap analysis reports (alias, paginated)
   */
  router.get(
    '/reports',
    isAuthenticated,
    requireOrganization,
    validateQuery(paginationQuerySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const query = (req.validatedQuery ?? paginationQuerySchema.parse(req.query)) as PaginationQueryInput;
      const page = query.page ?? Math.floor(query.offset / query.limit) + 1;
      const offset = (page - 1) * query.limit;

      const reports = await storage.getGapAnalysisReports(organizationId, {
        limit: query.limit,
        page,
      });

      res.json({
        success: true,
        data: reports,
        pagination: { limit: query.limit, offset },
      });
    })
  );

  /**
   * Get gap analysis report details (PS-H6: single batch query for recommendations, no N+1!)
   */
  router.get(
    '/reports/:id',
    isAuthenticated,
    requireOrganization,
    secureHandler(
      async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
        const { id } = req.params;
        const organizationId = req.organizationId!;
        const report = await storage.getGapAnalysisReport(id);

        if (!report || report.organizationId !== organizationId) {
          throw new NotFoundError('Report not found');
        }

        const findings = await storage.getGapAnalysisFindings(id, { limit: 100, page: 1 });
        const findingIds = findings.map((f) => f.id);
        // PS-H6: Single IN-clause batch query instead of N per-finding queries
        const recommendations =
          findingIds.length > 0
            ? await storage.getRemediationRecommendationsByFindingIds(findingIds)
            : [];

        const maturityAssessment = await storage.getComplianceMaturityAssessment(
          organizationId,
          report.framework
        );

        const executiveSummary = {
          overallScore: report.overallScore,
          criticalGaps: findings.filter((f) => f.riskLevel === 'critical').length,
          highPriorityActions: recommendations.filter((r) => r.priority >= 4).length,
          estimatedRemediationTime: '3-6 months',
          topRisks: findings
            .filter((f) => f.riskLevel === 'critical' || f.riskLevel === 'high')
            .slice(0, 5)
            .map((f) => f.controlTitle),
        };

        res.json({
          success: true,
          data: {
            report,
            findings,
            recommendations,
            maturityAssessment,
            executiveSummary,
          },
        });
      },
      {
        audit: {
          action: 'view',
          entityType: 'gapAnalysisReport',
          getEntityId: (req) => req.params.id,
        },
      }
    )
  );

  /**
   * Get gap analysis by framework (paginated)
   */
  router.get(
    '/:framework',
    isAuthenticated,
    requireOrganization,
    validateQuery(paginationQuerySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { framework } = req.params;
      const organizationId = req.organizationId!;
      const query = (req.validatedQuery ?? paginationQuerySchema.parse(req.query)) as PaginationQueryInput;
      const page = query.page ?? Math.floor(query.offset / query.limit) + 1;
      const offset = (page - 1) * query.limit;

      const reports = await storage.getGapAnalysisReports(organizationId, {
        limit: query.limit,
        page,
      });

      const frameworkReports = reports.filter((r) => r.framework === framework);
      res.json({
        success: true,
        data: frameworkReports,
        pagination: { limit: query.limit, offset },
      });
    })
  );

  /**
   * Create / start a new gap analysis (API-08: replaced 501 stub by forwarding cleanly to async generator)
   */
  router.post(
    '/',
    isAuthenticated,
    requireOrganization,
    idempotencyMiddleware(),
    validateInput(generateGapAnalysisSchema),
    startGapAnalysisGeneration
  );

  /**
   * Generate gap analysis (API-05 idempotency, API-12 202 Accepted)
   */
  router.post(
    '/generate',
    isAuthenticated,
    requireOrganization,
    idempotencyMiddleware(),
    validateInput(generateGapAnalysisSchema),
    startGapAnalysisGeneration
  );
}
