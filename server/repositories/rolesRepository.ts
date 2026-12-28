import { db } from "../db";
import { eq, and } from "drizzle-orm";
import {
  userOrganizations,
  roles,
  roleAssignments,
  type UserOrganization,
  type Role,
  type RoleAssignment,
} from "@shared/schema";

export function createRolesRepository(dbClient: typeof db) {
  return {
    async updateUserOrganizationRole(
      userId: string,
      organizationId: string,
      role: string
    ): Promise<UserOrganization | undefined> {
      const [userOrg] = await dbClient
        .update(userOrganizations)
        .set({ role })
        .where(
          and(
            eq(userOrganizations.userId, userId),
            eq(userOrganizations.organizationId, organizationId)
          )
        )
        .returning();
      return userOrg || undefined;
    },

    async getUserRoleAssignments(
      userId: string,
      organizationId?: string
    ): Promise<Array<RoleAssignment & { role: Role | null }>> {
      const whereClause = organizationId
        ? and(
            eq(roleAssignments.userId, userId),
            eq(roleAssignments.organizationId, organizationId)
          )
        : eq(roleAssignments.userId, userId);

      return await dbClient
        .select({
          id: roleAssignments.id,
          userId: roleAssignments.userId,
          roleId: roleAssignments.roleId,
          organizationId: roleAssignments.organizationId,
          assignedBy: roleAssignments.assignedBy,
          createdAt: roleAssignments.createdAt,
          role: roles,
        })
        .from(roleAssignments)
        .leftJoin(roles, eq(roleAssignments.roleId, roles.id))
        .where(whereClause);
    },
  };
}
