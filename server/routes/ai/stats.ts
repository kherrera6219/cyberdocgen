// AI Statistics Routes
// Usage statistics and monitoring
import { Router, Response, NextFunction } from 'express';
import { db } from '../../db';
import {
  aiGuardrailsLogs,
  aiUsageDisclosures,
  documents,
  companyProfiles,
  frameworkControlStatuses,
  gapAnalysisReports,
} from '@shared/schema';
import { count, sql, eq, and, gte, isNull, desc } from 'drizzle-orm';
import {
  isAuthenticated,
  secureHandler,
  requireOrganization,
  type MultiTenantRequest,
} from './shared';

export function registerStatsRoutes(router: Router) {
  /**
   * GET /api/ai/stats
   * Get AI usage statistics
   */
  router.get(
    '/stats',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const { timeRange = '30d' } = req.query;

      // Calculate time filter
      const now = new Date();
      const startDate = new Date();
      if (timeRange === '7d') {
        startDate.setDate(now.getDate() - 7);
      } else if (timeRange === '30d') {
        startDate.setDate(now.getDate() - 30);
      } else if (timeRange === '90d') {
        startDate.setDate(now.getDate() - 90);
      } else if (timeRange === '1y') {
        startDate.setFullYear(now.getFullYear() - 1);
      }

      // Get guardrail statistics
      const guardrailsStats = await db
        .select({
          action: aiGuardrailsLogs.action,
          severity: aiGuardrailsLogs.severity,
          count: count(),
        })
        .from(aiGuardrailsLogs)
        .where(
          and(
            eq(aiGuardrailsLogs.organizationId, organizationId),
            gte(aiGuardrailsLogs.createdAt, startDate)
          )
        )
        .groupBy(aiGuardrailsLogs.action, aiGuardrailsLogs.severity);

      // Get efficiency stats (documents generated vs manual)
      const efficiencyStats = await db
        .select({
          aiGenerated: documents.aiGenerated,
          count: count(),
        })
        .from(documents)
        .innerJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
        .where(
          and(
            eq(companyProfiles.organizationId, organizationId),
            isNull(documents.deletedAt),
            gte(documents.createdAt, startDate)
          )
        )
        .groupBy(documents.aiGenerated);

      // Get cost estimates
      const costStats = await db
        .select({
          estimatedCost: sql<number>`sum(${aiUsageDisclosures.costEstimate})`,
        })
        .from(aiUsageDisclosures)
        .where(
          and(
            eq(aiUsageDisclosures.organizationId, organizationId),
            gte(aiUsageDisclosures.createdAt, startDate)
          )
        );

      const tokenStats = await db
        .select({
          totalTokens: sql<number>`coalesce(sum(${aiUsageDisclosures.tokensUsed}), 0)`,
        })
        .from(aiUsageDisclosures)
        .where(
          and(
            eq(aiUsageDisclosures.organizationId, organizationId),
            gte(aiUsageDisclosures.createdAt, startDate)
          )
        );

      res.json({
        success: true,
        data: {
          guardrails: guardrailsStats,
          efficiency: efficiencyStats,
          estimatedCost: costStats[0]?.estimatedCost || 0,
          totalTokens: tokenStats[0]?.totalTokens || 0,
          budgets: {
            userDailyTokens: Number(process.env.AI_TOKEN_BUDGET_USER_DAILY || '200000'),
            orgDailyTokens: Number(process.env.AI_TOKEN_BUDGET_ORG_DAILY || '2000000'),
            userMonthlyCostUsd: Number(process.env.AI_COST_BUDGET_USER_MONTHLY_USD || '100'),
            orgMonthlyCostUsd: Number(process.env.AI_COST_BUDGET_ORG_MONTHLY_USD || '1000'),
          },
          timeRange,
        },
      });
    })
  );

  /**
   * GET /api/ai/hub-insights
   * Aggregated org-scoped AI Hub stats, actionable insights, and prioritized risks (FE-C13)
   */
  router.get(
    '/hub-insights',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;

      const [docRows, controlRows, recentGapReports] = await Promise.all([
        db
          .select({
            aiGenerated: documents.aiGenerated,
            count: count(),
          })
          .from(documents)
          .innerJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
          .where(and(eq(companyProfiles.organizationId, organizationId), isNull(documents.deletedAt)))
          .groupBy(documents.aiGenerated),
        db
          .select({
            framework: frameworkControlStatuses.framework,
            status: frameworkControlStatuses.status,
            count: count(),
          })
          .from(frameworkControlStatuses)
          .where(eq(frameworkControlStatuses.organizationId, organizationId))
          .groupBy(frameworkControlStatuses.framework, frameworkControlStatuses.status),
        db
          .select()
          .from(gapAnalysisReports)
          .where(eq(gapAnalysisReports.organizationId, organizationId))
          .orderBy(desc(gapAnalysisReports.createdAt))
          .limit(5),
      ]);

      const totalDocuments = docRows.reduce((sum, r) => sum + Number(r.count), 0);
      const documentsGenerated = docRows
        .filter((r) => Boolean(r.aiGenerated))
        .reduce((sum, r) => sum + Number(r.count), 0);

      let controlsImplemented = 0;
      let controlsInProgress = 0;
      let controlsNotStarted = 0;
      let controlsNotApplicable = 0;

      for (const row of controlRows) {
        const c = Number(row.count);
        if (row.status === 'implemented') controlsImplemented += c;
        else if (row.status === 'in_progress') controlsInProgress += c;
        else if (row.status === 'not_started') controlsNotStarted += c;
        else if (row.status === 'not_applicable') controlsNotApplicable += c;
      }

      const controlsTotal =
        controlsImplemented + controlsInProgress + controlsNotStarted + controlsNotApplicable;
      const applicableControls = controlsTotal - controlsNotApplicable;
      const complianceScore =
        applicableControls > 0 ? Math.round((controlsImplemented / applicableControls) * 100) : 0;

      const insights: Array<{
        id: string;
        type: 'recommendation' | 'warning' | 'info';
        title: string;
        description: string;
        framework?: string;
        actionUrl?: string;
      }> = [];

      if (totalDocuments === 0) {
        insights.push({
          id: 'insight-no-docs',
          type: 'recommendation',
          title: 'Generate your foundational compliance policies',
          description:
            'Start with AI-assisted document generation to build baseline ISO 27001 or SOC 2 policies tailored to your organization.',
          actionUrl: '/ai-doc-generator',
        });
      }

      if (controlsNotStarted > 0) {
        insights.push({
          id: 'insight-controls-not-started',
          type: 'warning',
          title: `${controlsNotStarted} compliance controls not yet started`,
          description:
            'Review unstarted controls and link supporting evidence to raise your audit readiness score.',
          actionUrl: '/dashboard',
        });
      }

      if (recentGapReports.length === 0) {
        insights.push({
          id: 'insight-gap-analysis',
          type: 'info',
          title: 'Run an automated compliance gap analysis',
          description:
            'Identify missing controls and prioritized remediation tasks across your active frameworks.',
          actionUrl: '/gap-analysis',
        });
      }

      const risks: Array<{
        id: string;
        title: string;
        severity: 'critical' | 'high' | 'medium' | 'low';
        framework: string;
        control: string;
        recommendation: string;
      }> = [];

      let gapsIdentified = 0;
      for (const report of recentGapReports) {
        const findings = Array.isArray((report as unknown as { findings?: unknown[] }).findings)
          ? (report as unknown as { findings: Array<Record<string, unknown>> }).findings
          : [];
        gapsIdentified += findings.length;
        for (const finding of findings.slice(0, 3)) {
          const rawSeverity = String(finding.severity || 'medium').toLowerCase();
          const severity =
            rawSeverity === 'critical' || rawSeverity === 'high' || rawSeverity === 'low'
              ? rawSeverity
              : 'medium';
          risks.push({
            id: String(finding.id || `${report.id}-${risks.length + 1}`),
            title: String(finding.title || finding.description || 'Compliance Gap Identified'),
            severity,
            framework: String(report.framework || 'General'),
            control: String(finding.controlId || finding.control || 'General'),
            recommendation: String(
              finding.recommendation ||
                finding.remediation ||
                'Implement control procedures and attach audit evidence.'
            ),
          });
        }
      }

      const payload = {
        stats: {
          documentsGenerated,
          totalDocuments,
          gapsIdentified,
          risksAssessed: risks.length,
          complianceScore,
          controlsTotal,
          controlsImplemented,
          controlsInProgress,
          controlsNotStarted,
        },
        insights,
        risks,
      };

      res.json({
        success: true,
        ...payload,
        data: payload,
      });
    })
  );
}
