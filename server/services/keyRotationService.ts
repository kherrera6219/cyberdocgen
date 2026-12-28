/**
 * Key Rotation Service
 * Implements persisted cryptographic key rotation lifecycle & history tracking
 * backed by the canonical `key_rotation_history` table in `@shared/schema`,
 * with an explicit KMS integration hook for external HSM/KMS key material storage.
 */

import crypto from "crypto";
import { and, desc, eq } from "drizzle-orm";
import { keyRotationHistory, type KeyRotationHistory } from "@shared/schema";
import { db } from "../db";
import { logger } from "../utils/logger";
import { auditService, AuditAction, RiskLevel } from "./auditService";

// Re-export canonical schema table for backward compatibility
export { keyRotationHistory };

export interface KeyRotationPolicy {
  keyName: string;
  rotationIntervalDays: number;
  gracePeriodDays: number;
  autoRotate: boolean;
  notifyBeforeDays: number;
}

export interface KeyInfo {
  keyId: string;
  keyName: string;
  keyType: string;
  createdAt: Date;
  expiresAt?: Date;
  status: "active" | "expired" | "revoked";
  rotationDue: boolean;
}

export interface RotationResult {
  success: boolean;
  keyId: string;
  previousKeyId?: string;
  rotatedAt: Date;
  reason: string;
  kmsBacked?: boolean;
  error?: string;
}

/**
 * Extension point for enterprise Key Management Services
 * (AWS KMS, GCP Cloud KMS, Azure Key Vault, HashiCorp Vault).
 */
export interface IKmsKeyStore {
  readonly providerName: string;
  storeSymmetricKey(keyId: string, keyMaterialHex: string, keyType: string): Promise<void>;
  storeAsymmetricKeyPair(keyId: string, publicKeyPem: string, privateKeyPem: string, keyType: string): Promise<void>;
  revokeKey(keyId: string, reason: string): Promise<void>;
}

export class KeyRotationService {
  private kmsProvider: IKmsKeyStore | null = null;

  private readonly DEFAULT_ROTATION_POLICIES: Record<string, KeyRotationPolicy> = {
    encryption_key: {
      keyName: "encryption_key",
      rotationIntervalDays: 90,
      gracePeriodDays: 7,
      autoRotate: true,
      notifyBeforeDays: 14,
    },
    signing_key: {
      keyName: "signing_key",
      rotationIntervalDays: 180,
      gracePeriodDays: 14,
      autoRotate: true,
      notifyBeforeDays: 30,
    },
    api_key: {
      keyName: "api_key",
      rotationIntervalDays: 365,
      gracePeriodDays: 30,
      autoRotate: false,
      notifyBeforeDays: 60,
    },
    session_secret: {
      keyName: "session_secret",
      rotationIntervalDays: 30,
      gracePeriodDays: 3,
      autoRotate: true,
      notifyBeforeDays: 7,
    },
  };

  /**
   * Registers an external KMS/HSM provider for key material custody.
   */
  registerKmsProvider(provider: IKmsKeyStore): void {
    this.kmsProvider = provider;
    logger.info("Registered KMS key store provider for key rotation", {
      provider: provider.providerName,
    });
  }

  private hasDbSupport(): boolean {
    return (
      typeof (db as any)?.insert === "function" &&
      typeof (db as any)?.select === "function" &&
      typeof (db as any)?.update === "function"
    );
  }

  /**
   * Rotate encryption key (AES-256-GCM)
   */
  async rotateEncryptionKey(
    reason: "scheduled" | "compromised" | "manual" | "policy",
    rotatedBy?: string
  ): Promise<RotationResult> {
    try {
      logger.info("Starting encryption key rotation", { reason, rotatedBy });

      const lastRecord = await this.getLastRotation("encryption_key");
      const previousKeyId = lastRecord?.newKeyId || this.getCurrentEncryptionKeyId();
      const newKey = this.generateEncryptionKey();
      const newKeyId = this.generateKeyId();

      const kmsBacked = await this.storeKey(newKeyId, newKey, "encryption");

      await this.recordRotation({
        keyName: "encryption_key",
        keyType: "encryption",
        previousKeyId,
        newKeyId,
        rotationReason: reason,
        rotatedBy,
        status: kmsBacked ? "active" : "pending",
        keyMetadata: {
          algorithm: "AES-256-GCM",
          keySize: 256,
          expiresAt: this.calculateExpiryDate(90).toISOString(),
          purpose: kmsBacked
            ? `kms:${this.kmsProvider!.providerName}`
            : "manual_kms_activation_required",
        },
      });

      await auditService.logAuditEvent({
        userId: rotatedBy ?? undefined,
        action: AuditAction.UPDATE,
        resourceType: "encryption_key",
        resourceId: newKeyId,
        ipAddress: "127.0.0.1",
        riskLevel: RiskLevel.HIGH,
        additionalContext: {
          previousKeyId,
          newKeyId,
          reason,
          rotatedBy: rotatedBy || "system",
          kmsBacked,
        },
      });

      logger.info("Encryption key rotation recorded", {
        newKeyId,
        previousKeyId,
        kmsBacked,
      });

      return {
        success: true,
        keyId: newKeyId,
        previousKeyId,
        rotatedAt: new Date(),
        reason,
        kmsBacked,
      };
    } catch (error: any) {
      logger.error("Failed to rotate encryption key", {
        error: error.message,
        reason,
      });

      return {
        success: false,
        keyId: "",
        rotatedAt: new Date(),
        reason,
        error: error.message,
      };
    }
  }

