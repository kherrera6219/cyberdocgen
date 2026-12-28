import { db } from "../db";
import { eq, and, desc, lt, gte } from "drizzle-orm";
import {
  userSessions,
  type UserSession,
  type InsertUserSession,
} from "@shared/schema";
import { normalizePagination, type PaginationParams } from "./utils";

export function createSessionsRepository(dbClient: typeof db) {
  return {
    async createUserSession(session: InsertUserSession): Promise<UserSession> {
      const [sess] = await dbClient.insert(userSessions).values(session).returning();
      return sess;
    },

    async getUserSessions(
      userId: string,
      pagination?: PaginationParams
    ): Promise<UserSession[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select()
        .from(userSessions)
        .where(eq(userSessions.userId, userId))
        .orderBy(desc(userSessions.createdAt))
        .limit(limit)
        .offset(offset);
    },

    async getActiveUserSessions(
      userId: string,
      pagination?: PaginationParams
    ): Promise<UserSession[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      const now = new Date();
      return await dbClient
        .select()
        .from(userSessions)
        .where(
          and(
            eq(userSessions.userId, userId),
            eq(userSessions.isActive, true),
            gte(userSessions.expiresAt, now)
          )
        )
        .orderBy(desc(userSessions.lastActivityAt))
        .limit(limit)
        .offset(offset);
    },

    async terminateSession(sessionId: string): Promise<boolean> {
      const [updated] = await dbClient
        .update(userSessions)
        .set({ isActive: false })
        .where(eq(userSessions.id, sessionId))
        .returning();
      return !!updated;
    },

    async terminateAllUserSessions(userId: string): Promise<number> {
      const updated = await dbClient
        .update(userSessions)
        .set({ isActive: false })
        .where(and(eq(userSessions.userId, userId), eq(userSessions.isActive, true)))
        .returning();
      return Array.isArray(updated) ? updated.length : ((updated as any)?.rowCount ?? 0);
    },

    async updateSessionActivity(sessionId: string): Promise<UserSession | undefined> {
      const [sess] = await dbClient
        .update(userSessions)
        .set({ lastActivityAt: new Date() })
        .where(eq(userSessions.id, sessionId))
        .returning();
      return sess || undefined;
    },

    async cleanupExpiredSessions(): Promise<number> {
      const now = new Date();
      const deleted = await dbClient
        .delete(userSessions)
        .where(lt(userSessions.expiresAt, now))
        .returning();
      return Array.isArray(deleted) ? deleted.length : ((deleted as any)?.rowCount ?? 0);
    },
  };
}
