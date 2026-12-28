/**
 * PostgreSQL Database Provider (Cloud Mode)
 *
 * Production-grade PostgreSQL provider backed by `pg.Pool` and `drizzle-orm/node-postgres`.
 * - Configurable connection pooling, idle/connect/statement timeouts, and TLS
 * - Multi-replica safe Drizzle migrations guarded by PostgreSQL advisory lock
 * - Pool metrics and health diagnostics
 */

import fs from 'fs';
import path from 'path';
import pg, { type Pool as PgPool, type PoolClient, type PoolConfig } from 'pg';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate as drizzleMigrate } from 'drizzle-orm/node-postgres/migrator';
import * as schema from '@shared/schema';
import type { IDbConnection, IDbProvider, IDbTransaction } from '../interfaces';
import { logger } from '../../utils/logger';
import {
  clearActivePostgresPool,
  getActivePostgresPool,
  registerActivePostgresPool,
} from './registry';

const { Pool } = pg;

/**
 * Dedicated 32-bit advisory lock key used to serialize DDL migrations across
 * horizontally scaled cloud replicas during rolling deployments.
 */
export const MIGRATION_ADVISORY_LOCK_KEY = 8842109;

export interface PostgresPoolMetrics {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
}

export interface PostgresHealthDetails {
  healthy: boolean;
  latencyMs: number;
  pool: PostgresPoolMetrics;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function isLocalhostConnectionString(connectionString: string): boolean {
  try {
    const parsed = new URL(connectionString);
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}

function shouldEnableSsl(connectionString: string): boolean {
  if (process.env.PG_SSL === 'false') {
    return false;
  }
  if (process.env.PG_SSL === 'true') {
    return true;
  }
  if (/[?&]sslmode=(require|verify-ca|verify-full)\b/i.test(connectionString)) {
    return true;
  }
  if (/[?&]sslmode=disable\b/i.test(connectionString)) {
    return false;
  }
  return process.env.NODE_ENV === 'production' && !isLocalhostConnectionString(connectionString);
}

/**
 * Build a tuned `pg.PoolConfig` from environment variables and connection URL.
 */
export function createPostgresPoolConfig(connectionString: string): PoolConfig {
  const max = parsePositiveInt(process.env.PG_POOL_MAX, 20);
  const idleTimeoutMillis = parsePositiveInt(process.env.PG_IDLE_TIMEOUT_MS, 30_000);
  const connectionTimeoutMillis = parsePositiveInt(process.env.PG_CONNECTION_TIMEOUT_MS, 5_000);
  const statementTimeout = parsePositiveInt(process.env.PG_STATEMENT_TIMEOUT_MS, 30_000);
  const idleInTransactionTimeout = parsePositiveInt(
    process.env.PG_IDLE_IN_TRANSACTION_TIMEOUT_MS,
    30_000
  );

  const config: PoolConfig = {
    connectionString,
    max,
    idleTimeoutMillis,
    connectionTimeoutMillis,
    statement_timeout: statementTimeout,
    idle_in_transaction_session_timeout: idleInTransactionTimeout,
    allowExitOnIdle: process.env.NODE_ENV === 'test',
  };

  if (shouldEnableSsl(connectionString)) {
    config.ssl = {
      rejectUnauthorized: process.env.PG_SSL_REJECT_UNAUTHORIZED !== 'false',
    };
  }

  return config;
}

export class PostgresDbProvider implements IDbProvider {
  private pool: PgPool | null = null;
  private drizzleDb: NodePgDatabase<typeof schema> | null = null;
  private isReusedPool = false;
  private readonly connectionString: string;
  private readonly migrationsPath?: string;

  constructor(connectionString: string, migrationsPath?: string) {
    if (!connectionString || !connectionString.trim()) {
      throw new Error(
        '[PostgresDbProvider] DATABASE_URL / connectionString is required in cloud PostgreSQL mode.'
      );
    }
    this.connectionString = connectionString.trim();
    if (migrationsPath) {
      this.migrationsPath = path.resolve(migrationsPath);
    }
    logger.info('[PostgresDbProvider] Configured for PostgreSQL cloud deployment');
  }

  private ensureConnected(): { pool: PgPool; db: NodePgDatabase<typeof schema> } {
    if (!this.pool || !this.drizzleDb) {
      throw new Error('[PostgresDbProvider] Database not connected. Call connect() first.');
    }
    return { pool: this.pool, db: this.drizzleDb };
  }

  private createConnectionHandle(): IDbConnection {
    return {
      query: async <T = any>(sqlText: string, params: any[] = []) => this.query<T>(sqlText, params),
      execute: async (sqlText: string, params: any[] = []) => {
        await this.query(sqlText, params);
      },
      close: async () => this.close(),
    };
  }

  async connect(): Promise<IDbConnection> {
    if (this.pool && this.drizzleDb) {
      return this.createConnectionHandle();
    }

    try {
      const existing = getActivePostgresPool(this.connectionString);
      if (existing) {
        this.pool = existing.pool;
        this.drizzleDb = drizzle(this.pool, { schema });
        this.isReusedPool = true;
        await this.pool.query('SELECT 1');
        logger.info('[PostgresDbProvider] Reusing active PostgreSQL connection pool');
        return this.createConnectionHandle();
      }

      const poolConfig = createPostgresPoolConfig(this.connectionString);
      const pool = new Pool(poolConfig);

      pool.on('error', (err: Error) => {
        logger.error('[PostgresDbProvider] Unexpected error on idle PostgreSQL client', {
          error: err.message,
          code: (err as { code?: string }).code,
        });
      });

      // Verify connectivity before registering pool
      await pool.query('SELECT 1');

      // Best-effort pgvector extension check (may require elevated role on some managed DBs)
      try {
        await pool.query('CREATE EXTENSION IF NOT EXISTS vector;');
      } catch (extErr) {
        logger.warn(
          '[PostgresDbProvider] Could not execute CREATE EXTENSION IF NOT EXISTS vector (ensure pgvector is pre-enabled)',
          { error: extErr instanceof Error ? extErr.message : String(extErr) }
        );
      }

      this.pool = pool;
      this.drizzleDb = drizzle(pool, { schema });
      this.isReusedPool = false;
      registerActivePostgresPool(pool, this.connectionString);

      logger.info('[PostgresDbProvider] Connected to PostgreSQL', {
        max: poolConfig.max,
        sslEnabled: Boolean(poolConfig.ssl),
        statementTimeoutMs: poolConfig.statement_timeout,
      });

      return this.createConnectionHandle();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('[PostgresDbProvider] Connection failed', { error: message });
      throw error;
    }
  }

  async migrate(): Promise<void> {
    const { pool } = this.ensureConnected();

    if (process.env.SKIP_AUTO_MIGRATIONS === 'true') {
      logger.info('[PostgresDbProvider] SKIP_AUTO_MIGRATIONS=true; skipping SQL migrations');
      return;
    }

    if (!this.migrationsPath) {
      throw new Error(
        '[PostgresDbProvider] Migrations path is not configured. Set MIGRATIONS_PATH or SKIP_AUTO_MIGRATIONS=true.'
      );
    }

    if (!fs.existsSync(this.migrationsPath)) {
      throw new Error(
        `[PostgresDbProvider] Migrations directory does not exist: ${this.migrationsPath}`
      );
    }

    const journalPath = path.join(this.migrationsPath, 'meta', '_journal.json');
    if (!fs.existsSync(journalPath)) {
      throw new Error(
        `[PostgresDbProvider] Drizzle migration journal missing at ${journalPath}. Cannot run migrations.`
      );
    }

    logger.info('[PostgresDbProvider] Acquiring advisory lock for Drizzle migrations...', {
      lockKey: MIGRATION_ADVISORY_LOCK_KEY,
      migrationsPath: this.migrationsPath,
    });

    const client: PoolClient = await pool.connect();
    let lockAcquired = false;

    try {
      await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
      lockAcquired = true;

      // Ensure pgvector exists when available before DDL creates vector columns
      try {
        await client.query('CREATE EXTENSION IF NOT EXISTS vector;');
      } catch (extErr) {
        logger.warn('[PostgresDbProvider] pgvector extension creation skipped during migration', {
          error: extErr instanceof Error ? extErr.message : String(extErr),
        });
      }

      const clientDb = drizzle(client, { schema });
      await drizzleMigrate(clientDb, { migrationsFolder: this.migrationsPath });

      logger.info('[PostgresDbProvider] Drizzle migrations completed successfully');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('[PostgresDbProvider] Migration failed', { error: message });
      throw error;
    } finally {
      if (lockAcquired) {
        try {
          await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_ADVISORY_LOCK_KEY]);
        } catch (unlockError) {
          logger.error('[PostgresDbProvider] Failed to release migration advisory lock', {
            error: unlockError instanceof Error ? unlockError.message : String(unlockError),
          });
        }
      }
      client.release();
    }
  }

