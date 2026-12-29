import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { db } from '../db';
import {
  documents,
  companyProfiles,
  auditLogs,
  frameworkControlStatuses,
  gapAnalysisReports,
} from '@shared/schema';

export const dashboardRepository = {
  async getDocumentFrameworkStatusCounts(organizationId: string) {
    const orgDocFilter = and(
      isNull(documents.deletedAt),
      or(
        eq(documents.organizationId, organizationId),
        eq(companyProfiles.organizationId, organizationId)
      )
    );

    return db
      .select({
        framework: documents.framework,
        status: documents.status,
        count: sql<number>`COUNT(*)::int`,
      })
      .from(documents)
      .leftJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
      .where(orgDocFilter)
      .groupBy(documents.framework, documents.status);
  },

  async getControlStatusCounts(organizationId: string) {
    return db
      .select({
        status: frameworkControlStatuses.status,
        count: sql<number>`COUNT(*)::int`,
      })
      .from(frameworkControlStatuses)
      .where(eq(frameworkControlStatuses.organizationId, organizationId))
      .groupBy(frameworkControlStatuses.status);
  },

  async getRecentActivity(organizationId: string, limit: number) {
    return db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.organizationId, organizationId))
      .orderBy(desc(auditLogs.timestamp))
      .limit(limit);
  },

  async getComplianceTrendReports(organizationId: string, limit: number = 30) {
    return db
      .select()
      .from(gapAnalysisReports)
      .where(eq(gapAnalysisReports.organizationId, organizationId))
      .orderBy(desc(gapAnalysisReports.createdAt))
      .limit(limit);
  },
};
