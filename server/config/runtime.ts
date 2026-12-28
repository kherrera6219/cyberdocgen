/**
 * Runtime Configuration Module
 *
 * Centralized configuration for dual-mode deployment:
 * - CLOUD mode: Multi-tenant web app (PostgreSQL, cloud storage, SSO)
 * - LOCAL mode: Windows 11 desktop app (PGlite embedded Postgres + pgvector, local filesystem, no login)
 *
 * This is the ONLY module that should directly read DEPLOYMENT_MODE.
 * All feature code should use the exported functions instead.
 */

import { logger } from '../utils/logger';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { networkSettingsManager } from './networkSettings';

export type DeploymentMode = 'cloud' | 'local';

export interface RuntimeConfig {
  mode: DeploymentMode;
  server: {
    host: string;
    port: number;
    baseUrl: string;
  };
  database: {
    type: 'postgres' | 'sqlite' | 'pglite';
    connection?: string; // Postgres connection string
    filePath?: string;   // SQLite file path (legacy)
    dataDir?: string;    // PGlite data directory
    migrationsPath?: string;
  };
  storage: {
    type: 'cloud' | 'local';
    bucket?: string;     // Cloud storage bucket
    basePath?: string;   // Local filesystem path
  };
  auth: {
    enabled: boolean;
    provider: 'entra-id' | 'bypass';
  };
  secrets: {
    provider: 'environment' | 'windows-credential-manager';
  };
  features: {
    organizationManagement: boolean;
    userManagement: boolean;
    multiTenant: boolean;
    sso: boolean;
    mfa: boolean;
  };
}

function parseValidPort(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
    return parsed;
  }
  return fallback;
}

/**
 * Get deployment mode from environment variable.
 * Defaults to 'cloud' if not specified.
 */
function getDeploymentMode(): DeploymentMode {
  const rawMode = process.env.DEPLOYMENT_MODE?.trim();
  const mode = rawMode?.toLowerCase();

  if (mode === 'local' || mode === 'cloud') {
    return mode;
  }

  if (rawMode !== undefined && rawMode !== '') {
    logger.warn(
      `Invalid DEPLOYMENT_MODE: "${rawMode}". Expected "cloud" or "local". Defaulting to "cloud".`
    );
  }
  return 'cloud';
}

function buildRuntimeConfig(): RuntimeConfig {
  const mode = getDeploymentMode();

  if (mode === 'local') {
    return buildLocalModeConfig();
  }

  return buildCloudModeConfig();
}

function resolveLocalDataPath(): string {
  const configuredDataPath = process.env.LOCAL_DATA_PATH?.trim();
  if (configuredDataPath) {
    return path.resolve(configuredDataPath);
  }

  const localAppData = process.env.LOCALAPPDATA?.trim();
  if (localAppData) {
    return path.resolve(localAppData, 'CyberDocGen');
  }

  return path.resolve(os.homedir(), '.cyberdocgen');
}

function resolveLocalMigrationsPath(): string | undefined {
  const configuredMigrationsPath = process.env.LOCAL_MIGRATIONS_PATH?.trim();
  if (configuredMigrationsPath) {
    return path.resolve(configuredMigrationsPath);
  }

  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const resolvedResourcesPath = resourcesPath ? path.resolve(resourcesPath) : null;
  const executableDir = path.resolve(path.dirname(process.execPath));
  const cwd = path.resolve(process.cwd());
  const fallbackMigrationCandidates = [
    path.resolve(cwd, 'dist', 'migrations', 'pglite'),
    path.resolve(cwd, 'server', 'migrations', 'pglite'),
    resolvedResourcesPath ? path.resolve(resolvedResourcesPath, 'app.asar.unpacked', 'dist', 'migrations', 'pglite') : null,
    resolvedResourcesPath ? path.resolve(resolvedResourcesPath, 'app', 'dist', 'migrations', 'pglite') : null,
    path.resolve(executableDir, 'dist', 'migrations', 'pglite'),
  ].filter((candidate): candidate is string => Boolean(candidate));

  return fallbackMigrationCandidates.find((candidate) => fs.existsSync(candidate));
}

