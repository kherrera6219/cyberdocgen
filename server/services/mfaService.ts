import importedCrypto from 'node:crypto';
import { createRequire } from 'node:module';
import { LRUCache } from 'lru-cache';

const crypto: typeof import('node:crypto') =
  typeof (importedCrypto as any)?.scryptSync === 'function' &&
  typeof (importedCrypto as any)?.timingSafeEqual === 'function'
    ? importedCrypto
    : createRequire(import.meta.url)('node:crypto');
import { and, count, eq } from 'drizzle-orm';
import { db } from '../db';
import { mfaSettings, passkeyCredentials, users } from '@shared/schema';
import { logger } from '../utils/logger';
import { auditService, AuditAction, RiskLevel } from './auditService';
import { encryptionService, type EncryptedData, DataClassification } from './encryption';

export interface MFASetup {
  userId: string;
  secret: string;
  backupCodes: string[];
  qrCodeUrl: string;
  setupComplete: boolean;
  createdAt: Date;
}

export interface MFAVerification {
  userId: string;
  token: string;
  timestamp: Date;
  verified: boolean;
  remainingAttempts: number;
}

export interface SMSConfig {
  enabled: boolean;
  phoneNumber?: string;
  verificationCode?: string;
  expiresAt?: Date;
}

export interface TOTPSettings {
  secret: string;
  backupCodes: string[];
  isEnabled: boolean;
  isVerified: boolean;
}

const BACKUP_HASH_PREFIX = 'scrypt:v1:';
const SCRYPT_KEY_LENGTH = 32;

export class MFAService {
  private readonly secretLength = 32;
  private readonly backupCodeCount = 10;
  private readonly backupCodeLength = 8;
  private readonly tokenWindow = 30; // seconds
  private readonly maxAttempts = 3;

  // Bounded LRU cache tracking last-used TOTP 30-second time step per user to prevent 90-second replay (SEC-M03)
  private readonly lastUsedTotpStep = new LRUCache<string, number>({
    max: 10_000,
    ttl: 2 * 60 * 1000, // 2 minutes covers the full ±1 step acceptance window
  });

  /**
   * Hashes a single backup code with scrypt and a per-code random salt (SEC-M03).
   */
  hashBackupCode(code: string): string {
    if (code.startsWith(BACKUP_HASH_PREFIX)) {
      return code;
    }
    const normalized = code.trim().toUpperCase();
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(normalized, salt, SCRYPT_KEY_LENGTH).toString('hex');
    return `${BACKUP_HASH_PREFIX}${salt}:${derived}`;
  }

  /**
   * Hashes an array of backup codes with scrypt (idempotent for already-hashed entries).
   */
  hashBackupCodes(codes: string[]): string[] {
    return codes.map((code) => this.hashBackupCode(code));
  }

  /**
   * Compares a user-supplied backup code against either a scrypt hash or a legacy plaintext entry
   * using constant-time comparison.
   */
  private matchesStoredBackupCode(candidate: string, storedEntry: string): boolean {
    if (storedEntry.startsWith(BACKUP_HASH_PREFIX)) {
      const rest = storedEntry.slice(BACKUP_HASH_PREFIX.length);
      const sepIdx = rest.indexOf(':');
      if (sepIdx <= 0) return false;
      const salt = rest.slice(0, sepIdx);
      const expectedHex = rest.slice(sepIdx + 1);
      const expectedBuf = Buffer.from(expectedHex, 'hex');
      const derivedBuf = crypto.scryptSync(candidate.trim().toUpperCase(), salt, expectedBuf.length);
      if (derivedBuf.length !== expectedBuf.length) return false;
      return crypto.timingSafeEqual(derivedBuf, expectedBuf);
    }

    // Legacy plaintext backup code transition support
    const codeBuffer = Buffer.from(candidate);
    const storedBuffer = Buffer.from(storedEntry);
    if (codeBuffer.length !== storedBuffer.length) return false;
    return crypto.timingSafeEqual(codeBuffer, storedBuffer);
  }

