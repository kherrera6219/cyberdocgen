/**
 * Windows Credential Manager Secrets Provider
 *
 * Local mode secrets implementation using Windows Credential Manager (optional `keytar`)
 * with an explicit extension point (`ILocalSecretsDelegate`) for migrating to Electron
 * `safeStorage` or an enterprise KMS provider (note: upstream `keytar` is archived).
 *
 * Security:
 * - Environment variable fallback is disabled by default unless ALLOW_ENV_SECRET_FALLBACK=true
 * - Secret values are NEVER written to logs or error messages
 */

import type { ISecretsProvider } from '../interfaces';
import { logger } from '../../utils/logger';

const SERVICE_NAME = 'CyberDocGen';
const VALID_KEY_REGEX = /^[A-Za-z0-9_.-]{1,128}$/;

export const LLM_API_KEYS = {
  OPENAI: 'openai-api-key',
  ANTHROPIC: 'anthropic-api-key',
  GOOGLE_AI: 'google-ai-api-key',
} as const;

/**
 * Extension point for Electron `safeStorage` or enterprise KMS delegation
 * to replace legacy native `keytar` bindings.
 */
export interface ILocalSecretsDelegate {
  readonly name: string;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
  listKeys(): Promise<string[]>;
}

export class WindowsCredentialManagerProvider implements ISecretsProvider {
  private isKeytarAvailable: boolean = false;
  private keytar: any = null;
  private delegate: ILocalSecretsDelegate | null = null;
  private initPromise: Promise<void>;

  constructor(delegate?: ILocalSecretsDelegate) {
    this.delegate = delegate ?? null;
    this.initPromise = this.delegate ? Promise.resolve() : this.initKeytar();
  }

  /**
   * Registers an alternative OS/KMS secret delegate (e.g., Electron `safeStorage`).
   */
  registerDelegate(delegate: ILocalSecretsDelegate): void {
    this.delegate = delegate;
    logger.info('[WindowsCredentialManagerProvider] Registered secrets delegate', {
      delegate: delegate.name,
    });
  }

  private async initKeytar(): Promise<void> {
    try {
      const keytarModule = await import('keytar');
      this.keytar = keytarModule.default || keytarModule;
      this.isKeytarAvailable = Boolean(this.keytar?.getPassword && this.keytar?.setPassword);
      if (this.isKeytarAvailable) {
        logger.debug('[WindowsCredentialManagerProvider] Initialized keytar backend');
      }
    } catch (error) {
      logger.warn('[WindowsCredentialManagerProvider] Native keytar unavailable', {
        reason: error instanceof Error ? error.message : 'module unavailable',
      });
      this.isKeytarAvailable = false;
    }
  }

  private async ensureInitialized(): Promise<void> {
    await this.initPromise;
  }

  private allowEnvironmentFallback(): boolean {
    return process.env.ALLOW_ENV_SECRET_FALLBACK === 'true';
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
    if (typeof value !== 'string' || value.length === 0) {
      throw new Error('Secret value must be a non-empty string');
    }

    if (this.delegate) {
      await this.delegate.set(validKey, value);
      return;
    }

    await this.ensureInitialized();

    if (!this.isKeytarAvailable) {
      throw new Error(
        'Windows Credential Manager is unavailable. Register an Electron safeStorage/KMS delegate or install native Windows credential support.'
      );
    }

    try {
      await this.keytar.setPassword(SERVICE_NAME, validKey, value);
      logger.debug(`[WindowsCredentialManagerProvider] Stored secret key: ${validKey}`);
    } catch (error) {
      logger.error('[WindowsCredentialManagerProvider] Failed to store secret', {
        key: validKey,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw new Error('Failed to store secret in Windows Credential Manager');
    }
  }

  async get(key: string): Promise<string | null> {
    const validKey = this.validateKey(key);

    if (this.delegate) {
      return await this.delegate.get(validKey);
    }

    await this.ensureInitialized();

    if (!this.isKeytarAvailable) {
      if (!this.allowEnvironmentFallback()) {
        logger.warn(
          '[WindowsCredentialManagerProvider] Credential store unavailable and ALLOW_ENV_SECRET_FALLBACK is disabled; denying secret access',
          { key: validKey }
        );
        return null;
      }

      const envCandidates = [
        validKey.toUpperCase().replace(/-/g, '_'),
        validKey === LLM_API_KEYS.OPENAI ? 'OPENAI_API_KEY' : null,
        validKey === LLM_API_KEYS.ANTHROPIC ? 'ANTHROPIC_API_KEY' : null,
        validKey === LLM_API_KEYS.GOOGLE_AI ? 'GOOGLE_GENERATIVE_AI_KEY' : null,
        validKey === LLM_API_KEYS.GOOGLE_AI ? 'GEMINI_API_KEY' : null,
      ].filter((candidate): candidate is string => Boolean(candidate));

      for (const envKey of envCandidates) {
        const envEntry = Object.entries(process.env).find(([name]) => name === envKey);
        const value = envEntry?.[1];
        if (value) {
          logger.debug(`[WindowsCredentialManagerProvider] Retrieved secret via env fallback: ${validKey}`);
          return value;
        }
      }

      return null;
    }

    try {
      const value = await this.keytar.getPassword(SERVICE_NAME, validKey);
      if (value) {
        logger.debug(`[WindowsCredentialManagerProvider] Retrieved secret key: ${validKey}`);
      }
      return value ?? null;
    } catch (error) {
      logger.error('[WindowsCredentialManagerProvider] Failed to retrieve secret', {
        key: validKey,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      return null;
    }
  }

  async delete(key: string): Promise<void> {
    const validKey = this.validateKey(key);

    if (this.delegate) {
      await this.delegate.delete(validKey);
      return;
    }

    await this.ensureInitialized();

    if (!this.isKeytarAvailable) {
      logger.debug(`[WindowsCredentialManagerProvider] Credential store unavailable; cannot delete key: ${validKey}`);
      return;
    }

    try {
      const deleted = await this.keytar.deletePassword(SERVICE_NAME, validKey);
      logger.debug(
        deleted
          ? `[WindowsCredentialManagerProvider] Deleted secret key: ${validKey}`
          : `[WindowsCredentialManagerProvider] Secret key not found: ${validKey}`
      );
    } catch (error) {
      logger.error('[WindowsCredentialManagerProvider] Failed to delete secret', {
        key: validKey,
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      throw new Error('Failed to delete secret from Windows Credential Manager');
    }
  }

  async listKeys(): Promise<string[]> {
    if (this.delegate) {
      return await this.delegate.listKeys();
    }

    await this.ensureInitialized();

    if (!this.isKeytarAvailable) {
      return [];
    }

    try {
      const credentials = await this.keytar.findCredentials(SERVICE_NAME);
      return credentials.map((c: { account: string }) => c.account);
    } catch (error) {
      logger.error('[WindowsCredentialManagerProvider] Failed to list secret keys', {
        error: error instanceof Error ? error.message : 'Unknown error',
      });
      return [];
    }
  }

  async hasKey(key: string): Promise<boolean> {
    const value = await this.get(key);
    return value !== null && value.length > 0;
  }

  async getConfiguredProviders(): Promise<string[]> {
    const configured: string[] = [];

    for (const [provider, keyName] of Object.entries(LLM_API_KEYS)) {
      if (await this.hasKey(keyName)) {
        configured.push(provider);
      }
    }

    return configured;
  }

  isAvailable(): boolean {
    return Boolean(this.delegate) || this.isKeytarAvailable;
  }
}
