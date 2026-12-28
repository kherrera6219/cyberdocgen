import { db } from "../db";
import { eq, and, desc, or, isNull, sql } from "drizzle-orm";
import {
  documents,
  companyProfiles,
  frameworkControlStatuses,
  type Document,
  type FrameworkControlStatus,
  type InsertFrameworkControlStatus,
} from "@shared/schema";
import { normalizePagination, runInTransaction, type PaginationParams } from "./utils";
import { normalizeVersionNumber } from "./documentsRepository";

type FrameworkEnum = "fedramp" | "iso27001" | "soc2" | "nist";

export function createFrameworksRepository(dbClient: typeof db) {
  return {
    /**
     * PS-C3: Filter `organizationId` directly in SQL (eliminating 1 + 2N queries and cross-tenant LIMIT starvation).
     * Supports optional `pagination` and `omitContent` for lightweight list views.
     */
    async getDocumentsByFramework(
      framework: string,
      organizationId?: string,
      pagination?: PaginationParams,
      options?: { omitContent?: boolean }
    ): Promise<Document[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });

      const conditions = [
        eq(documents.framework, framework),
        isNull(documents.deletedAt),
      ];

      if (organizationId) {
        conditions.push(
          or(
            eq(documents.organizationId, organizationId),
            eq(companyProfiles.organizationId, organizationId)
          )!
        );
      }

      if (options?.omitContent) {
        const results = await dbClient
          .select({
            id: documents.id,
            organizationId: sql<string | null>`COALESCE(${documents.organizationId}, ${companyProfiles.organizationId})`,
            companyProfileId: documents.companyProfileId,
            createdBy: documents.createdBy,
            title: documents.title,
            description: documents.description,
            framework: documents.framework,
            subFramework: documents.subFramework,
            category: documents.category,
            documentType: documents.documentType,
            templateData: documents.templateData,
            status: documents.status,
            version: documents.version,
            tags: documents.tags,
            fileName: documents.fileName,
            fileType: documents.fileType,
            fileSize: documents.fileSize,
            downloadUrl: documents.downloadUrl,
            reviewedBy: documents.reviewedBy,
            reviewedAt: documents.reviewedAt,
            approvedBy: documents.approvedBy,
            approvedAt: documents.approvedAt,
            aiGenerated: documents.aiGenerated,
            aiModel: documents.aiModel,
            generationPrompt: documents.generationPrompt,
            deletedAt: documents.deletedAt,
            createdAt: documents.createdAt,
            updatedAt: documents.updatedAt,
          })
          .from(documents)
          .leftJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
          .where(and(...conditions))
          .orderBy(desc(documents.updatedAt))
          .limit(limit)
          .offset(offset);

        return results.map((row: any) => ({
          ...row,
          content: "",
          version: normalizeVersionNumber(row.version),
        }));
      }

      const results = await dbClient
        .select({
          document: documents,
          organizationId: companyProfiles.organizationId,
        })
        .from(documents)
        .leftJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
        .where(and(...conditions))
        .orderBy(desc(documents.updatedAt))
        .limit(limit)
        .offset(offset);

      return results.map((row: any) => {
        const doc = (row.document ?? row.documents ?? row) as Document;
        return {
          ...doc,
          version: normalizeVersionNumber(doc.version),
          organizationId: doc.organizationId ?? row.organizationId ?? null,
        };
      });
    },

    async getFrameworkControlStatuses(
      organizationId: string,
      framework: string,
      pagination?: PaginationParams
    ): Promise<FrameworkControlStatus[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 100, maxLimit: 500 });
      return await dbClient
        .select()
        .from(frameworkControlStatuses)
        .where(
          and(
            eq(frameworkControlStatuses.organizationId, organizationId),
            eq(frameworkControlStatuses.framework, framework as FrameworkEnum)
          )
        )
        .limit(limit)
        .offset(offset);
    },

    /**
     * DM-C2: Atomic upsert using `db.transaction()` + `onConflictDoUpdate`
     * on `(organization_id, framework, control_id)` unique constraint.
     */
    async updateFrameworkControlStatus(
      organizationId: string,
      framework: string,
      controlId: string,
      updates: Partial<InsertFrameworkControlStatus>
    ): Promise<FrameworkControlStatus> {
      const now = new Date();
      const conflictUpdateSet: Partial<InsertFrameworkControlStatus> = {
        updatedAt: now,
      };
      if (updates.status !== undefined) conflictUpdateSet.status = updates.status;
      if (updates.evidenceStatus !== undefined) conflictUpdateSet.evidenceStatus = updates.evidenceStatus;
      if (updates.notes !== undefined) conflictUpdateSet.notes = updates.notes;
      if (updates.updatedBy !== undefined) conflictUpdateSet.updatedBy = updates.updatedBy;

      return await runInTransaction(dbClient, async (tx) => {
        const [upserted] = await tx
          .insert(frameworkControlStatuses)
          .values({
            organizationId,
            framework: framework as FrameworkEnum,
            controlId,
            status: updates.status ?? "not_started",
            evidenceStatus: updates.evidenceStatus ?? "none",
            notes: updates.notes,
            updatedBy: updates.updatedBy,
            updatedAt: now,
          })
          .onConflictDoUpdate({
            target: [
              frameworkControlStatuses.organizationId,
              frameworkControlStatuses.framework,
              frameworkControlStatuses.controlId,
            ],
            set: conflictUpdateSet,
          })
          .returning();

        return upserted;
      });
    },
  };
}