  /**
   * Generates TOTP secret and backup codes for new MFA setup.
   * qrCodeUrl is returned transiently only and NEVER persisted in the database.
   */
  async setupTOTP(userId: string, ipAddress?: string): Promise<MFASetup> {
    try {
      const secret = this.generateBase32Secret();
      const backupCodes = this.generateBackupCodes();
      const qrCodeUrl = this.generateQRCodeUrl(userId, secret);

      const mfaSetup: MFASetup = {
        userId,
        secret,
        backupCodes,
        qrCodeUrl,
        setupComplete: false,
        createdAt: new Date()
      };

      await auditService.logAuditEvent({
        userId,
        action: AuditAction.CREATE,
        resourceType: 'mfa_setup',
        resourceId: userId,
        ipAddress: ipAddress ?? '127.0.0.1',
        riskLevel: RiskLevel.MEDIUM,
        additionalContext: {
          setupType: 'totp',
          backupCodesGenerated: backupCodes.length
        }
      });

      logger.info('MFA TOTP setup initiated', { userId, backupCodesCount: backupCodes.length });

      return mfaSetup;
    } catch (error: any) {
      await auditService.logAuditEvent({
        userId,
        action: AuditAction.CREATE,
        resourceType: 'mfa_setup',
        resourceId: userId,
        ipAddress: ipAddress ?? '127.0.0.1',
        riskLevel: RiskLevel.HIGH,
        additionalContext: { error: error.message, setupType: 'totp' }
      });

      logger.error('MFA TOTP setup failed', { error: error.message, userId });
      throw new Error('Failed to setup TOTP MFA');
    }
  }

  /**
   * Persists TOTP settings with encrypted secret and scrypt-hashed backup codes.
   * NEVER stores plaintext qrCodeUrl in the database (SEC-C12).
   */
  async storeTOTPSettings(
    userId: string,
    secret: string,
    backupCodes: string[],
    _qrCodeUrl?: string
  ): Promise<void> {
    const hashedCodes = this.hashBackupCodes(backupCodes);

    const secretEncrypted = JSON.stringify(await encryptionService.encryptSensitiveField(
      secret,
      DataClassification.RESTRICTED
    ));
    const backupCodesEncrypted = JSON.stringify(await encryptionService.encryptSensitiveField(
      JSON.stringify(hashedCodes),
      DataClassification.RESTRICTED
    ));

    await db.insert(mfaSettings).values({
      userId,
      mfaType: 'totp',
      secretEncrypted,
      backupCodesEncrypted,
      authenticatorName: 'Authenticator App',
      qrCodeUrl: null,
      isEnabled: false,
      isVerified: false,
    }).onConflictDoUpdate({
      target: [mfaSettings.userId, mfaSettings.mfaType],
      set: {
        secretEncrypted,
        backupCodesEncrypted,
        qrCodeUrl: null,
        isEnabled: false,
        isVerified: false,
        updatedAt: new Date(),
      },
    });
  }

  async getTOTPSettings(userId: string): Promise<TOTPSettings | null> {
    const [setting] = await db.select()
      .from(mfaSettings)
      .where(and(eq(mfaSettings.userId, userId), eq(mfaSettings.mfaType, 'totp')))
      .limit(1);

    if (!setting?.secretEncrypted || !setting.backupCodesEncrypted) {
      return null;
    }

    let parsedSecret: EncryptedData;
    let parsedBackupCodes: EncryptedData;
    try {
      parsedSecret = JSON.parse(setting.secretEncrypted) as EncryptedData;
      parsedBackupCodes = JSON.parse(setting.backupCodesEncrypted) as EncryptedData;
    } catch (parseError) {
      logger.error('Failed to parse encrypted MFA settings — data may be corrupted', {
        userId,
        error: parseError instanceof Error ? parseError.message : String(parseError),
      });
      throw new Error('MFA settings are corrupted. Please re-enroll MFA.');
    }
    const secret = await encryptionService.decryptSensitiveField(
      parsedSecret,
      DataClassification.RESTRICTED
    );
    const backupCodes = await encryptionService.decryptSensitiveField(
      parsedBackupCodes,
      DataClassification.RESTRICTED
    );

    return {
      secret,
      backupCodes: JSON.parse(backupCodes),
      isEnabled: setting.isEnabled,
      isVerified: setting.isVerified,
    };
  }

  async updateBackupCodes(userId: string, backupCodes: string[]): Promise<void> {
    const hashedCodes = this.hashBackupCodes(backupCodes);
    const backupCodesEncrypted = JSON.stringify(await encryptionService.encryptSensitiveField(
      JSON.stringify(hashedCodes),
      DataClassification.RESTRICTED
    ));

    await db.update(mfaSettings)
      .set({
        backupCodesEncrypted,
        updatedAt: new Date(),
      })
      .where(and(eq(mfaSettings.userId, userId), eq(mfaSettings.mfaType, 'totp')));
  }

