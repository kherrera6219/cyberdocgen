import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockPoolCtor, mockDrizzle, mockDrizzleMigrate, mockPoolInstances } = vi.hoisted(() => {
  const instances: Array<{
    config: unknown;
    query: ReturnType<typeof vi.fn>;
    connect: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    totalCount: number;
    idleCount: number;
    waitingCount: number;
    ended: boolean;
  }> = [];

  const poolCtor = vi.fn().mockImplementation(function (config: unknown) {
    const instance = {
      config,
      query: vi.fn().mockResolvedValue({ rows: [{ '?column?': 1 }] }),
      connect: vi.fn(),
      end: vi.fn().mockImplementation(async () => {
        instance.ended = true;
      }),
      on: vi.fn(),
      totalCount: 5,
      idleCount: 3,
      waitingCount: 1,
      ended: false,
    };
    instances.push(instance);
    return instance;
  });

  const drizzleFn = vi.fn().mockImplementation((client: unknown) => ({
    __client: client,
    transaction: vi.fn(),
  }));

  const migrateFn = vi.fn().mockResolvedValue(undefined);

  return {
    mockPoolCtor: poolCtor,
    mockDrizzle: drizzleFn,
    mockDrizzleMigrate: migrateFn,
    mockPoolInstances: instances,
  };
});

vi.mock('pg', () => ({
  default: { Pool: mockPoolCtor },
  Pool: mockPoolCtor,
}));

vi.mock('drizzle-orm/node-postgres', () => ({
  drizzle: mockDrizzle,
}));

vi.mock('drizzle-orm/node-postgres/migrator', () => ({
  migrate: mockDrizzleMigrate,
}));

import {
  createPostgresPoolConfig,
  MIGRATION_ADVISORY_LOCK_KEY,
  PostgresDbProvider,
} from '../../server/providers/db/postgres';
import { clearActivePostgresPool } from '../../server/providers/db/registry';

