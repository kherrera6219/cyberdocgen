import { db } from "../db";
import { eq, and, desc, or, sql, asc, count, ilike, inArray } from "drizzle-orm";
import {
  users,
  userOrganizations,
  type User,
  type UpsertUser,
  type InsertUser,
} from "@shared/schema";
import {
  normalizePagination,
  runInTransaction,
  sanitizeUser,
  type SafeUser,
  type UserFilters,
  type PaginationParams,
  type PaginatedResult,
} from "./utils";

export { sanitizeUser, type SafeUser };

export function createUsersRepository(dbClient: typeof db) {
  return {
    async getUser(id: string): Promise<User | undefined> {
      const rows = await dbClient
        .select({
          user: users,
          organizationId: userOrganizations.organizationId,
        })
        .from(users)
        .leftJoin(userOrganizations, eq(userOrganizations.userId, users.id))
        .where(eq(users.id, id))
        .limit(1);

      if (rows.length === 0) return undefined;
      const row = rows[0] as any;
      const userRecord = (row.user ?? row) as User;
      return {
        ...userRecord,
        organizationId: row.organizationId ?? userRecord.organizationId ?? undefined,
      };
    },

    async getUserSafe(id: string): Promise<SafeUser<User> | undefined> {
      const user = await this.getUser(id);
      if (!user) return undefined;
      return sanitizeUser(user);
    },

    async getUserByEmail(email: string): Promise<User | undefined> {
      const rows = await dbClient
        .select({
          user: users,
          organizationId: userOrganizations.organizationId,
        })
        .from(users)
        .leftJoin(userOrganizations, eq(userOrganizations.userId, users.id))
        .where(eq(users.email, email))
        .limit(1);

      if (rows.length === 0) return undefined;
      const row = rows[0] as any;
      const userRecord = (row.user ?? row) as User;
      return {
        ...userRecord,
        organizationId: row.organizationId ?? userRecord.organizationId ?? undefined,
      };
    },

    async createUser(insertUser: InsertUser): Promise<User> {
      const { organizationId, ...cleanInsertUser } = insertUser;

      return await runInTransaction(dbClient, async (tx) => {
        if (cleanInsertUser.id) {
          const [existing] = await tx
            .select()
            .from(users)
            .where(eq(users.id, cleanInsertUser.id))
            .limit(1);
          if (existing) {
            return {
              ...existing,
              organizationId: organizationId ?? undefined,
            };
          }
        }

        const [user] = await tx
          .insert(users)
          .values(cleanInsertUser)
          .returning();

        if (!user) {
          throw new Error("Failed to create user");
        }

        if (organizationId) {
          await tx
            .insert(userOrganizations)
            .values({
              userId: user.id,
              organizationId,
              role: cleanInsertUser.role === "org_admin" ? "admin" : "member",
            })
            .onConflictDoNothing();
        }

        return {
          ...user,
          organizationId: organizationId ?? undefined,
        };
      });
    },

    async updateUser(id: string, updateData: Partial<InsertUser>): Promise<User | undefined> {
      const { organizationId, ...cleanUpdateData } = updateData;

      return await runInTransaction(dbClient, async (tx) => {
        const [user] = await tx
          .update(users)
          .set({ ...cleanUpdateData, updatedAt: new Date() })
          .where(eq(users.id, id))
          .returning();
        if (!user) return undefined;

        if (organizationId) {
          const membershipRole = cleanUpdateData.role === "org_admin" ? "admin" : "member";
          await tx
            .insert(userOrganizations)
            .values({
              userId: user.id,
              organizationId,
              role: membershipRole,
            })
            .onConflictDoUpdate({
              target: [userOrganizations.userId, userOrganizations.organizationId],
              set: { role: membershipRole },
            });
        }

        return {
          ...user,
          organizationId: organizationId ?? undefined,
        };
      });
    },

    async upsertUser(userData: UpsertUser): Promise<User> {
      const { organizationId, ...cleanUserData } = userData;

      const conflictSet: Record<string, unknown> = { ...cleanUserData };
      // Preserve original creation time on upsert updates.
      delete conflictSet.createdAt;
      conflictSet.updatedAt = sql`CURRENT_TIMESTAMP`;

      return await runInTransaction(dbClient, async (tx) => {
        const [user] = await tx
          .insert(users)
          .values(cleanUserData)
          .onConflictDoUpdate({
            target: users.id,
            set: conflictSet as Partial<typeof users.$inferInsert>,
          })
          .returning();

        if (!user) {
          throw new Error("Failed to upsert user");
        }

        if (organizationId) {
          await tx
            .insert(userOrganizations)
            .values({
              userId: user.id,
              organizationId,
              role: cleanUserData.role === "org_admin" ? "admin" : "member",
            })
            .onConflictDoNothing();
        }

        return {
          ...user,
          organizationId: organizationId ?? undefined,
        };
      });
    },

    async getAllUsers(
      filters?: UserFilters,
      pagination?: PaginationParams
    ): Promise<PaginatedResult<User>> {
      const { page, limit, offset } = normalizePagination(pagination, {
        limit: 25,
        maxLimit: 100,
      });

      const conditions: any[] = [];

      if (filters?.search) {
        conditions.push(
          or(
            ilike(users.email, `%${filters.search}%`),
            ilike(users.firstName, `%${filters.search}%`),
            ilike(users.lastName, `%${filters.search}%`)
          )
        );
      }

      if (filters?.role) {
        conditions.push(eq(users.role, filters.role));
      }

      if (filters?.status) {
        conditions.push(
          eq(users.accountStatus, filters.status as "active" | "suspended" | "pending_verification")
        );
      }

      if (filters?.isActive !== undefined) {
        conditions.push(eq(users.isActive, filters.isActive));
      }

      if (filters?.organizationId) {
        conditions.push(eq(userOrganizations.organizationId, filters.organizationId));
      }

      const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

      const orderExpr =
        pagination?.sortBy === "createdAt"
          ? pagination.sortOrder === "asc"
            ? asc(users.createdAt)
            : desc(users.createdAt)
          : pagination?.sortBy === "email"
            ? pagination.sortOrder === "asc"
              ? asc(users.email)
              : desc(users.email)
            : desc(users.createdAt);

      let total = 0;
      let rows: User[] = [];

      if (filters?.organizationId) {
        const [totalResult] = await dbClient
          .select({ count: count() })
          .from(users)
          .innerJoin(userOrganizations, eq(userOrganizations.userId, users.id))
          .where(whereClause);
        total = Number(totalResult?.count ?? 0);

        const joined = await dbClient
          .select({ user: users, organizationId: userOrganizations.organizationId })
          .from(users)
          .innerJoin(userOrganizations, eq(userOrganizations.userId, users.id))
          .where(whereClause)
          .orderBy(orderExpr)
          .limit(limit)
          .offset(offset);

        rows = joined.map((r: any) => ({
          ...(r.user ?? r),
          organizationId: r.organizationId ?? filters.organizationId,
        }));
      } else {
        const [totalResult] = await dbClient
          .select({ count: count() })
          .from(users)
          .where(whereClause);
        total = Number(totalResult?.count ?? 0);

        rows = await dbClient
          .select()
          .from(users)
          .where(whereClause)
          .orderBy(orderExpr)
          .limit(limit)
          .offset(offset);
      }

      // Strip passwordHash from list projections (SEC-H04)
      const sanitizedRows = rows.map((row) => sanitizeUser(row) as User);

      return {
        data: sanitizedRows,
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      };
    },

    async deleteUser(id: string): Promise<boolean> {
      const [deleted] = await dbClient.delete(users).where(eq(users.id, id)).returning();
      return !!deleted;
    },

    async suspendUser(id: string, _reason?: string): Promise<User | undefined> {
      const [user] = await dbClient
        .update(users)
        .set({
          accountStatus: "suspended",
          isActive: false,
          updatedAt: new Date(),
        })
        .where(eq(users.id, id))
        .returning();
      return user || undefined;
    },

    async reactivateUser(id: string): Promise<User | undefined> {
      const [user] = await dbClient
        .update(users)
        .set({
          accountStatus: "active",
          isActive: true,
          failedLoginAttempts: 0,
          accountLockedUntil: null,
          updatedAt: new Date(),
        })
        .where(eq(users.id, id))
        .returning();
      return user || undefined;
    },

    async bulkUpdateUsers(ids: string[], updates: Partial<InsertUser>): Promise<number> {
      if (ids.length === 0) return 0;

      const { organizationId: _ignoredOrgId, ...cleanUpdates } = updates;
      const rows = await dbClient
        .update(users)
        .set({ ...cleanUpdates, updatedAt: new Date() })
        .where(inArray(users.id, ids))
        .returning({ id: users.id });

      return Array.isArray(rows) ? rows.length : ((rows as any)?.rowCount ?? 0);
    },
  };
}
