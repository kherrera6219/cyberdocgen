import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { isAuthenticated } from '../replitAuth';
import { storage } from '../storage';
import { dashboardRepository } from '../repositories/dashboardRepository';
import { secureHandler, validateQuery } from '../utils/errorHandling';
import { requireOrganization, type MultiTenantRequest } from '../middleware/multiTenant';

const activityQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(10),
});

export function registerDashboardRoutes(app: Router) {
  const router = Router();

  /**
   * @openapi
   * /api/dashboard/stats:
   *   get:
   *     tags: [Dashboard]
   *     summary: Get SQL-aggregated dashboard statistics without loading full document content
   *     security:
   *       - cookieAuth: []
   *     responses:
   *       200:
   *         description: Dashboard statistics
   *       401:
   *         description: Unauthorized
   */
  router.get(
    '/stats',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;

      // PS-H2: Use SQL-aggregated stats & content-free summaries instead of loading all full documents rows
      const [docStats, recentDocuments, frameworkStatusRows, controlStatusRows] = await Promise.all([
        storage.getDocumentStats(organizationId),
        storage.getDocumentsSummary(organizationId, { limit: 10, page: 1 }),
        dashboardRepository.getDocumentFrameworkStatusCounts(organizationId),
        dashboardRepository.getControlStatusCounts(organizationId),
      ]);

      const completedCount = docStats.byStatus['complete'] ?? 0;
      const draftCount = docStats.byStatus['draft'] ?? 0;
      const reviewCount = docStats.byStatus['review'] ?? 0;

      const frameworkCompletedMap = new Map<string, number>();
      const frameworkTotalMap = new Map<string, number>();
      for (const row of frameworkStatusRows) {
        const fw = row.framework || '';
        const count = Number(row.count ?? 0);
        frameworkTotalMap.set(fw, (frameworkTotalMap.get(fw) ?? 0) + count);
        if (row.status === 'complete') {
          frameworkCompletedMap.set(fw, (frameworkCompletedMap.get(fw) ?? 0) + count);
        }
      }

      const frameworkTargets = new Map<string, number>([
        ['ISO27001', 14],
        ['SOC2', 12],
        ['FEDRAMP', 15],
        ['NIST', 10],
      ]);

      const frameworkStatsEntries: Array<
        [string, { total: number; completed: number; progress: number }]
      > = [];

      const byFrameworkMap = new Map(Object.entries(docStats.byFramework));
      for (const [framework, target] of frameworkTargets.entries()) {
        const fwTotal = frameworkTotalMap.get(framework) ?? byFrameworkMap.get(framework) ?? 0;
        const fwCompleted = frameworkCompletedMap.get(framework) ?? 0;
        frameworkStatsEntries.push([
          framework,
          {
            total: fwTotal,
            completed: fwCompleted,
            progress: Math.round((fwCompleted / target) * 100),
          },
        ]);
      }

      const frameworkStats = Object.fromEntries(frameworkStatsEntries) as Record<
        string,
        { total: number; completed: number; progress: number }
      >;

      const controlCounts = new Map<string, number>();
      let totalControls = 0;
      for (const row of controlStatusRows) {
        const count = Number(row.count ?? 0);
        totalControls += count;
        if (row.status) {
          controlCounts.set(row.status, count);
        }
      }

      const controlStats = {
        total: totalControls,
        implemented: controlCounts.get('implemented') ?? 0,
        inProgress: controlCounts.get('in_progress') ?? 0,
        notStarted: controlCounts.get('not_started') ?? 0,
      };

      const totalDocProgress = Object.values(frameworkStats).reduce(
        (acc, f) => acc + f.progress,
        0
      );
      const overallScore =
        Object.keys(frameworkStats).length > 0
          ? Math.round(totalDocProgress / Object.keys(frameworkStats).length)
          : 0;

      res.json({
        success: true,
        data: {
          documents: {
            total: docStats.total,
            completed: completedCount,
            draft: draftCount,
            review: reviewCount,
            completionRate:
              docStats.total > 0 ? Math.round((completedCount / docStats.total) * 100) : 0,
          },
          recentDocuments,
          frameworks: {
            active: Object.keys(docStats.byFramework).length,
            stats: frameworkStats,
          },
          controls: controlStats,
          compliance: {
            overallScore,
            trend: 'up',
          },
        },
      });
    })
  );

  /**
   * @openapi
   * /api/dashboard/activity:
   *   get:
   *     tags: [Dashboard]
   *     summary: Get recent activity feed
   *     security:
   *       - cookieAuth: []
   *     parameters:
   *       - in: query
   *         name: limit
   *         schema:
   *           type: integer
   *           default: 10
   *     responses:
   *       200:
   *         description: Recent activity feed
   *       401:
   *         description: Unauthorized
   */
  router.get(
    '/activity',
    isAuthenticated,
    requireOrganization,
    validateQuery(activityQuerySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const query = (req.validatedQuery ?? activityQuerySchema.parse(req.query)) as z.infer<
        typeof activityQuerySchema
      >;

      const recentActivity = await dashboardRepository.getRecentActivity(
        organizationId,
        query.limit
      );

      const activities = recentActivity.map((log) => ({
        id: log.id,
        action: log.action,
        resourceType: log.resourceType,
        resourceId: log.resourceId,
        userId: log.userId,
        timestamp: log.timestamp,
        details: log.newValues,
      }));

      res.json({
        success: true,
        data: {
          activities,
          count: activities.length,
        },
      });
    })
  );

  /**
   * @openapi
   * /api/dashboard/compliance-trend:
   *   get:
   *     tags: [Dashboard]
   *     summary: Get compliance score trend over time
   *     security:
   *       - cookieAuth: []
   *     responses:
   *       200:
   *         description: Compliance trend data
   *       401:
   *         description: Unauthorized
   */
  router.get(
    '/compliance-trend',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;

      const reports = await dashboardRepository.getComplianceTrendReports(organizationId, 30);

      const trendData = reports.map((report) => ({
        date: report.createdAt,
        score: report.overallScore || 0,
        framework: report.framework,
      }));

      res.json({
        success: true,
        data: {
          trend: trendData,
        },
      });
    })
  );

  app.use('/api/dashboard', router);
}
