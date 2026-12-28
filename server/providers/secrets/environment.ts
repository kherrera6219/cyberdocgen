/**
 * Environment Secrets Provider
 *
 * Cloud mode secrets implementation backed by process environment variables,
 * with a clean extension hook (`IKmsSecretsBackend`) for external enterprise
 * secret managers (AWS Secrets Manager, GCP Secret Manager, Azure Key Vault,
 * HashiCorp Vault).
 *
 * Default behavior without an external KMS backend is read-only.
 */

import type { ISecretsProvider } from '../interfaces';
import { logger } from '../../utils/logger';

/**
 * Extension point for enterprise cloud KMS / Secrets Manager backends.
 * Implement and register via `EnvironmentSecretsProvider.registerKmsBackend(...)`
 * to enable runtime secret rotation, storage, and retrieval in cloud deployments.
 */
export interface IKmsSecretsBackend {
  readonly name: string;
  getSecret(key: string): Promise<string | null>;
  setSecret(key: string, value: string): Promise<void>;
  deleteSecret(key: string): Promise<void>;
  listSecretKeys(): Promise<string[]>;
}

const VALID_KEY_REGEX = /^[A-Za-z0-9_.-]{1,128}$/;

export class EnvironmentSecretsProvider implements ISecretsProvider {
  private static SECRET_PATTERNS = [
    'API_KEY',
    'SECRET',
    'TOKEN',
    'PASSWORD',
    'PRIVATE_KEY',
    'OPENAI',
    'ANTHROPIC',
    'GOOGLE_AI',
  ];

  private kmsBackend: IKmsSecretsBackend | null = null;

  /**
   * Registers an external cloud KMS / Secrets Manager backend.
   */
  registerKmsBackend(backend: IKmsSecretsBackend): void {
    this.kmsBackend = backend;
    logger.info('[EnvironmentSecretsProvider] Registered external KMS secrets backend', {
      backend: backend.name,
    });
  }

  private validateKey(key: string): string {
    const trimmed = (key || '').trim();
    if (!trimmed || !VALID_KEY_REGEX.test(trimmed)) {
      throw new Error('Invalid secret key name');
    }
    return trimmed;
  }

  async set(key: string, value: string): Promise<void> {
    const validKey = this.validateKey(key);
    if (this.kmsBackend) {
      await this.kmsBackend.setSecret(validKey, value);
      return;
    }

    logger.warn(
      `[EnvironmentSecretsProvider] Runtime secret mutation is unsupported without a registered KMS backend; set "${validKey}" via deployment secret manager.`
    );
    throw new Error(
      'EnvironmentSecretsProvider is read-only; configure a KMS secrets backend or set secrets via deployment configuration.'
    );
  }

  async get(key: string): Promise<string | null> {
    const validKey = this.validateKey(key);

    if (this.kmsBackend) {
      try {
        const kmsValue = await this.kmsBackend.getSecret(validKey);
        if (kmsValue !== null) {
          return kmsValue;
        }
      } catch (error) {
        logger.error('[EnvironmentSecretsProvider] External KMS secret lookup failed', {
          key: validKey,
          backend: this.kmsBackend.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const envEntry = Object.entries(process.env).find(([envKey]) => envKey === validKey);
    const value = envEntry?.[1];

    if (!value) {
      logger.debug(`[EnvironmentSecretsProvider] Key "${validKey}" not found`);
      return null;
    }

    return value;
  }

  async delete(key: string): Promise<void> {
    const validKey = this.validateKey(key);
    if (this.kmsBackend) {
      await this.kmsBackend.deleteSecret(validKey);
      return;
    }

    logger.warn(
      `[EnvironmentSecretsProvider] Runtime secret deletion is unsupported without a registered KMS backend; remove "${validKey}" via deployment secret manager.`
    );
    throw new Error(
      'EnvironmentSecretsProvider is read-only; configure a KMS secrets backend or remove secrets via deployment configuration.'
    );
  }

  async listKeys(): Promise<string[]> {
    const envKeys = Object.keys(process.env).filter((key) =>
      EnvironmentSecretsProvider.SECRET_PATTERNS.some((pattern) =>
        key.toUpperCase().includes(pattern)
      )
    );

    if (this.kmsBackend) {
      try {
        const kmsKeys = await this.kmsBackend.listSecretKeys();
        return Array.from(new Set([...envKeys, ...kmsKeys]));
      } catch (error) {
        logger.warn('[EnvironmentSecretsProvider] Failed to list keys from external KMS backend', {
          backend: this.kmsBackend.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return envKeys;
  }
}
