/**
 * Data Retention Automation & GDPR DSAR Service (CMP-C02, DM-H4, CRM-07, SEC-L02)
 *
 * Provides PostgreSQL-backed DSAR erasure (`executeUserErasure`), GDPR Art. 15/20
 * portability export (`exportUserData`), durable request state persistence,
 * and bounded LRU caching replacing the legacy unbounded in-memory Map and no-op stubs.
 */

import crypto from "crypto";
import { LRUCache } from "lru-cache";
import { eq, and, inArray } from "drizzle-orm";
import { db } from "../db";
import {
  users,
  userOrganizations,
  roleAssignments,
  cloudIntegrations,
  userSessions,
  passwordResetTokens,
  emailVerificationTokens,
  mfaSettings,
  passkeyCredentials,
  oauthProviders,
  notifications,
  aiSessions,
  aiMessages,
  documents,
  cloudFiles,
  policyAcknowledgments,
  documentEmbeddings,
  usageMetrics,
} from "@shared/schema";
import { logger } from "../utils/logger";
import { objectStorageService } from "./objectStorageService";
import { dataRetentionService as retentionPolicyEngine } from "./dataRetentionService";
import { runInTransaction, sanitizeUser } from "../repositories/utils";
import { invalidateUserOrganizationCache } from "../middleware/multiTenant";

interface RetentionPolicy {
  /** Data type identifier */
  dataType: string;
  /** Retention period in days */
  retentionDays: number;
  /** Whether to hard delete or soft delete */
  hardDelete: boolean;
  /** Require manual approval for deletion */
  requireApproval: boolean;
}

interface DeletionRequest {
  id: string;
  userId?: string;
  organizationId?: string;
  dataType: string;
  requestedAt: Date;
  scheduledAt: Date;
  status: "pending" | "approved" | "processing" | "completed" | "failed";
  completedAt?: Date;
  approvedBy?: string;
  error?: string;
}

export interface UserDataExport {
  exportedAt: string;
  userId: string;
  organizationId?: string;
  profile: Record<string, unknown> | null;
  organizations: Array<Record<string, unknown>>;
  documents: Array<Record<string, unknown>>;
  aiSessions: Array<Record<string, unknown>>;
  aiMessages: Array<Record<string, unknown>>;
  notifications: Array<Record<string, unknown>>;
  policyAcknowledgments: Array<Record<string, unknown>>;
  cloudFiles: Array<Record<string, unknown>>;
}

export interface UserErasureReceipt {
  receiptId: string;
  userId: string;
  organizationId?: string;
  pseudonymizedEmail: string;
  executedAt: string;
  counts: {
    userSessions: number;
    passwordResetTokens: number;
    emailVerificationTokens: number;
    mfaSettings: number;
    passkeyCredentials: number;
    oauthProviders: number;
    cloudIntegrations: number;
    userOrganizations: number;
    roleAssignments: number;
    notifications: number;
    aiMessages: number;
    aiSessions: number;
    cloudFiles: number;
    documents: number;
    userAnonymized: boolean;
  };
}

const DSAR_METRIC_EVENT_TYPE = "dsar_deletion_request";

const DEFAULT_POLICIES: RetentionPolicy[] = [
  {
    dataType: "audit_logs",
    retentionDays: 365 * 7,
    hardDelete: false, // Immutable audit logs are never hard-deleted
    requireApproval: true,
  },
  {
    dataType: "session_logs",
    retentionDays: 90,
    hardDelete: true,
    requireApproval: false,
  },
  {
    dataType: "ai_chat_history",
    retentionDays: 365,
    hardDelete: true,
    requireApproval: false,
  },
  {
    dataType: "generated_documents",
    retentionDays: 365 * 3,
    hardDelete: true,
    requireApproval: true,
  },
  {
    dataType: "temp_files",
    retentionDays: 7,
    hardDelete: true,
    requireApproval: false,
  },
  {
    dataType: "deleted_user_data",
    retentionDays: 30,
    hardDelete: true,
    requireApproval: false,
  },
];

