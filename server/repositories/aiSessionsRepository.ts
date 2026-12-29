import { and, desc, eq } from 'drizzle-orm';
import { db } from '../db';
import {
  aiSessions,
  aiMessages,
  type InsertAiSession,
  type InsertAiMessage,
} from '@shared/schema';

export const aiSessionsRepository = {
  async listSessions(userId: string, organizationId: string, limit: number, offset: number) {
    return db
      .select()
      .from(aiSessions)
      .where(and(eq(aiSessions.userId, userId), eq(aiSessions.organizationId, organizationId)))
      .orderBy(desc(aiSessions.lastMessageAt))
      .limit(limit)
      .offset(offset);
  },

  async getSessionByOrg(sessionId: string, organizationId: string) {
    const [session] = await db
      .select()
      .from(aiSessions)
      .where(and(eq(aiSessions.id, sessionId), eq(aiSessions.organizationId, organizationId)))
      .limit(1);
    return session;
  },

  async getUserSession(sessionId: string, userId: string, organizationId: string) {
    const [session] = await db
      .select()
      .from(aiSessions)
      .where(
        and(
          eq(aiSessions.id, sessionId),
          eq(aiSessions.userId, userId),
          eq(aiSessions.organizationId, organizationId)
        )
      )
      .limit(1);
    return session;
  },

  async createSession(data: InsertAiSession) {
    const [newSession] = await db.insert(aiSessions).values(data).returning();
    return newSession;
  },

  async updateSession(
    sessionId: string,
    userId: string,
    organizationId: string,
    updates: Record<string, unknown>
  ) {
    const [updated] = await db
      .update(aiSessions)
      .set(updates)
      .where(
        and(
          eq(aiSessions.id, sessionId),
          eq(aiSessions.userId, userId),
          eq(aiSessions.organizationId, organizationId)
        )
      )
      .returning();
    return updated;
  },

  async deleteSession(sessionId: string, userId: string, organizationId: string) {
    await db
      .delete(aiSessions)
      .where(
        and(
          eq(aiSessions.id, sessionId),
          eq(aiSessions.userId, userId),
          eq(aiSessions.organizationId, organizationId)
        )
      );
  },

  async listMessages(sessionId: string, limit: number, offset: number) {
    return db
      .select()
      .from(aiMessages)
      .where(eq(aiMessages.sessionId, sessionId))
      .orderBy(aiMessages.createdAt)
      .limit(limit)
      .offset(offset);
  },

  async createMessage(data: InsertAiMessage) {
    const [newMessage] = await db.insert(aiMessages).values(data).returning();
    return newMessage;
  },

  async touchSessionLastMessage(sessionId: string) {
    await db
      .update(aiSessions)
      .set({ lastMessageAt: new Date() })
      .where(eq(aiSessions.id, sessionId));
  },
};
