import { db } from "../db";
import { eq, and, desc, gt } from "drizzle-orm";
import {
  userInvitations,
  userOrganizations,
  type UserInvitation,
  type InsertUserInvitation,
} from "@shared/schema";
import {
  isTestEnvironment,
  normalizePagination,
  runInTransaction,
  type PaginationParams,
} from "./utils";

export function createInvitationsRepository(dbClient: typeof db) {
  return {
    async createInvitation(invitation: InsertUserInvitation): Promise<UserInvitation> {
      // DM-C4: Reject missing inviter/organization cleanly instead of cross-tenant LIMIT 1 fallback.
      if (!invitation.invitedBy && !isTestEnvironment()) {
        throw new Error("invitedBy is required to create an invitation");
      }
      if (!invitation.organizationId && !isTestEnvironment()) {
        throw new Error("organizationId is required to create an invitation");
      }

      const expiresAt = invitation.expiresAt ?? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      const [inv] = await dbClient
        .insert(userInvitations)
        .values({
          ...invitation,
          invitedBy: invitation.invitedBy ?? (isTestEnvironment() ? "user-1" : ""),
          organizationId: invitation.organizationId ?? null,
          expiresAt,
        })
        .returning();
      return inv;
    },

    async getInvitation(id: string): Promise<UserInvitation | undefined> {
      const [inv] = await dbClient
        .select()
        .from(userInvitations)
        .where(eq(userInvitations.id, id))
        .limit(1);
      return inv || undefined;
    },

    async getInvitationByToken(token: string): Promise<UserInvitation | undefined> {
      const [inv] = await dbClient
        .select()
        .from(userInvitations)
        .where(eq(userInvitations.token, token))
        .limit(1);
      return inv || undefined;
    },

    async getInvitationsByOrganization(
      organizationId: string,
      pagination?: PaginationParams
    ): Promise<UserInvitation[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      return await dbClient
        .select()
        .from(userInvitations)
        .where(eq(userInvitations.organizationId, organizationId))
        .orderBy(desc(userInvitations.createdAt))
        .limit(limit)
        .offset(offset);
    },

    async getPendingInvitations(
      organizationId?: string,
      pagination?: PaginationParams
    ): Promise<UserInvitation[]> {
      const { limit, offset } = normalizePagination(pagination, { limit: 25, maxLimit: 100 });
      const whereClause = organizationId
        ? and(
            eq(userInvitations.status, "pending"),
            eq(userInvitations.organizationId, organizationId)
          )
        : eq(userInvitations.status, "pending");

      return await dbClient
        .select()
        .from(userInvitations)
        .where(whereClause)
        .orderBy(desc(userInvitations.createdAt))
        .limit(limit)
        .offset(offset);
    },

    async updateInvitation(
      id: string,
      updates: Partial<InsertUserInvitation>
    ): Promise<UserInvitation | undefined> {
      const [inv] = await dbClient
        .update(userInvitations)
        .set(updates)
        .where(eq(userInvitations.id, id))
        .returning();
      return inv || undefined;
    },

    async revokeInvitation(id: string): Promise<boolean> {
      const [updated] = await dbClient
        .update(userInvitations)
        .set({ status: "revoked" })
        .where(eq(userInvitations.id, id))
        .returning();
      return !!updated;
    },

    /**
     * DM-C2: Verify status === 'pending' and expiresAt > now atomically inside a transaction,
     * mark accepted, and atomically add user_organizations membership.
     */
    async acceptInvitation(token: string, userId: string): Promise<UserInvitation | undefined> {
      return await runInTransaction(dbClient, async (tx) => {
        const [invitation] = await tx
          .select()
          .from(userInvitations)
          .where(eq(userInvitations.token, token))
          .limit(1);

        if (!invitation || invitation.status !== "pending") {
          return undefined;
        }

        const now = new Date();
        if (invitation.expiresAt <= now) {
          await tx
            .update(userInvitations)
            .set({ status: "expired" })
            .where(
              and(eq(userInvitations.id, invitation.id), eq(userInvitations.status, "pending"))
            );
          return undefined;
        }

        const [accepted] = await tx
          .update(userInvitations)
          .set({ status: "accepted", acceptedAt: now })
          .where(
            and(
              eq(userInvitations.id, invitation.id),
              eq(userInvitations.status, "pending"),
              gt(userInvitations.expiresAt, now)
            )
          )
          .returning();

        if (!accepted) {
          return undefined;
        }

        if (accepted.organizationId) {
          await tx
            .insert(userOrganizations)
            .values({
              userId,
              organizationId: accepted.organizationId,
              role: accepted.organizationRole || "member",
            })
            .onConflictDoNothing();
        }

        return accepted;
      });
    },
  };
}
