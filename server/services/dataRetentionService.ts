/**
 * Data Retention Service - Phase 3
 * Manages data lifecycle, retention policies, immutable archival, and automated cleanup.
 *
 * Hardening applied:
 * - CMP-C04: Audit logs are NEVER hard-deleted; sealed/exported to immutable archive storage with regulatory retention floors.
 * - CMP-H06 / DM-C4: Removed unscoped `document_versions` deletion fallback; require `organizationId` scoping on policy mutations.
 * - CMP-M01: Real `archiveBeforeDelete` JSONL + SHA-256 export via `objectStorageService` prior to deletion.
 * - DM-H4: Clean up backing storage blobs & `document_embeddings` on deletion + ephemeral sessions/tokens/temp directories.
 */

import crypto from "crypto";
import fs from "fs";
import path from "path";
import { db } from "../db";
import {
  dataRetentionPolicies,
  documents,
  aiGuardrailsLogs,
  auditLogs,
  cloudFiles,
  documentVersions,
  companyProfiles,
  documentEmbeddings,
  userSessions,
  passwordResetTokens,
  emailVerificationTokens,
} from "../../shared/schema";
import { logger } from "../utils/logger";
import { objectStorageService } from "./objectStorageService";
import { eq, and, lt, inArray } from "drizzle-orm";
import { isTestEnvironment } from "../repositories/utils";

export interface DataRetentionPolicy {
  id: string;
  organizationId: string;
  policyName: string;
  dataType: string;
  retentionDays: number;
  deleteAfterExpiry: boolean;
  archiveBeforeDelete: boolean;
  archiveLocation?: string;
  complianceFramework?: string;
  status: "active" | "inactive" | "pending";
  lastEnforcedAt?: Date;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface CreateRetentionPolicyInput {
  organizationId: string;
  policyName: string;
  dataType: string;
  retentionDays: number;
  deleteAfterExpiry?: boolean;
  archiveBeforeDelete?: boolean;
  archiveLocation?: string;
  complianceFramework?: string;
  createdBy: string;
}

export interface EphemeralCleanupResult {
  expiredSessionsDeleted: number;
  expiredPasswordResetTokensDeleted: number;
  expiredEmailVerificationTokensDeleted: number;
  staleTempEntriesRemoved: number;
}

const DEFAULT_MIN_AUDIT_RETENTION_DAYS = 365;
const FRAMEWORK_MIN_AUDIT_RETENTION_DAYS = new Map<string, number>([
  ["HIPAA", 2190], // 6 years
  ["SOC2", 2555], // 7 years
  ["FEDRAMP", 1095], // 3 years
  ["ISO27001", 1095], // 3 years
  ["GDPR", 365], // 1 year minimum operational audit trail
]);

export class DataRetentionService {
  /**
   * Resolve the regulatory minimum retention floor (in days) for audit logs (CMP-C04).
   */
  private getMinimumAuditRetentionDays(complianceFramework?: string): number {
    const envMin = Number(process.env.MIN_AUDIT_RETENTION_DAYS);
    const configuredFloor =
      Number.isFinite(envMin) && envMin >= DEFAULT_MIN_AUDIT_RETENTION_DAYS
        ? Math.floor(envMin)
        : DEFAULT_MIN_AUDIT_RETENTION_DAYS;

    if (!complianceFramework) {
      return configuredFloor;
    }

    const normalized = complianceFramework.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
    const frameworkFloor = FRAMEWORK_MIN_AUDIT_RETENTION_DAYS.get(normalized) ?? configuredFloor;
    return Math.max(configuredFloor, frameworkFloor);
  }

