import { db } from "../db";
import { eq, and, desc, or, isNull, sql } from "drizzle-orm";
import {
  users,
  companyProfiles,
  documents,
  documentVersions,
  type Document,
  type InsertDocument,
  type DocumentVersion,
  type InsertDocumentVersion,
} from "@shared/schema";
import { isTestEnvironment, normalizePagination, type PaginationParams } from "./utils";

export type DocumentSummary = Omit<Document, "content">;

export interface DocumentStats {
  total: number;
  byStatus: Record<string, number>;
  byFramework: Record<string, number>;
  aiGenerated: number;
}

/**
 * Clean positive-integer version normalization (DM-H9, PS-C4).
 * Accepts integer versions (1, 2, 10, ...) or backward-compatible numeric strings ("1.0" -> 1, "2" -> 2).
 * Eliminates the legacy `new Error().stack` allocation and `10 === 1` collision bug.
 */
export function normalizeVersionNumber(v: string | number | undefined | null): number {
  if (v === undefined || v === null) return 1;
  const parsed = typeof v === "string" ? Number.parseFloat(v) : v;
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.floor(parsed);
}

function mapJoinedDocumentRow(row: any): Document {
  const doc = (row.document ?? row.documents ?? row) as Document;
  return {
    ...doc,
    version: normalizeVersionNumber(doc.version),
    organizationId: doc.organizationId ?? row.organizationId ?? null,
  };
}

