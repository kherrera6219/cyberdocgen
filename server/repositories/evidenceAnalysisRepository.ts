import { db } from "../db";
import {
  evidenceAnalyses,
  type EvidenceAnalysis,
  type InsertEvidenceAnalysis,
} from "@shared/schema";
import { eq, and, desc } from "drizzle-orm";
import { normalizePagination, type PaginationParams } from "./utils";

export interface IEvidenceAnalysisRepository {
  getEvidenceAnalysis(id: string, organizationId?: string): Promise<EvidenceAnalysis | undefined>;
  getEvidenceAnalysisByFile(
    evidenceId: string,
    organizationId?: string
  ): Promise<EvidenceAnalysis | undefined>;
  getEvidenceAnalyses(
    organizationId: string,
    pagination?: PaginationParams
  ): Promise<EvidenceAnalysis[]>;
  createEvidenceAnalysis(analysis: InsertEvidenceAnalysis): Promise<EvidenceAnalysis>;
  updateEvidenceAnalysis(
    id: string,
    analysis: Partial<InsertEvidenceAnalysis>,
    organizationId?: string
  ): Promise<EvidenceAnalysis | undefined>;
  deleteEvidenceAnalysis(id: string, organizationId?: string): Promise<boolean>;
}

export function createEvidenceAnalysisRepository(dbClient: typeof db): IEvidenceAnalysisRepository {
  return {
    async getEvidenceAnalysis(
      id: string,
      organizationId?: string
    ): Promise<EvidenceAnalysis | undefined> {
      const whereClause = organizationId
        ? and(eq(evidenceAnalyses.id, id), eq(evidenceAnalyses.organizationId, organizationId))
        : eq(evidenceAnalyses.id, id);

      const [result] = await dbClient
        .select()
        .from(evidenceAnalyses)
        .where(whereClause)
        .limit(1);
      return result;
    },

    async getEvidenceAnalysisByFile(
      evidenceId: string,
      organizationId?: string
    ): Promise<EvidenceAnalysis | undefined> {
      const whereClause = organizationId
        ? and(
            eq(evidenceAnalyses.evidenceId, evidenceId),
            eq(evidenceAnalyses.organizationId, organizationId)
          )
        : eq(evidenceAnalyses.evidenceId, evidenceId);

      const [result] = await dbClient
        .select()
        .from(evidenceAnalyses)
        .where(whereClause)
        .limit(1);
      return result;
    },

    async getEvidenceAnalyses(
      organizationId: string,
      pagination?: PaginationParams
    ): Promise<EvidenceAnalysis[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select()
        .from(evidenceAnalyses)
        .where(eq(evidenceAnalyses.organizationId, organizationId))
        .orderBy(desc(evidenceAnalyses.createdAt))
        .limit(limit)
        .offset(offset);
    },

    async createEvidenceAnalysis(analysis: InsertEvidenceAnalysis): Promise<EvidenceAnalysis> {
      const [result] = await dbClient.insert(evidenceAnalyses).values(analysis).returning();
      return result;
    },

    async updateEvidenceAnalysis(
      id: string,
      analysis: Partial<InsertEvidenceAnalysis>,
      organizationId?: string
    ): Promise<EvidenceAnalysis | undefined> {
      const whereClause = organizationId
        ? and(eq(evidenceAnalyses.id, id), eq(evidenceAnalyses.organizationId, organizationId))
        : eq(evidenceAnalyses.id, id);

      const [result] = await dbClient
        .update(evidenceAnalyses)
        .set({ ...analysis, updatedAt: new Date() })
        .where(whereClause)
        .returning();
      return result;
    },

    async deleteEvidenceAnalysis(id: string, organizationId?: string): Promise<boolean> {
      const whereClause = organizationId
        ? and(eq(evidenceAnalyses.id, id), eq(evidenceAnalyses.organizationId, organizationId))
        : eq(evidenceAnalyses.id, id);

      const deleted = await dbClient
        .delete(evidenceAnalyses)
        .where(whereClause)
        .returning({ id: evidenceAnalyses.id });
      return Array.isArray(deleted) ? deleted.length > 0 : ((deleted as any)?.rowCount ?? 0) > 0;
    },
  };
}