  /**
   * Rotate signing key (ECDSA P-256 / RS256)
   */
  async rotateSigningKey(
    reason: "scheduled" | "compromised" | "manual" | "policy",
    rotatedBy?: string
  ): Promise<RotationResult> {
    try {
      logger.info("Starting signing key rotation", { reason, rotatedBy });

      const lastRecord = await this.getLastRotation("signing_key");
      const previousKeyId = lastRecord?.newKeyId || this.getCurrentSigningKeyId();
      const { publicKey, privateKey } = this.generateSigningKeyPair();
      const newKeyId = this.generateKeyId();

      const kmsBacked = await this.storeKeyPair(newKeyId, publicKey, privateKey, "signing");

      await this.recordRotation({
        keyName: "signing_key",
        keyType: "signing",
        previousKeyId,
        newKeyId,
        rotationReason: reason,
        rotatedBy,
        status: kmsBacked ? "active" : "pending",
        keyMetadata: {
          algorithm: "RS256",
          keySize: 2048,
          expiresAt: this.calculateExpiryDate(180).toISOString(),
          purpose: kmsBacked
            ? `kms:${this.kmsProvider!.providerName}`
            : "manual_kms_activation_required",
        },
      });

      await auditService.logAuditEvent({
        userId: rotatedBy ?? undefined,
        action: AuditAction.UPDATE,
        resourceType: "signing_key",
        resourceId: newKeyId,
        ipAddress: "127.0.0.1",
        riskLevel: RiskLevel.HIGH,
        additionalContext: {
          previousKeyId,
          newKeyId,
          reason,
          rotatedBy: rotatedBy || "system",
          kmsBacked,
        },
      });

      logger.info("Signing key rotation recorded", { newKeyId, previousKeyId, kmsBacked });

      return {
        success: true,
        keyId: newKeyId,
        previousKeyId,
        rotatedAt: new Date(),
        reason,
        kmsBacked,
      };
    } catch (error: any) {
      logger.error("Failed to rotate signing key", {
        error: error.message,
        reason,
      });

      return {
        success: false,
        keyId: "",
        rotatedAt: new Date(),
        reason,
        error: error.message,
      };
    }
  }

  /**
   * Check if key rotation is due
   */
  async checkRotationDue(keyName: string): Promise<{
    isDue: boolean;
    daysUntilExpiry: number;
    shouldNotify: boolean;
  }> {
    try {
      const policyEntry = Object.entries(this.DEFAULT_ROTATION_POLICIES).find(([name]) => name === keyName);
      const policy = policyEntry?.[1];
      if (!policy) {
        return { isDue: false, daysUntilExpiry: 0, shouldNotify: false };
      }

      const lastRotation = await this.getLastRotation(keyName);
      if (!lastRotation) {
        return { isDue: true, daysUntilExpiry: 0, shouldNotify: true };
      }

      const daysSinceRotation = this.calculateDaysSince(new Date(lastRotation.rotatedAt));
      const daysUntilExpiry = policy.rotationIntervalDays - daysSinceRotation;

      const isDue = daysUntilExpiry <= 0;
      const shouldNotify = daysUntilExpiry <= policy.notifyBeforeDays && daysUntilExpiry > 0;

      return {
        isDue,
        daysUntilExpiry: Math.max(0, daysUntilExpiry),
        shouldNotify,
      };
    } catch (error: any) {
      logger.error("Failed to check rotation due", {
        error: error.message,
        keyName,
      });
      return { isDue: false, daysUntilExpiry: 0, shouldNotify: false };
    }
  }