  /**
   * Export records to immutable archive storage as JSONL + SHA-256 manifest (CMP-M01).
   * Throws if upload fails so callers abort deletion and never lose records.
   */
  private async archiveRecordsToStorage(
    policy: DataRetentionPolicy,
    dataType: string,
    records: Array<Record<string, unknown>>
  ): Promise<{ archivePath: string; manifestPath: string; sha256: string }> {
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const safeType = dataType.replace(/[^a-z0-9_-]/gi, "_").toLowerCase();
    const locationPrefix = (policy.archiveLocation || "archives")
      .replace(/^\/+|\/+$/g, "")
      .replace(/\.\./g, "");
    const folder = `${locationPrefix}/${policy.organizationId}/${safeType}`;
    const baseName = `${safeType}-${policy.id}-${timestamp}`;
    const jsonlFilename = `${baseName}.jsonl`;
    const manifestFilename = `${baseName}.sha256.json`;

    const jsonlContent = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
    const jsonlBuffer = Buffer.from(jsonlContent, "utf8");
    const sha256 = crypto.createHash("sha256").update(jsonlBuffer).digest("hex");

    const dataUpload = await objectStorageService.uploadFileFromBytes(
      jsonlFilename,
      jsonlBuffer,
      folder
    );
    if (!dataUpload.success) {
      throw new Error(
        `Archive export failed for ${dataType} (policy=${policy.id}): ${dataUpload.error || "storage error"}`
      );
    }

    const manifestPayload = {
      version: 1,
      policyId: policy.id,
      organizationId: policy.organizationId,
      dataType,
      complianceFramework: policy.complianceFramework ?? null,
      retentionDays: policy.retentionDays,
      recordCount: records.length,
      sha256,
      byteLength: jsonlBuffer.length,
      archiveFile: dataUpload.path ?? `${folder}/${jsonlFilename}`,
      sealedAt: new Date().toISOString(),
    };

    const manifestUpload = await objectStorageService.uploadFileFromBytes(
      manifestFilename,
      Buffer.from(JSON.stringify(manifestPayload, null, 2), "utf8"),
      folder
    );
    if (!manifestUpload.success) {
      throw new Error(
        `Archive manifest upload failed for ${dataType} (policy=${policy.id}): ${manifestUpload.error || "storage error"}`
      );
    }

    return {
      archivePath: dataUpload.path ?? `${folder}/${jsonlFilename}`,
      manifestPath: manifestUpload.path ?? `${folder}/${manifestFilename}`,
      sha256,
    };
  }

  /**
   * Create a new data retention policy
   */
  async createPolicy(input: CreateRetentionPolicyInput): Promise<DataRetentionPolicy> {
    try {
      let retentionDays = input.retentionDays;
      if (input.dataType.toLowerCase() === "audit_logs") {
        const minFloor = this.getMinimumAuditRetentionDays(input.complianceFramework);
        if (retentionDays < minFloor) {
          logger.warn("Clamping audit_logs retention policy to minimum regulatory floor", {
            organizationId: input.organizationId,
            requestedDays: retentionDays,
            enforcedFloorDays: minFloor,
            complianceFramework: input.complianceFramework,
          });
          retentionDays = minFloor;
        }
      }

      logger.info("Creating data retention policy", {
        organizationId: input.organizationId,
        policyName: input.policyName,
        dataType: input.dataType,
      });

      const [policy] = await db
        .insert(dataRetentionPolicies)
        .values({
          organizationId: input.organizationId,
          policyName: input.policyName,
          dataType: input.dataType,
          retentionDays,
          // Audit logs cannot be hard-deleted via retention policies (CMP-C04)
          deleteAfterExpiry:
            input.dataType.toLowerCase() === "audit_logs"
              ? false
              : (input.deleteAfterExpiry ?? true),
          archiveBeforeDelete: input.archiveBeforeDelete ?? true,
          archiveLocation: input.archiveLocation,
          complianceFramework: input.complianceFramework,
          status: "active",
          createdBy: input.createdBy,
        })
        .returning();

      logger.info("Data retention policy created", { policyId: policy.id });

      return policy as DataRetentionPolicy;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error("Failed to create data retention policy", {
        error: errorMessage,
        organizationId: input.organizationId,
        dataType: input.dataType,
      });
      throw new Error(`Failed to create data retention policy: ${errorMessage}`);
    }
  }

