import { db } from "../db";
import { eq, and, desc } from "drizzle-orm";
import {
  policyAcknowledgments,
  type PolicyAcknowledgment,
  type InsertPolicyAcknowledgment,
} from "@shared/schema";
import { normalizePagination, type PaginationParams } from "./utils";

export function createPolicyAcknowledgmentsRepository(dbClient: typeof db) {
  return {
    async createPolicyAcknowledgment(ack: InsertPolicyAcknowledgment): Promise<PolicyAcknowledgment> {
      const [newAck] = await dbClient
        .insert(policyAcknowledgments)
        .values(ack)
        .returning();
      return newAck;
    },

    async getPolicyAcknowledgmentsByUser(
      userId: string,
      pagination?: PaginationParams
    ): Promise<PolicyAcknowledgment[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select()
        .from(policyAcknowledgments)
        .where(eq(policyAcknowledgments.userId, userId))
        .orderBy(desc(policyAcknowledgments.signedAt))
        .limit(limit)
        .offset(offset);
    },

    async getPolicyAcknowledgment(
      userId: string,
      documentId: string
    ): Promise<PolicyAcknowledgment | undefined> {
      const [ack] = await dbClient
        .select()
        .from(policyAcknowledgments)
        .where(
          and(
            eq(policyAcknowledgments.userId, userId),
            eq(policyAcknowledgments.documentId, documentId)
          )
        )
        .limit(1);
      return ack || undefined;
    },

    async getPolicyAcknowledgmentsByDocument(
      documentId: string,
      pagination?: PaginationParams
    ): Promise<PolicyAcknowledgment[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select()
        .from(policyAcknowledgments)
        .where(eq(policyAcknowledgments.documentId, documentId))
        .orderBy(desc(policyAcknowledgments.signedAt))
        .limit(limit)
        .offset(offset);
    },
  };
}
