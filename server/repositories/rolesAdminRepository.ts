import { and, eq } from 'drizzle-orm';
import { db } from '../db';
import { roles, roleAssignments, users, userOrganizations, type InsertRole } from '@shared/schema';

export const rolesAdminRepository = {
  async listAllRoles() {
    return db.select().from(roles);
  },

  async getRoleById(id: string) {
    const [role] = await db.select().from(roles).where(eq(roles.id, id)).limit(1);
    return role;
  },

  async getRoleByName(name: string) {
    const [role] = await db.select().from(roles).where(eq(roles.name, name)).limit(1);
    return role;
  },

  async createRole(roleData: InsertRole) {
    const [newRole] = await db.insert(roles).values(roleData).returning();
    return newRole;
  },

  async insertDefaultRole(roleData: InsertRole) {
    await db.insert(roles).values(roleData);
  },

  async getUserOrganizationIds(userId: string) {
    return db
      .select({ orgId: userOrganizations.organizationId })
      .from(userOrganizations)
      .where(eq(userOrganizations.userId, userId));
  },

  async getUserOrgMembership(userId: string, organizationId: string) {
    const [membership] = await db
      .select()
      .from(userOrganizations)
      .where(
        and(
          eq(userOrganizations.userId, userId),
          eq(userOrganizations.organizationId, organizationId)
        )
      )
      .limit(1);
    return membership;
  },

  async listUserAssignments(userId: string) {
    return db
      .select({
        id: roleAssignments.id,
        roleId: roleAssignments.roleId,
        organizationId: roleAssignments.organizationId,
        roleName: roles.name,
        roleDisplayName: roles.displayName,
        permissions: roles.permissions,
        createdAt: roleAssignments.createdAt,
      })
      .from(roleAssignments)
      .innerJoin(roles, eq(roleAssignments.roleId, roles.id))
      .where(eq(roleAssignments.userId, userId));
  },

  async listOrganizationAssignments(organizationId: string) {
    return db
      .select({
        id: roleAssignments.id,
        userId: roleAssignments.userId,
        roleId: roleAssignments.roleId,
        roleName: roles.name,
        roleDisplayName: roles.displayName,
        userEmail: users.email,
        userFirstName: users.firstName,
        userLastName: users.lastName,
        createdAt: roleAssignments.createdAt,
      })
      .from(roleAssignments)
      .innerJoin(roles, eq(roleAssignments.roleId, roles.id))
      .innerJoin(users, eq(roleAssignments.userId, users.id))
      .where(eq(roleAssignments.organizationId, organizationId));
  },

  async findExistingAssignment(userId: string, organizationId: string, roleId: string) {
    const [existing] = await db
      .select()
      .from(roleAssignments)
      .where(
        and(
          eq(roleAssignments.userId, userId),
          eq(roleAssignments.organizationId, organizationId),
          eq(roleAssignments.roleId, roleId)
        )
      )
      .limit(1);
    return existing;
  },

  async createAssignment(params: {
    userId: string;
    organizationId: string;
    roleId: string;
    assignedBy: string;
  }) {
    const [assignment] = await db.insert(roleAssignments).values(params).returning();
    return assignment;
  },

  async getAssignmentInOrg(assignmentId: string, organizationId: string) {
    const [assignment] = await db
      .select()
      .from(roleAssignments)
      .where(
        and(
          eq(roleAssignments.id, assignmentId),
          eq(roleAssignments.organizationId, organizationId)
        )
      )
      .limit(1);
    return assignment;
  },

  async deleteAssignmentInOrg(assignmentId: string, organizationId: string) {
    await db
      .delete(roleAssignments)
      .where(
        and(
          eq(roleAssignments.id, assignmentId),
          eq(roleAssignments.organizationId, organizationId)
        )
      );
  },
};
