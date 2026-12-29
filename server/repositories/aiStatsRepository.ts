import { and, count, desc, eq, gte, isNull, sql } from 'drizzle-orm';
import { db } from '../db';
import {
  aiGuardrailsLogs,
  aiUsageDisclosures,
  documents,
  companyProfiles,
  frameworkControlStatuses,
  gapAnalysisReports,
} from '@shared/schema';

export const aiStatsRepository = {
  async getGuardrailStats(organizationId: string, startDate: Date) {
    return db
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
  },

  async getDocumentEfficiencyStats(organizationId: string, startDate: Date) {
    return db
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
  },

  async getCostStats(organizationId: string, startDate: Date) {
    return db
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
  },

  async getTokenStats(organizationId: string, startDate: Date) {
    return db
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
  },

  async getHubInsightsData(organizationId: string) {
    return Promise.all([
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
  },
};
