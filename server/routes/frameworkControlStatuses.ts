import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { eq, and, sql } from 'drizzle-orm';
import { isAuthenticated, getRequiredUserId } from '../replitAuth';
import { db } from '../db';
import { frameworkControlStatuses } from '@shared/schema';
import {
  secureHandler,
  validateQuery,
  ValidationError,
} from '../utils/errorHandling';
import { type MultiTenantRequest, requireOrganization } from '../middleware/multiTenant';

const controlStatusPaginationSchema = z.object({
  framework: z.string().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(100),
  offset: z.coerce.number().int().min(0).default(0),
  page: z.coerce.number().int().min(1).optional(),
});

export function registerFrameworkControlStatusesRoutes(app: Router) {
  const router = Router();

  /**
   * Get all control statuses for a framework (paginated, bounded limit 1..100)
   */
  router.get(
    '/',
    isAuthenticated,
    requireOrganization,
    validateQuery(controlStatusPaginationSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const query = (req.validatedQuery ?? controlStatusPaginationSchema.parse(req.query)) as z.infer<
        typeof controlStatusPaginationSchema
      >;
      const framework = query.framework;

      if (!framework) {
        throw new ValidationError('Framework parameter is required');
      }

      const offset = query.page ? (query.page - 1) * query.limit : query.offset;

      const statuses = await db
        .select()
        .from(frameworkControlStatuses)
        .where(
          and(
            eq(frameworkControlStatuses.organizationId, organizationId),
            sql`${frameworkControlStatuses.framework} = ${framework.toLowerCase()}`
          )
        )
        .orderBy(frameworkControlStatuses.controlId)
        .limit(query.limit)
        .offset(offset);

      const statusMap: Record<string, (typeof statuses)[0]> = {};
      statuses.forEach((s) => {
        statusMap[s.controlId] = s;
      });

      res.json({
        success: true,
        data: {
          framework,
          statuses: statusMap,
          count: statuses.length,
          pagination: { limit: query.limit, offset },
        },
      });
    })
  );

  /**
   * Update or create a control status
   */
  router.put(
    '/:controlId',
    isAuthenticated,
    requireOrganization,
    secureHandler(
      async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
        const userId = getRequiredUserId(req);
        const organizationId = req.organizationId!;
        const { controlId } = req.params;
        const { framework, status, evidenceStatus, notes } = req.body;

        if (!framework || !status) {
          throw new ValidationError('Framework and status are required');
        }

        const existingList = await db
          .select()
          .from(frameworkControlStatuses)
          .where(
            and(
              eq(frameworkControlStatuses.organizationId, organizationId),
              sql`${frameworkControlStatuses.framework} = ${framework.toLowerCase()}`,
              eq(frameworkControlStatuses.controlId, controlId)
            )
          )
          .limit(1);

        const existing = existingList[0];
        let result;
        if (existing) {
          [result] = await db
            .update(frameworkControlStatuses)
            .set({
              status,
              evidenceStatus: evidenceStatus || existing.evidenceStatus,
              notes: notes !== undefined ? notes : existing.notes,
              updatedBy: userId,
              updatedAt: new Date(),
            })
            .where(eq(frameworkControlStatuses.id, existing.id))
            .returning();
        } else {
          [result] = await db
            .insert(frameworkControlStatuses)
            .values({
              organizationId,
              framework: framework.toLowerCase(),
              controlId,
              status,
              evidenceStatus: evidenceStatus || 'none',
              notes: notes || null,
              updatedBy: userId,
            })
            .returning();
        }

        res.json({
          success: true,
          data: {
            controlStatus: result,
            message: 'Control status updated successfully',
          },
        });
      },
      { audit: { action: 'update', entityType: 'controlStatus', getEntityId: (req) => req.params.controlId } }
    )
  );

  /**
   * Bulk update control statuses
   */
  router.post(
    '/bulk',
    isAuthenticated,
    requireOrganization,
    secureHandler(
      async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
        const userId = getRequiredUserId(req);
        const organizationId = req.organizationId!;
        const { framework, updates } = req.body;

        if (!framework || !Array.isArray(updates)) {
          throw new ValidationError('Framework and updates array are required');
        }

        const results: Array<typeof frameworkControlStatuses.$inferSelect> = [];
        for (const update of updates) {
          const { controlId, status, evidenceStatus, notes } = update;

          if (!controlId || !status) continue;

          const existingList = await db
            .select()
            .from(frameworkControlStatuses)
            .where(
              and(
                eq(frameworkControlStatuses.organizationId, organizationId),
                sql`${frameworkControlStatuses.framework} = ${framework.toLowerCase()}`,
                eq(frameworkControlStatuses.controlId, controlId)
              )
            )
            .limit(1);

          const existing = existingList[0];
          if (existing) {
            const [result] = await db
              .update(frameworkControlStatuses)
              .set({
                status,
                evidenceStatus: evidenceStatus || existing.evidenceStatus,
                notes: notes !== undefined ? notes : existing.notes,
                updatedBy: userId,
                updatedAt: new Date(),
              })
              .where(eq(frameworkControlStatuses.id, existing.id))
              .returning();
            results.push(result);
          } else {
            const [result] = await db
              .insert(frameworkControlStatuses)
              .values({
                organizationId,
                framework: framework.toLowerCase(),
                controlId,
                status,
                evidenceStatus: evidenceStatus || 'none',
                notes: notes || null,
                updatedBy: userId,
              })
              .returning();
            results.push(result);
          }
        }

        res.json({
          success: true,
          data: {
            updated: results.length,
            message: `${results.length} control statuses updated`,
          },
        });
      },
      { audit: { action: 'update', entityType: 'controlStatuses' } }
    )
  );

  /**
   * Get summary statistics for all frameworks (SQL-aggregated)
   */
  router.get(
    '/summary',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      getRequiredUserId(req);
      const organizationId = req.organizationId!;

      const rows = await db
        .select({
          framework: frameworkControlStatuses.framework,
          status: frameworkControlStatuses.status,
          count: sql<number>`COUNT(*)::int`,
        })
        .from(frameworkControlStatuses)
        .where(eq(frameworkControlStatuses.organizationId, organizationId))
        .groupBy(frameworkControlStatuses.framework, frameworkControlStatuses.status);

      const summaryEntries: Array<
        [
          string,
          {
            total: number;
            implemented: number;
            inProgress: number;
            notStarted: number;
            notApplicable: number;
            progress: number;
          },
        ]
      > = [];

      const frameworks = ['iso27001', 'soc2', 'fedramp', 'nist'];

      for (const fw of frameworks) {
        const fwRows = rows.filter((r) => r.framework === fw);
        const countByStatus = (s: string) =>
          Number(fwRows.find((r) => r.status === s)?.count ?? 0);
        const implemented = countByStatus('implemented');
        const inProgress = countByStatus('in_progress');
        const notStarted = countByStatus('not_started');
        const notApplicable = countByStatus('not_applicable');
        const total = implemented + inProgress + notStarted + notApplicable;
        const applicable = total - notApplicable;

        summaryEntries.push([
          fw,
          {
            total,
            implemented,
            inProgress,
            notStarted,
            notApplicable,
            progress: applicable > 0 ? Math.round((implemented / applicable) * 100) : 0,
          },
        ]);
      }
      const summary = Object.fromEntries(summaryEntries);

      res.json({
        success: true,
        data: { summary },
      });
    })
  );

  app.use('/api/framework-control-statuses', router);

  // Compatibility routes for frontend - matches /api/frameworks/:framework/control-statuses pattern
  const frameworksRouter = Router();

  frameworksRouter.get(
    '/:framework/control-statuses',
    isAuthenticated,
    requireOrganization,
    validateQuery(controlStatusPaginationSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const framework = req.params.framework;
      const query = (req.validatedQuery ?? controlStatusPaginationSchema.parse(req.query)) as z.infer<
        typeof controlStatusPaginationSchema
      >;
      const offset = query.page ? (query.page - 1) * query.limit : query.offset;

      const statuses = await db
        .select()
        .from(frameworkControlStatuses)
        .where(
          and(
            eq(frameworkControlStatuses.organizationId, organizationId),
            sql`${frameworkControlStatuses.framework} = ${framework.toLowerCase()}`
          )
        )
        .orderBy(frameworkControlStatuses.controlId)
        .limit(query.limit)
        .offset(offset);

      res.json({ success: true, data: statuses });
    })
  );

  frameworksRouter.put(
    '/:framework/control-statuses/:controlId',
    isAuthenticated,
    requireOrganization,
    secureHandler(
      async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
        const userId = getRequiredUserId(req);
        const organizationId = req.organizationId!;
        const { framework, controlId } = req.params;
        const { status, evidenceStatus, notes } = req.body;

        const existingList = await db
          .select()
          .from(frameworkControlStatuses)
          .where(
            and(
              eq(frameworkControlStatuses.organizationId, organizationId),
              sql`${frameworkControlStatuses.framework} = ${framework.toLowerCase()}`,
              eq(frameworkControlStatuses.controlId, controlId)
            )
          )
          .limit(1);

        const existing = existingList[0];
        let result;
        if (existing) {
          [result] = await db
            .update(frameworkControlStatuses)
            .set({
              status: status || existing.status,
              evidenceStatus: evidenceStatus || existing.evidenceStatus,
              notes: notes !== undefined ? notes : existing.notes,
              updatedBy: userId,
              updatedAt: new Date(),
            })
            .where(eq(frameworkControlStatuses.id, existing.id))
            .returning();
        } else {
          [result] = await db
            .insert(frameworkControlStatuses)
            .values({
              organizationId,
              framework: framework.toLowerCase() as any,
              controlId,
              status: status || 'not_started',
              evidenceStatus: evidenceStatus || 'none',
              notes: notes || null,
              updatedBy: userId,
            })
            .returning();
        }

        res.json({
          success: true,
          data: { controlStatus: result },
        });
      },
      { audit: { action: 'update', entityType: 'controlStatus', getEntityId: (req) => req.params.controlId } }
    )
  );

  app.use('/api/frameworks', frameworksRouter);
}
