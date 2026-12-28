import { db } from "../db";
import { eq, desc, inArray } from "drizzle-orm";
import {
  gapAnalysisReports,
  gapAnalysisFindings,
  remediationRecommendations,
  type GapAnalysisReport,
  type InsertGapAnalysisReport,
  type GapAnalysisFinding,
  type InsertGapAnalysisFinding,
  type RemediationRecommendation,
  type InsertRemediationRecommendation,
} from "@shared/schema";
import { normalizePagination, type PaginationParams } from "./utils";

export function createGapAnalysisRepository(dbClient: typeof db) {
  return {
    async createGapAnalysisReport(report: InsertGapAnalysisReport): Promise<GapAnalysisReport> {
      const overallScore = report.overallScore ?? 0;
      const framework = (
        report.framework ? report.framework.toLowerCase() : "soc2"
      ) as InsertGapAnalysisReport["framework"];
      const [newReport] = await dbClient
        .insert(gapAnalysisReports)
        .values({ ...report, overallScore, framework })
        .returning();
      return newReport;
    },

    async getGapAnalysisReports(
      organizationId: string,
      pagination?: PaginationParams
    ): Promise<GapAnalysisReport[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return dbClient
        .select()
        .from(gapAnalysisReports)
        .where(eq(gapAnalysisReports.organizationId, organizationId))
        .orderBy(desc(gapAnalysisReports.createdAt))
        .limit(limit)
        .offset(offset);
    },

    async getGapAnalysisReport(id: string): Promise<GapAnalysisReport | undefined> {
      const [report] = await dbClient
        .select()
        .from(gapAnalysisReports)
        .where(eq(gapAnalysisReports.id, id))
        .limit(1);
      return report || undefined;
    },

    async updateGapAnalysisReport(
      id: string,
      updates: Partial<GapAnalysisReport>
    ): Promise<GapAnalysisReport> {
      const [updated] = await dbClient
        .update(gapAnalysisReports)
        .set({ ...updates, updatedAt: new Date() })
        .where(eq(gapAnalysisReports.id, id))
        .returning();
      if (!updated) {
        throw new Error("Report not found");
      }
      return updated;
    },

    async createGapAnalysisFinding(finding: InsertGapAnalysisFinding): Promise<GapAnalysisFinding> {
      const controlId = finding.controlId ?? "CTRL-1";
      const controlTitle = finding.controlTitle ?? (finding as any).title ?? "Default Title";
      const currentStatus = finding.currentStatus ?? "not_implemented";
      const riskLevel = finding.riskLevel ?? "medium";
      const gapDescription = finding.gapDescription ?? "Gap description";
      const businessImpact = finding.businessImpact ?? "Business impact";
      const complianceScore = finding.complianceScore ?? 0;
      const priority = finding.priority ?? 1;
      const [newFinding] = await dbClient
        .insert(gapAnalysisFindings)
        .values({
          ...finding,
          controlId,
          controlTitle,
          currentStatus,
          riskLevel,
          gapDescription,
          businessImpact,
          complianceScore,
          priority,
        })
        .returning();
      return newFinding;
    },

    async getGapAnalysisFindings(
      reportId: string,
      pagination?: PaginationParams
    ): Promise<GapAnalysisFinding[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 100, maxLimit: 500 });
      return dbClient
        .select()
        .from(gapAnalysisFindings)
        .where(eq(gapAnalysisFindings.reportId, reportId))
        .orderBy(desc(gapAnalysisFindings.createdAt))
        .limit(limit)
        .offset(offset);
    },

    async getGapAnalysisFinding(id: string): Promise<GapAnalysisFinding | undefined> {
      const [finding] = await dbClient
        .select()
        .from(gapAnalysisFindings)
        .where(eq(gapAnalysisFindings.id, id))
        .limit(1);
      return finding || undefined;
    },

    async createRemediationRecommendation(
      recommendation: InsertRemediationRecommendation
    ): Promise<RemediationRecommendation> {
      const title = recommendation.title ?? "Remediation";
      const description = recommendation.description ?? "Description";
      const implementation = recommendation.implementation ?? "Implementation details";
      const timeframe = recommendation.timeframe ?? "short_term";
      const priority = recommendation.priority ?? 3;
      const [newRecommendation] = await dbClient
        .insert(remediationRecommendations)
        .values({
          ...recommendation,
          title,
          description,
          implementation,
          timeframe,
          priority,
        })
        .returning();
      return newRecommendation;
    },

    async getRemediationRecommendations(
      findingId: string,
      pagination?: PaginationParams
    ): Promise<RemediationRecommendation[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 50, maxLimit: 200 });
      return dbClient
        .select()
        .from(remediationRecommendations)
        .where(eq(remediationRecommendations.findingId, findingId))
        .orderBy(desc(remediationRecommendations.createdAt))
        .limit(limit)
        .offset(offset);
    },

    /**
     * PS-H6: Batch load remediation recommendations for multiple findings in 1 query (eliminates N+1).
     */
    async getRemediationRecommendationsByFindingIds(
      findingIds: string[]
    ): Promise<RemediationRecommendation[]> {
      if (findingIds.length === 0) return [];
      return dbClient
        .select()
        .from(remediationRecommendations)
        .where(inArray(remediationRecommendations.findingId, findingIds))
        .orderBy(desc(remediationRecommendations.createdAt));
    },

    async getRemediationRecommendation(
      id: string
    ): Promise<RemediationRecommendation | undefined> {
      const [recommendation] = await dbClient
        .select()
        .from(remediationRecommendations)
        .where(eq(remediationRecommendations.id, id))
        .limit(1);
      return recommendation || undefined;
    },

    async updateRemediationRecommendation(
      id: string,
      updates: Partial<RemediationRecommendation>
    ): Promise<RemediationRecommendation> {
      const [updated] = await dbClient
        .update(remediationRecommendations)
        .set({ ...updates, updatedAt: new Date() })
        .where(eq(remediationRecommendations.id, id))
        .returning();

      if (!updated) {
        throw new Error("Recommendation not found");
      }

      return updated;
    },
  };
}
