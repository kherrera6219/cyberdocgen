import crypto from 'crypto';
import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';

const ENCRYPTION_KEY_PATTERN = /^[a-fA-F0-9]{64}$/;
const SECRET_MIN_LENGTH = 32;
const SECRETS_DIRECTORY = 'security';
const SECRETS_FILENAME = 'backend-secrets.json';
const SAFE_STORAGE_PREFIX = 'SAFE_STORAGE_V2:';
const LEGACY_GCM_PREFIX = 'NATIVE_GCM:';
const LEGACY_DPAPI_PREFIX = 'DPAPI:';

export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface ResolveLocalBackendSecretsOptions {
  /**
   * OS-backed encryption adapter (Electron `safeStorage`).
   * Can be injected in Node unit tests for deterministic testing.
   */
  safeStorage?: SafeStorageAdapter;
  /**
   * When true (default in all non-test runtimes), fail closed if OS-backed
   * `safeStorage` encryption is unavailable or fails.
   */
  requireSafeStorage?: boolean;
}

export interface LocalBackendSecrets {
  encryptionKey: string;
  dataIntegritySecret: string;
  auditLogSecret: string;
  sessionSecret: string;
  source: 'environment' | 'file' | 'generated';
  path: string;
  migratedFromLegacy?: boolean;
}

interface PersistedLocalBackendSecretsV1 {
  version: 1;
  encryptionKey: string;
  dataIntegritySecret: string;
  auditLogSecret?: string;
  sessionSecret?: string;
  createdAt: string;
  updatedAt: string;
}

interface PersistedLocalBackendSecretsV2 {
  version: 2;
  encryptionKey: string;
  dataIntegritySecret: string;
  auditLogSecret: string;
  sessionSecret?: string;
  createdAt: string;
  updatedAt: string;
}

type PersistedLocalBackendSecrets =
  | PersistedLocalBackendSecretsV1
  | PersistedLocalBackendSecretsV2;

export interface LocalBackendSecretsLogger {
  info(message: string, data?: unknown): void;
  warn(message: string, data?: unknown): void;
}

function isTestEnvironment(): boolean {
  return process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
}

function tryLoadElectronSafeStorage(): SafeStorageAdapter | null {
  if (!process.versions || !('electron' in process.versions)) {
    return null;
  }

  try {
    const req = createRequire(import.meta.url);
    const electronModule = req('electron') as { safeStorage?: SafeStorageAdapter };
    if (
      electronModule?.safeStorage
      && typeof electronModule.safeStorage.isEncryptionAvailable === 'function'
      && typeof electronModule.safeStorage.encryptString === 'function'
      && typeof electronModule.safeStorage.decryptString === 'function'
    ) {
      return electronModule.safeStorage;
    }
  } catch {
    // Not running inside Electron runtime
  }

  return null;
}

/**
 * Legacy v1 machine-derived key used ONLY to read and migrate pre-existing
 * `NATIVE_GCM:` files into OS-backed `safeStorage` (`SAFE_STORAGE_V2:`).
 * Never used to encrypt new secrets.
 */
function getLegacyV1MachineDerivedKey(): Buffer {
  const seed = `${process.env.COMPUTERNAME || ''}:${process.env.USERDOMAIN || ''}:${process.env.USERNAME || ''}:${process.platform}`;
  return crypto.pbkdf2Sync(seed, 'CyberDocGen-Local-Hardware-Salt-v1', 100_000, 32, 'sha256');
}

