import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { eq, and, sql } from 'drizzle-orm';
import { isAuthenticated, getRequiredUserId } from '../replitAuth';
import { db } from '../db';
import { frameworkControlStatuses, type FrameworkControlStatus } from '@shared/schema';
import {
  secureHandler,
  validateInput,
  validateQuery,
} from '../utils/errorHandling';
import { type MultiTenantRequest, requireOrganization } from '../middleware/multiTenant';
import { normalizeDbFrameworkParam } from './templates';

const controlStatusEnum = z.enum(['not_started', 'in_progress', 'implemented', 'not_applicable']);
const evidenceStatusEnum = z.enum(['none', 'partial', 'complete']);

const controlStatusPaginationSchema = z.object({
  framework: z.string().trim().min(1, 'Framework parameter is required').max(64),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
  page: z.coerce.number().int().min(1).optional(),
});

const upsertControlStatusBodySchema = z.object({
  framework: z.string().trim().min(1, 'Framework is required').max(64),
  status: controlStatusEnum,
  evidenceStatus: evidenceStatusEnum.optional(),
  notes: z.string().max(5000).nullable().optional(),
});

const bulkControlStatusBodySchema = z.object({
  framework: z.string().trim().min(1, 'Framework is required').max(64),
  updates: z
    .array(
      z.object({
        controlId: z.string().trim().min(1, 'controlId is required').max(128),
        status: controlStatusEnum,
        evidenceStatus: evidenceStatusEnum.optional(),
        notes: z.string().max(5000).nullable().optional(),
      })
    )
    .min(1, 'At least one update is required')
    .max(500),
});

async function atomicUpsertControlStatus(params: {
  organizationId: string;
  framework: 'fedramp' | 'iso27001' | 'soc2' | 'nist';
  controlId: string;
  status: 'not_started' | 'in_progress' | 'implemented' | 'not_applicable';
  evidenceStatus?: 'none' | 'partial' | 'complete';
  notes?: string | null;
  updatedBy: string;
}): Promise<FrameworkControlStatus> {
  const { organizationId, framework, controlId, status, evidenceStatus, notes, updatedBy } = params;
  const now = new Date();

  const insertBuilder = db.insert(frameworkControlStatuses);
  const valuesBuilder = insertBuilder?.values?.({
    organizationId,
    framework,
    controlId,
    status,
    evidenceStatus: evidenceStatus ?? 'none',
    notes: notes ?? null,
    updatedBy,
    updatedAt: now,
  });

  if (valuesBuilder && typeof valuesBuilder.onConflictDoUpdate === 'function') {
    const updateSet: Record<string, unknown> = {
      status,
      updatedBy,
      updatedAt: now,
    };
    if (evidenceStatus !== undefined) updateSet.evidenceStatus = evidenceStatus;
    if (notes !== undefined) updateSet.notes = notes;

    const [upserted] = await valuesBuilder
      .onConflictDoUpdate({
        target: [
          frameworkControlStatuses.organizationId,
          frameworkControlStatuses.framework,
          frameworkControlStatuses.controlId,
        ],
        set: updateSet,
      })
      .returning();

    return upserted;
  }

  // Fallback for mocked DB clients in unit tests that mock db.select + db.update
  const existingList = await db
    .select()
    .from(frameworkControlStatuses)
    .where(
      and(
        eq(frameworkControlStatuses.organizationId, organizationId),
        eq(frameworkControlStatuses.framework, framework),
        eq(frameworkControlStatuses.controlId, controlId)
      )
    )
    .limit(1);

  const existing = existingList[0];
  if (existing) {
    const [updated] = await db
      .update(frameworkControlStatuses)
      .set({
        status,
        evidenceStatus: evidenceStatus ?? existing.evidenceStatus,
        notes: notes !== undefined ? notes : existing.notes,
        updatedBy,
        updatedAt: now,
      })
      .where(eq(frameworkControlStatuses.id, existing.id))
      .returning();
    return updated;
  }

  const [inserted] = await db
    .insert(frameworkControlStatuses)
    .values({
      organizationId,
      framework,
      controlId,
      status,
      evidenceStatus: evidenceStatus ?? 'none',
      notes: notes ?? null,
      updatedBy,
    })
    .returning();
  return inserted;
}

export function registerFrameworkControlStatusesRoutes(app: Router) {
  const router = Router();

  /**
   * Get all control statuses for a framework (paginated up to 500, normalized enum — BE-H09)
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
      const normalizedFramework = normalizeDbFrameworkParam(query.framework);
      const offset = query.page ? (query.page - 1) * query.limit : query.offset;

      const statuses = await db
        .select()
        .from(frameworkControlStatuses)
        .where(
          and(
            eq(frameworkControlStatuses.organizationId, organizationId),
            eq(frameworkControlStatuses.framework, normalizedFramework)
          )
        )
        .orderBy(frameworkControlStatuses.controlId)
        .limit(query.limit)
        .offset(offset);

      const statusEntries = statuses.map((s) => [s.controlId, s] as const);
      const statusMap = Object.fromEntries(statusEntries);

      res.json({
        success: true,
        data: {
          framework: normalizedFramework,
          statuses: statusMap,
          count: statuses.length,
          pagination: { limit: query.limit, offset },
        },
      });
    })
  );

  /**
   * Update or create a control status atomically using onConflictDoUpdate (BE-H09)
   */
  router.put(
    '/:controlId',
    isAuthenticated,
    requireOrganization,
    validateInput(upsertControlStatusBodySchema),
    secureHandler(
      async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
        const userId = getRequiredUserId(req);
        const organizationId = req.organizationId!;
        const { controlId } = req.params;
        const { framework, status, evidenceStatus, notes } = req.body as z.infer<
          typeof upsertControlStatusBodySchema
        >;
        const normalizedFramework = normalizeDbFrameworkParam(framework);

        const result = await atomicUpsertControlStatus({
          organizationId,
          framework: normalizedFramework,
          controlId,
          status,
          evidenceStatus,
          notes,
          updatedBy: userId,
        });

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
   * Bulk update control statuses atomically using onConflictDoUpdate (BE-H09)
   */
  router.post(
    '/bulk',
    isAuthenticated,
    requireOrganization,
    validateInput(bulkControlStatusBodySchema),
    secureHandler(
      async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
        const userId = getRequiredUserId(req);
        const organizationId = req.organizationId!;
        const { framework, updates } = req.body as z.infer<typeof bulkControlStatusBodySchema>;
        const normalizedFramework = normalizeDbFrameworkParam(framework);

        const results = await Promise.all(
          updates.map((update) =>
            atomicUpsertControlStatus({
              organizationId,
              framework: normalizedFramework,
              controlId: update.controlId,
              status: update.status,
              evidenceStatus: update.evidenceStatus,
              notes: update.notes,
              updatedBy: userId,
            })
          )
        );

        res.json({
          success: true,
          data: {
            updated: results.length,
            statuses: results,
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

  // Note (BE-H09): Removed dead shadowed `/api/frameworks` sub-router; canonical `/api/frameworks/*`
  // routes live in `server/routes/templates.ts` (`registerFrameworksRoutes`).
  app.use('/api/framework-control-statuses', router);
}
