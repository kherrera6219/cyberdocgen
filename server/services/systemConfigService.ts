import { eq } from 'drizzle-orm';
import { db } from '../db';
import { systemConfigurations } from '@shared/schema';
import { encryptionService, DataClassification, type EncryptedData } from './encryption';
import { auditService, AuditAction, RiskLevel } from './auditService';
import { logger } from '../utils/logger';

export interface OAuthCredentials {
  clientId: string;
  clientSecret: string;
}

export interface PDFDefaults {
  defaultEncryptionLevel: 'RC4_40' | 'RC4_128' | 'AES128' | 'AES256';
  defaultAllowPrinting: boolean;
  defaultAllowCopying: boolean;
  defaultAllowModifying: boolean;
  defaultAllowAnnotations: boolean;
  defaultWatermarkText: string;
  defaultWatermarkOpacity: number;
}

export interface ConfigActorContext {
  userId?: string;
  ipAddress?: string;
}

function isEncryptedEnvelope(value: unknown): value is EncryptedData {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as EncryptedData).encryptedValue === 'string' &&
    typeof (value as EncryptedData).iv === 'string'
  );
}

export class SystemConfigService {
  /**
   * Get OAuth credentials for a provider
   */
  async getOAuthCredentials(provider: 'google' | 'microsoft'): Promise<OAuthCredentials | null> {
    try {
      const config = await db.query.systemConfigurations.findFirst({
        where: eq(systemConfigurations.configKey, `oauth_${provider}`),
      });

      if (!config || !config.isActive) {
        return null;
      }

      const encryptedData = JSON.parse(config.configValueEncrypted);
      const decryptedValue = await encryptionService.decryptSensitiveField(encryptedData, DataClassification.RESTRICTED);
      const credentials = JSON.parse(decryptedValue);

      return {
        clientId: credentials.clientId,
        clientSecret: credentials.clientSecret,
      };
    } catch (error: any) {
      logger.error(`Failed to get ${provider} OAuth credentials`, { error: error.message });
      return null;
    }
  }

  /**
   * Set OAuth credentials for a provider
   */
  async setOAuthCredentials(
    provider: 'google' | 'microsoft',
    credentials: OAuthCredentials,
    userId: string,
    ipAddress: string
  ): Promise<boolean> {
    try {
      const configKey = `oauth_${provider}`;
      const credentialsJson = JSON.stringify(credentials);

      const encryptedData = await encryptionService.encryptSensitiveField(
        credentialsJson,
        DataClassification.RESTRICTED
      );
      const encryptedValue = JSON.stringify(encryptedData);

      await db.insert(systemConfigurations)
        .values({
          configKey,
          configType: 'oauth',
          configValueEncrypted: encryptedValue,
          description: `OAuth 2.0 credentials for ${provider} integration`,
          isActive: true,
          createdBy: userId,
          updatedBy: userId,
        })
        .onConflictDoUpdate({
          target: systemConfigurations.configKey,
          set: {
            configValueEncrypted: encryptedValue,
            updatedBy: userId,
            updatedAt: new Date(),
          },
        });

      await auditService.logAuditEvent({
        userId,
        action: AuditAction.UPDATE,
        resourceType: 'oauth_credentials',
        resourceId: configKey,
        ipAddress,
        riskLevel: RiskLevel.HIGH,
        additionalContext: {
          provider,
          action: 'oauth_credentials_updated',
          adminAction: true,
        },
      });

      logger.info(`OAuth credentials updated for ${provider}`, {
        provider,
        userId,
        configKey,
      });

      return true;
    } catch (error: any) {
      logger.error(`Failed to set ${provider} OAuth credentials`, {
        error: error.message,
        provider,
        userId,
      });
      return false;
    }
  }

  /**
   * Get PDF security defaults
   */
  async getPDFDefaults(): Promise<PDFDefaults> {
    try {
      const config = await db.query.systemConfigurations.findFirst({
        where: eq(systemConfigurations.configKey, 'pdf_defaults'),
      });

      if (!config || !config.isActive) {
        return {
          defaultEncryptionLevel: 'AES256',
          defaultAllowPrinting: false,
          defaultAllowCopying: false,
          defaultAllowModifying: false,
          defaultAllowAnnotations: false,
          defaultWatermarkText: 'CONFIDENTIAL',
          defaultWatermarkOpacity: 0.3,
        };
      }

      const encryptedData = JSON.parse(config.configValueEncrypted);
      const decryptedValue = await encryptionService.decryptSensitiveField(encryptedData, DataClassification.INTERNAL);
      return JSON.parse(decryptedValue);
    } catch (error: any) {
      logger.error('Failed to get PDF defaults', { error: error.message });

      return {
        defaultEncryptionLevel: 'AES256',
        defaultAllowPrinting: false,
        defaultAllowCopying: false,
        defaultAllowModifying: false,
        defaultAllowAnnotations: false,
        defaultWatermarkText: 'CONFIDENTIAL',
        defaultWatermarkOpacity: 0.3,
      };
    }
  }

