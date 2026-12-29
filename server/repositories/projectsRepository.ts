import { and, desc, eq } from 'drizzle-orm';
import { db } from '../db';
import {
  projects,
  projectMemberships,
  users,
  userOrganizations,
  type InsertProject,
} from '@shared/schema';

export const projectsRepository = {
  async listUserProjects(userId: string, limit: number, offset: number) {
    return db
      .select({
        id: projects.id,
        name: projects.name,
        description: projects.description,
        status: projects.status,
        framework: projects.framework,
        targetCompletionDate: projects.targetCompletionDate,
        organizationId: projects.organizationId,
        memberRole: projectMemberships.role,
        createdAt: projects.createdAt,
        updatedAt: projects.updatedAt,
      })
      .from(projects)
      .innerJoin(projectMemberships, eq(projects.id, projectMemberships.projectId))
      .where(eq(projectMemberships.userId, userId))
      .orderBy(desc(projects.updatedAt))
      .limit(limit)
      .offset(offset);
  },

  async getOrgMembership(userId: string, organizationId: string) {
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

  async listOrganizationProjects(organizationId: string, limit: number, offset: number) {
    return db
      .select()
      .from(projects)
      .where(eq(projects.organizationId, organizationId))
      .orderBy(desc(projects.updatedAt))
      .limit(limit)
      .offset(offset);
  },

  async getProjectMembership(projectId: string, userId: string) {
    const [membership] = await db
      .select()
      .from(projectMemberships)
      .where(and(eq(projectMemberships.projectId, projectId), eq(projectMemberships.userId, userId)))
      .limit(1);
    return membership;
  },

  async getProjectMembershipById(memberId: string, projectId: string) {
    const [membership] = await db
      .select()
      .from(projectMemberships)
      .where(and(eq(projectMemberships.id, memberId), eq(projectMemberships.projectId, projectId)))
      .limit(1);
    return membership;
  },

  async getProjectById(projectId: string) {
    const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
    return project;
  },

  async createProject(data: InsertProject) {
    const [newProject] = await db.insert(projects).values(data).returning();
    return newProject;
  },

  async addProjectMember(projectId: string, userId: string, role: 'owner' | 'editor' | 'viewer') {
    const [newMember] = await db
      .insert(projectMemberships)
      .values({ projectId, userId, role })
      .returning();
    return newMember;
  },

  async updateProject(projectId: string, updates: Record<string, unknown>) {
    const [updated] = await db
      .update(projects)
      .set(updates)
      .where(eq(projects.id, projectId))
      .returning();
    return updated;
  },

  async deleteProject(projectId: string) {
    await db.delete(projects).where(eq(projects.id, projectId));
  },

  async listProjectMembers(projectId: string) {
    return db
      .select({
        id: projectMemberships.id,
        userId: projectMemberships.userId,
        role: projectMemberships.role,
        joinedAt: projectMemberships.joinedAt,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        profileImageUrl: users.profileImageUrl,
      })
      .from(projectMemberships)
      .innerJoin(users, eq(projectMemberships.userId, users.id))
      .where(eq(projectMemberships.projectId, projectId));
  },

  async updateProjectMemberRole(
    memberId: string,
    projectId: string,
    role: 'owner' | 'editor' | 'viewer'
  ) {
    const [updated] = await db
      .update(projectMemberships)
      .set({ role })
      .where(and(eq(projectMemberships.id, memberId), eq(projectMemberships.projectId, projectId)))
      .returning();
    return updated;
  },

  async deleteProjectMember(memberId: string, projectId: string) {
    await db
      .delete(projectMemberships)
      .where(and(eq(projectMemberships.id, memberId), eq(projectMemberships.projectId, projectId)));
  },
};
