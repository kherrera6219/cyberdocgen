import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../db';
import {
  cloudFiles,
  evidenceControlMappings,
  evidenceSnapshots,
} from '@shared/schema';

type InsertEvidenceControlMapping = typeof evidenceControlMappings.$inferInsert;

export const evidenceRepository = {
  async findSnapshotInOrg(snapshotId: string, organizationId: string) {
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
    return snapshot;
  },

  async listEvidenceFiles(params: {
    organizationId: string;
    snapshotId?: string;
    limit: number;
    offset: number;
  }) {
    const filters = [eq(cloudFiles.organizationId, params.organizationId)];
    if (params.snapshotId && params.snapshotId.trim().length > 0) {
      filters.push(eq(cloudFiles.snapshotId, params.snapshotId.trim()));
    }

    const whereClause = and(...filters);
    const [evidenceFiles, countRows] = await Promise.all([
      db
        .select()
        .from(cloudFiles)
        .where(whereClause)
        .orderBy(desc(cloudFiles.createdAt))
        .limit(params.limit)
        .offset(params.offset),
      db
        .select({ total: sql<number>`count(*)::int` })
        .from(cloudFiles)
        .where(whereClause),
    ]);

    return {
      evidenceFiles,
      total: Number(countRows[0]?.total ?? evidenceFiles.length),
    };
  },

  async findEvidenceFileInOrg(fileId: string, organizationId: string) {
    return db.query.cloudFiles.findFirst({
      where: and(eq(cloudFiles.id, fileId), eq(cloudFiles.organizationId, organizationId)),
    });
  },

  async findExistingMapping(params: {
    organizationId: string;
    evidenceId: string;
    framework: string;
    controlId: string;
  }) {
    return db.query.evidenceControlMappings.findFirst({
      where: and(
        eq(evidenceControlMappings.organizationId, params.organizationId),
        eq(evidenceControlMappings.evidenceId, params.evidenceId),
        sql`LOWER(${evidenceControlMappings.framework}) = LOWER(${params.framework})`,
        eq(evidenceControlMappings.controlId, params.controlId)
      ),
    });
  },

  async createMapping(values: InsertEvidenceControlMapping) {
    const [mapping] = await db.insert(evidenceControlMappings).values(values).returning();
    return mapping;
  },

  async listMappings(params: {
    organizationId: string;
    framework?: string;
    controlId?: string;
    evidenceId?: string;
    limit: number;
    offset: number;
  }) {
    const filters = [eq(evidenceControlMappings.organizationId, params.organizationId)];
    if (params.framework) {
      filters.push(sql`LOWER(${evidenceControlMappings.framework}) = LOWER(${params.framework})`);
    }
    if (params.controlId) filters.push(eq(evidenceControlMappings.controlId, params.controlId));
    if (params.evidenceId) filters.push(eq(evidenceControlMappings.evidenceId, params.evidenceId));

    return db.query.evidenceControlMappings.findMany({
      where: and(...filters),
      with: { evidence: true },
      orderBy: (m, { desc: descOrder }) => [descOrder(m.createdAt)],
      limit: params.limit,
      offset: params.offset,
    });
  },

  async deleteMapping(id: string, organizationId: string) {
    const [deleted] = await db
      .delete(evidenceControlMappings)
      .where(
        and(
          eq(evidenceControlMappings.id, id),
          eq(evidenceControlMappings.organizationId, organizationId)
        )
      )
      .returning();
    return deleted;
  },
};