describe('PostgresDbProvider', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    'NODE_ENV',
    'PG_SSL',
    'PG_SSL_REJECT_UNAUTHORIZED',
    'PG_POOL_MAX',
    'PG_IDLE_TIMEOUT_MS',
    'PG_CONNECTION_TIMEOUT_MS',
    'PG_STATEMENT_TIMEOUT_MS',
    'PG_IDLE_IN_TRANSACTION_TIMEOUT_MS',
    'SKIP_AUTO_MIGRATIONS',
  ];
  const tempDirs: string[] = [];

  function createTempMigrationsDir(withJournal = true): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cyberdocgen-pg-mig-'));
    tempDirs.push(dir);
    if (withJournal) {
      const metaDir = path.join(dir, 'meta');
      fs.mkdirSync(metaDir, { recursive: true });
      fs.writeFileSync(path.join(metaDir, '_journal.json'), JSON.stringify({ entries: [] }), 'utf8');
    }
    return dir;
  }

  beforeEach(() => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.NODE_ENV = 'test';
    clearActivePostgresPool();
    mockPoolInstances.length = 0;
    mockPoolCtor.mockClear();
    mockDrizzle.mockClear();
    mockDrizzleMigrate.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    clearActivePostgresPool();
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('createPostgresPoolConfig', () => {
    it('builds default pool settings with allowExitOnIdle enabled in test mode', () => {
      const cfg = createPostgresPoolConfig('postgresql://user:pass@localhost:5432/cyberdocgen');

      expect(cfg.connectionString).toBe('postgresql://user:pass@localhost:5432/cyberdocgen');
      expect(cfg.max).toBe(20);
      expect(cfg.idleTimeoutMillis).toBe(30_000);
      expect(cfg.connectionTimeoutMillis).toBe(5_000);
      expect(cfg.statement_timeout).toBe(30_000);
      expect(cfg.idle_in_transaction_session_timeout).toBe(30_000);
      expect(cfg.allowExitOnIdle).toBe(true);
      expect(cfg.ssl).toBeUndefined();
    });

    it('applies numeric environment overrides and ignores invalid values', () => {
      process.env.PG_POOL_MAX = '35';
      process.env.PG_IDLE_TIMEOUT_MS = '15000';
      process.env.PG_CONNECTION_TIMEOUT_MS = '-10';
      process.env.PG_STATEMENT_TIMEOUT_MS = 'not-a-number';
      process.env.PG_IDLE_IN_TRANSACTION_TIMEOUT_MS = '45000';

      const cfg = createPostgresPoolConfig('postgresql://user:pass@localhost:5432/cyberdocgen');

      expect(cfg.max).toBe(35);
      expect(cfg.idleTimeoutMillis).toBe(15_000);
      expect(cfg.connectionTimeoutMillis).toBe(5_000);
      expect(cfg.statement_timeout).toBe(30_000);
      expect(cfg.idle_in_transaction_session_timeout).toBe(45_000);
    });

    it('configures SSL from PG_SSL, sslmode query param, and production remote hosts', () => {
      process.env.PG_SSL = 'true';
      expect(createPostgresPoolConfig('postgresql://u:p@localhost:5432/db').ssl).toEqual({
        rejectUnauthorized: true,
      });

      process.env.PG_SSL_REJECT_UNAUTHORIZED = 'false';
      expect(createPostgresPoolConfig('postgresql://u:p@localhost:5432/db').ssl).toEqual({
        rejectUnauthorized: false,
      });

      process.env.PG_SSL = 'false';
      expect(
        createPostgresPoolConfig('postgresql://u:p@db.prod.internal:5432/db?sslmode=require').ssl
      ).toBeUndefined();

      delete process.env.PG_SSL;
      delete process.env.PG_SSL_REJECT_UNAUTHORIZED;
      expect(
        createPostgresPoolConfig('postgresql://u:p@db.internal:5432/db?sslmode=require').ssl
      ).toEqual({ rejectUnauthorized: true });
      expect(
        createPostgresPoolConfig('postgresql://u:p@db.internal:5432/db?sslmode=disable').ssl
      ).toBeUndefined();

      process.env.NODE_ENV = 'production';
      expect(createPostgresPoolConfig('postgresql://u:p@db.prod.example.com:5432/db').ssl).toEqual({
        rejectUnauthorized: true,
      });
      expect(createPostgresPoolConfig('postgresql://u:p@127.0.0.1:5432/db').ssl).toBeUndefined();
      expect(createPostgresPoolConfig('postgresql://u:p@localhost:5432/db').ssl).toBeUndefined();
    });
  });

  describe('constructor and connection lifecycle', () => {
    it('rejects empty or whitespace connection strings', () => {
      expect(() => new PostgresDbProvider('')).toThrow(/connectionString is required/i);
      expect(() => new PostgresDbProvider('   ')).toThrow(/connectionString is required/i);
    });

    it('connects, verifies SELECT 1, tolerates missing pgvector privilege, and registers error handler', async () => {
      const provider = new PostgresDbProvider('  postgresql://user:pass@localhost:5432/db  ');

      mockPoolCtor.mockImplementationOnce(function (config: unknown) {
        const instance = {
          config,
          query: vi.fn().mockImplementation(async (sqlText: string) => {
            if (sqlText.includes('CREATE EXTENSION')) {
              throw new Error('permission denied to create extension "vector"');
            }
            return { rows: [{ '?column?': 1 }] };
          }),
          connect: vi.fn(),
          end: vi.fn().mockResolvedValue(undefined),
          on: vi.fn(),
          totalCount: 2,
          idleCount: 1,
          waitingCount: 0,
          ended: false,
        };
        mockPoolInstances.push(instance);
        return instance;
      });

      const handle = await provider.connect();
      expect(handle).toBeDefined();
      expect(mockPoolCtor).toHaveBeenCalledTimes(1);
      expect(mockPoolInstances[0].on).toHaveBeenCalledWith('error', expect.any(Function));
      expect(mockPoolInstances[0].query).toHaveBeenCalledWith('SELECT 1');
      expect(mockPoolInstances[0].query).toHaveBeenCalledWith('CREATE EXTENSION IF NOT EXISTS vector;');
      expect(provider.getPool()).toBe(mockPoolInstances[0]);
      expect(provider.getDrizzleDb()).not.toBeNull();
    });

    it('propagates connectivity errors when SELECT 1 fails', async () => {
      const provider = new PostgresDbProvider('postgresql://user:pass@localhost:5432/db');

      mockPoolCtor.mockImplementationOnce(function (config: unknown) {
        const instance = {
          config,
          query: vi.fn().mockRejectedValueOnce(new Error('ECONNREFUSED')),
          connect: vi.fn(),
          end: vi.fn().mockResolvedValue(undefined),
          on: vi.fn(),
          totalCount: 0,
          idleCount: 0,
          waitingCount: 0,
          ended: false,
        };
        mockPoolInstances.push(instance);
        return instance;
      });

      await expect(provider.connect()).rejects.toThrow('ECONNREFUSED');
      expect(provider.getPool()).toBeNull();
    });

    it('reuses an active pool for the same connectionString and does not call pool.end() on reused close', async () => {
      const url = 'postgresql://user:pass@localhost:5432/shared';
      const primary = new PostgresDbProvider(url);
      await primary.connect();

      const secondary = new PostgresDbProvider(url);
      await secondary.connect();

      expect(mockPoolCtor).toHaveBeenCalledTimes(1);
      expect(secondary.getPool()).toBe(primary.getPool());

      await secondary.close();
      expect(mockPoolInstances[0].end).not.toHaveBeenCalled();

      await primary.close();
      expect(mockPoolInstances[0].end).toHaveBeenCalledTimes(1);

      // Idempotent second close
      await primary.close();
      expect(mockPoolInstances[0].end).toHaveBeenCalledTimes(1);
    });
  });

  describe('advisory-locked migrations', () => {
    it('skips migrations when SKIP_AUTO_MIGRATIONS=true', async () => {
      process.env.SKIP_AUTO_MIGRATIONS = 'true';
      const provider = new PostgresDbProvider('postgresql://user:pass@localhost:5432/db');
      await provider.connect();

      await provider.migrate();
      expect(mockPoolInstances[0].connect).not.toHaveBeenCalled();
      expect(mockDrizzleMigrate).not.toHaveBeenCalled();
    });

    it('throws when migrationsPath is missing, nonexistent, or lacks meta/_journal.json', async () => {
      const noPathProvider = new PostgresDbProvider('postgresql://user:pass@localhost:5432/db');
      await noPathProvider.connect();
      await expect(noPathProvider.migrate()).rejects.toThrow(/Migrations path is not configured/i);
      await noPathProvider.close();

      const missingDirProvider = new PostgresDbProvider(
        'postgresql://user:pass@localhost:5432/db',
        path.join(os.tmpdir(), 'definitely-missing-migrations-dir-xyz')
      );
      await missingDirProvider.connect();
      await expect(missingDirProvider.migrate()).rejects.toThrow(/Migrations directory does not exist/i);
      await missingDirProvider.close();

      const dirWithoutJournal = createTempMigrationsDir(false);
      const noJournalProvider = new PostgresDbProvider(
        'postgresql://user:pass@localhost:5432/db',
        dirWithoutJournal
      );
      await noJournalProvider.connect();
      await expect(noJournalProvider.migrate()).rejects.toThrow(/migration journal missing/i);
      await noJournalProvider.close();
    });

    it('acquires advisory lock, executes drizzle migrations, and unlocks + releases client in finally', async () => {
      const migrationsDir = createTempMigrationsDir(true);
      const provider = new PostgresDbProvider(
        'postgresql://user:pass@localhost:5432/db',
        migrationsDir
      );
      await provider.connect();

      const mockClient = {
        query: vi.fn().mockResolvedValue({ rows: [] }),
        release: vi.fn(),
      };
      mockPoolInstances[0].connect.mockResolvedValueOnce(mockClient);

      await provider.migrate();

      expect(mockClient.query).toHaveBeenNthCalledWith(1, 'SELECT pg_advisory_lock($1)', [
        MIGRATION_ADVISORY_LOCK_KEY,
      ]);
      expect(mockClient.query).toHaveBeenNthCalledWith(2, 'CREATE EXTENSION IF NOT EXISTS vector;');
      expect(mockDrizzleMigrate).toHaveBeenCalledWith(expect.anything(), {
        migrationsFolder: path.resolve(migrationsDir),
      });
      expect(mockClient.query).toHaveBeenLastCalledWith('SELECT pg_advisory_unlock($1)', [
        MIGRATION_ADVISORY_LOCK_KEY,
      ]);
      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });

    it('always releases advisory lock and pool client in finally even when drizzleMigrate fails', async () => {
      const migrationsDir = createTempMigrationsDir(true);
      const provider = new PostgresDbProvider(
        'postgresql://user:pass@localhost:5432/db',
        migrationsDir
      );
      await provider.connect();

      const mockClient = {
        query: vi.fn().mockResolvedValue({ rows: [] }),
        release: vi.fn(),
      };
      mockPoolInstances[0].connect.mockResolvedValueOnce(mockClient);
      mockDrizzleMigrate.mockRejectedValueOnce(new Error('DDL syntax failure'));

      await expect(provider.migrate()).rejects.toThrow('DDL syntax failure');

      expect(mockClient.query).toHaveBeenCalledWith('SELECT pg_advisory_lock($1)', [
        MIGRATION_ADVISORY_LOCK_KEY,
      ]);
      expect(mockClient.query).toHaveBeenCalledWith('SELECT pg_advisory_unlock($1)', [
        MIGRATION_ADVISORY_LOCK_KEY,
      ]);
      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });

    it('releases pool client without unlocking if pg_advisory_lock acquisition itself fails', async () => {
      const migrationsDir = createTempMigrationsDir(true);
      const provider = new PostgresDbProvider(
        'postgresql://user:pass@localhost:5432/db',
        migrationsDir
      );
      await provider.connect();

      const mockClient = {
        query: vi.fn().mockRejectedValueOnce(new Error('lock timeout')),
        release: vi.fn(),
      };
      mockPoolInstances[0].connect.mockResolvedValueOnce(mockClient);

      await expect(provider.migrate()).rejects.toThrow('lock timeout');

      expect(mockClient.query).not.toHaveBeenCalledWith(
        'SELECT pg_advisory_unlock($1)',
        expect.anything()
      );
      expect(mockClient.release).toHaveBeenCalledTimes(1);
    });
  });

  describe('health checks, queries, and metrics', () => {
    it('reports unhealthy with zeroed metrics before connecting', async () => {
      const provider = new PostgresDbProvider('postgresql://user:pass@localhost:5432/db');

      expect(provider.getPoolMetrics()).toEqual({ totalCount: 0, idleCount: 0, waitingCount: 0 });
      expect(await provider.healthCheck()).toBe(false);
      expect(await provider.getHealthDetails()).toEqual({
        healthy: false,
        latencyMs: 0,
        pool: { totalCount: 0, idleCount: 0, waitingCount: 0 },
      });
    });

    it('reports healthy details when SELECT 1 succeeds and unhealthy when SELECT 1 rejects', async () => {
      const provider = new PostgresDbProvider('postgresql://user:pass@localhost:5432/db');
      await provider.connect();

      const healthyDetails = await provider.getHealthDetails();
      expect(healthyDetails.healthy).toBe(true);
      expect(healthyDetails.latencyMs).toBeGreaterThanOrEqual(0);
      expect(healthyDetails.pool).toEqual({ totalCount: 5, idleCount: 3, waitingCount: 1 });
      expect(await provider.healthCheck()).toBe(true);

      mockPoolInstances[0].query.mockRejectedValueOnce(new Error('connection terminated'));
      const unhealthyDetails = await provider.getHealthDetails();
      expect(unhealthyDetails.healthy).toBe(false);
      expect(unhealthyDetails.pool).toEqual({ totalCount: 5, idleCount: 3, waitingCount: 1 });
    });

    it('executes parameterized queries and returns rows', async () => {
      const provider = new PostgresDbProvider('postgresql://user:pass@localhost:5432/db');
      await expect(provider.query('SELECT 1')).rejects.toThrow(/Database not connected/i);

      await provider.connect();
      mockPoolInstances[0].query.mockResolvedValueOnce({ rows: [{ id: 42, name: 'acme' }] });

      const rows = await provider.query<{ id: number; name: string }>(
        'SELECT id, name FROM orgs WHERE id = $1',
        [42]
      );
      expect(rows).toEqual([{ id: 42, name: 'acme' }]);
      expect(mockPoolInstances[0].query).toHaveBeenLastCalledWith(
        'SELECT id, name FROM orgs WHERE id = $1',
        [42]
      );
    });
  });
});