  /**
   * Get rotation schedule for all keys
   */
  async getRotationSchedule(): Promise<Array<{
    keyName: string;
    lastRotation?: Date;
    nextRotation: Date;
    daysUntilRotation: number;
    status: "current" | "due_soon" | "overdue";
  }>> {
    const schedule: Array<{
      keyName: string;
      lastRotation?: Date;
      nextRotation: Date;
      daysUntilRotation: number;
      status: "current" | "due_soon" | "overdue";
    }> = [];

    for (const [keyName, policy] of Object.entries(this.DEFAULT_ROTATION_POLICIES)) {
      const rotationCheck = await this.checkRotationDue(keyName);
      const lastRotation = await this.getLastRotation(keyName);

      const nextRotation = lastRotation
        ? this.calculateNextRotation(new Date(lastRotation.rotatedAt), policy.rotationIntervalDays)
        : new Date();

      let status: "current" | "due_soon" | "overdue" = "current";
      if (rotationCheck.isDue) {
        status = "overdue";
      } else if (rotationCheck.shouldNotify) {
        status = "due_soon";
      }

      schedule.push({
        keyName,
        lastRotation: lastRotation ? new Date(lastRotation.rotatedAt) : undefined,
        nextRotation,
        daysUntilRotation: rotationCheck.daysUntilExpiry,
        status,
      });
    }

    return schedule;
  }

  /**
   * Perform scheduled rotations (should be called by cron job)
   */
  async performScheduledRotations(): Promise<{
    rotated: string[];
    failed: string[];
    skipped: string[];
  }> {
    logger.info("Starting scheduled key rotation check");

    const rotated: string[] = [];
    const failed: string[] = [];
    const skipped: string[] = [];

    for (const [keyName, policy] of Object.entries(this.DEFAULT_ROTATION_POLICIES)) {
      if (!policy.autoRotate) {
        skipped.push(keyName);
        continue;
      }

      const rotationCheck = await this.checkRotationDue(keyName);
      if (!rotationCheck.isDue) {
        skipped.push(keyName);
        continue;
      }

      try {
        let result: RotationResult;

        if (keyName === "encryption_key") {
          result = await this.rotateEncryptionKey("scheduled");
        } else if (keyName === "signing_key") {
          result = await this.rotateSigningKey("scheduled");
        } else {
          skipped.push(keyName);
          continue;
        }

        if (result.success) {
          rotated.push(keyName);
        } else {
          failed.push(keyName);
        }
      } catch (error: any) {
        logger.error("Failed to rotate key during scheduled rotation", {
          error: error.message,
          keyName,
        });
        failed.push(keyName);
      }
    }

    logger.info("Scheduled key rotation complete", {
      rotated,
      failed,
      skipped,
    });

    return { rotated, failed, skipped };
  }

  /**
   * Get persisted rotation history for a key from `key_rotation_history`.
   */
  async getRotationHistory(keyName: string, limit: number = 10): Promise<KeyRotationHistory[]> {
    try {
      if (!this.hasDbSupport()) {
        return [];
      }
      const boundedLimit = Math.max(1, Math.min(limit, 100));
      return await db
        .select()
        .from(keyRotationHistory)
        .where(eq(keyRotationHistory.keyName, keyName))
        .orderBy(desc(keyRotationHistory.rotatedAt))
        .limit(boundedLimit);
    } catch (error: any) {
      logger.error("Failed to fetch rotation history", {
        error: error.message,
        keyName,
      });
      return [];
    }
  }

  /**
   * Revoke a specific key in KMS (when registered) and persist revocation status in `key_rotation_history`.
   */
  async revokeKey(keyId: string, reason: string, revokedBy: string): Promise<boolean> {
    try {
      logger.info("Revoking key", { keyId, reason, revokedBy });

      if (this.kmsProvider) {
        await this.kmsProvider.revokeKey(keyId, reason);
      }

      if (this.hasDbSupport()) {
        await db
          .update(keyRotationHistory)
          .set({
            status: "revoked",
            revokedAt: new Date(),
          })
          .where(eq(keyRotationHistory.newKeyId, keyId));
      }

      await auditService.logAuditEvent({
        userId: revokedBy || undefined,
        action: AuditAction.DELETE,
        resourceType: "key",
        resourceId: keyId,
        ipAddress: "127.0.0.1",
        riskLevel: RiskLevel.CRITICAL,
        additionalContext: {
          reason,
          revokedBy,
          kmsBacked: Boolean(this.kmsProvider),
        },
      });

      logger.info("Key revoked successfully", { keyId });
      return true;
    } catch (error: any) {
      logger.error("Failed to revoke key", {
        error: error.message,
        keyId,
      });
      return false;
    }
  }

  // ===== Private Helper Methods =====

  private generateEncryptionKey(): string {
    return crypto.randomBytes(32).toString("hex");
  }

