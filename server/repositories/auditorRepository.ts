import { and, count, desc, eq, isNull } from 'drizzle-orm';
import { db } from '../db';
import { documents, documentApprovals, gapAnalysisReports, companyProfiles } from '@shared/schema';

export const auditorRepository = {
  async listDocuments(params: {
    organizationId: string;
    limit: number;
    offset: number;
    status?: string;
    framework?: string;
  }) {
    const conditions = [
      eq(companyProfiles.organizationId, params.organizationId),
      isNull(documents.deletedAt),
    ];
    if (params.status) {
      conditions.push(eq(documents.status, params.status));
    }
    if (params.framework) {
      conditions.push(eq(documents.framework, params.framework));
    }

    const documentsList = await db
      .select({ documents })
      .from(documents)
      .innerJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
      .where(and(...conditions))
      .orderBy(desc(documents.updatedAt))
      .limit(params.limit)
      .offset(params.offset)
      .then((results) => results.map((r) => r.documents));

    const totalRows = await db
      .select({ total: count() })
      .from(documents)
      .innerJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
      .where(and(...conditions));

    return {
      documents: documentsList,
      total: Number(totalRows[0]?.total ?? 0),
    };
  },

  async getOverviewData(organizationId: string) {
    const documentStats = await db
      .select({
        status: documents.status,
        count: count(),
      })
      .from(documents)
      .innerJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
      .where(and(eq(companyProfiles.organizationId, organizationId), isNull(documents.deletedAt)))
      .groupBy(documents.status);

    const approvalStats = await db
      .select({
        status: documentApprovals.status,
        count: count(),
      })
      .from(documentApprovals)
      .innerJoin(documents, eq(documentApprovals.documentId, documents.id))
      .innerJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
      .where(and(eq(companyProfiles.organizationId, organizationId), isNull(documents.deletedAt)))
      .groupBy(documentApprovals.status);

    const gapReportRows = await db
      .select({ gapReportsCount: count() })
      .from(gapAnalysisReports)
      .where(eq(gapAnalysisReports.organizationId, organizationId));

    const frameworkStats = await db
      .select({
        framework: documents.framework,
        count: count(),
      })
      .from(documents)
      .innerJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
      .where(and(eq(companyProfiles.organizationId, organizationId), isNull(documents.deletedAt)))
      .groupBy(documents.framework);

    return {
      documentStats,
      approvalStats,
      gapReportsCount: Number(gapReportRows[0]?.gapReportsCount ?? 0),
      frameworkStats,
    };
  },

  async getExportData(organizationId: string, framework?: string) {
    const docConditions = [
      eq(companyProfiles.organizationId, organizationId),
      isNull(documents.deletedAt),
    ];
    if (framework) {
      docConditions.push(eq(documents.framework, framework));
    }

    const allDocuments = await db
      .select({ documents })
      .from(documents)
      .innerJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
      .where(and(...docConditions))
      .orderBy(desc(documents.updatedAt))
      .then((results) => results.map((r) => r.documents));

    const allApprovals = await db
      .select({ document_approvals: documentApprovals })
      .from(documentApprovals)
      .innerJoin(documents, eq(documentApprovals.documentId, documents.id))
      .innerJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
      .where(and(eq(companyProfiles.organizationId, organizationId), isNull(documents.deletedAt)))
      .orderBy(desc(documentApprovals.createdAt))
      .then((results) => results.map((r) => r.document_approvals));

    return { allDocuments, allApprovals };
  },
};