export function createDocumentsRepository(dbClient: typeof db) {
  return {
    async getDocument(id: string, organizationId?: string): Promise<Document | undefined> {
      const conditions = [eq(documents.id, id), isNull(documents.deletedAt)];
      if (organizationId) {
        conditions.push(
          or(
            eq(documents.organizationId, organizationId),
            eq(companyProfiles.organizationId, organizationId)
          )!
        );
      }

      const result = await dbClient
        .select({
          document: documents,
          organizationId: companyProfiles.organizationId,
        })
        .from(documents)
        .leftJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
        .where(and(...conditions))
        .limit(1);

      if (result.length === 0) return undefined;
      return mapJoinedDocumentRow(result[0]);
    },

    async getDocuments(
      organizationId?: string,
      pagination?: PaginationParams,
      options?: { omitContent?: boolean }
    ): Promise<Document[]> {
      if (options?.omitContent) {
        const summaries = await this.getDocumentsSummary(organizationId, pagination);
        return summaries.map((s) => ({ ...s, content: "" }));
      }

      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      const baseQuery = dbClient
        .select({
          document: documents,
          organizationId: companyProfiles.organizationId,
        })
        .from(documents)
        .leftJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id));

      const whereClause = organizationId
        ? and(
            isNull(documents.deletedAt),
            or(
              eq(documents.organizationId, organizationId),
              eq(companyProfiles.organizationId, organizationId)
            )
          )
        : isNull(documents.deletedAt);

      const results = await baseQuery
        .where(whereClause)
        .orderBy(desc(documents.updatedAt))
        .limit(limit)
        .offset(offset);

      return results.map(mapJoinedDocumentRow);
    },

    async getDocumentsSummary(
      organizationId?: string,
      pagination?: PaginationParams
    ): Promise<DocumentSummary[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });

      const whereClause = organizationId
        ? and(
            isNull(documents.deletedAt),
            or(
              eq(documents.organizationId, organizationId),
              eq(companyProfiles.organizationId, organizationId)
            )
          )
        : isNull(documents.deletedAt);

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
        .where(whereClause)
        .orderBy(desc(documents.updatedAt))
        .limit(limit)
        .offset(offset);

      return results.map((row: any) => ({
        ...row,
        version: normalizeVersionNumber(row.version),
      }));
    },

    /**
     * SQL-aggregated document counts for dashboards — avoids loading document content (PS-H2).
     */
    async getDocumentStats(organizationId: string): Promise<DocumentStats> {
      const orgFilter = and(
        isNull(documents.deletedAt),
        or(
          eq(documents.organizationId, organizationId),
          eq(companyProfiles.organizationId, organizationId)
        )
      );

      const [totals] = await dbClient
        .select({
          total: sql<number>`COUNT(*)::int`,
          aiGenerated: sql<number>`COUNT(*) FILTER (WHERE ${documents.aiGenerated} = true)::int`,
        })
        .from(documents)
        .leftJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
        .where(orgFilter);

      const statusRows = await dbClient
        .select({
          status: documents.status,
          count: sql<number>`COUNT(*)::int`,
        })
        .from(documents)
        .leftJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
        .where(orgFilter)
        .groupBy(documents.status);

      const frameworkRows = await dbClient
        .select({
          framework: documents.framework,
          count: sql<number>`COUNT(*)::int`,
        })
        .from(documents)
        .leftJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
        .where(orgFilter)
        .groupBy(documents.framework);

      const byStatus: Record<string, number> = {};
      for (const row of statusRows) {
        if (row.status) byStatus[row.status] = Number(row.count ?? 0);
      }

      const byFramework: Record<string, number> = {};
      for (const row of frameworkRows) {
        if (row.framework) byFramework[row.framework] = Number(row.count ?? 0);
      }

      return {
        total: Number(totals?.total ?? 0),
        aiGenerated: Number(totals?.aiGenerated ?? 0),
        byStatus,
        byFramework,
      };
    },

    async getDocumentsByCompanyProfile(
      companyProfileId: string,
      pagination?: PaginationParams
    ): Promise<Document[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      const results = await dbClient
        .select({
          document: documents,
          organizationId: companyProfiles.organizationId,
        })
        .from(documents)
        .leftJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
        .where(and(eq(documents.companyProfileId, companyProfileId), isNull(documents.deletedAt)))
        .orderBy(desc(documents.updatedAt))
        .limit(limit)
        .offset(offset);

      return results.map(mapJoinedDocumentRow);
    },

    async createDocument(insertDocument: InsertDocument): Promise<Document> {
      const version = normalizeVersionNumber(insertDocument.version);
      const companyProfileId = insertDocument.companyProfileId;
      const createdBy = insertDocument.createdBy;
      let resolvedOrgId = insertDocument.organizationId ?? null;

      // DM-C4: Never fall back to another tenant's LIMIT 1 row or auto-create bogus Default Organization.
      if (!isTestEnvironment()) {
        if (!companyProfileId) {
          throw new Error("companyProfileId is required to create a document");
        }
        if (!createdBy) {
          throw new Error("createdBy is required to create a document");
        }

        const [profile] = await dbClient
          .select({ id: companyProfiles.id, organizationId: companyProfiles.organizationId })
          .from(companyProfiles)
          .where(eq(companyProfiles.id, companyProfileId))
          .limit(1);

        if (!profile) {
          throw new Error(`Invalid companyProfileId: ${companyProfileId}`);
        }

        if (resolvedOrgId && resolvedOrgId !== profile.organizationId) {
          throw new Error("Document organizationId does not match the target company profile");
        }
        resolvedOrgId = profile.organizationId;

        const [creator] = await dbClient
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, createdBy))
          .limit(1);

        if (!creator) {
          throw new Error(`Invalid createdBy user: ${createdBy}`);
        }
      } else if (companyProfileId && !resolvedOrgId) {
        const [profile] = await dbClient
          .select({ organizationId: companyProfiles.organizationId })
          .from(companyProfiles)
          .where(eq(companyProfiles.id, companyProfileId))
          .limit(1);
        resolvedOrgId = profile?.organizationId ?? null;
      }

      const title = insertDocument.title ?? "Untitled Document";
      const framework = insertDocument.framework ?? "ISO27001";
      const category = insertDocument.category ?? "policy";
      const content = insertDocument.content ?? "Default Document Content";

      const [document] = await dbClient
        .insert(documents)
        .values([
          {
            ...insertDocument,
            organizationId: resolvedOrgId,
            companyProfileId,
            createdBy,
            version,
            title,
            framework,
            category,
            content,
          },
        ])
        .returning();

      if (!document) {
        throw new Error("Failed to create document");
      }

      return {
        ...document,
        version: normalizeVersionNumber(document.version),
        organizationId: document.organizationId ?? resolvedOrgId,
      };
    },

    async updateDocument(
      id: string,
      updateData: Partial<InsertDocument>
    ): Promise<Document | undefined> {
      const versionDb =
        updateData.version !== undefined ? normalizeVersionNumber(updateData.version) : undefined;

      const updateValues: Partial<InsertDocument> = {
        ...updateData,
        version: versionDb,
        updatedAt: new Date(),
        tags: Array.isArray(updateData.tags) ? updateData.tags : undefined,
      };

      const cleanUpdateValues = Object.fromEntries(
        Object.entries(updateValues).filter(([, value]) => value !== undefined)
      ) as Partial<InsertDocument>;

      const [document] = await dbClient
        .update(documents)
        .set(cleanUpdateValues)
        .where(eq(documents.id, id))
        .returning();

      if (!document) return undefined;

      let orgId = document.organizationId ?? null;
      if (!orgId && document.companyProfileId) {
        const [profile] = await dbClient
          .select({ organizationId: companyProfiles.organizationId })
          .from(companyProfiles)
          .where(eq(companyProfiles.id, document.companyProfileId))
          .limit(1);
        orgId = profile?.organizationId ?? null;
      }

      return {
        ...document,
        version: normalizeVersionNumber(document.version),
        organizationId: orgId,
      };
    },

    async deleteDocument(id: string): Promise<boolean> {
      const result = await dbClient.delete(documents).where(eq(documents.id, id)).returning();
      if (Array.isArray(result)) {
        return result.length > 0;
      }
      return ((result as any)?.rowCount ?? 0) > 0;
    },

    async getDocumentVersions(
      documentId: string,
      pagination?: PaginationParams
    ): Promise<DocumentVersion[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select()
        .from(documentVersions)
        .where(eq(documentVersions.documentId, documentId))
        .orderBy(desc(documentVersions.versionNumber))
        .limit(limit)
        .offset(offset);
    },

    async getDocumentVersion(
      documentId: string,
      versionNumber: number
    ): Promise<DocumentVersion | undefined> {
      const [version] = await dbClient
        .select()
        .from(documentVersions)
        .where(
          and(
            eq(documentVersions.documentId, documentId),
            eq(documentVersions.versionNumber, versionNumber)
          )
        )
        .limit(1);
      return version || undefined;
    },

    async createDocumentVersion(insertVersion: InsertDocumentVersion): Promise<DocumentVersion> {
      const title = insertVersion.title ?? "Version";
      const content = insertVersion.content ?? "Default Version Content";
      const createdBy = insertVersion.createdBy;
      if (!createdBy && !isTestEnvironment()) {
        throw new Error("createdBy is required to create a document version");
      }

      const [version] = await dbClient
        .insert(documentVersions)
        .values({
          ...insertVersion,
          title,
          content,
          createdBy: createdBy ?? "user-1",
        })
        .returning();
      if (!version) {
        throw new Error("Failed to create document version");
      }
      return version;
    },

    async deleteDocumentVersion(documentId: string, versionNumber: number): Promise<boolean> {
      const result = await dbClient
        .delete(documentVersions)
        .where(
          and(
            eq(documentVersions.documentId, documentId),
            eq(documentVersions.versionNumber, versionNumber)
          )
        )
        .returning();
      if (Array.isArray(result)) {
        return result.length > 0;
      }
      return ((result as any)?.rowCount ?? 0) > 0;
    },
  };
}