  async query<T = any>(sqlText: string, params: any[] = []): Promise<T[]> {
    const { pool } = this.ensureConnected();

    try {
      const result = await pool.query(sqlText, params);
      return result.rows as T[];
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('[PostgresDbProvider] Query failed', {
        error: message,
        code: (error as { code?: string }).code,
      });
      throw error;
    }
  }

  async transaction<T>(callback: (tx: IDbTransaction) => Promise<T>): Promise<T> {
    const { db } = this.ensureConnected();

    return db.transaction(async (drizzleTx) => {
      const txClient = (drizzleTx as unknown as { session?: { client?: PoolClient } }).session?.client;
      if (!txClient) {
        throw new Error('[PostgresDbProvider] Unable to obtain underlying transactional client');
      }

      const tx: IDbTransaction = {
        query: async <R = any>(sqlText: string, params: any[] = []) => {
          const result = await txClient.query(sqlText, params);
          return result.rows as R[];
        },
        commit: async () => {
          // Managed automatically by Drizzle db.transaction on callback resolution
        },
        rollback: async () => {
          drizzleTx.rollback();
        },
      };

      return callback(tx);
    });
  }

  /**
   * Execute a Drizzle-typed database transaction directly.
   */
  async drizzleTransaction<T>(
    callback: (tx: Parameters<Parameters<NodePgDatabase<typeof schema>['transaction']>[0]>[0]) => Promise<T>
  ): Promise<T> {
    const { db } = this.ensureConnected();
    return db.transaction(callback);
  }

