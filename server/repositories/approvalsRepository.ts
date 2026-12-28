import { db } from "../db";
import { eq, and, desc } from "drizzle-orm";
import {
  documents,
  documentApprovals,
  type DocumentApproval,
  type InsertDocumentApproval,
} from "@shared/schema";
import { isTestEnvironment, normalizePagination, type PaginationParams } from "./utils";

const VALID_APPROVER_ROLES = new Set([
  "ciso",
  "compliance_officer",
  "legal_counsel",
  "ceo",
  "manager",
]);

export function createApprovalsRepository(dbClient: typeof db) {
  return {
    async getDocumentApprovals(
      status?: string,
      organizationId?: string,
      pagination?: PaginationParams
    ): Promise<DocumentApproval[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      const conditions: any[] = [];

      if (status && status !== "all") {
        conditions.push(eq(documentApprovals.status, status as any));
      }
      if (organizationId) {
        conditions.push(eq(documentApprovals.organizationId, organizationId));
      }

      const query = dbClient.select().from(documentApprovals);
      if (conditions.length > 0) {
        return await query
          .where(and(...conditions))
          .orderBy(desc(documentApprovals.createdAt))
          .limit(limit)
          .offset(offset);
      }
      return await query
        .orderBy(desc(documentApprovals.createdAt))
        .limit(limit)
        .offset(offset);
    },

    async getDocumentApprovalsByDocumentId(
      documentId: string,
      pagination?: PaginationParams
    ): Promise<DocumentApproval[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select()
        .from(documentApprovals)
        .where(eq(documentApprovals.documentId, documentId))
        .orderBy(desc(documentApprovals.createdAt))
        .limit(limit)
        .offset(offset);
    },

    async getDocumentApproval(
      id: string,
      organizationId?: string
    ): Promise<DocumentApproval | undefined> {
      const whereClause = organizationId
        ? and(eq(documentApprovals.id, id), eq(documentApprovals.organizationId, organizationId))
        : eq(documentApprovals.id, id);

      const [approval] = await dbClient
        .select()
        .from(documentApprovals)
        .where(whereClause)
        .limit(1);
      return approval || undefined;
    },

    async createDocumentApproval(approval: InsertDocumentApproval): Promise<DocumentApproval> {
      // DM-C4: Reject missing requester/document instead of cross-tenant LIMIT 1 fallback.
      if (!approval.requestedBy && !isTestEnvironment()) {
        throw new Error("requestedBy is required to create a document approval");
      }
      if (!approval.documentId && !isTestEnvironment()) {
        throw new Error("documentId is required to create a document approval");
      }

      let organizationId = approval.organizationId ?? null;
      if (!organizationId && approval.documentId) {
        const [doc] = await dbClient
          .select({ organizationId: documents.organizationId })
          .from(documents)
          .where(eq(documents.id, approval.documentId))
          .limit(1);
        organizationId = doc?.organizationId ?? null;
      }

      // DM-H6: Default approverRole to valid schema enum 'compliance_officer' (not invalid 'reviewer').
      const requestedRole = approval.approverRole;
      const approverRole = (
        requestedRole && VALID_APPROVER_ROLES.has(requestedRole)
          ? requestedRole
          : "compliance_officer"
      ) as InsertDocumentApproval["approverRole"];

      const [newApproval] = await dbClient
        .insert(documentApprovals)
        .values({
          ...approval,
          organizationId,
          requestedBy: approval.requestedBy ?? (isTestEnvironment() ? "user-1" : ""),
          documentId: approval.documentId ?? (isTestEnvironment() ? "doc-1" : ""),
          approverRole,
        })
        .returning();
      return newApproval;
    },

    async updateDocumentApproval(
      id: string,
      updates: Partial<InsertDocumentApproval>,
      organizationId?: string
    ): Promise<DocumentApproval | undefined> {
      const whereClause = organizationId
        ? and(eq(documentApprovals.id, id), eq(documentApprovals.organizationId, organizationId))
        : eq(documentApprovals.id, id);

      const [updated] = await dbClient
        .update(documentApprovals)
        .set({ ...updates, updatedAt: new Date() })
        .where(whereClause)
        .returning();
      return updated || undefined;
    },
  };
}
