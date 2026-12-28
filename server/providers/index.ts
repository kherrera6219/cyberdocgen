/**
 * Provider Factory
 *
 * Creates the appropriate provider implementations based on deployment mode.
 * This is the ONLY module that should instantiate providers directly.
 */

import { getRuntimeConfig } from '../config/runtime';
import type { Providers } from './interfaces';
import { logger } from '../utils/logger';

/**
 * Create all providers based on current deployment mode
 */
export async function createProviders(): Promise<Providers> {
  const config = getRuntimeConfig();

  logger.debug(`Creating providers for ${config.mode} mode...`);

  const providers: Providers = {
    db: await createDbProvider(),
    storage: await createStorageProvider(),
    secrets: await createSecretsProvider(),
    auth: await createAuthProvider(),
  };

  logger.debug('All providers created successfully');

  return providers;
}

/**
 * Create database provider
 * - Cloud mode ('postgres') -> PostgresDbProvider (pg.Pool + drizzle-orm/node-postgres)
 * - Local mode ('pglite')   -> PgliteDbProvider (embedded PGlite + pgvector)
 */
async function createDbProvider() {
  const config = getRuntimeConfig();

  if (config.database.type === 'postgres') {
    const connectionString = config.database.connection || process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error(
        '[Providers] DATABASE_URL is required when database.type is "postgres" (cloud mode).'
      );
    }
    const { PostgresDbProvider } = await import('./db/postgres');
    return new PostgresDbProvider(connectionString, config.database.migrationsPath);
  }

  if (config.database.type === 'pglite') {
    const { PgliteDbProvider } = await import('./db/pglite');
    const dataDir = config.database.dataDir || 'local-data/pgdata';
    return new PgliteDbProvider(dataDir, config.database.migrationsPath);
  }

  throw new Error(
    `[Providers] Unsupported database type "${config.database.type}". Supported providers: "postgres", "pglite".`
  );
}

/**
 * Create storage provider
 */
async function createStorageProvider() {
  const config = getRuntimeConfig();

  if (config.storage.type === 'local') {
    const { LocalFsStorageProvider } = await import('./storage/localFs');
    return new LocalFsStorageProvider(config.storage.basePath!);
  }

  // Default: Cloud storage
  const { CloudStorageProvider } = await import('./storage/cloud');
  return new CloudStorageProvider(config.storage.bucket!);
}

/**
 * Create secrets provider
 */
async function createSecretsProvider() {
  const config = getRuntimeConfig();

  if (config.secrets.provider === 'windows-credential-manager') {
    const { WindowsCredentialManagerProvider } = await import('./secrets/windowsCredMan');
    return new WindowsCredentialManagerProvider();
  }

  // Default: Environment variables (cloud mode)
  const { EnvironmentSecretsProvider } = await import('./secrets/environment');
  return new EnvironmentSecretsProvider();
}

/**
 * Create auth provider
 */
async function createAuthProvider() {
  const config = getRuntimeConfig();

  if (config.auth.provider === 'bypass') {
    const { LocalAuthBypassProvider } = await import('./auth/localBypass');
    return new LocalAuthBypassProvider();
  }

  // Default: Entra ID (cloud mode)
  const { EntraIdAuthProvider } = await import('./auth/entraId');
  return new EntraIdAuthProvider();
}

// Singleton instance + single-flight initialization promise (prevents concurrent cold-start races)
let _providers: Providers | null = null;
let _providersPromise: Promise<Providers> | null = null;

/**
 * Get providers singleton with single-flight promise deduplication.
 * Automatically resets in-flight promise on initialization failure so retries succeed.
 */
export async function getProviders(): Promise<Providers> {
  if (_providers) {
    return _providers;
  }

  if (_providersPromise) {
    return _providersPromise;
  }

  _providersPromise = createProviders()
    .then((providers) => {
      _providers = providers;
      return providers;
    })
    .catch((error) => {
      _providersPromise = null;
      throw error;
    });

  return _providersPromise;
}

/**
 * Reset providers (useful for testing)
 * @internal
 */
export async function _resetProviders(): Promise<void> {
  const current = _providers;
  _providers = null;
  _providersPromise = null;

  if (current?.db) {
    await current.db.close();
  }
}
