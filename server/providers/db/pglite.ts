/**
 * PGlite Database Provider
 *
 * Local-first embedded PostgreSQL database using @electric-sql/pglite.
 * Runs fully in-process with NO external database server required.
 * Supports pgvector for AI RAG embeddings.
 *
 * Storage location: ~/.cyberdocgen/pgdata/ or %LOCALAPPDATA%/CyberDocGen/pgdata (configurable)
 */

import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate as drizzleMigrate } from 'drizzle-orm/pglite/migrator';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { IDbConnection, IDbProvider, IDbTransaction } from '../interfaces';
import { logger } from '../../utils/logger';
import {
  createIntegrityEnvelope,
  verifyIntegrityEnvelope,
  type IntegrityEnvelope,
} from '../../utils/dataIntegrity';
import {
  clearActivePglite,
  getActivePglite,
  registerActivePglite,
} from './registry';

export interface PgliteDbStats {
  path: string;
  size: number;
  fileSize: number;
  connections: number;
}

export interface PgliteBackupIntegritySidecar {
  version: 1;
  format: 'pglite-gzip-tar';
  backupPath: string;
  sourcePath: string;
  fileSize: number;
  generatedAt: string;
  envelope: IntegrityEnvelope;
}

interface DrizzleJournalEntry {
  idx: number;
  version: string;
  when: number;
  tag: string;
  breakpoints: boolean;
}

interface DrizzleJournal {
  version: string;
  dialect: string;
  entries: DrizzleJournalEntry[];
}

function isIntegrityEnvelope(value: unknown): value is IntegrityEnvelope {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const envelope = value as Partial<IntegrityEnvelope>;
  return (
    typeof envelope.algorithm === 'string' &&
    typeof envelope.hash === 'string' &&
    typeof envelope.hmac === 'string' &&
    typeof envelope.generatedAt === 'string'
  );
}

function getIntegritySidecarPath(backupPath: string): string {
  return `${backupPath}.integrity.json`;
}

function shouldRequireSignedBackups(): boolean {
  return (
    process.env.NODE_ENV === 'production' &&
    process.env.ALLOW_UNSIGNED_BACKUP_RESTORE !== 'true'
  );
}

function writeBackupIntegritySidecar(
  backupPath: string,
  sourcePath: string,
  archiveBuffer: Buffer
): string {
  const sidecarPath = getIntegritySidecarPath(backupPath);
  const payload: PgliteBackupIntegritySidecar = {
    version: 1,
    format: 'pglite-gzip-tar',
    backupPath,
    sourcePath,
    fileSize: archiveBuffer.length,
    generatedAt: new Date().toISOString(),
    envelope: createIntegrityEnvelope(archiveBuffer),
  };
  fs.writeFileSync(sidecarPath, JSON.stringify(payload, null, 2), 'utf8');
  return sidecarPath;
}

