import { db } from "../db";
import { eq, and, desc } from "drizzle-orm";
import { randomUUID } from "crypto";
import {
  organizations,
  userOrganizations,
  type Organization,
  type InsertOrganization,
  type UserOrganization,
  type InsertUserOrganization,
} from "@shared/schema";
import { normalizePagination, type PaginationParams } from "./utils";

export function createOrganizationsRepository(dbClient: typeof db) {
  return {
    async getOrganizations(pagination?: PaginationParams): Promise<Organization[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select()
        .from(organizations)
        .orderBy(desc(organizations.createdAt))
        .limit(limit)
        .offset(offset);
    },

    async getOrganization(id: string): Promise<Organization | undefined> {
      const [org] = await dbClient
        .select()
        .from(organizations)
        .where(eq(organizations.id, id))
        .limit(1);
      return org || undefined;
    },

    async getOrganizationBySlug(slug: string): Promise<Organization | undefined> {
      const [org] = await dbClient
        .select()
        .from(organizations)
        .where(eq(organizations.slug, slug))
        .limit(1);
      return org || undefined;
    },

    async getOrganizationByEntraTenantId(tenantId: string): Promise<Organization | undefined> {
      const normalizedTenantId = tenantId.trim();
      if (!normalizedTenantId) return undefined;

      const [org] = await dbClient
        .select()
        .from(organizations)
        .where(eq(organizations.entraTenantId, normalizedTenantId))
        .limit(1);
      return org || undefined;
    },

    async createOrganization(insertOrg: InsertOrganization): Promise<Organization> {
      if (insertOrg.id) {
        const [existing] = await dbClient
          .select()
          .from(organizations)
          .where(eq(organizations.id, insertOrg.id))
          .limit(1);
        if (existing) {
          return existing;
        }
      }

      const name = insertOrg.name ?? "Organization";
      const slug =
        insertOrg.slug ??
        (name
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/(^-|-$)/g, "") ||
          `org-${randomUUID().substring(0, 8)}`);

      const [org] = await dbClient
        .insert(organizations)
        .values({ ...insertOrg, name, slug })
        .returning();
      return org;
    },

    async updateOrganization(
      id: string,
      updateData: Partial<InsertOrganization>
    ): Promise<Organization | undefined> {
      const [org] = await dbClient
        .update(organizations)
        .set({ ...updateData, updatedAt: new Date() })
        .where(eq(organizations.id, id))
        .returning();
      return org || undefined;
    },

    async getUserOrganizations(
      userId: string,
      pagination?: PaginationParams
    ): Promise<UserOrganization[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 100, maxLimit: 100 });
      return await dbClient
        .select()
        .from(userOrganizations)
        .where(eq(userOrganizations.userId, userId))
        .limit(limit)
        .offset(offset);
    },

    async getOrganizationUsers(
      organizationId: string,
      pagination?: PaginationParams
    ): Promise<UserOrganization[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select()
        .from(userOrganizations)
        .where(eq(userOrganizations.organizationId, organizationId))
        .limit(limit)
        .offset(offset);
    },

    async addUserToOrganization(membership: InsertUserOrganization): Promise<UserOrganization> {
      const [userOrg] = await dbClient
        .insert(userOrganizations)
        .values(membership)
        .returning();
      return userOrg;
    },

    async removeUserFromOrganization(userId: string, organizationId: string): Promise<boolean> {
      const result = await dbClient
        .delete(userOrganizations)
        .where(
          and(
            eq(userOrganizations.userId, userId),
            eq(userOrganizations.organizationId, organizationId)
          )
        )
        .returning();
      if (Array.isArray(result)) {
        return result.length > 0;
      }
      return ((result as any)?.rowCount ?? 0) > 0;
    },
  };
}