  /**
   * Set PDF security defaults
   */
  async setPDFDefaults(
    defaults: PDFDefaults,
    userId: string,
    ipAddress: string
  ): Promise<boolean> {
    try {
      const configKey = 'pdf_defaults';
      const defaultsJson = JSON.stringify(defaults);

      const encryptedData = await encryptionService.encryptSensitiveField(
        defaultsJson,
        DataClassification.INTERNAL
      );
      const encryptedValue = JSON.stringify(encryptedData);

      await db.insert(systemConfigurations)
        .values({
          configKey,
          configType: 'security',
          configValueEncrypted: encryptedValue,
          description: 'Default PDF security settings for new documents',
          isActive: true,
          createdBy: userId,
          updatedBy: userId,
        })
        .onConflictDoUpdate({
          target: systemConfigurations.configKey,
          set: {
            configValueEncrypted: encryptedValue,
            updatedBy: userId,
            updatedAt: new Date(),
          },
        });

      await auditService.logAuditEvent({
        userId,
        action: AuditAction.UPDATE,
        resourceType: 'pdf_defaults',
        resourceId: configKey,
        ipAddress,
        riskLevel: RiskLevel.MEDIUM,
        additionalContext: {
          action: 'pdf_defaults_updated',
          defaults,
          adminAction: true,
        },
      });

      logger.info('PDF defaults updated', {
        userId,
        configKey,
        defaults,
      });

      return true;
    } catch (error: any) {
      logger.error('Failed to set PDF defaults', {
        error: error.message,
        userId,
      });
      return false;
    }
  }

  /**
   * Check if OAuth provider is configured
   */
  async isOAuthConfigured(provider: 'google' | 'microsoft'): Promise<boolean> {
    try {
      const credentials = await this.getOAuthCredentials(provider);
      return !!(credentials?.clientId && credentials?.clientSecret);
    } catch (error: any) {
      logger.error(`Failed to check ${provider} OAuth configuration`, { error: error.message });
      return false;
    }
  }

  /**
   * Get masked OAuth settings for UI display
   */
  async getOAuthSettingsForUI() {
    try {
      const [googleConfigured, microsoftConfigured] = await Promise.all([
        this.isOAuthConfigured('google'),
        this.isOAuthConfigured('microsoft'),
      ]);

      let googleClientId = '';
      let microsoftClientId = '';

      if (googleConfigured) {
        const googleCreds = await this.getOAuthCredentials('google');
        if (googleCreds?.clientId) {
          googleClientId = googleCreds.clientId.substring(0, 8) + '...';
        }
      }

      if (microsoftConfigured) {
        const microsoftCreds = await this.getOAuthCredentials('microsoft');
        if (microsoftCreds?.clientId) {
          microsoftClientId = microsoftCreds.clientId.substring(0, 8) + '...';
        }
      }

      return {
        googleConfigured,
        microsoftConfigured,
        googleClientId,
        microsoftClientId,
      };
    } catch (error: any) {
      logger.error('Failed to get OAuth settings for UI', { error: error.message });
      return {
        googleConfigured: false,
        microsoftConfigured: false,
        googleClientId: '',
        microsoftClientId: '',
      };
    }
  }

  // ─── Encrypted Generic Config Accessors (LDAP, GitHub PATs, etc.) ──────────

  /**
   * Get a generic configuration value by key, decrypting from `configValueEncrypted`.
   * Includes automatic one-time migration fallback for legacy plaintext rows stored in `description`.
   */
  async get(configKey: string): Promise<Record<string, any> | null> {
    try {
      const key = `generic_${configKey}`;
      const config = await db.query.systemConfigurations.findFirst({
        where: eq(systemConfigurations.configKey, key),
      });
      if (!config || !config.isActive) return null;

      // Primary path: decrypt AES-256-GCM envelope from configValueEncrypted
      if (config.configValueEncrypted && config.configValueEncrypted !== '{}') {
        const parsed = JSON.parse(config.configValueEncrypted);
        if (isEncryptedEnvelope(parsed)) {
          const decrypted = await encryptionService.decryptSensitiveField(
            parsed,
            DataClassification.RESTRICTED
          );
          return JSON.parse(decrypted);
        }
      }

      // Legacy fallback: plaintext JSON previously stored in `description` — migrate immediately
      if (config.description && config.description.trim().startsWith('{')) {
        const legacyValue = JSON.parse(config.description) as Record<string, any>;
        logger.warn(
          `[SystemConfigService] Legacy plaintext configuration detected for '${configKey}'; migrating to AES-256-GCM encryption`
        );
        try {
          await this.set(configKey, legacyValue, {
            userId: config.updatedBy || config.createdBy || 'system',
            ipAddress: '127.0.0.1',
          });
        } catch (migrationErr) {
          logger.warn(
            `[SystemConfigService] Deferred migration of legacy config '${configKey}'`,
            { error: migrationErr instanceof Error ? migrationErr.message : String(migrationErr) }
          );
        }
        return legacyValue;
      }

      return null;
    } catch (error: any) {
      logger.error(`[SystemConfigService] Failed to get config '${configKey}':`, { error: error.message });
      return null;
    }
  }