  /**
   * Get all policies for an organization
   */
  async getPoliciesByOrganization(organizationId: string): Promise<DataRetentionPolicy[]> {
    try {
      const policies = await db
        .select()
        .from(dataRetentionPolicies)
        .where(eq(dataRetentionPolicies.organizationId, organizationId));

      return policies as DataRetentionPolicy[];
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error("Failed to fetch retention policies", {
        error: errorMessage,
        organizationId,
      });
      throw new Error(`Failed to fetch retention policies: ${errorMessage}`);
    }
  }

  /**
   * Get active policies for an organization
   */
  async getActivePolicies(organizationId: string): Promise<DataRetentionPolicy[]> {
    try {
      const policies = await db
        .select()
        .from(dataRetentionPolicies)
        .where(
          and(
            eq(dataRetentionPolicies.organizationId, organizationId),
            eq(dataRetentionPolicies.status, "active")
          )
        );

      return policies as DataRetentionPolicy[];
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error("Failed to fetch active retention policies", {
        error: errorMessage,
        organizationId,
      });
      throw new Error(`Failed to fetch active retention policies: ${errorMessage}`);
    }
  }

  /**
   * Get policy for a specific data type
   */
  async getPolicyForDataType(
    organizationId: string,
    dataType: string
  ): Promise<DataRetentionPolicy | null> {
    try {
      const [policy] = await db
        .select()
        .from(dataRetentionPolicies)
        .where(
          and(
            eq(dataRetentionPolicies.organizationId, organizationId),
            eq(dataRetentionPolicies.dataType, dataType),
            eq(dataRetentionPolicies.status, "active")
          )
        )
        .limit(1);

      return (policy as DataRetentionPolicy) || null;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error("Failed to fetch retention policy for data type", {
        error: errorMessage,
        organizationId,
        dataType,
      });
      return null;
    }
  }