  getPoolMetrics(): PostgresPoolMetrics {
    if (!this.pool) {
      return { totalCount: 0, idleCount: 0, waitingCount: 0 };
    }
    return {
      totalCount: this.pool.totalCount,
      idleCount: this.pool.idleCount,
      waitingCount: this.pool.waitingCount,
    };
  }

  getPool(): PgPool | null {
    return this.pool;
  }

  getDrizzleDb(): NodePgDatabase<typeof schema> | null {
    return this.drizzleDb;
  }

  async getHealthDetails(): Promise<PostgresHealthDetails> {
    const start = Date.now();
    if (!this.pool) {
      return {
        healthy: false,
        latencyMs: 0,
        pool: { totalCount: 0, idleCount: 0, waitingCount: 0 },
      };
    }

    try {
      await this.pool.query('SELECT 1');
      return {
        healthy: true,
        latencyMs: Date.now() - start,
        pool: this.getPoolMetrics(),
      };
    } catch {
      return {
        healthy: false,
        latencyMs: Date.now() - start,
        pool: this.getPoolMetrics(),
      };
    }
  }

  async healthCheck(): Promise<boolean> {
    const details = await this.getHealthDetails();
    return details.healthy;
  }

  async close(): Promise<void> {
    if (this.pool) {
      const closingPool = this.pool;
      this.pool = null;
      this.drizzleDb = null;

      if (!this.isReusedPool) {
        clearActivePostgresPool(closingPool);
        await closingPool.end();
      }
      this.isReusedPool = false;
      logger.info('[PostgresDbProvider] Connection pool closed.');
    }
  }
}