  /**
   * Set a generic configuration value by key.
   * Always encrypts the entire payload with AES-256-GCM (DataClassification.RESTRICTED)
   * into `configValueEncrypted`, clears any plaintext from `description`, and audits the mutation.
   */
  async set(
    configKey: string,
    value: Record<string, any>,
    actorOrUserId?: ConfigActorContext | string,
    ipAddressArg?: string
  ): Promise<void> {
    try {
      const key = `generic_${configKey}`;
      const actor: ConfigActorContext =
        typeof actorOrUserId === 'string'
          ? { userId: actorOrUserId, ipAddress: ipAddressArg }
          : (actorOrUserId ?? {});
      const actorUserId = actor.userId || 'system';
      const actorIp = actor.ipAddress || ipAddressArg || '127.0.0.1';

      const json = JSON.stringify(value);
      const encryptedEnvelope = await encryptionService.encryptSensitiveField(
        json,
        DataClassification.RESTRICTED
      );
      const encryptedValue = JSON.stringify(encryptedEnvelope);
      const safeDescription = `Encrypted system configuration (${configKey})`;

      await db.insert(systemConfigurations)
        .values({
          configKey: key,
          configType: 'custom',
          configValueEncrypted: encryptedValue,
          description: safeDescription,
          isActive: true,
          createdBy: actorUserId,
          updatedBy: actorUserId,
        })
        .onConflictDoUpdate({
          target: systemConfigurations.configKey,
          set: {
            configValueEncrypted: encryptedValue,
            description: safeDescription,
            isActive: true,
            updatedBy: actorUserId,
            updatedAt: new Date(),
          },
        });

      await auditService.logAuditEvent({
        userId: actor.userId ?? undefined,
        action: AuditAction.UPDATE,
        resourceType: 'system_config',
        resourceId: key,
        ipAddress: actorIp,
        riskLevel: RiskLevel.HIGH,
        additionalContext: {
          configKey,
          encrypted: true,
        },
      });
    } catch (error: any) {
      logger.error(`[SystemConfigService] Failed to set config '${configKey}':`, { error: error.message });
      throw error;
    }
  }

  /**
   * Delete a generic configuration by key.
   */
  async delete(
    configKey: string,
    actorOrUserId?: ConfigActorContext | string,
    ipAddressArg?: string
  ): Promise<void> {
    try {
      const key = `generic_${configKey}`;
      const actor: ConfigActorContext =
        typeof actorOrUserId === 'string'
          ? { userId: actorOrUserId, ipAddress: ipAddressArg }
          : (actorOrUserId ?? {});

      await db.delete(systemConfigurations)
        .where(eq(systemConfigurations.configKey, key));

      await auditService.logAuditEvent({
        userId: actor.userId ?? undefined,
        action: AuditAction.DELETE,
        resourceType: 'system_config',
        resourceId: key,
        ipAddress: actor.ipAddress || ipAddressArg || '127.0.0.1',
        riskLevel: RiskLevel.HIGH,
        additionalContext: { configKey },
      });
    } catch (error: any) {
      logger.error(`[SystemConfigService] Failed to delete config '${configKey}':`, { error: error.message });
      throw error;
    }
  }

  /**
   * Delete OAuth configuration
   */
  async deleteOAuthCredentials(
    provider: 'google' | 'microsoft',
    userId: string,
    ipAddress: string
  ): Promise<boolean> {
    try {
      const configKey = `oauth_${provider}`;

      const result = await db.delete(systemConfigurations)
        .where(eq(systemConfigurations.configKey, configKey));

      if (((result as any).rowCount ?? 0) === 0) {
        return false;
      }

      await auditService.logAuditEvent({
        userId,
        action: AuditAction.DELETE,
        resourceType: 'oauth_credentials',
        resourceId: configKey,
        ipAddress,
        riskLevel: RiskLevel.HIGH,
        additionalContext: {
          provider,
          action: 'oauth_credentials_deleted',
          adminAction: true,
        },
      });

      logger.info(`OAuth credentials deleted for ${provider}`, {
        provider,
        userId,
        configKey,
      });

      return true;
    } catch (error: any) {
      logger.error(`Failed to delete ${provider} OAuth credentials`, {
        error: error.message,
        provider,
        userId,
      });
      return false;
    }
  }
}

export const systemConfigService = new SystemConfigService();
