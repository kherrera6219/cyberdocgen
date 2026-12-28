import { db } from "../db";
import {
  questionnaireSolvers,
  type QuestionnaireSolver,
  type InsertQuestionnaireSolver,
} from "@shared/schema";
import { eq, and, desc } from "drizzle-orm";
import { normalizePagination, type PaginationParams } from "./utils";

export interface IQuestionnaireSolverRepository {
  getQuestionnaireSolver(
    id: string,
    organizationId?: string
  ): Promise<QuestionnaireSolver | undefined>;
  getQuestionnaireSolvers(
    organizationId: string,
    pagination?: PaginationParams
  ): Promise<QuestionnaireSolver[]>;
  createQuestionnaireSolver(job: InsertQuestionnaireSolver): Promise<QuestionnaireSolver>;
  updateQuestionnaireSolver(
    id: string,
    job: Partial<InsertQuestionnaireSolver>,
    organizationId?: string
  ): Promise<QuestionnaireSolver | undefined>;
  deleteQuestionnaireSolver(id: string, organizationId?: string): Promise<boolean>;
}

export function createQuestionnaireSolverRepository(
  dbClient: typeof db
): IQuestionnaireSolverRepository {
  return {
    async getQuestionnaireSolver(
      id: string,
      organizationId?: string
    ): Promise<QuestionnaireSolver | undefined> {
      const whereClause = organizationId
        ? and(
            eq(questionnaireSolvers.id, id),
            eq(questionnaireSolvers.organizationId, organizationId)
          )
        : eq(questionnaireSolvers.id, id);

      const [result] = await dbClient
        .select()
        .from(questionnaireSolvers)
        .where(whereClause)
        .limit(1);
      return result;
    },

    async getQuestionnaireSolvers(
      organizationId: string,
      pagination?: PaginationParams
    ): Promise<QuestionnaireSolver[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select()
        .from(questionnaireSolvers)
        .where(eq(questionnaireSolvers.organizationId, organizationId))
        .orderBy(desc(questionnaireSolvers.createdAt))
        .limit(limit)
        .offset(offset);
    },

    async createQuestionnaireSolver(
      job: InsertQuestionnaireSolver
    ): Promise<QuestionnaireSolver> {
      const [result] = await dbClient.insert(questionnaireSolvers).values(job).returning();
      return result;
    },

    async updateQuestionnaireSolver(
      id: string,
      job: Partial<InsertQuestionnaireSolver>,
      organizationId?: string
    ): Promise<QuestionnaireSolver | undefined> {
      const whereClause = organizationId
        ? and(
            eq(questionnaireSolvers.id, id),
            eq(questionnaireSolvers.organizationId, organizationId)
          )
        : eq(questionnaireSolvers.id, id);

      const [result] = await dbClient
        .update(questionnaireSolvers)
        .set({ ...job, updatedAt: new Date() })
        .where(whereClause)
        .returning();
      return result;
    },

    async deleteQuestionnaireSolver(id: string, organizationId?: string): Promise<boolean> {
      const whereClause = organizationId
        ? and(
            eq(questionnaireSolvers.id, id),
            eq(questionnaireSolvers.organizationId, organizationId)
          )
        : eq(questionnaireSolvers.id, id);

      const deleted = await dbClient
        .delete(questionnaireSolvers)
        .where(whereClause)
        .returning({ id: questionnaireSolvers.id });
      return Array.isArray(deleted) ? deleted.length > 0 : ((deleted as any)?.rowCount ?? 0) > 0;
    },
  };
}
