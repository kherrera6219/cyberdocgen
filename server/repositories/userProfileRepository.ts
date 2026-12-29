import { eq } from 'drizzle-orm';
import { db } from '../db';
import { users } from '@shared/schema';

export const userProfileRepository = {
  async getPublicProfile(userId: string) {
    const [user] = await db
      .select({
        id: users.id,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        profileImageUrl: users.profileImageUrl,
        role: users.role,
        phoneNumber: users.phoneNumber,
        emailVerified: users.emailVerified,
        phoneVerified: users.phoneVerified,
        twoFactorEnabled: users.twoFactorEnabled,
        profilePreferences: users.profilePreferences,
        notificationSettings: users.notificationSettings,
        createdAt: users.createdAt,
        lastLoginAt: users.lastLoginAt,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return user;
  },

  async updateProfile(userId: string, updates: Record<string, unknown>) {
    const [updated] = await db
      .update(users)
      .set(updates)
      .where(eq(users.id, userId))
      .returning();
    return updated;
  },

  async getPreferences(userId: string) {
    const [user] = await db
      .select({ id: users.id, profilePreferences: users.profilePreferences })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return user;
  },

  async updatePreferences(userId: string, profilePreferences: Record<string, unknown>) {
    const [updated] = await db
      .update(users)
      .set({ profilePreferences, updatedAt: new Date() })
      .where(eq(users.id, userId))
      .returning({ profilePreferences: users.profilePreferences });
    return updated;
  },

  async getNotificationSettings(userId: string) {
    const [user] = await db
      .select({ id: users.id, notificationSettings: users.notificationSettings })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    return user;
  },

  async updateNotificationSettings(userId: string, notificationSettings: Record<string, unknown>) {
    const [updated] = await db
      .update(users)
      .set({ notificationSettings, updatedAt: new Date() })
      .where(eq(users.id, userId))
      .returning({ notificationSettings: users.notificationSettings });
    return updated;
  },
};