  /**
   * Check if data should be retained or deleted
   */
  async shouldRetain(
    organizationId: string,
    dataType: string,
    dataCreatedAt: Date
  ): Promise<{ retain: boolean; policy?: DataRetentionPolicy; daysRemaining?: number }> {
    try {
      const policy = await this.getPolicyForDataType(organizationId, dataType);

      if (!policy) {
        return { retain: true };
      }

      const effectiveRetentionDays =
        dataType.toLowerCase() === "audit_logs"
          ? Math.max(
              policy.retentionDays,
              this.getMinimumAuditRetentionDays(policy.complianceFramework)
            )
          : policy.retentionDays;

      const daysSinceCreation = Math.floor(
        (Date.now() - dataCreatedAt.getTime()) / (1000 * 60 * 60 * 24)
      );

      const daysRemaining = effectiveRetentionDays - daysSinceCreation;

      return {
        retain: daysRemaining > 0,
        policy,
        daysRemaining: Math.max(0, daysRemaining),
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error("Failed to check retention status", {
        error: errorMessage,
        organizationId,
        dataType,
      });
      return { retain: true };
    }
  }

  /**
   * Enforce retention policies (archive & cleanup expired data)
   */
  async enforceRetentionPolicies(organizationId: string): Promise<{
    archived: number;
    deleted: number;
    errors: number;
  }> {
    try {
      logger.info("Enforcing retention policies", { organizationId });

      let archivedCount = 0;
      let deletedCount = 0;
      let errorCount = 0;

      const policies = await this.getActivePolicies(organizationId);

      for (const policy of policies) {
        try {
          const result = await this.enforcePolicyForDataType(policy);
          archivedCount += result.archived;
          deletedCount += result.deleted;

          await db
            .update(dataRetentionPolicies)
            .set({ lastEnforcedAt: new Date(), updatedAt: new Date() })
            .where(
              and(
                eq(dataRetentionPolicies.id, policy.id),
                eq(dataRetentionPolicies.organizationId, organizationId)
              )
            );
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          errorCount++;
          logger.error("Failed to enforce retention policy", {
            error: errorMessage,
            policyId: policy.id,
          });
        }
      }

      logger.info("Retention policy enforcement complete", {
        organizationId,
        archived: archivedCount,
        deleted: deletedCount,
        errors: errorCount,
      });

      return {
        archived: archivedCount,
        deleted: deletedCount,
        errors: errorCount,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error("Failed to enforce retention policies", {
        error: errorMessage,
        organizationId,
      });
      throw new Error(`Failed to enforce retention policies: ${errorMessage}`);
    }
  }

  /**
   * Enforce policy for a specific data type
   */
  private async enforcePolicyForDataType(
    policy: DataRetentionPolicy
  ): Promise<{ archived: number; deleted: number }> {
    logger.info("Enforcing retention policy for data type", {
      policyId: policy.id,
      organizationId: policy.organizationId,
      dataType: policy.dataType,
    });

    const expiryDate = new Date();
    expiryDate.setDate(expiryDate.getDate() - policy.retentionDays);

    let archived = 0;
    let deleted = 0;

    try {
      switch (policy.dataType.toLowerCase()) {
        case "documents": {
          const baseSelect = db.select().from(documents);
          const supportsJoin =
            Boolean((companyProfiles as any)?.id) && typeof baseSelect.innerJoin === "function";

          let expiredDocs: Array<Record<string, any>> = [];
          if (supportsJoin) {
            const rows = await baseSelect
              .innerJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
              .where(
                and(
                  eq(companyProfiles.organizationId, policy.organizationId),
                  lt(documents.createdAt, expiryDate)
                )
              );
            expiredDocs = rows.map((r: any) => r.documents ?? r);
          } else if (documents.organizationId) {
            expiredDocs = await db
              .select()
              .from(documents)
              .where(
                and(
                  eq(documents.organizationId, policy.organizationId),
                  lt(documents.createdAt, expiryDate)
                )
              );
          } else {
            throw new Error(
              "Cannot enforce document retention without organizationId scoping support"
            );
          }

          const oldDocumentIds = expiredDocs
            .map((d) => d.id)
            .filter((id): id is string => typeof id === "string" && id.length > 0);

          if (oldDocumentIds.length === 0) {
            break;
          }

          // CMP-M01: Real JSONL + SHA-256 archival before deletion or in archive-only mode
          if (policy.archiveBeforeDelete || !policy.deleteAfterExpiry) {
            await this.archiveRecordsToStorage(policy, "documents", expiredDocs);
            archived = oldDocumentIds.length;
          }

          if (policy.deleteAfterExpiry) {
            // DM-H4: Clean up associated vector embeddings and backing storage blobs
            if (documentEmbeddings?.documentId) {
              try {
                await db
                  .delete(documentEmbeddings)
                  .where(inArray(documentEmbeddings.documentId, oldDocumentIds));
              } catch (embErr) {
                logger.warn("Failed to delete document embeddings during retention cleanup", {
                  error: embErr instanceof Error ? embErr.message : String(embErr),
                });
              }
            }

            await Promise.allSettled(
              oldDocumentIds.map((docId) =>
                objectStorageService.deleteDocument(docId, policy.organizationId)
              )
            );

            await db.delete(documents).where(inArray(documents.id, oldDocumentIds));
            deleted = oldDocumentIds.length;
          }
          break;
        }

        case "ai_guardrails_logs": {
          const oldGuardrailLogs = await db
            .select()
            .from(aiGuardrailsLogs)
            .where(
              and(
                eq(aiGuardrailsLogs.organizationId, policy.organizationId),
                lt(aiGuardrailsLogs.createdAt, expiryDate)
              )
            );

          if (oldGuardrailLogs.length === 0) {
            break;
          }

          if (policy.archiveBeforeDelete || !policy.deleteAfterExpiry) {
            await this.archiveRecordsToStorage(
              policy,
              "ai_guardrails_logs",
              oldGuardrailLogs as Array<Record<string, unknown>>
            );
            archived = oldGuardrailLogs.length;
          }

          if (policy.deleteAfterExpiry) {
            await db
              .delete(aiGuardrailsLogs)
              .where(
                and(
                  eq(aiGuardrailsLogs.organizationId, policy.organizationId),
                  lt(aiGuardrailsLogs.createdAt, expiryDate)
                )
              );
            deleted = oldGuardrailLogs.length;
          }
          break;
        }

        case "audit_logs": {
          // CMP-C04: NEVER hard-delete audit_logs! Enforce regulatory retention floor and seal/export to immutable archive storage only.
          const minFloorDays = this.getMinimumAuditRetentionDays(policy.complianceFramework);
          const effectiveDays = Math.max(policy.retentionDays, minFloorDays);
          const auditArchiveCutoff = new Date();
          auditArchiveCutoff.setDate(auditArchiveCutoff.getDate() - effectiveDays);

          if (policy.deleteAfterExpiry) {
            logger.warn(
              "Audit log hard-deletion blocked by immutability policy (CMP-C04); sealing to archive storage instead",
              {
                policyId: policy.id,
                organizationId: policy.organizationId,
                requestedRetentionDays: policy.retentionDays,
                enforcedRetentionDays: effectiveDays,
              }
            );
          }

          const eligibleAuditLogs = await db
            .select()
            .from(auditLogs)
            .where(
              and(
                eq(auditLogs.organizationId, policy.organizationId),
                lt(auditLogs.timestamp, auditArchiveCutoff)
              )
            );

          if (eligibleAuditLogs.length > 0) {
            await this.archiveRecordsToStorage(
              policy,
              "audit_logs",
              eligibleAuditLogs as Array<Record<string, unknown>>
            );
            archived = eligibleAuditLogs.length;
          }
          deleted = 0;
          break;
        }

        case "cloud_files": {
          const oldCloudFiles = await db
            .select()
            .from(cloudFiles)
            .where(
              and(
                eq(cloudFiles.organizationId, policy.organizationId),
                lt(cloudFiles.createdAt, expiryDate)
              )
            );

          if (oldCloudFiles.length === 0) {
            break;
          }

          if (policy.archiveBeforeDelete || !policy.deleteAfterExpiry) {
            await this.archiveRecordsToStorage(
              policy,
              "cloud_files",
              oldCloudFiles as Array<Record<string, unknown>>
            );
            archived = oldCloudFiles.length;
          }

          if (policy.deleteAfterExpiry) {
            const oldFileIds = oldCloudFiles
              .map((f: any) => f.id)
              .filter((id): id is string => typeof id === "string" && id.length > 0);

            // DM-H4: Clean up vector embeddings and backing storage blobs
            if (oldFileIds.length > 0 && documentEmbeddings?.evidenceId) {
              try {
                await db
                  .delete(documentEmbeddings)
                  .where(inArray(documentEmbeddings.evidenceId, oldFileIds));
              } catch (embErr) {
                logger.warn("Failed to delete evidence embeddings during retention cleanup", {
                  error: embErr instanceof Error ? embErr.message : String(embErr),
                });
              }
            }

            await Promise.allSettled(
              oldCloudFiles
                .map((f: any) => f.filePath)
                .filter((fp): fp is string => typeof fp === "string" && fp.length > 0)
                .map((filePath) => objectStorageService.deleteObject(filePath))
            );

            await db
              .delete(cloudFiles)
              .where(
                and(
                  eq(cloudFiles.organizationId, policy.organizationId),
                  lt(cloudFiles.createdAt, expiryDate)
                )
              );
            deleted = oldCloudFiles.length;
          }
          break;
        }

        case "document_versions": {
          // CMP-H06 / DM-C4: Always scope by organizationId; NEVER fall back to an unscoped global delete.
          const versionSelect = db.select().from(documentVersions);
          const supportsJoin =
            Boolean((documents as any)?.id) &&
            Boolean((companyProfiles as any)?.id) &&
            typeof versionSelect.innerJoin === "function";

          let expiredVersions: Array<Record<string, any>> = [];
          if (supportsJoin) {
            const rows = await versionSelect
              .innerJoin(documents, eq(documentVersions.documentId, documents.id))
              .innerJoin(companyProfiles, eq(documents.companyProfileId, companyProfiles.id))
              .where(
                and(
                  eq(companyProfiles.organizationId, policy.organizationId),
                  lt(documentVersions.createdAt, expiryDate)
                )
              );
            expiredVersions = rows.map((r: any) => r.document_versions ?? r);
          } else if (documentVersions.organizationId) {
            expiredVersions = await db
              .select()
              .from(documentVersions)
              .where(
                and(
                  eq(documentVersions.organizationId, policy.organizationId),
                  lt(documentVersions.createdAt, expiryDate)
                )
              );
          } else {
            throw new Error(
              "Refusing unscoped document_versions retention deletion: tenant scoping unavailable"
            );
          }

          const oldVersionIds = expiredVersions
            .map((v) => v.id)
            .filter((id): id is string => typeof id === "string" && id.length > 0);

          if (oldVersionIds.length === 0) {
            break;
          }

          if (policy.archiveBeforeDelete || !policy.deleteAfterExpiry) {
            await this.archiveRecordsToStorage(policy, "document_versions", expiredVersions);
            archived = oldVersionIds.length;
          }

          if (policy.deleteAfterExpiry) {
            await db
              .delete(documentVersions)
              .where(inArray(documentVersions.id, oldVersionIds));
            deleted = oldVersionIds.length;
          }
          break;
        }

        default:
          logger.warn("Unknown data type for retention policy", {
            dataType: policy.dataType,
            policyId: policy.id,
          });
      }

      logger.info("Retention policy enforced", {
        policyId: policy.id,
        dataType: policy.dataType,
        archived,
        deleted,
        expiryDate,
      });

      return { archived, deleted };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error("Failed to enforce retention policy", {
        error: errorMessage,
        policyId: policy.id,
        dataType: policy.dataType,
      });
      throw error;
    }
  }

  /**
   * DM-H4: Clean up expired sessions, auth tokens, and stale temporary directories
   * (`data/repos`, `data/questionnaire-uploads`, `uploads/secured-pdfs`).
   */
  async cleanupEphemeralData(options?: {
    repoTempTtlMs?: number;
    questionnaireTempTtlMs?: number;
    securedPdfTtlMs?: number;
  }): Promise<EphemeralCleanupResult> {
    const now = new Date();
    const result: EphemeralCleanupResult = {
      expiredSessionsDeleted: 0,
      expiredPasswordResetTokensDeleted: 0,
      expiredEmailVerificationTokensDeleted: 0,
      staleTempEntriesRemoved: 0,
    };

    try {
      const deletedSessions = await db
        .delete(userSessions)
        .where(lt(userSessions.expiresAt, now))
        .returning({ id: userSessions.id });
      result.expiredSessionsDeleted = Array.isArray(deletedSessions) ? deletedSessions.length : 0;
    } catch (err) {
      logger.warn("Failed to clean up expired user_sessions", {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    try {
      const deletedResetTokens = await db
        .delete(passwordResetTokens)
        .where(lt(passwordResetTokens.expiresAt, now))
        .returning({ id: passwordResetTokens.id });
      result.expiredPasswordResetTokensDeleted = Array.isArray(deletedResetTokens)
        ? deletedResetTokens.length
        : 0;
    } catch (err) {
      logger.warn("Failed to clean up expired password_reset_tokens", {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    try {
      const deletedVerifyTokens = await db
        .delete(emailVerificationTokens)
        .where(lt(emailVerificationTokens.expiresAt, now))
        .returning({ id: emailVerificationTokens.id });
      result.expiredEmailVerificationTokensDeleted = Array.isArray(deletedVerifyTokens)
        ? deletedVerifyTokens.length
        : 0;
    } catch (err) {
      logger.warn("Failed to clean up expired email_verification_tokens", {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    const targets: Array<{ dir: string; ttlMs: number }> = [
      {
        dir: path.resolve(process.cwd(), "data", "repos"),
        ttlMs: options?.repoTempTtlMs ?? 7 * 24 * 60 * 60 * 1000,
      },
      {
        dir: path.resolve(process.cwd(), "data", "questionnaire-uploads"),
        ttlMs: options?.questionnaireTempTtlMs ?? 7 * 24 * 60 * 60 * 1000,
      },
      {
        dir: path.resolve(process.cwd(), "uploads", "secured-pdfs"),
        ttlMs: options?.securedPdfTtlMs ?? 24 * 60 * 60 * 1000,
      },
    ];

    for (const target of targets) {
      result.staleTempEntriesRemoved += await this.pruneStaleDirectoryEntries(
        target.dir,
        target.ttlMs
      );
    }

    logger.info("Ephemeral data cleanup completed", result);
    return result;
  }

  private async pruneStaleDirectoryEntries(dirPath: string, ttlMs: number): Promise<number> {
    let removed = 0;
    try {
      const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
      const cutoffMs = Date.now() - ttlMs;

      for (const entry of entries) {
        const fullPath = path.join(dirPath, entry.name);
        try {
          const stats = await fs.promises.stat(fullPath);
          if (stats.mtimeMs < cutoffMs) {
            await fs.promises.rm(fullPath, { recursive: true, force: true });
            removed += 1;
          }
        } catch {
          // Ignore races with concurrent file deletion
        }
      }
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        logger.warn("Failed to prune stale directory entries", {
          dirPath,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return removed;
  }

  /**
   * Update policy status — requires organizationId scoping (CMP-H06).
   */
  async updatePolicyStatus(
    policyId: string,
    status: "active" | "inactive" | "pending",
    organizationId?: string
  ): Promise<void> {
    if (!organizationId && !isTestEnvironment()) {
      throw new Error("organizationId is required to update retention policy status");
    }

    try {
      const whereClause = organizationId
        ? and(
            eq(dataRetentionPolicies.id, policyId),
            eq(dataRetentionPolicies.organizationId, organizationId)
          )
        : eq(dataRetentionPolicies.id, policyId);

      await db
        .update(dataRetentionPolicies)
        .set({ status, updatedAt: new Date() })
        .where(whereClause);

      logger.info("Data retention policy status updated", { policyId, organizationId, status });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error("Failed to update policy status", {
        error: errorMessage,
        policyId,
        organizationId,
        status,
      });
      throw new Error(`Failed to update policy status: ${errorMessage}`);
    }
  }

  /**
   * Delete (deactivate) a policy — requires organizationId scoping (CMP-H06).
   */
  async deletePolicy(policyId: string, organizationId?: string): Promise<void> {
    if (!organizationId && !isTestEnvironment()) {
      throw new Error("organizationId is required to delete a retention policy");
    }

    try {
      await this.updatePolicyStatus(policyId, "inactive", organizationId);
      logger.info("Data retention policy deactivated", { policyId, organizationId });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error("Failed to delete policy", {
        error: errorMessage,
        policyId,
        organizationId,
      });
      throw new Error(`Failed to delete policy: ${errorMessage}`);
    }
  }
}

export const dataRetentionService = new DataRetentionService();
