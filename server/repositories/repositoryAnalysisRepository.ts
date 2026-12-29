import { and, desc, eq } from 'drizzle-orm';
import { db } from '../db';
import { repositoryAnalysisRuns, repositorySnapshots, repositoryTasks } from '@shared/schema';

export const repositoryAnalysisRepository = {
  async listSnapshots(organizationId: string, limit: number, offset: number) {
    return db
      .select()
      .from(repositorySnapshots)
      .where(eq(repositorySnapshots.organizationId, organizationId))
      .orderBy(desc(repositorySnapshots.createdAt))
      .limit(limit)
      .offset(offset);
  },

  async getSnapshotInOrg(snapshotId: string, organizationId: string) {
    const [snapshot] = await db
      .select()
      .from(repositorySnapshots)
      .where(
        and(
          eq(repositorySnapshots.id, snapshotId),
          eq(repositorySnapshots.organizationId, organizationId)
        )
      );
    return snapshot;
  },

  async getLatestAnalysisRun(snapshotId: string) {
    const [run] = await db
      .select()
      .from(repositoryAnalysisRuns)
      .where(eq(repositoryAnalysisRuns.snapshotId, snapshotId))
      .orderBy(desc(repositoryAnalysisRuns.createdAt))
      .limit(1);
    return run;
  },

  async listTasks(snapshotId: string, limit: number, offset: number) {
    return db
      .select()
      .from(repositoryTasks)
      .where(eq(repositoryTasks.snapshotId, snapshotId))
      .orderBy(desc(repositoryTasks.createdAt))
      .limit(limit)
      .offset(offset);
  },

  async updateTask(taskId: string, snapshotId: string, updates: Record<string, unknown>) {
    const [updated] = await db
      .update(repositoryTasks)
      .set(updates)
      .where(and(eq(repositoryTasks.id, taskId), eq(repositoryTasks.snapshotId, snapshotId)))
      .returning();
    return updated;
  },

  async deleteSnapshotInOrg(snapshotId: string, organizationId: string) {
    await db
      .delete(repositorySnapshots)
      .where(
        and(
          eq(repositorySnapshots.id, snapshotId),
          eq(repositorySnapshots.organizationId, organizationId)
        )
      );
  },
};
