import { db } from "../db";
import { mockAudits, type MockAudit, type InsertMockAudit } from "@shared/schema";
import { eq, and, desc } from "drizzle-orm";
import { normalizePagination, type PaginationParams } from "./utils";

export interface IMockAuditRepository {
  getMockAudit(id: string, organizationId?: string): Promise<MockAudit | undefined>;
  getMockAudits(organizationId: string, pagination?: PaginationParams): Promise<MockAudit[]>;
  createMockAudit(audit: InsertMockAudit): Promise<MockAudit>;
  updateMockAudit(
    id: string,
    audit: Partial<InsertMockAudit>,
    organizationId?: string
  ): Promise<MockAudit | undefined>;
  deleteMockAudit(id: string, organizationId?: string): Promise<boolean>;
}

export function createMockAuditRepository(dbClient: typeof db): IMockAuditRepository {
  return {
    async getMockAudit(id: string, organizationId?: string): Promise<MockAudit | undefined> {
      const whereClause = organizationId
        ? and(eq(mockAudits.id, id), eq(mockAudits.organizationId, organizationId))
        : eq(mockAudits.id, id);

      const [result] = await dbClient.select().from(mockAudits).where(whereClause).limit(1);
      return result;
    },

    async getMockAudits(
      organizationId: string,
      pagination?: PaginationParams
    ): Promise<MockAudit[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select()
        .from(mockAudits)
        .where(eq(mockAudits.organizationId, organizationId))
        .orderBy(desc(mockAudits.createdAt))
        .limit(limit)
        .offset(offset);
    },

    async createMockAudit(audit: InsertMockAudit): Promise<MockAudit> {
      const [result] = await dbClient.insert(mockAudits).values(audit).returning();
      return result;
    },

    async updateMockAudit(
      id: string,
      audit: Partial<InsertMockAudit>,
      organizationId?: string
    ): Promise<MockAudit | undefined> {
      const whereClause = organizationId
        ? and(eq(mockAudits.id, id), eq(mockAudits.organizationId, organizationId))
        : eq(mockAudits.id, id);

      const [result] = await dbClient
        .update(mockAudits)
        .set({ ...audit, updatedAt: new Date() })
        .where(whereClause)
        .returning();
      return result;
    },

    async deleteMockAudit(id: string, organizationId?: string): Promise<boolean> {
      const whereClause = organizationId
        ? and(eq(mockAudits.id, id), eq(mockAudits.organizationId, organizationId))
        : eq(mockAudits.id, id);

      const deleted = await dbClient
        .delete(mockAudits)
        .where(whereClause)
        .returning({ id: mockAudits.id });
      return Array.isArray(deleted) ? deleted.length > 0 : ((deleted as any)?.rowCount ?? 0) > 0;
    },
  };
}
