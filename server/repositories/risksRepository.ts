import { db } from "../db";
import { eq, and, desc } from "drizzle-orm";
import {
  risks,
  agentStateStore,
  type Risk,
  type InsertRisk,
  type AgentState,
} from "@shared/schema";
import { normalizePagination, runInTransaction, type PaginationParams } from "./utils";

export function createRisksRepository(dbClient: typeof db) {
  return {
    async createRisk(risk: InsertRisk): Promise<Risk> {
      const inherentScore = risk.inherentLikelihood * risk.inherentImpact;
      const residualScore = risk.residualLikelihood * risk.residualImpact;

      const [newRisk] = await dbClient
        .insert(risks)
        .values({
          ...risk,
          inherentScore,
          residualScore,
        })
        .returning();
      return newRisk;
    },

    async getRisk(id: string, organizationId?: string): Promise<Risk | undefined> {
      const whereClause = organizationId
        ? and(eq(risks.id, id), eq(risks.organizationId, organizationId))
        : eq(risks.id, id);

      const [risk] = await dbClient.select().from(risks).where(whereClause).limit(1);
      return risk || undefined;
    },

    async getRisks(orgId: string, pagination?: PaginationParams): Promise<Risk[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select()
        .from(risks)
        .where(eq(risks.organizationId, orgId))
        .orderBy(desc(risks.createdAt))
        .limit(limit)
        .offset(offset);
    },

    async updateRisk(
      id: string,
      riskUpdates: Partial<InsertRisk>,
      organizationId?: string
    ): Promise<Risk | undefined> {
      const whereClause = organizationId
        ? and(eq(risks.id, id), eq(risks.organizationId, organizationId))
        : eq(risks.id, id);

      return await runInTransaction(dbClient, async (tx) => {
        const [existing] = await tx.select().from(risks).where(whereClause).limit(1);
        if (!existing) return undefined;

        const likelihood = riskUpdates.inherentLikelihood ?? existing.inherentLikelihood;
        const impact = riskUpdates.inherentImpact ?? existing.inherentImpact;
        const inherentScore = likelihood * impact;

        const resLikelihood = riskUpdates.residualLikelihood ?? existing.residualLikelihood;
        const resImpact = riskUpdates.residualImpact ?? existing.residualImpact;
        const residualScore = resLikelihood * resImpact;

        const [updated] = await tx
          .update(risks)
          .set({
            ...riskUpdates,
            inherentScore,
            residualScore,
            updatedAt: new Date(),
          })
          .where(whereClause)
          .returning();

        return updated || undefined;
      });
    },

    async deleteRisk(id: string, organizationId?: string): Promise<boolean> {
      const whereClause = organizationId
        ? and(eq(risks.id, id), eq(risks.organizationId, organizationId))
        : eq(risks.id, id);

      const result = await dbClient.delete(risks).where(whereClause).returning({ id: risks.id });
      return Array.isArray(result) ? result.length > 0 : ((result as any)?.rowCount ?? 0) > 0;
    },

    // Agent State Store operations
    async getAgentState(agentId: string): Promise<AgentState | undefined> {
      const [state] = await dbClient
        .select()
        .from(agentStateStore)
        .where(eq(agentStateStore.agentId, agentId))
        .limit(1);
      return state || undefined;
    },

    async saveAgentState(state: {
      agentId: string;
      agentName: string;
      trajectory: any[];
      variables: any;
      status: string;
      organizationId: string;
    }): Promise<AgentState> {
      const now = new Date();
      const [saved] = await dbClient
        .insert(agentStateStore)
        .values({
          agentId: state.agentId,
          agentName: state.agentName,
          trajectory: state.trajectory,
          variables: state.variables,
          status: state.status,
          organizationId: state.organizationId,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: agentStateStore.agentId,
          set: {
            trajectory: state.trajectory,
            variables: state.variables,
            status: state.status,
            updatedAt: now,
          },
        })
        .returning();
      return saved;
    },

    async deleteAgentState(agentId: string): Promise<boolean> {
      const result = await dbClient
        .delete(agentStateStore)
        .where(eq(agentStateStore.agentId, agentId))
        .returning({ id: agentStateStore.id });
      return Array.isArray(result) ? result.length > 0 : ((result as any)?.rowCount ?? 0) > 0;
    },
  };
}