  private generateSigningKeyPair(): { publicKey: string; privateKey: string } {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });

    return { publicKey, privateKey };
  }

  private generateKeyId(): string {
    return `key_${Date.now()}_${crypto.randomBytes(8).toString("hex")}`;
  }

  private getCurrentEncryptionKeyId(): string {
    return process.env.ENCRYPTION_KEY_ID || "default_encryption_key";
  }

  private getCurrentSigningKeyId(): string {
    return process.env.SIGNING_KEY_ID || "default_signing_key";
  }

  /**
   * Delegates key material storage to the registered KMS provider.
   * When no KMS is attached, refuses to claim the key is active — records status as `pending`
   * and logs a clear warning instead of silently discarding key material.
   */
  private async storeKey(keyId: string, key: string, keyType: string): Promise<boolean> {
    if (this.kmsProvider) {
      await this.kmsProvider.storeSymmetricKey(keyId, key, keyType);
      logger.info("Stored rotated key material in KMS", {
        keyId,
        keyType,
        provider: this.kmsProvider.providerName,
      });
      return true;
    }

    if (process.env.REQUIRE_KMS_FOR_KEY_ROTATION === "true") {
      throw new Error("KMS provider is required for key rotation (REQUIRE_KMS_FOR_KEY_ROTATION=true)");
    }

    logger.warn(
      "No KMS provider registered; key rotation recorded as 'pending' metadata only. Register an IKmsKeyStore (AWS KMS / GCP KMS / Azure Key Vault / Vault) for automated key custody.",
      { keyId, keyType }
    );
    return false;
  }

  private async storeKeyPair(
    keyId: string,
    publicKey: string,
    privateKey: string,
    keyType: string
  ): Promise<boolean> {
    if (this.kmsProvider) {
      await this.kmsProvider.storeAsymmetricKeyPair(keyId, publicKey, privateKey, keyType);
      logger.info("Stored rotated signing key pair in KMS", {
        keyId,
        keyType,
        provider: this.kmsProvider.providerName,
      });
      return true;
    }

    if (process.env.REQUIRE_KMS_FOR_KEY_ROTATION === "true") {
      throw new Error("KMS provider is required for key rotation (REQUIRE_KMS_FOR_KEY_ROTATION=true)");
    }

    logger.warn(
      "No KMS provider registered; signing key rotation recorded as 'pending' metadata only. Register an IKmsKeyStore for automated key custody.",
      { keyId, keyType }
    );
    return false;
  }

  private async recordRotation(data: {
    keyName: string;
    keyType: string;
    previousKeyId?: string;
    newKeyId: string;
    rotationReason: string;
    rotatedBy?: string;
    status: "pending" | "active";
    keyMetadata?: {
      algorithm?: string;
      keySize?: number;
      expiresAt?: string;
      purpose?: string;
    };
  }): Promise<void> {
    if (!this.hasDbSupport()) {
      logger.info("Recorded key rotation (DB persistence unavailable in current runtime)", {
        keyName: data.keyName,
        newKeyId: data.newKeyId,
        status: data.status,
      });
      return;
    }

    const now = new Date();

    // Mark previously active key for this keyName as expired when activating a new key
    if (data.status === "active") {
      await db
        .update(keyRotationHistory)
        .set({ status: "expired" })
        .where(
          and(
            eq(keyRotationHistory.keyName, data.keyName),
            eq(keyRotationHistory.status, "active")
          )
        );
    }

    await db.insert(keyRotationHistory).values({
      keyName: data.keyName,
      keyType: data.keyType,
      previousKeyId: data.previousKeyId ?? null,
      newKeyId: data.newKeyId,
      rotationReason: data.rotationReason,
      rotatedBy: data.rotatedBy ?? null,
      keyMetadata: data.keyMetadata,
      status: data.status,
      rotatedAt: now,
      activatedAt: data.status === "active" ? now : null,
    });
  }

  private async getLastRotation(keyName: string): Promise<KeyRotationHistory | null> {
    if (!this.hasDbSupport()) {
      return null;
    }
    const [latest] = await db
      .select()
      .from(keyRotationHistory)
      .where(eq(keyRotationHistory.keyName, keyName))
      .orderBy(desc(keyRotationHistory.rotatedAt))
      .limit(1);
    return latest ?? null;
  }

  private calculateDaysSince(date: Date): number {
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    return Math.floor(diffMs / (1000 * 60 * 60 * 24));
  }

  private calculateExpiryDate(days: number): Date {
    const date = new Date();
    date.setDate(date.getDate() + days);
    return date;
  }

  private calculateNextRotation(lastRotation: Date, intervalDays: number): Date {
    const nextRotation = new Date(lastRotation);
    nextRotation.setDate(nextRotation.getDate() + intervalDays);
    return nextRotation;
  }
}

export const keyRotationService = new KeyRotationService();
