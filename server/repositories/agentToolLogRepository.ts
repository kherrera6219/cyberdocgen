import { db } from "../db";
import { agentToolLogs, type AgentToolLog, type InsertAgentToolLog } from "@shared/schema";
import { eq, desc } from "drizzle-orm";
import { normalizePagination, type PaginationParams } from "./utils";

export interface IAgentToolLogRepository {
  getAgentToolLogs(organizationId: string, pagination?: PaginationParams): Promise<AgentToolLog[]>;
  getAgentToolLogsByAgent(agentId: string, pagination?: PaginationParams): Promise<AgentToolLog[]>;
  createAgentToolLog(log: InsertAgentToolLog): Promise<AgentToolLog>;
}

export function createAgentToolLogRepository(dbClient: typeof db): IAgentToolLogRepository {
  return {
    async getAgentToolLogs(
      organizationId: string,
      pagination?: PaginationParams
    ): Promise<AgentToolLog[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select()
        .from(agentToolLogs)
        .where(eq(agentToolLogs.organizationId, organizationId))
        .orderBy(desc(agentToolLogs.createdAt))
        .limit(limit)
        .offset(offset);
    },

    async getAgentToolLogsByAgent(
      agentId: string,
      pagination?: PaginationParams
    ): Promise<AgentToolLog[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select()
        .from(agentToolLogs)
        .where(eq(agentToolLogs.agentId, agentId))
        .orderBy(desc(agentToolLogs.createdAt))
        .limit(limit)
        .offset(offset);
    },

    async createAgentToolLog(log: InsertAgentToolLog): Promise<AgentToolLog> {
      const [result] = await dbClient.insert(agentToolLogs).values(log).returning();
      return result;
    },
  };
}