function decryptLegacyV1Gcm(cipherText: string, logger?: LocalBackendSecretsLogger): string {
  const parts = cipherText.split(':');
  if (parts.length !== 4) {
    throw new Error('Malformed legacy NATIVE_GCM secrets payload');
  }

  const iv = Buffer.from(parts[1], 'hex');
  const authTag = Buffer.from(parts[2], 'hex');
  const encrypted = parts[3];
  const key = getLegacyV1MachineDerivedKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  let decrypted = decipher.update(encrypted, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  logger?.info('Decrypted legacy v1 local secrets store for safeStorage migration');
  return decrypted;
}

function encryptPayload(
  plainText: string,
  safeStorageAdapter: SafeStorageAdapter | null,
  requireSafeStorage: boolean,
  logger?: LocalBackendSecretsLogger,
): string {
  if (!safeStorageAdapter) {
    if (requireSafeStorage) {
      throw new Error(
        'OS-backed Electron safeStorage is unavailable; refusing to persist local backend secrets in plaintext.',
      );
    }
    return plainText;
  }

  let available = false;
  try {
    available = safeStorageAdapter.isEncryptionAvailable();
  } catch (error) {
    throw new Error(
      `Failed to query OS safeStorage availability; refusing to persist local backend secrets: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  if (!available) {
    throw new Error(
      'OS-backed safeStorage encryption is not available on this host; refusing to persist local backend secrets in plaintext.',
    );
  }

  try {
    const encryptedBuffer = safeStorageAdapter.encryptString(plainText);
    if (!Buffer.isBuffer(encryptedBuffer) || encryptedBuffer.length === 0) {
      throw new Error('safeStorage.encryptString returned an empty or invalid buffer');
    }
    logger?.info('Encrypted local backend secrets store using OS-backed safeStorage');
    return `${SAFE_STORAGE_PREFIX}${encryptedBuffer.toString('base64')}`;
  } catch (error) {
    // Fail closed: never fall back to plaintext when encryption fails.
    throw new Error(
      `Failed to encrypt local backend secrets with OS safeStorage: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

interface DecryptedSecretsResult {
  plainText: string;
  isLegacyFormat: boolean;
}

function decryptPayload(
  rawContent: string,
  safeStorageAdapter: SafeStorageAdapter | null,
  requireSafeStorage: boolean,
  logger?: LocalBackendSecretsLogger,
): DecryptedSecretsResult {
  if (rawContent.startsWith(SAFE_STORAGE_PREFIX)) {
    if (!safeStorageAdapter || !safeStorageAdapter.isEncryptionAvailable()) {
      throw new Error(
        'Local backend secrets are encrypted with OS safeStorage, but safeStorage is unavailable.',
      );
    }

    const base64Payload = rawContent.slice(SAFE_STORAGE_PREFIX.length).trim();
    if (!base64Payload) {
      throw new Error('Encrypted local backend secrets payload is empty.');
    }

    const encryptedBuffer = Buffer.from(base64Payload, 'base64');
    const plainText = safeStorageAdapter.decryptString(encryptedBuffer);
    return { plainText, isLegacyFormat: false };
  }

  if (rawContent.startsWith(LEGACY_GCM_PREFIX)) {
    const plainText = decryptLegacyV1Gcm(rawContent, logger);
    return { plainText, isLegacyFormat: true };
  }

  if (rawContent.startsWith(LEGACY_DPAPI_PREFIX)) {
    return { plainText: rawContent.slice(LEGACY_DPAPI_PREFIX.length), isLegacyFormat: true };
  }

  // Raw plaintext JSON (either a legacy v1 file awaiting migration or a Node unit test fixture).
  return {
    plainText: rawContent,
    isLegacyFormat: requireSafeStorage || safeStorageAdapter !== null,
  };
}

function normalizeEncryptionKey(rawValue: string | undefined): string | null {
  if (!rawValue) {
    return null;
  }

  const trimmed = rawValue.trim();
  return ENCRYPTION_KEY_PATTERN.test(trimmed) ? trimmed : null;
}

function normalizeSecret(rawValue: string | undefined): string | null {
  if (!rawValue) {
    return null;
  }

  const trimmed = rawValue.trim();
  return trimmed.length >= SECRET_MIN_LENGTH ? trimmed : null;
}

function isPersistedSecretsRecord(value: unknown): value is PersistedLocalBackendSecrets {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  if (candidate.version !== 1 && candidate.version !== 2) {
    return false;
  }

  const hasValidCore =
    typeof candidate.createdAt === 'string'
    && typeof candidate.updatedAt === 'string'
    && typeof candidate.encryptionKey === 'string'
    && typeof candidate.dataIntegritySecret === 'string'
    && ENCRYPTION_KEY_PATTERN.test(candidate.encryptionKey)
    && candidate.dataIntegritySecret.length >= SECRET_MIN_LENGTH;

  if (!hasValidCore) {
    return false;
  }

  if (candidate.sessionSecret !== undefined) {
    if (
      typeof candidate.sessionSecret !== 'string'
      || candidate.sessionSecret.length < SECRET_MIN_LENGTH
    ) {
      return false;
    }
  }

  if (candidate.version === 2) {
    return (
      typeof candidate.auditLogSecret === 'string'
      && candidate.auditLogSecret.length >= SECRET_MIN_LENGTH
    );
  }

  if (candidate.auditLogSecret !== undefined) {
    return (
      typeof candidate.auditLogSecret === 'string'
      && candidate.auditLogSecret.length >= SECRET_MIN_LENGTH
    );
  }

  return true;
}

interface ReadPersistedSecretsResult {
  record: PersistedLocalBackendSecrets | null;
  isLegacyFormat: boolean;
}

function readPersistedSecrets(
  secretsPath: string,
  safeStorageAdapter: SafeStorageAdapter | null,
  requireSafeStorage: boolean,
  logger?: LocalBackendSecretsLogger,
): ReadPersistedSecretsResult {
  if (!fs.existsSync(secretsPath)) {
    return { record: null, isLegacyFormat: false };
  }

  const rawContent = fs.readFileSync(secretsPath, 'utf8').trim();
  if (!rawContent) {
    logger?.warn('Local backend secrets file is empty; regenerating', { secretsPath });
    return { record: null, isLegacyFormat: false };
  }

  // If the file is already protected with safeStorage, fail closed on decryption failure
  // instead of silently overwriting the user's master keys.
  if (rawContent.startsWith(SAFE_STORAGE_PREFIX)) {
    const { plainText } = decryptPayload(rawContent, safeStorageAdapter, requireSafeStorage, logger);
    const parsed = JSON.parse(plainText) as unknown;
    if (!isPersistedSecretsRecord(parsed)) {
      throw new Error('Decrypted local backend secrets file is malformed.');
    }
    return { record: parsed, isLegacyFormat: false };
  }

  try {
    const { plainText, isLegacyFormat } = decryptPayload(
      rawContent,
      safeStorageAdapter,
      requireSafeStorage,
      logger,
    );
    const parsed = JSON.parse(plainText) as unknown;
    if (!isPersistedSecretsRecord(parsed)) {
      logger?.warn('Local backend secrets file is malformed; regenerating', { secretsPath });
      return { record: null, isLegacyFormat: false };
    }
    return {
      record: parsed,
      isLegacyFormat: isLegacyFormat || parsed.version === 1,
    };
  } catch (error) {
    logger?.warn('Failed to read legacy local backend secrets file; regenerating', {
      secretsPath,
      error: error instanceof Error ? error.message : String(error),
    });
    return { record: null, isLegacyFormat: false };
  }
}

function persistSecrets(
  secretsPath: string,
  payload: PersistedLocalBackendSecretsV2,
  safeStorageAdapter: SafeStorageAdapter | null,
  requireSafeStorage: boolean,
  logger?: LocalBackendSecretsLogger,
): void {
  const dir = path.dirname(secretsPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const rawJson = JSON.stringify(payload, null, 2);
  // Fail closed: encryption errors propagate out of persistSecrets instead of falling back to plaintext.
  const serialized = encryptPayload(rawJson, safeStorageAdapter, requireSafeStorage, logger);

  const tempPath = `${secretsPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tempPath, serialized, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tempPath, secretsPath);
  } catch (error) {
    try {
      if (fs.existsSync(tempPath)) {
        fs.unlinkSync(tempPath);
      }
    } catch {
      // Best-effort cleanup of temp file
    }
    throw error;
  }
}

export function resolveLocalBackendSecrets(
  userDataPath: string,
  logger?: LocalBackendSecretsLogger,
  options?: ResolveLocalBackendSecretsOptions,
): LocalBackendSecrets {
  const secretsPath = path.join(path.resolve(userDataPath), SECRETS_DIRECTORY, SECRETS_FILENAME);
  const safeStorageAdapter = options?.safeStorage ?? tryLoadElectronSafeStorage();
  const requireSafeStorage =
    options?.requireSafeStorage ?? (options?.safeStorage !== undefined || !isTestEnvironment());

  const { record: existing, isLegacyFormat } = readPersistedSecrets(
    secretsPath,
    safeStorageAdapter,
    requireSafeStorage,
    logger,
  );

  const rawEnvEncryptionKey = process.env.ENCRYPTION_KEY;
  const rawEnvIntegritySecret = process.env.DATA_INTEGRITY_SECRET;
  const rawEnvAuditLogSecret = process.env.AUDIT_LOG_SECRET;
  const rawEnvSessionSecret = process.env.SESSION_SECRET;

  const envEncryptionKey = normalizeEncryptionKey(rawEnvEncryptionKey);
  const envIntegritySecret = normalizeSecret(rawEnvIntegritySecret);
  const envAuditLogSecret = normalizeSecret(rawEnvAuditLogSecret);
  const envSessionSecret = normalizeSecret(rawEnvSessionSecret);

  if (rawEnvEncryptionKey && !envEncryptionKey) {
    logger?.warn('Ignoring invalid ENCRYPTION_KEY for local desktop runtime; using persisted/generated key');
  }
  if (rawEnvIntegritySecret && !envIntegritySecret) {
    logger?.warn('Ignoring invalid DATA_INTEGRITY_SECRET for local desktop runtime; using persisted/generated secret');
  }
  if (rawEnvAuditLogSecret && !envAuditLogSecret) {
    logger?.warn('Ignoring invalid AUDIT_LOG_SECRET for local desktop runtime; using persisted/generated secret');
  }
  if (rawEnvSessionSecret && !envSessionSecret) {
    logger?.warn('Ignoring invalid SESSION_SECRET for local desktop runtime; using persisted/generated secret');
  }

  const generatedEncryptionKey = !envEncryptionKey && !existing?.encryptionKey;
  const generatedIntegritySecret = !envIntegritySecret && !existing?.dataIntegritySecret;

  const encryptionKey = envEncryptionKey ?? existing?.encryptionKey ?? crypto.randomBytes(32).toString('hex');
  const dataIntegritySecret =
    envIntegritySecret ?? existing?.dataIntegritySecret ?? crypto.randomBytes(48).toString('hex');
  const auditLogSecret =
    envAuditLogSecret ?? existing?.auditLogSecret ?? crypto.randomBytes(32).toString('hex');
  const sessionSecret =
    envSessionSecret ?? existing?.sessionSecret ?? crypto.randomBytes(32).toString('hex');

  const nowIso = new Date().toISOString();
  const record: PersistedLocalBackendSecretsV2 = {
    version: 2,
    encryptionKey,
    dataIntegritySecret,
    auditLogSecret,
    sessionSecret,
    createdAt: existing?.createdAt ?? nowIso,
    updatedAt: nowIso,
  };

  const shouldPersist =
    !existing
    || isLegacyFormat
    || existing.version !== 2
    || existing.encryptionKey !== record.encryptionKey
    || existing.dataIntegritySecret !== record.dataIntegritySecret
    || existing.auditLogSecret !== record.auditLogSecret
    || existing.sessionSecret !== record.sessionSecret;

  if (shouldPersist) {
    persistSecrets(secretsPath, record, safeStorageAdapter, requireSafeStorage, logger);
    if (isLegacyFormat) {
      logger?.info('Migrated legacy v1 local backend secrets store to safeStorage v2 format', {
        secretsPath,
      });
    }
  }

  const source: LocalBackendSecrets['source'] =
    envEncryptionKey && envIntegritySecret
      ? 'environment'
      : (generatedEncryptionKey || generatedIntegritySecret ? 'generated' : 'file');

  logger?.info('Resolved local backend secrets for desktop runtime', {
    source,
    secretsPath,
    encrypted: safeStorageAdapter !== null,
    migratedFromLegacy: isLegacyFormat,
  });

  return {
    encryptionKey,
    dataIntegritySecret,
    auditLogSecret,
    sessionSecret,
    source,
    path: secretsPath,
    migratedFromLegacy: isLegacyFormat,
  };
}
