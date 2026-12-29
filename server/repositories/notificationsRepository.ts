import { db } from "../db";
import { eq, and, desc, count } from "drizzle-orm";
import {
  notifications,
  type Notification,
  type InsertNotification,
} from "@shared/schema";
import { normalizePagination, type PaginationParams } from "./utils";

export function createNotificationsRepository(dbClient: typeof db) {
  return {
    async getNotifications(
      userId: string,
      limitOrPagination: number | PaginationParams = 25
    ): Promise<Notification[]> {
      const paginationInput: PaginationParams =
        typeof limitOrPagination === "number"
          ? { limit: limitOrPagination }
          : limitOrPagination;
      const { limit: boundedLimit, offset } = normalizePagination(paginationInput, {
        limit: 25,
        maxLimit: 100,
      });
      return dbClient
        .select()
        .from(notifications)
        .where(eq(notifications.userId, userId))
        .orderBy(desc(notifications.createdAt))
        .limit(boundedLimit)
        .offset(offset);
    },

    async getUnreadNotificationCount(userId: string): Promise<number> {
      const [result] = await dbClient
        .select({ count: count() })
        .from(notifications)
        .where(and(eq(notifications.userId, userId), eq(notifications.isRead, false)));
      return Number(result?.count ?? 0);
    },

    async createNotification(notification: InsertNotification): Promise<Notification> {
      const [newNotification] = await dbClient
        .insert(notifications)
        .values(notification)
        .returning();
      return newNotification;
    },

    async markNotificationAsRead(id: string, userId: string): Promise<Notification | undefined> {
      const [notification] = await dbClient
        .update(notifications)
        .set({ isRead: true })
        .where(and(eq(notifications.id, id), eq(notifications.userId, userId)))
        .returning();
      return notification || undefined;
    },

    async markAllNotificationsAsRead(userId: string): Promise<number> {
      const result = await dbClient
        .update(notifications)
        .set({ isRead: true })
        .where(and(eq(notifications.userId, userId), eq(notifications.isRead, false)))
        .returning();
      if (Array.isArray(result)) {
        return result.length;
      }
      return (result as any)?.rowCount ?? 0;
    },

    async deleteNotification(id: string, userId: string): Promise<boolean> {
      const result = await dbClient
        .delete(notifications)
        .where(and(eq(notifications.id, id), eq(notifications.userId, userId)))
        .returning();
      if (Array.isArray(result)) {
        return result.length > 0;
      }
      return ((result as any)?.rowCount ?? 0) > 0;
    },
  };
}
