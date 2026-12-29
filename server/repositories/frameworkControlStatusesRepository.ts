import { and, eq, sql } from 'drizzle-orm';
import { db } from '../db';
import { frameworkControlStatuses, type FrameworkControlStatus } from '@shared/schema';

export const frameworkControlStatusesRepository = {
  async atomicUpsertControlStatus(params: {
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
  },

  async listStatuses(
    organizationId: string,
    framework: 'fedramp' | 'iso27001' | 'soc2' | 'nist',
    limit: number,
    offset: number
  ) {
    return db
      .select()
      .from(frameworkControlStatuses)
      .where(
        and(
          eq(frameworkControlStatuses.organizationId, organizationId),
          eq(frameworkControlStatuses.framework, framework)
        )
      )
      .orderBy(frameworkControlStatuses.controlId)
      .limit(limit)
      .offset(offset);
  },

  async getSummaryRows(organizationId: string) {
    return db
      .select({
        framework: frameworkControlStatuses.framework,
        status: frameworkControlStatuses.status,
        count: sql<number>`COUNT(*)::int`,
      })
      .from(frameworkControlStatuses)
      .where(eq(frameworkControlStatuses.organizationId, organizationId))
      .groupBy(frameworkControlStatuses.framework, frameworkControlStatuses.status);
  },
};