  /**
   * Generates fresh single-use backup codes, hashes them with scrypt, persists them
   * to `mfaSettings`, emits an audit event, and returns plaintext codes once to the caller (SEC-M04).
   */
  async replaceBackupCodes(userId: string, ipAddress?: string): Promise<string[]> {
    const plaintextCodes = this.generateBackupCodes();
    await this.updateBackupCodes(userId, plaintextCodes);

    await auditService.logAuditEvent({
      userId,
      action: AuditAction.UPDATE,
      resourceType: 'mfa_backup_codes',
      resourceId: userId,
      ipAddress: ipAddress ?? '127.0.0.1',
      riskLevel: RiskLevel.MEDIUM,
      additionalContext: {
        action: 'backup_codes_rotated',
        codesCount: plaintextCodes.length,
      },
    });

    logger.info('MFA backup codes replaced and persisted', { userId, count: plaintextCodes.length });
    return plaintextCodes;
  }

  /**
   * Persistently disables all MFA settings for a user and clears users.twoFactorEnabled (SEC-M04).
   */
  async disableMFA(userId: string, ipAddress?: string): Promise<void> {
    await db.update(mfaSettings)
      .set({
        isEnabled: false,
        isVerified: false,
        secretEncrypted: null,
        backupCodesEncrypted: null,
        qrCodeUrl: null,
        updatedAt: new Date(),
      })
      .where(eq(mfaSettings.userId, userId));

    try {
      await db.update(users)
        .set({
          twoFactorEnabled: false,
          updatedAt: new Date(),
        })
        .where(eq(users.id, userId));
    } catch (err) {
      logger.warn('Failed to update users.twoFactorEnabled while disabling MFA', {
        userId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    this.lastUsedTotpStep.delete(userId);

    await auditService.logAuditEvent({
      userId,
      action: AuditAction.DELETE,
      resourceType: 'mfa_settings',
      resourceId: userId,
      ipAddress: ipAddress ?? '127.0.0.1',
      riskLevel: RiskLevel.HIGH,
      additionalContext: {
        action: 'mfa_disabled',
      },
    });

    logger.info('MFA disabled and secrets cleared for user', { userId });
  }

  async markTOTPVerified(userId: string): Promise<void> {
    await db.update(mfaSettings)
      .set({
        isEnabled: true,
        isVerified: true,
        qrCodeUrl: null,
        lastUsedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(eq(mfaSettings.userId, userId), eq(mfaSettings.mfaType, 'totp')));

    try {
      await db.update(users)
        .set({
          twoFactorEnabled: true,
          updatedAt: new Date(),
        })
        .where(eq(users.id, userId));
    } catch (err) {
      logger.debug('Could not update users.twoFactorEnabled after TOTP verification', {
        userId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Verifies TOTP token during authentication with per-user replay protection (SEC-M03).
   */
  async verifyTOTP(userId: string, token: string, secret: string, ipAddress?: string): Promise<MFAVerification> {
    try {
      const timestamp = Date.now();
      const matchedSlice = this.findMatchingTotpSlice(token, secret, timestamp);
      const previousSlice = this.lastUsedTotpStep.get(userId);

      // Reject replays within the 90-second acceptance window
      const isReplay = matchedSlice !== null && previousSlice !== undefined && matchedSlice <= previousSlice;
      const verified = matchedSlice !== null && !isReplay;

      if (verified && matchedSlice !== null) {
        this.lastUsedTotpStep.set(userId, matchedSlice);
      }

      const verification: MFAVerification = {
        userId,
        token: '***redacted***',
        timestamp: new Date(),
        verified,
        remainingAttempts: verified ? this.maxAttempts : this.maxAttempts - 1
      };

      await auditService.logAuditEvent({
        userId,
        action: AuditAction.READ,
        resourceType: 'mfa_verification',
        resourceId: userId,
        ipAddress: ipAddress ?? '127.0.0.1',
        riskLevel: verified ? RiskLevel.LOW : RiskLevel.HIGH,
        additionalContext: {
          verified,
          replayBlocked: isReplay,
          verificationType: 'totp',
          timestamp
        }
      });

      if (verified) {
        logger.info('MFA TOTP verification successful', { userId });
      } else if (isReplay) {
        logger.warn('MFA TOTP replay attempt blocked', { userId });
      } else {
        logger.warn('MFA TOTP verification failed', { userId, remainingAttempts: verification.remainingAttempts });
      }

      return verification;
    } catch (error: any) {
      await auditService.logAuditEvent({
        userId,
        action: AuditAction.READ,
        resourceType: 'mfa_verification',
        resourceId: userId,
        ipAddress: ipAddress ?? '127.0.0.1',
        riskLevel: RiskLevel.CRITICAL,
        additionalContext: { error: error.message, verificationType: 'totp' }
      });

      logger.error('MFA TOTP verification error', { error: error.message, userId });
      throw new Error('Failed to verify TOTP token');
    }
  }

  /**
   * Verifies backup code during MFA recovery.
   * Supports both scrypt-hashed codes and legacy plaintext codes during transition.
   */
  async verifyBackupCode(userId: string, code: string, backupCodes: string[], ipAddress?: string): Promise<boolean> {
    try {
      const codeIndex = backupCodes.findIndex((storedEntry) =>
        this.matchesStoredBackupCode(code, storedEntry)
      );

      const verified = codeIndex !== -1;

      if (verified) {
        // Remove used backup code (single-use)
        backupCodes.splice(codeIndex, 1);
      }

      await auditService.logAuditEvent({
        userId,
        action: AuditAction.UPDATE,
        resourceType: 'mfa_backup_code',
        resourceId: userId,
        ipAddress: ipAddress ?? '127.0.0.1',
        riskLevel: verified ? RiskLevel.MEDIUM : RiskLevel.HIGH,
        additionalContext: {
          verified,
          remainingBackupCodes: backupCodes.length,
          verificationType: 'backup_code'
        }
      });

      if (verified) {
        logger.info('MFA backup code verification successful', { userId, remainingCodes: backupCodes.length });
      } else {
        logger.warn('MFA backup code verification failed', { userId });
      }

      return verified;
    } catch (error: any) {
      logger.error('MFA backup code verification error', { error: error.message, userId });
      throw new Error('Failed to verify backup code');
    }
  }

  /**
   * Initiates SMS MFA verification
   */
  async setupSMS(userId: string, phoneNumber: string, ipAddress?: string): Promise<SMSConfig> {
    try {
      const verificationCode = this.generateNumericCode(6);
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

      const smsConfig: SMSConfig = {
        enabled: true,
        phoneNumber,
        verificationCode,
        expiresAt
      };

      await auditService.logAuditEvent({
        userId,
        action: AuditAction.CREATE,
        resourceType: 'mfa_sms_setup',
        resourceId: userId,
        ipAddress: ipAddress ?? '127.0.0.1',
        riskLevel: RiskLevel.MEDIUM,
        additionalContext: {
          phoneNumber: phoneNumber.replace(/\d(?=\d{4})/g, '*'),
          setupType: 'sms'
        }
      });

      logger.info('MFA SMS setup initiated', { userId, phoneNumber: phoneNumber.slice(-4) });

      if (process.env.NODE_ENV !== 'production') {
        logger.debug('SMS verification code (DEV ONLY - never logged in production)', { code: verificationCode, userId });
      }

      return smsConfig;
    } catch (error: any) {
      logger.error('MFA SMS setup failed', { error: error.message, userId });
      throw new Error('Failed to setup SMS MFA');
    }
  }

  /**
   * Verifies SMS code using constant-time comparison
   */
  async verifySMS(userId: string, code: string, smsConfig: SMSConfig, ipAddress?: string): Promise<boolean> {
    try {
      if (!smsConfig.verificationCode || !smsConfig.expiresAt) {
        return false;
      }

      const isExpired = new Date() > smsConfig.expiresAt;
      const codeBuffer = Buffer.from(code);
      const storedBuffer = Buffer.from(smsConfig.verificationCode);
      const isValidCode =
        codeBuffer.length === storedBuffer.length &&
        crypto.timingSafeEqual(codeBuffer, storedBuffer);

      const verified = !isExpired && isValidCode;

      await auditService.logAuditEvent({
        userId,
        action: AuditAction.READ,
        resourceType: 'mfa_sms_verification',
        resourceId: userId,
        ipAddress: ipAddress ?? '127.0.0.1',
        riskLevel: verified ? RiskLevel.LOW : RiskLevel.HIGH,
        additionalContext: {
          verified,
          expired: isExpired,
          verificationType: 'sms'
        }
      });

      if (verified) {
        logger.info('MFA SMS verification successful', { userId });
      } else {
        logger.warn('MFA SMS verification failed', { userId, expired: isExpired });
      }

      return verified;
    } catch (error: any) {
      logger.error('MFA SMS verification error', { error: error.message, userId });
      throw new Error('Failed to verify SMS code');
    }
  }

  /**
   * Generates RFC 4648 Base32 secret for TOTP (A-Z, 2-7)
   */
  generateBase32Secret(): string {
    const buffer = crypto.randomBytes(20); // 160 bits
    const base32Chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let secret = '';

    for (let i = 0; i < buffer.length; i += 5) {
      const chunk = buffer.subarray(i, Math.min(i + 5, buffer.length));
      let bits = 0;
      let value = 0;

      for (const byte of chunk) {
        value = (value << 8) | byte;
        bits += 8;

        while (bits >= 5) {
          secret += base32Chars[(value >>> (bits - 5)) & 0x1f];
          bits -= 5;
        }
      }

      if (bits > 0) {
        secret += base32Chars[(value << (5 - bits)) & 0x1f];
      }
    }

    return secret;
  }

  /**
   * Generates backup codes for MFA recovery
   */
  generateBackupCodes(): string[] {
    const codes: string[] = [];
    for (let i = 0; i < this.backupCodeCount; i++) {
      const code = crypto.randomBytes(this.backupCodeLength)
        .toString('hex')
        .substring(0, this.backupCodeLength)
        .toUpperCase();
      codes.push(code);
    }
    return codes;
  }

  /**
   * Generates numeric verification code
   */
  generateNumericCode(length: number): string {
    let code = '';
    for (let i = 0; i < length; i++) {
      code += crypto.randomInt(0, 10).toString();
    }
    return code;
  }

  /**
   * Generates QR code URL for authenticator apps (transient only — never persist in DB)
   */
  generateQRCodeUrl(userId: string, secret: string): string {
    const issuer = 'CyberDocGen';
    const accountName = `${issuer}:${userId}`;

    return `otpauth://totp/${encodeURIComponent(accountName)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
  }

  /**
   * Returns the matched 30-second time slice if token is valid within ±1 step, or null otherwise.
   */
  private findMatchingTotpSlice(token: string, secret: string, timestamp: number): number | null {
    try {
      if (!token || typeof token !== 'string' || !secret) {
        return null;
      }
      const tokenBuf = Buffer.from(token, 'utf8');
      const timeSlice = Math.floor(timestamp / (this.tokenWindow * 1000));

      for (let i = -1; i <= 1; i++) {
        const testSlice = timeSlice + i;
        const expectedToken = this.generateTOTPToken(secret, testSlice);
        const expectedBuf = Buffer.from(expectedToken, 'utf8');

        if (tokenBuf.length === expectedBuf.length && crypto.timingSafeEqual(tokenBuf, expectedBuf)) {
          return testSlice;
        }
      }

      return null;
    } catch (error) {
      logger.warn('TOTP token validation threw an unexpected error', {
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * Validates TOTP token against secret
   * @param timestamp - Timestamp in milliseconds (converted to 30-second slices)
   */
  validateTOTPToken(token: string, secret: string, timestamp: number): boolean {
    return this.findMatchingTotpSlice(token, secret, timestamp) !== null;
  }

  /**
   * Generates TOTP token for given time slice (RFC 6238 / RFC 4226)
   */
  generateTOTPToken(secret: string, timeSlice: number): string {
    const base32Chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    const secretUpper = secret.toUpperCase();
    let bits = 0;
    let value = 0;
    const secretBytes: number[] = [];

    for (const char of secretUpper) {
      const idx = base32Chars.indexOf(char);
      if (idx === -1) continue;
      value = (value << 5) | idx;
      bits += 5;

      if (bits >= 8) {
        secretBytes.push((value >>> (bits - 8)) & 0xff);
        bits -= 8;
      }
    }

    const timeBuffer = Buffer.alloc(8);
    timeBuffer.writeBigUInt64BE(BigInt(timeSlice));

    const hash = crypto.createHmac('sha1', Buffer.from(secretBytes))
      .update(timeBuffer)
      .digest();

    const offset = hash[hash.length - 1] & 0xf;
    const truncatedHash = hash.readUInt32BE(offset) & 0x7fffffff;
    const token = (truncatedHash % 1000000).toString().padStart(6, '0');

    return token;
  }

  async getAllMFASettings(userId: string) {
    const settings = await db.select()
      .from(mfaSettings)
      .where(eq(mfaSettings.userId, userId));
    return settings;
  }

  async getPasskeyCount(userId: string): Promise<number> {
    const [{ total }] = await db.select({ total: count() })
      .from(passkeyCredentials)
      .where(eq(passkeyCredentials.userId, userId));

    return Number(total ?? 0);
  }
}

export const mfaService = new MFAService();