function isDbReady(): boolean {
  try {
    return typeof (db as any).select === "function";
  } catch {
    return false;
  }
}

class DataRetentionService {
  private policies: RetentionPolicy[] = DEFAULT_POLICIES;
  // CRM-07: Bounded LRU cache mirroring PostgreSQL-persisted DSAR requests
  private readonly pendingDeletions = new LRUCache<string, DeletionRequest>({
    max: 1000,
    ttl: 1000 * 60 * 60 * 24 * 30,
  });

  /**
   * Persist DSAR deletion request state durably to PostgreSQL (`usage_metrics` ledger)
   * so requests survive process restarts and horizontal scaling (CMP-C02).
   */
  private async persistRequestState(request: DeletionRequest): Promise<void> {
    if (!isDbReady()) return;
    try {
      await db.insert(usageMetrics).values({
        eventType: DSAR_METRIC_EVENT_TYPE,
        eventData: JSON.stringify(request),
      });
    } catch (err) {
      logger.warn("Could not persist DSAR deletion request state to DB", {
        requestId: request.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Hydrate persisted DSAR deletion requests from PostgreSQL on demand.
   */
  async syncRequestsFromDatabase(): Promise<DeletionRequest[]> {
    if (!isDbReady()) {
      return Array.from(this.pendingDeletions.values());
    }

    try {
      const rows = await db
        .select()
        .from(usageMetrics)
        .where(eq(usageMetrics.eventType, DSAR_METRIC_EVENT_TYPE));

      const latestById = new Map<string, DeletionRequest>();
      for (const row of rows) {
        if (!row.eventData) continue;
        try {
          const parsed = JSON.parse(row.eventData);
          if (parsed && typeof parsed.id === "string") {
            const hydrated: DeletionRequest = {
              ...parsed,
              requestedAt: new Date(parsed.requestedAt),
              scheduledAt: new Date(parsed.scheduledAt),
              completedAt: parsed.completedAt ? new Date(parsed.completedAt) : undefined,
            };
            latestById.set(hydrated.id, hydrated);
          }
        } catch {
          // Ignore malformed legacy entries
        }
      }

      for (const req of latestById.values()) {
        this.pendingDeletions.set(req.id, req);
      }

      return Array.from(latestById.values());
    } catch (err) {
      logger.warn("Could not hydrate DSAR deletion requests from DB", {
        error: err instanceof Error ? err.message : String(err),
      });
      return Array.from(this.pendingDeletions.values());
    }
  }

  /**
   * Configure retention policies
   */
  setPolicies(policies: RetentionPolicy[]) {
    this.policies = policies;
    logger.info("Data retention policies updated", {
      policyCount: policies.length,
    });
  }

  /**
   * Get retention policy for a data type
   */
  getPolicy(dataType: string): RetentionPolicy | undefined {
    return this.policies.find((p) => p.dataType === dataType);
  }

  /**
   * Calculate deletion date based on policy
   */
  calculateDeletionDate(dataType: string, createdAt: Date): Date | null {
    const policy = this.getPolicy(dataType);
    if (!policy) return null;

    const deletionDate = new Date(createdAt);
    deletionDate.setDate(deletionDate.getDate() + policy.retentionDays);
    return deletionDate;
  }

  /**
   * Schedule data for deletion (persisted to PostgreSQL + cached in bounded LRU)
   */
  async scheduleDeletion(
    dataType: string,
    _targetId: string,
    options?: {
      userId?: string;
      organizationId?: string;
      immediate?: boolean;
    }
  ): Promise<DeletionRequest> {
    const policy = this.getPolicy(dataType);
    const now = new Date();

    // SEC-L02: Use cryptographically secure UUIDs (never Math.random)
    const request: DeletionRequest = {
      id: `del_${crypto.randomUUID()}`,
      userId: options?.userId,
      organizationId: options?.organizationId,
      dataType,
      requestedAt: now,
      scheduledAt: options?.immediate ? now : this.getNextDeletionWindow(),
      status: policy?.requireApproval ? "pending" : "approved",
    };

    this.pendingDeletions.set(request.id, request);
    await this.persistRequestState(request);

    logger.info("Deletion request scheduled", {
      requestId: request.id,
      dataType,
      scheduledAt: request.scheduledAt.toISOString(),
      status: request.status,
    });

    return request;
  }

  /**
   * GDPR Article 15 / 20: Export all user-scoped personal data in machine-readable format.
   */
  async exportUserData(userId: string, organizationId?: string): Promise<UserDataExport> {
    const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    const memberships = await db
      .select()
      .from(userOrganizations)
      .where(
        organizationId
          ? and(
              eq(userOrganizations.userId, userId),
              eq(userOrganizations.organizationId, organizationId)
            )
          : eq(userOrganizations.userId, userId)
      );

    const userDocs = await db
      .select()
      .from(documents)
      .where(
        organizationId
          ? and(eq(documents.createdBy, userId), eq(documents.organizationId, organizationId))
          : eq(documents.createdBy, userId)
      );

    const sessions = await db
      .select()
      .from(aiSessions)
      .where(
        organizationId
          ? and(eq(aiSessions.userId, userId), eq(aiSessions.organizationId, organizationId))
          : eq(aiSessions.userId, userId)
      );

    const sessionIds = sessions.map((s) => s.id);
    const messages =
      sessionIds.length > 0
        ? await db.select().from(aiMessages).where(inArray(aiMessages.sessionId, sessionIds))
        : [];

    const userNotifications = await db
      .select()
      .from(notifications)
      .where(
        organizationId
          ? and(
              eq(notifications.userId, userId),
              eq(notifications.organizationId, organizationId)
            )
          : eq(notifications.userId, userId)
      );

    const acks = await db
      .select()
      .from(policyAcknowledgments)
      .where(eq(policyAcknowledgments.userId, userId));

    const orgFiles = organizationId
      ? await db.select().from(cloudFiles).where(eq(cloudFiles.organizationId, organizationId))
      : [];
    const userCloudFiles = orgFiles.filter(
      (f) => (f.metadata as { createdBy?: string } | null)?.createdBy === userId
    );

    return {
      exportedAt: new Date().toISOString(),
      userId,
      organizationId,
      profile: user ? (sanitizeUser(user) as Record<string, unknown>) : null,
      organizations: memberships as Array<Record<string, unknown>>,
      documents: userDocs as Array<Record<string, unknown>>,
      aiSessions: sessions as Array<Record<string, unknown>>,
      aiMessages: messages as Array<Record<string, unknown>>,
      notifications: userNotifications as Array<Record<string, unknown>>,
      policyAcknowledgments: acks as Array<Record<string, unknown>>,
      cloudFiles: userCloudFiles as Array<Record<string, unknown>>,
    };
  }

  /**
   * GDPR Article 17: Real transactional Right-to-Erasure execution (CMP-C02, DM-H4).
   * Atomically deletes sessions, tokens, MFA/passkeys, AI chat history, notifications,
   * user-owned cloud files & documents (using `documents.createdBy`), cleans backing
   * storage blobs & embeddings, and pseudonymizes the `users` record so immutable
   * `audit_logs` remain intact and referentially valid.
   */
  async executeUserErasure(
    userId: string,
    organizationId?: string
  ): Promise<UserErasureReceipt> {
    const receiptId = `erasure_${crypto.randomUUID()}`;
    const pseudonymHash = crypto.createHash("sha256").update(userId).digest("hex").slice(0, 16);
    const pseudonymizedEmail = `erased-${pseudonymHash}@anonymized.local`;

    const blobPathsToDelete: string[] = [];
    const docIdsForStorageCleanup: Array<{ id: string; orgId?: string }> = [];

    const counts = await runInTransaction(db, async (tx) => {
      const deletedSessions = await tx
        .delete(userSessions)
        .where(eq(userSessions.userId, userId))
        .returning({ id: userSessions.id });

      const deletedResetTokens = await tx
        .delete(passwordResetTokens)
        .where(eq(passwordResetTokens.userId, userId))
        .returning({ id: passwordResetTokens.id });

      const deletedVerifyTokens = await tx
        .delete(emailVerificationTokens)
        .where(eq(emailVerificationTokens.userId, userId))
        .returning({ id: emailVerificationTokens.id });

      const deletedMfa = await tx
        .delete(mfaSettings)
        .where(eq(mfaSettings.userId, userId))
        .returning({ id: mfaSettings.id });

      const deletedPasskeys = await tx
        .delete(passkeyCredentials)
        .where(eq(passkeyCredentials.userId, userId))
        .returning({ id: passkeyCredentials.id });

      const deletedOauth = await tx
        .delete(oauthProviders)
        .where(eq(oauthProviders.userId, userId))
        .returning({ id: oauthProviders.id });

      const deletedCloudIntegrations = await tx
        .delete(cloudIntegrations)
        .where(
          organizationId
            ? and(
                eq(cloudIntegrations.userId, userId),
                eq(cloudIntegrations.organizationId, organizationId)
              )
            : eq(cloudIntegrations.userId, userId)
        )
        .returning({ id: cloudIntegrations.id });

      const deletedRoleAssignments = await tx
        .delete(roleAssignments)
        .where(
          organizationId
            ? and(
                eq(roleAssignments.userId, userId),
                eq(roleAssignments.organizationId, organizationId)
              )
            : eq(roleAssignments.userId, userId)
        )
        .returning({ id: roleAssignments.id });

      const deletedUserOrganizations = await tx
        .delete(userOrganizations)
        .where(
          organizationId
            ? and(
                eq(userOrganizations.userId, userId),
                eq(userOrganizations.organizationId, organizationId)
              )
            : eq(userOrganizations.userId, userId)
        )
        .returning({ id: userOrganizations.id });

      const deletedNotifications = await tx
        .delete(notifications)
        .where(
          organizationId
            ? and(
                eq(notifications.userId, userId),
                eq(notifications.organizationId, organizationId)
              )
            : eq(notifications.userId, userId)
        )
        .returning({ id: notifications.id });

      // Delete AI messages and sessions
      const userAiSessions = await tx
        .select({ id: aiSessions.id })
        .from(aiSessions)
        .where(
          organizationId
            ? and(eq(aiSessions.userId, userId), eq(aiSessions.organizationId, organizationId))
            : eq(aiSessions.userId, userId)
        );
      const aiSessionIds = userAiSessions.map((s) => s.id);
      let deletedAiMessagesCount = 0;
      if (aiSessionIds.length > 0) {
        const deletedMsgs = await tx
          .delete(aiMessages)
          .where(inArray(aiMessages.sessionId, aiSessionIds))
          .returning({ id: aiMessages.id });
        deletedAiMessagesCount = deletedMsgs.length;

        await tx.delete(aiSessions).where(inArray(aiSessions.id, aiSessionIds));
      }

      // Delete user-created cloud_files (scoped by org if provided)
      const candidateFiles = organizationId
        ? await tx.select().from(cloudFiles).where(eq(cloudFiles.organizationId, organizationId))
        : await tx.select().from(cloudFiles);
      const ownedFiles = candidateFiles.filter(
        (f) => (f.metadata as { createdBy?: string } | null)?.createdBy === userId
      );
      const ownedFileIds = ownedFiles.map((f) => f.id);
      for (const f of ownedFiles) {
        if (f.filePath) blobPathsToDelete.push(f.filePath);
      }
      if (ownedFileIds.length > 0) {
        await tx
          .delete(documentEmbeddings)
          .where(inArray(documentEmbeddings.evidenceId, ownedFileIds));
        await tx.delete(cloudFiles).where(inArray(cloudFiles.id, ownedFileIds));
      }

      // Delete user-created documents using `documents.createdBy` (NOT non-existent `userId`)
      const docCondition = organizationId
        ? and(eq(documents.createdBy, userId), eq(documents.organizationId, organizationId))
        : eq(documents.createdBy, userId);

      const userDocs = await tx
        .select({ id: documents.id, organizationId: documents.organizationId })
        .from(documents)
        .where(docCondition);
      const userDocIds = userDocs.map((d) => d.id);
      for (const d of userDocs) {
        docIdsForStorageCleanup.push({ id: d.id, orgId: d.organizationId ?? undefined });
      }
      if (userDocIds.length > 0) {
        await tx
          .delete(documentEmbeddings)
          .where(inArray(documentEmbeddings.documentId, userDocIds));
        await tx.delete(documents).where(inArray(documents.id, userDocIds));
      }

      // Pseudonymize user row instead of hard-deleting so immutable `audit_logs` retain valid pseudonymized actor reference
      const anonymizedUsers = await tx
        .update(users)
        .set({
          email: pseudonymizedEmail,
          firstName: null,
          lastName: null,
          profileImageUrl: null,
          phoneNumber: null,
          passwordHash: null,
          emailVerified: false,
          phoneVerified: false,
          twoFactorEnabled: false,
          passkeyEnabled: false,
          isActive: false,
          accountStatus: "suspended",
          profilePreferences: {},
          notificationSettings: {},
          deletedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(users.id, userId))
        .returning({ id: users.id });

      return {
        userSessions: deletedSessions.length,
        passwordResetTokens: deletedResetTokens.length,
        emailVerificationTokens: deletedVerifyTokens.length,
        mfaSettings: deletedMfa.length,
        passkeyCredentials: deletedPasskeys.length,
        oauthProviders: deletedOauth.length,
        cloudIntegrations: deletedCloudIntegrations.length,
        userOrganizations: deletedUserOrganizations.length,
        roleAssignments: deletedRoleAssignments.length,
        notifications: deletedNotifications.length,
        aiMessages: deletedAiMessagesCount,
        aiSessions: aiSessionIds.length,
        cloudFiles: ownedFileIds.length,
        documents: userDocIds.length,
        userAnonymized: anonymizedUsers.length > 0,
      };
    });

    // Ensure cached org memberships are evicted after erasure commits
    invalidateUserOrganizationCache(userId);

    // Best-effort backing object storage cleanup after transaction commits
    await Promise.allSettled([
      ...blobPathsToDelete.map((p) => objectStorageService.deleteObject(p)),
      ...docIdsForStorageCleanup.map((d) => objectStorageService.deleteDocument(d.id, d.orgId)),
    ]);

    const receipt: UserErasureReceipt = {
      receiptId,
      userId,
      organizationId,
      pseudonymizedEmail,
      executedAt: new Date().toISOString(),
      counts,
    };

    logger.info("GDPR Art. 17 user erasure completed", {
      receiptId,
      userId,
      organizationId,
      counts,
    });

    return receipt;
  }

  /**
   * Process GDPR/CCPA deletion request for a user
   */
  async processUserDeletionRequest(
    userId: string,
    options?: { organizationId?: string; immediate?: boolean }
  ): Promise<DeletionRequest[]> {
    const dataTypes = [
      "user_profile",
      "ai_chat_history",
      "generated_documents",
      "session_logs",
      "preferences",
    ];

    const requests: DeletionRequest[] = [];

    for (const dataType of dataTypes) {
      const request = await this.scheduleDeletion(dataType, userId, {
        userId,
        organizationId: options?.organizationId,
        immediate: options?.immediate,
      });
      requests.push(request);
    }

    logger.info("User deletion request processed", {
      userId,
      requestCount: requests.length,
      immediate: options?.immediate ?? false,
    });

    return requests;
  }

  /**
   * Mark a set of scheduled deletion requests as completed (BE-M04) and persist state durably.
   */
  async markRequestsCompleted(requestIds: string[]): Promise<DeletionRequest[]> {
    const completedAt = new Date();
    const updated: DeletionRequest[] = [];

    for (const requestId of requestIds) {
      const request = this.pendingDeletions.get(requestId);
      if (!request) {
        continue;
      }
      request.status = "completed";
      request.completedAt = completedAt;
      this.pendingDeletions.set(requestId, request);
      await this.persistRequestState(request);
      updated.push(request);
    }

    return updated;
  }

  /**
   * Approve pending deletion request
   */
  async approveDeletion(requestId: string, approvedBy: string): Promise<void> {
    const request = this.pendingDeletions.get(requestId);
    if (!request) {
      throw new Error(`Deletion request ${requestId} not found`);
    }

    if (request.status !== "pending") {
      throw new Error(`Request ${requestId} is not pending approval`);
    }

    request.status = "approved";
    request.approvedBy = approvedBy;
    this.pendingDeletions.set(requestId, request);
    await this.persistRequestState(request);

    logger.info("Deletion request approved", {
      requestId,
      approvedBy,
      dataType: request.dataType,
    });
  }

  /**
   * Execute pending deletions
   */
  async executePendingDeletions(): Promise<{
    processed: number;
    succeeded: number;
    failed: number;
  }> {
    const now = new Date();
    const results = { processed: 0, succeeded: 0, failed: 0 };

    for (const [id, request] of this.pendingDeletions.entries()) {
      if (request.status !== "approved" || request.scheduledAt > now) {
        continue;
      }

      results.processed++;
      request.status = "processing";

      try {
        await this.executeDelete(request);
        request.status = "completed";
        request.completedAt = new Date();
        this.pendingDeletions.set(id, request);
        await this.persistRequestState(request);
        results.succeeded++;

        logger.info("Deletion completed", {
          requestId: id,
          dataType: request.dataType,
        });
      } catch (error) {
        request.status = "failed";
        request.error = error instanceof Error ? error.message : "Unknown error";
        this.pendingDeletions.set(id, request);
        await this.persistRequestState(request);
        results.failed++;

        logger.error("Deletion failed", {
          requestId: id,
          dataType: request.dataType,
          error: request.error,
        });
      }
    }

    this.cleanupCompletedRequests();

    return results;
  }

  /**
   * Execute a single deletion against PostgreSQL & object storage (CMP-C02, DM-H4).
   */
  private async executeDelete(request: DeletionRequest): Promise<void> {
    const policy = this.getPolicy(request.dataType);

    logger.info("Executing deletion", {
      requestId: request.id,
      dataType: request.dataType,
      hardDelete: policy?.hardDelete ?? false,
    });

    const { storage } = await import("../storage");

    switch (request.dataType) {
      case "audit_logs":
        // CMP-C04: Audit logs are immutable and never hard-deleted
        logger.warn("Blocked hard-deletion of immutable audit logs", {
          requestId: request.id,
        });
        break;

      case "session_logs":
        if (request.userId && isDbReady()) {
          await db.delete(userSessions).where(eq(userSessions.userId, request.userId));
          logger.info("Session logs deleted from database", { userId: request.userId });
        }
        break;

      case "ai_chat_history":
        if (request.userId && isDbReady()) {
          const sessions = await db
            .select({ id: aiSessions.id })
            .from(aiSessions)
            .where(
              request.organizationId
                ? and(
                    eq(aiSessions.userId, request.userId),
                    eq(aiSessions.organizationId, request.organizationId)
                  )
                : eq(aiSessions.userId, request.userId)
            );
          const sessionIds = sessions.map((s) => s.id);
          if (sessionIds.length > 0) {
            await db.delete(aiMessages).where(inArray(aiMessages.sessionId, sessionIds));
            await db.delete(aiSessions).where(inArray(aiSessions.id, sessionIds));
          }
          logger.info("AI chat history deleted from database", {
            userId: request.userId,
            sessionCount: sessionIds.length,
          });
        }
        break;

      case "generated_documents":
        if (request.userId) {
          const allDocs = await storage.getDocuments(request.organizationId);
          // Match `createdBy` (actual schema column) with legacy `userId` fallback for mock tests
          const userDocs = allDocs.filter(
            (doc: any) => doc.createdBy === request.userId || doc.userId === request.userId
          );
          for (const doc of userDocs) {
            if (policy?.hardDelete) {
              await storage.deleteDocument(doc.id);
              await objectStorageService
                .deleteDocument(doc.id, request.organizationId)
                .catch(() => {});
            } else if (isDbReady()) {
              await db
                .update(documents)
                .set({ deletedAt: new Date(), updatedAt: new Date() })
                .where(eq(documents.id, doc.id));
            }
          }
          logger.info("Generated documents deletion executed", {
            userId: request.userId,
            count: userDocs.length,
            hardDelete: policy?.hardDelete ?? false,
          });
        }
        break;

      case "temp_files":
        await retentionPolicyEngine.cleanupEphemeralData();
        logger.info("Temp files cleanup executed", { requestId: request.id });
        break;

      case "deleted_user_data":
        if (request.userId && isDbReady()) {
          await this.executeUserErasure(request.userId, request.organizationId);
        }
        break;

      case "user_profile":
        if (request.userId && isDbReady()) {
          await this.executeUserErasure(request.userId, request.organizationId);
        }
        break;

      case "preferences":
        if (request.userId && isDbReady()) {
          await db
            .update(users)
            .set({
              profilePreferences: {},
              notificationSettings: {},
              updatedAt: new Date(),
            })
            .where(eq(users.id, request.userId));
          logger.info("User preferences cleared in database", { userId: request.userId });
        }
        break;

      default:
        logger.warn("Unknown data type for deletion", {
          dataType: request.dataType,
          requestId: request.id,
        });
    }
  }

  private getNextDeletionWindow(): Date {
    const now = new Date();
    const next = new Date(now);
    next.setHours(2, 0, 0, 0);

    if (next <= now) {
      next.setDate(next.getDate() + 1);
    }

    return next;
  }

  private cleanupCompletedRequests(): void {
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    for (const [id, request] of this.pendingDeletions.entries()) {
      if (
        request.status === "completed" &&
        request.completedAt &&
        request.completedAt < thirtyDaysAgo
      ) {
        this.pendingDeletions.delete(id);
      }
    }
  }

  getRequestStatus(requestId: string): DeletionRequest | undefined {
    return this.pendingDeletions.get(requestId);
  }

  listPendingRequests(options?: {
    userId?: string;
    organizationId?: string;
    status?: DeletionRequest["status"];
  }): DeletionRequest[] {
    const requests = Array.from(this.pendingDeletions.values());

    return requests.filter((r) => {
      if (options?.userId && r.userId !== options.userId) return false;
      if (options?.organizationId && r.organizationId !== options.organizationId) return false;
      if (options?.status && r.status !== options.status) return false;
      return true;
    });
  }

  generateRetentionReport(): {
    policies: RetentionPolicy[];
    pendingCount: number;
    completedLast30Days: number;
    failedLast30Days: number;
  } {
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

    const requests = Array.from(this.pendingDeletions.values());

    return {
      policies: this.policies,
      pendingCount: requests.filter((r) => r.status === "pending" || r.status === "approved")
        .length,
      completedLast30Days: requests.filter(
        (r) => r.status === "completed" && r.completedAt && r.completedAt >= thirtyDaysAgo
      ).length,
      failedLast30Days: requests.filter(
        (r) => r.status === "failed" && r.requestedAt >= thirtyDaysAgo
      ).length,
    };
  }
}

export const dataRetentionService = new DataRetentionService();

export type { RetentionPolicy, DeletionRequest };