function resolvePostgresMigrationsPath(): string {
  const configuredMigrationsPath =
    process.env.MIGRATIONS_PATH?.trim() ||
    process.env.POSTGRES_MIGRATIONS_PATH?.trim();
  if (configuredMigrationsPath) {
    return path.resolve(configuredMigrationsPath);
  }

  const distMigrationsPath = path.resolve(process.cwd(), 'dist', 'migrations', 'postgres');
  if (fs.existsSync(distMigrationsPath)) {
    return distMigrationsPath;
  }

  return path.resolve(process.cwd(), 'server', 'migrations', 'postgres');
}

function buildCloudModeConfig(): RuntimeConfig {
  const port = parseValidPort(process.env.PORT, 5000);
  const configuredBaseUrl = process.env.BASE_URL?.trim();
  const fallbackBaseUrl = process.env.NODE_ENV === 'production'
    ? ''
    : `http://localhost:${port}`;

  return {
    mode: 'cloud',
    server: {
      host: process.env.HOST || '0.0.0.0',
      port,
      baseUrl: configuredBaseUrl || fallbackBaseUrl,
    },
    database: {
      type: 'postgres',
      connection: process.env.DATABASE_URL,
      migrationsPath: resolvePostgresMigrationsPath(),
    },
    storage: {
      type: 'cloud',
      bucket: process.env.STORAGE_BUCKET,
    },
    auth: {
      enabled: true,
      provider: 'entra-id',
    },
    secrets: {
      provider: 'environment',
    },
    features: {
      organizationManagement: true,
      userManagement: true,
      multiTenant: true,
      sso: true,
      mfa: true,
    },
  };
}

function buildLocalModeConfig(): RuntimeConfig {
  const userDataPath = resolveLocalDataPath();
  const migrationsPath = resolveLocalMigrationsPath();

  const netSettings = networkSettingsManager.getSettings();
  const host = process.env.HOST || netSettings.host || '127.0.0.1';
  const port = parseValidPort(process.env.PORT || process.env.LOCAL_PORT, netSettings.port || 5231);

  return {
    mode: 'local',
    server: {
      host,
      port,
      baseUrl: `${netSettings.sslEnabled ? 'https' : 'http'}://${host}:${port}`,
    },
    database: {
      type: 'pglite',
      dataDir: path.join(userDataPath, 'pgdata'),
      migrationsPath,
    },
    storage: {
      type: 'local',
      basePath: path.join(userDataPath, 'files'),
    },
    auth: {
      enabled: false,
      provider: 'bypass',
    },
    secrets: {
      provider: 'windows-credential-manager',
    },
    features: {
      organizationManagement: false,
      userManagement: false,
      multiTenant: false,
      sso: false,
      mfa: false,
    },
  };
}

let _runtimeConfig: RuntimeConfig | null = null;

export function getRuntimeConfig(): RuntimeConfig {
  if (!_runtimeConfig) {
    _runtimeConfig = buildRuntimeConfig();
  }
  return _runtimeConfig;
}

export function isCloudMode(): boolean {
  return getRuntimeConfig().mode === 'cloud';
}

export function isLocalMode(): boolean {
  return getRuntimeConfig().mode === 'local';
}

export function _resetRuntimeConfig(): void {
  _runtimeConfig = null;
}

export function logRuntimeConfig(): void {
  const config = getRuntimeConfig();

  logger.info('Runtime configuration', {
    deploymentMode: config.mode,
    server: `${config.server.host}:${config.server.port}`,
    database: config.database.type,
    storage: config.storage.type,
    auth: config.auth.enabled ? config.auth.provider : 'disabled',
    features: config.features,
  });
}
