import { and, desc, eq } from 'drizzle-orm';
import { db } from '../db';
import { cloudIntegrations, cloudFiles, users, userOrganizations, auditLogs } from '@shared/schema';

export const adminRepository = {
  async getUserRoleById(userId: string): Promise<string | null> {
    const user = await db.query.users.findFirst({
      where: eq(users.id, userId),
    });
    return user?.role ?? null;
  },

  async listCloudIntegrations(organizationId: string, includeAllTenants: boolean) {
    const baseQuery = db
      .select({
        id: cloudIntegrations.id,
        organizationId: cloudIntegrations.organizationId,
        provider: cloudIntegrations.provider,
        displayName: cloudIntegrations.displayName,
        email: cloudIntegrations.email,
        isActive: cloudIntegrations.isActive,
        lastSyncAt: cloudIntegrations.lastSyncAt,
        syncStatus: cloudIntegrations.syncStatus,
        createdAt: cloudIntegrations.createdAt,
        userId: cloudIntegrations.userId,
        user: {
          id: users.id,
          email: users.email,
          firstName: users.firstName,
          lastName: users.lastName,
        },
      })
      .from(cloudIntegrations)
      .innerJoin(users, eq(cloudIntegrations.userId, users.id));

    return includeAllTenants
      ? baseQuery.orderBy(desc(cloudIntegrations.createdAt))
      : baseQuery
          .where(eq(cloudIntegrations.organizationId, organizationId))
          .orderBy(desc(cloudIntegrations.createdAt));
  },

  async findCloudIntegration(integrationId: string, organizationId: string, superadmin: boolean) {
    return db.query.cloudIntegrations.findFirst({
      where: superadmin
        ? eq(cloudIntegrations.id, integrationId)
        : and(
            eq(cloudIntegrations.id, integrationId),
            eq(cloudIntegrations.organizationId, organizationId)
          ),
    });
  },

  async deleteCloudIntegration(integrationId: string, organizationId: string, superadmin: boolean) {
    await db
      .delete(cloudIntegrations)
      .where(
        superadmin
          ? eq(cloudIntegrations.id, integrationId)
          : and(
              eq(cloudIntegrations.id, integrationId),
              eq(cloudIntegrations.organizationId, organizationId)
            )
      );
  },

  async getStatsData(organizationId: string, includeAllTenants: boolean) {
    return Promise.all([
      includeAllTenants
        ? db
            .select({
              id: users.id,
              role: users.role,
              isActive: users.isActive,
              twoFactorEnabled: users.twoFactorEnabled,
            })
            .from(users)
        : db
            .select({
              id: users.id,
              role: userOrganizations.role,
              isActive: users.isActive,
              twoFactorEnabled: users.twoFactorEnabled,
            })
            .from(userOrganizations)
            .innerJoin(users, eq(userOrganizations.userId, users.id))
            .where(eq(userOrganizations.organizationId, organizationId)),
      includeAllTenants
        ? db.select().from(cloudIntegrations).where(eq(cloudIntegrations.isActive, true))
        : db
            .select()
            .from(cloudIntegrations)
            .where(
              and(
                eq(cloudIntegrations.organizationId, organizationId),
                eq(cloudIntegrations.isActive, true)
              )
            ),
      includeAllTenants
        ? db.select().from(cloudFiles)
        : db.select().from(cloudFiles).where(eq(cloudFiles.organizationId, organizationId)),
      includeAllTenants
        ? db.select().from(auditLogs).orderBy(desc(auditLogs.timestamp)).limit(10)
        : db
            .select()
            .from(auditLogs)
            .where(eq(auditLogs.organizationId, organizationId))
            .orderBy(desc(auditLogs.timestamp))
            .limit(10),
    ]);
  },
};