function verifyBackupIntegritySidecar(backupPath: string, archiveBuffer: Buffer): void {
  const sidecarPath = getIntegritySidecarPath(backupPath);
  if (!fs.existsSync(sidecarPath)) {
    if (shouldRequireSignedBackups()) {
      throw new Error(`Backup integrity sidecar missing: ${sidecarPath}`);
    }
    logger.warn('[PgliteDbProvider] Backup integrity sidecar missing; proceeding in non-strict mode', {
      backupPath,
      sidecarPath,
    });
    return;
  }

  let parsed: Partial<PgliteBackupIntegritySidecar>;
  try {
    parsed = JSON.parse(fs.readFileSync(sidecarPath, 'utf8')) as Partial<PgliteBackupIntegritySidecar>;
  } catch (error) {
    throw new Error(
      `Backup integrity sidecar is unreadable JSON (${sidecarPath}): ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }

  if (!isIntegrityEnvelope(parsed.envelope)) {
    throw new Error(`Backup integrity sidecar has invalid envelope: ${sidecarPath}`);
  }

  const verification = verifyIntegrityEnvelope(archiveBuffer, parsed.envelope);
  if (!verification.valid) {
    throw new Error(
      `Backup integrity verification failed (hashValid=${verification.hashValid}, hmacValid=${verification.hmacValid})`
    );
  }
}

export class PgliteDbProvider implements IDbProvider {
  private pg: PGlite | null = null;
  private isReusedInstance = false;
  private readonly dataDir: string;
  private readonly migrationsPath?: string;

  constructor(dataDir: string, migrationsPath?: string) {
    this.dataDir = path.resolve(dataDir);
    if (migrationsPath) {
      this.migrationsPath = path.resolve(migrationsPath);
    }
    logger.info(`[PgliteDbProvider] Initialized with dataDir: ${this.dataDir}`);
  }

  private ensureConnected(): PGlite {
    if (!this.pg) {
      throw new Error('Database not connected. Call connect() first.');
    }
    return this.pg;
  }

  private createConnectionHandle(): IDbConnection {
    return {
      query: async <T = any>(sql: string, params: any[] = []) => this.query<T>(sql, params),
      execute: async (sql: string, params: any[] = []) => {
        await this.query(sql, params);
      },
      close: async () => this.close(),
    };
  }

  async connect(): Promise<IDbConnection> {
    if (this.pg) {
      return this.createConnectionHandle();
    }

    try {
      if (!fs.existsSync(this.dataDir)) {
        fs.mkdirSync(this.dataDir, { recursive: true });
        logger.info(`[PgliteDbProvider] Created data directory: ${this.dataDir}`);
      }

      // Reuse an already-open PGlite instance for the same dataDir via the shared registry
      // (avoids circular imports with server/db.ts and prevents double-lock errors).
      const existing = getActivePglite(this.dataDir);
      if (existing) {
        logger.info('[PgliteDbProvider] Reusing active PGlite instance from shared registry');
        this.pg = existing.instance;
        this.isReusedInstance = true;
        return this.createConnectionHandle();
      }

      this.pg = new PGlite({
        dataDir: this.dataDir,
        extensions: { vector },
      });

      await this.pg.waitReady;
      await this.pg.exec('CREATE EXTENSION IF NOT EXISTS vector;');

      registerActivePglite(this.pg, this.dataDir);
      this.isReusedInstance = false;

      logger.info(`[PgliteDbProvider] Connected to embedded PostgreSQL at ${this.dataDir}`);
      return this.createConnectionHandle();
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : typeof error === 'object'
            ? JSON.stringify(error)
            : String(error);
      logger.error('[PgliteDbProvider] Connection error', { error: message });
      throw error;
    }
  }

  /**
   * Bridge databases that previously tracked migrations in legacy `public._migrations`
   * into Drizzle's canonical `drizzle.__drizzle_migrations` table so already-applied
   * migrations are not re-executed.
   */
  private async bridgeLegacyMigrationsTable(pg: PGlite, migrationsFolder: string): Promise<void> {
    const journalPath = path.join(migrationsFolder, 'meta', '_journal.json');
    if (!fs.existsSync(journalPath)) {
      return;
    }

    const legacyTableCheck = await pg.query<{ exists: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name = '_migrations'
       ) AS exists;`
    );

    if (!legacyTableCheck.rows[0]?.exists) {
      return;
    }

    await pg.exec(`
      CREATE SCHEMA IF NOT EXISTS drizzle;
      CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at bigint
      );
    `);

    const drizzleCount = await pg.query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM drizzle.__drizzle_migrations;'
    );
    if (Number.parseInt(drizzleCount.rows[0]?.count || '0', 10) > 0) {
      return;
    }

    const legacyRows = await pg.query<{ name: string }>('SELECT name FROM public._migrations;');
    const appliedNames = new Set(legacyRows.rows.map((r) => r.name));
    if (appliedNames.size === 0) {
      return;
    }

    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8')) as DrizzleJournal;
    for (const entry of journal.entries) {
      const sqlFileName = `${entry.tag}.sql`;
      if (!appliedNames.has(sqlFileName)) {
        continue;
      }

      const fullSqlPath = path.join(migrationsFolder, sqlFileName);
      if (!fs.existsSync(fullSqlPath)) {
        continue;
      }

      const sqlBody = fs.readFileSync(fullSqlPath, 'utf8');
      const hash = crypto.createHash('sha256').update(sqlBody).digest('hex');
      await pg.query(
        'INSERT INTO drizzle.__drizzle_migrations ("hash", "created_at") VALUES ($1, $2);',
        [hash, entry.when]
      );
      logger.info(`[PgliteDbProvider] Bridged legacy migration record into drizzle.__drizzle_migrations: ${sqlFileName}`);
    }
  }

  async migrate(): Promise<void> {
    const pg = this.ensureConnected();

    if (!this.migrationsPath) {
      logger.info('[PgliteDbProvider] No migrations path configured, skipping SQL migrations');
      return;
    }

    if (!fs.existsSync(this.migrationsPath)) {
      logger.info(`[PgliteDbProvider] Migrations path not found, skipping: ${this.migrationsPath}`);
      return;
    }

    logger.info('[PgliteDbProvider] Starting Drizzle migrations...', {
      migrationsPath: this.migrationsPath,
    });

    const journalPath = path.join(this.migrationsPath, 'meta', '_journal.json');

    if (fs.existsSync(journalPath)) {
      await this.bridgeLegacyMigrationsTable(pg, this.migrationsPath);
      const db = drizzle({ client: pg });
      await drizzleMigrate(db, { migrationsFolder: this.migrationsPath });
      logger.info('[PgliteDbProvider] Drizzle migrations completed');
      return;
    }

    // Fallback for ad-hoc test migration folders without a Drizzle journal:
    // still track inside `drizzle.__drizzle_migrations` so one tracker is authoritative.
    await pg.exec(`
      CREATE SCHEMA IF NOT EXISTS drizzle;
      CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at bigint
      );
    `);

    const appliedResult = await pg.query<{ hash: string }>(
      'SELECT hash FROM drizzle.__drizzle_migrations;'
    );
    const appliedHashes = new Set(appliedResult.rows.map((r) => r.hash));

    const migrationFiles = fs
      .readdirSync(this.migrationsPath)
      .filter((file) => file.toLowerCase().endsWith('.sql'))
      .sort();

    for (const file of migrationFiles) {
      const migrationContent = fs.readFileSync(path.join(this.migrationsPath, file), 'utf8');
      const hash = crypto.createHash('sha256').update(migrationContent).digest('hex');
      if (appliedHashes.has(hash)) {
        continue;
      }

      const statements = migrationContent.split('--> statement-breakpoint');
      await pg.transaction(async (tx) => {
        for (const statement of statements) {
          const trimmed = statement.trim();
          if (trimmed) {
            await tx.exec(trimmed);
          }
        }
        await tx.query(
          'INSERT INTO drizzle.__drizzle_migrations ("hash", "created_at") VALUES ($1, $2);',
          [hash, Date.now()]
        );
      });
      logger.info(`[PgliteDbProvider] Applied migration: ${file}`);
    }

    logger.info('[PgliteDbProvider] Migration completed');
  }

  async query<T = any>(sql: string, params: any[] = []): Promise<T[]> {
    const pg = this.ensureConnected();

    try {
      const result = await pg.query<T>(sql, params);
      return result.rows;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('[PgliteDbProvider] Query failed', { sql, error: message });
      throw error;
    }
  }

  async transaction<T>(callback: (tx: IDbTransaction) => Promise<T>): Promise<T> {
    const pg = this.ensureConnected();

    return pg.transaction(async (pgTx) => {
      const tx: IDbTransaction = {
        query: async <R = any>(sql: string, params: any[] = []) => {
          const result = await pgTx.query<R>(sql, params);
          return result.rows;
        },
        commit: async () => {
          // PGlite transaction commits automatically on success
        },
        rollback: async () => {
          // PGlite transaction rolls back automatically on throw
          throw new Error('Manual rollback requested');
        },
      };

      return callback(tx);
    });
  }

  async healthCheck(): Promise<boolean> {
    if (!this.pg) {
      return false;
    }

    try {
      await this.pg.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    if (this.pg) {
      const closingInstance = this.pg;
      this.pg = null;
      if (!this.isReusedInstance) {
        clearActivePglite(closingInstance);
        await closingInstance.close();
      }
      this.isReusedInstance = false;
      logger.info('[PgliteDbProvider] Connection closed.');
    }
  }

  /**
   * Create a consistent, portable gzipped tarball backup using PostgreSQL CHECKPOINT
   * + PGlite `dumpDataDir('gzip')`, plus a SHA-256 + HMAC integrity sidecar.
   */
  async backup(destinationPath: string): Promise<string> {
    const pg = this.ensureConnected();
    const resolvedDestination = path.resolve(destinationPath);

    try {
      const backupDir = path.dirname(resolvedDestination);
      if (!fs.existsSync(backupDir)) {
        fs.mkdirSync(backupDir, { recursive: true });
      }

      // Flush WAL to data files before snapshotting
      await pg.exec('CHECKPOINT;');
      const dumpBlob = await pg.dumpDataDir('gzip');
      const archiveBuffer = Buffer.from(await dumpBlob.arrayBuffer());

      // Atomic file write via temp file + rename
      const tempDestination = `${resolvedDestination}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tempDestination, archiveBuffer);
      fs.renameSync(tempDestination, resolvedDestination);

      const sidecarPath = writeBackupIntegritySidecar(
        resolvedDestination,
        this.dataDir,
        archiveBuffer
      );

      logger.info(`[PgliteDbProvider] Database backup completed`, {
        destinationPath: resolvedDestination,
        sidecarPath,
        bytes: archiveBuffer.length,
      });
      return resolvedDestination;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.error('[PgliteDbProvider] Backup failed', { error: message });
      throw error;
    }
  }

  /**
   * Restore PGlite database from a `.tar.gz` archive (or legacy backup directory)
   * using integrity verification and an atomic staged directory swap with rollback.
   */
  async restore(sourcePath: string): Promise<void> {
    const resolvedSourcePath = path.resolve(sourcePath);
    if (!fs.existsSync(resolvedSourcePath)) {
      throw new Error(`Backup source does not exist: ${resolvedSourcePath}`);
    }

    const stats = fs.statSync(resolvedSourcePath);
    const ts = `${process.pid}-${Date.now()}`;
    const stagingDir = `${this.dataDir}.staging-${ts}`;
    const backupOldDir = `${this.dataDir}.bak-${ts}`;
    const wasConnected = Boolean(this.pg);

    // 1. Verify archive integrity and unpack into an isolated staging directory BEFORE touching live data
    try {
      if (stats.isFile()) {
        const archiveBuffer = fs.readFileSync(resolvedSourcePath);
        verifyBackupIntegritySidecar(resolvedSourcePath, archiveBuffer);

        fs.mkdirSync(stagingDir, { recursive: true });
        const stagedPg = new PGlite({
          dataDir: stagingDir,
          extensions: { vector },
          loadDataDir: new Blob([archiveBuffer]),
        });
        await stagedPg.waitReady;
        await stagedPg.query('SELECT 1');
        await stagedPg.close();
      } else if (stats.isDirectory()) {
        fs.cpSync(resolvedSourcePath, stagingDir, { recursive: true });
        const stagedPg = new PGlite({
          dataDir: stagingDir,
          extensions: { vector },
        });
        await stagedPg.waitReady;
        await stagedPg.query('SELECT 1');
        await stagedPg.close();
      } else {
        throw new Error(`Unsupported backup source type at ${resolvedSourcePath}`);
      }
    } catch (stageError) {
      if (fs.existsSync(stagingDir)) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }
      throw stageError;
    }

    // 2. Close active connection
    await this.close();

    // 3. Atomic staged swap with rollback on failure
    let movedOriginal = false;
    try {
      if (fs.existsSync(this.dataDir)) {
        fs.renameSync(this.dataDir, backupOldDir);
        movedOriginal = true;
      }

      fs.renameSync(stagingDir, this.dataDir);

      if (wasConnected) {
        await this.connect();
      }

      if (movedOriginal && fs.existsSync(backupOldDir)) {
        fs.rmSync(backupOldDir, { recursive: true, force: true });
      }

      logger.info(`[PgliteDbProvider] Database restored from ${resolvedSourcePath}`);
    } catch (swapError) {
      logger.error('[PgliteDbProvider] Restore swap failed; attempting rollback', {
        error: swapError instanceof Error ? swapError.message : String(swapError),
      });

      if (fs.existsSync(this.dataDir) && movedOriginal) {
        fs.rmSync(this.dataDir, { recursive: true, force: true });
      }
      if (movedOriginal && fs.existsSync(backupOldDir)) {
        fs.renameSync(backupOldDir, this.dataDir);
      }
      if (fs.existsSync(stagingDir)) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      }

      throw swapError;
    }
  }

  async getStats(): Promise<PgliteDbStats> {
    let size = 0;
    if (fs.existsSync(this.dataDir)) {
      const getSize = (dir: string): number => {
        let total = 0;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const fullPath = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            total += getSize(fullPath);
          } else {
            total += fs.statSync(fullPath).size;
          }
        }
        return total;
      };
      size = getSize(this.dataDir);
    }

    return {
      path: this.dataDir,
      size,
      fileSize: size,
      connections: 1,
    };
  }

  async maintenance(): Promise<void> {
    const pg = this.ensureConnected();
    await pg.exec('VACUUM ANALYZE;');
    logger.info('[PgliteDbProvider] Maintenance (VACUUM ANALYZE) complete.');
  }
}
