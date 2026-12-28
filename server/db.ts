import * as schema from "@shared/schema";
import { drizzle as drizzlePglite, type PgliteDatabase } from "drizzle-orm/pglite";
import { drizzle as drizzlePg, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite/vector";
import pg, { type Pool as PgPool } from "pg";
import path from "path";
import fs from "fs";
import os from "os";
import { logger } from "./utils/logger";
import { getRuntimeConfig } from "./config/runtime";
import {
  createIntegrityEnvelope,
  verifyIntegrityEnvelope,
  type IntegrityEnvelope,
} from "./utils/dataIntegrity";
import { createPostgresPoolConfig } from "./providers/db/postgres";
import {
  clearActivePglite,
  clearActivePostgresPool,
  getActivePglite,
  getActivePostgresPool,
  registerActivePglite,
  registerActivePostgresPool,
} from "./providers/db/registry";

const { Pool } = pg;

// Keep `DbInstance` type backward-compatible with all 23 repositories & services.
// Both `drizzle-orm/node-postgres` and `drizzle-orm/pglite` share identical PgDatabase query APIs.
type DbInstance = PgliteDatabase<typeof schema>;
type AnyDbInstance = PgliteDatabase<typeof schema> | NodePgDatabase<typeof schema>;

let _db: AnyDbInstance | null = null;
export let pool: PgPool | null = null;
export let pgInstance: PGlite | null = null;
let pgDataDir: string | null = null;
let initPromise: Promise<void> | null = null;

const DUMMY_TEST_DATABASE_URL = "postgresql://test:test@localhost:5432/test";

function isCloudPostgresMode(): boolean {
  const runtimeConfig = getRuntimeConfig();
  if (runtimeConfig.database.type !== "postgres") {
    return false;
  }

  const connectionUrl = (runtimeConfig.database.connection || process.env.DATABASE_URL || "").trim();
  if (!connectionUrl) {
    return false;
  }

  // In Vitest test environments where tests/setup.ts sets a placeholder localhost URL,
  // only activate real pg.Pool when an explicit real test DB URL or opt-in flag is provided.
  const isTestEnv = process.env.NODE_ENV === "test" || process.env.VITEST === "true";
  if (isTestEnv && connectionUrl === DUMMY_TEST_DATABASE_URL && process.env.USE_REAL_POSTGRES_IN_TESTS !== "true") {
    return false;
  }

  return true;
}

function initializePostgresSynchronously(): NodePgDatabase<typeof schema> {
  if (_db && pool) {
    return _db as NodePgDatabase<typeof schema>;
  }

  const runtimeConfig = getRuntimeConfig();
  const connectionString = (runtimeConfig.database.connection || process.env.DATABASE_URL || "").trim();
  if (!connectionString) {
    throw new Error("[Postgres] DATABASE_URL is required in cloud PostgreSQL mode.");
  }

  const existing = getActivePostgresPool(connectionString);
  if (existing) {
    pool = existing.pool;
    const existingDb = drizzlePg(pool, { schema });
    _db = existingDb;
    return existingDb;
  }

  const poolConfig = createPostgresPoolConfig(connectionString);
  const newPool = new Pool(poolConfig);
  newPool.on("error", (err: Error) => {
    logger.error("[Postgres] Unexpected error on idle pool client", {
      error: err.message,
      code: (err as { code?: string }).code,
    });
  });

  pool = newPool;
  const pgDb = drizzlePg(newPool, { schema });
  _db = pgDb;
  registerActivePostgresPool(newPool, connectionString);
  logger.info("[Postgres] Initialized node-postgres connection pool", {
    max: poolConfig.max,
    sslEnabled: Boolean(poolConfig.ssl),
  });

  return pgDb;
}

function tryBindRegisteredInstance(): AnyDbInstance | null {
  if (_db) {
    return _db;
  }

  if (isCloudPostgresMode()) {
    return initializePostgresSynchronously();
  }

  const activePglite = getActivePglite();
  if (activePglite) {
    pgInstance = activePglite.instance;
    pgDataDir = activePglite.dataDir;
    _db = drizzlePglite({ client: activePglite.instance, schema });
    return _db;
  }

  return null;
}

// Proxy that satisfies `typeof db` for repository type signatures.
// In cloud mode it lazily binds `pg.Pool` + `drizzle-orm/node-postgres`.
// In local mode it lazily binds the active `PGlite` instance once initialized.
export const db: DbInstance = new Proxy({} as DbInstance, {
  get(_target, prop) {
    const instance = _db || tryBindRegisteredInstance();
    if (!instance) {
      throw new Error(
        "[DB] Database accessed before initialization. Call getDbAsync() or providers.db.connect() first."
      );
    }
    return Reflect.get(instance as object, prop, instance);
  },
});

export interface LocalBackupIntegritySidecar {
  version: 1;
  format: "pglite-gzip-tar";
  backupPath: string;
  sourcePath?: string;
  fileSize: number;
  dirSize: number;
  generatedAt: string;
  envelope: IntegrityEnvelope;
}

function isIntegrityEnvelope(value: unknown): value is IntegrityEnvelope {
  if (!value || typeof value !== "object") {
    return false;
  }

  const envelope = value as Partial<IntegrityEnvelope>;
  return (
    typeof envelope.algorithm === "string" &&
    typeof envelope.hash === "string" &&
    typeof envelope.hmac === "string" &&
    typeof envelope.generatedAt === "string"
  );
}

function getBackupIntegritySidecarPath(backupPath: string): string {
  return `${backupPath}.integrity.json`;
}

function shouldRequireSignedBackups(): boolean {
  return (
    process.env.NODE_ENV === "production" &&
    process.env.ALLOW_UNSIGNED_BACKUP_RESTORE !== "true"
  );
}

function writeLocalBackupIntegritySidecar(
  backupPath: string,
  sourcePath: string,
  archiveBuffer: Buffer
): string {
  const sidecarPath = getBackupIntegritySidecarPath(backupPath);
  const payload: LocalBackupIntegritySidecar = {
    version: 1,
    format: "pglite-gzip-tar",
    backupPath,
    sourcePath,
    fileSize: archiveBuffer.length,
    dirSize: archiveBuffer.length,
    generatedAt: new Date().toISOString(),
    envelope: createIntegrityEnvelope(archiveBuffer),
  };
  fs.writeFileSync(sidecarPath, JSON.stringify(payload, null, 2), "utf8");
  return sidecarPath;
}

function verifyLocalBackupIntegritySidecar(backupPath: string, archiveBuffer: Buffer): void {
  const sidecarPath = getBackupIntegritySidecarPath(backupPath);
  if (!fs.existsSync(sidecarPath)) {
    if (shouldRequireSignedBackups()) {
      throw new Error(`Backup integrity sidecar missing: ${sidecarPath}`);
    }
    logger.warn("[PGlite] Backup integrity sidecar missing; proceeding in non-strict mode", {
      backupPath,
      sidecarPath,
    });
    return;
  }

  let parsed: Partial<LocalBackupIntegritySidecar>;
  try {
    parsed = JSON.parse(fs.readFileSync(sidecarPath, "utf8")) as Partial<LocalBackupIntegritySidecar>;
  } catch (error) {
    throw new Error(
      `Backup integrity sidecar is invalid JSON (${sidecarPath}): ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }

  if (!isIntegrityEnvelope(parsed.envelope)) {
    throw new Error(`Backup integrity sidecar envelope is invalid: ${sidecarPath}`);
  }

  const verification = verifyIntegrityEnvelope(archiveBuffer, parsed.envelope);
  if (!verification.valid) {
    throw new Error(
      `Backup integrity verification failed (hashValid=${verification.hashValid}, hmacValid=${verification.hmacValid})`
    );
  }
}

export function getLocalDataDir(): string {
  const runtimeConfig = getRuntimeConfig();
  if (runtimeConfig.mode === "local" && runtimeConfig.database.dataDir) {
    return path.resolve(runtimeConfig.database.dataDir);
  }

  const configured = process.env.LOCAL_DATA_PATH?.trim();
  if (configured) {
    return path.resolve(configured, "pgdata");
  }

  const localAppData = process.env.LOCALAPPDATA?.trim();
  if (localAppData) {
    return path.resolve(localAppData, "CyberDocGen", "pgdata");
  }

  return path.resolve(os.homedir(), ".cyberdocgen", "pgdata");
}

/**
 * Narrowly scoped PGlite / PostgreSQL storage-corruption signatures.
 * Intentionally excludes broad substrings like "abort" or "RuntimeError" so
 * transient or non-corruption errors never trigger destructive resets.
 */
export function isCorruptionError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return (
    msg.includes("invalid page in block") ||
    msg.includes("could not read block") ||
    msg.includes("invalid primary checkpoint record") ||
    msg.includes("could not locate a valid checkpoint record") ||
    msg.includes("is not a valid data directory") ||
    msg.includes("corrupted data directory") ||
    msg.includes("PG_VERSION") ||
    msg.includes("invalid table size") ||
    msg.includes("memory access out of bounds")
  );
}

/**
 * Quarantine a verified-corrupt PGlite data directory by renaming it to a
 * timestamped sibling path. NEVER falls back to deleting user data if rename fails.
 */
function quarantineCorruptDataDir(dataDir: string): string {
  const ts = new Date()
    .toISOString()
    .replace(/[:.]/g, "-")
    .replace("T", "_")
    .slice(0, 19);
  const quarantinePath = `${dataDir}.corrupt-${ts}`;

  try {
    fs.renameSync(dataDir, quarantinePath);
    logger.warn(
      `[PGlite] Verified corrupt data directory quarantined to: ${quarantinePath}. ` +
        "A fresh database will be created; the quarantined directory has been preserved for forensic recovery."
    );
    return quarantinePath;
  } catch (renameError) {
    logger.error(
      "[PGlite] Could not quarantine corrupt data directory via rename; refusing to delete user data.",
      {
        dataDir,
        quarantinePath,
        error: renameError instanceof Error ? renameError.message : String(renameError),
      }
    );
    throw new Error(
      `Failed to quarantine corrupt PGlite data directory (${dataDir}) without data loss: ${
        renameError instanceof Error ? renameError.message : String(renameError)
      }`
    );
  }
}

async function initializePgliteConnection(): Promise<void> {
  if (_db && pgInstance && !(pgInstance as unknown as { closed?: boolean }).closed) {
    return;
  }

  if (initPromise) {
    return initPromise;
  }

  initPromise = (async () => {
    const dataDir = getLocalDataDir();

    // Check if PgliteDbProvider already opened this exact directory
    const existing = getActivePglite(dataDir);
    if (existing) {
      pgInstance = existing.instance;
      pgDataDir = existing.dataDir;
      _db = drizzlePglite({ client: existing.instance, schema });
      return;
    }

    // Attempt 1: Normal initialization
    // Attempt 2: After safely quarantining a verified-corrupt data directory
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
      }

      logger.info(
        `Initializing PGlite at ${dataDir}${attempt > 1 ? " (fresh after corruption quarantine)" : ""}`
      );

      try {
        const pgClient = new PGlite({
          dataDir,
          extensions: { vector },
        });

        await pgClient.waitReady;
        await pgClient.exec("CREATE EXTENSION IF NOT EXISTS vector;");

        pgInstance = pgClient;
        pgDataDir = dataDir;
        _db = drizzlePglite({ client: pgClient, schema });
        registerActivePglite(pgClient, dataDir);

        if (attempt > 1) {
          logger.info("[PGlite] Successfully recovered from verified database corruption.");
        } else {
          logger.info("[PGlite] Database ready with pgvector support");
        }
        return;
      } catch (error) {
        if (attempt === 1 && isCorruptionError(error)) {
          logger.error(
            "[PGlite] Verified storage corruption detected during startup. Quarantining directory before retry...",
            { error: error instanceof Error ? error.message : String(error) }
          );
          pgInstance = null;
          _db = null;
          clearActivePglite();
          quarantineCorruptDataDir(dataDir);
        } else {
          // ALWAYS clear initPromise on failure so subsequent callers can retry cleanly
          initPromise = null;
          pgInstance = null;
          _db = null;
          throw error;
        }
      }
    }
  })().catch((error) => {
    initPromise = null;
    throw error;
  });

  return initPromise;
}

async function initializePostgresConnection(): Promise<void> {
  if (_db && pool) {
    return;
  }

  if (initPromise) {
    return initPromise;
  }

  initPromise = (async () => {
    try {
      initializePostgresSynchronously();
      await pool!.query("SELECT 1");
    } catch (error) {
      initPromise = null;
      throw error;
    }
  })().catch((error) => {
    initPromise = null;
    throw error;
  });

  return initPromise;
}

/**
 * Safe database instance accessor. Lazily initializes PostgreSQL (cloud) or PGlite (local).
 */
export async function getDbAsync(): Promise<DbInstance> {
  if (isCloudPostgresMode()) {
    await initializePostgresConnection();
    return _db as DbInstance;
  }

  if (!_db) {
    await initializePgliteConnection();
  }
  return _db as DbInstance;
}

export function getDb(): DbInstance {
  const instance = _db || tryBindRegisteredInstance();
  if (!instance) {
    throw new Error("Database not initialized yet. Use getDbAsync() instead.");
  }
  return instance as DbInstance;
}

/**
 * Test database connection health
 */
export async function testDatabaseConnection(): Promise<boolean> {
  try {
    if (isCloudPostgresMode()) {
      const activePool = pool || getActivePostgresPool()?.pool;
      if (!activePool) {
        return false;
      }
      await activePool.query("SELECT 1");
      return true;
    }

    const activePg = pgInstance || getActivePglite()?.instance;
    if (!activePg) {
      return false;
    }
    await activePg.exec("SELECT 1");
    return true;
  } catch {
    return false;
  }
}

/**
 * Get real database connection pool metrics
 */
export function getPoolMetrics(): {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
} {
  if (isCloudPostgresMode()) {
    const activePool = pool || getActivePostgresPool()?.pool;
    if (!activePool) {
      return { totalCount: 0, idleCount: 0, waitingCount: 0 };
    }
    return {
      totalCount: activePool.totalCount,
      idleCount: activePool.idleCount,
      waitingCount: activePool.waitingCount,
    };
  }

  const isOpen = Boolean(
    (pgInstance && !(pgInstance as unknown as { closed?: boolean }).closed) || getActivePglite()
  );
  return {
    totalCount: isOpen ? 1 : 0,
    idleCount: 0,
    waitingCount: 0,
  };
}

/**
 * Classify whether a database error is transient/retryable.
 * NEVER retries PostgreSQL data/constraint/syntax errors (22xxx, 23xxx, 42xxx, 28xxx, 0Axxx)
 * or client validation errors.
 */
export function isRetryableDatabaseError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }

  const errObj = error as {
    code?: unknown;
    status?: unknown;
    statusCode?: unknown;
    message?: unknown;
    cause?: { code?: unknown; message?: unknown };
  };

  // Never retry HTTP 4xx application/validation errors
  const status = typeof errObj.status === "number" ? errObj.status : errObj.statusCode;
  if (typeof status === "number" && status >= 400 && status < 500) {
    return false;
  }

  const sqlCode = String(errObj.code ?? errObj.cause?.code ?? "");

  // Non-retryable SQLSTATE classes:
  // 22xxx: Data Exception
  // 23xxx: Integrity Constraint Violation (unique/FK/not-null/check)
  // 28xxx: Invalid Authorization Specification
  // 42xxx: Syntax Error or Access Rule Violation
  // 0Axxx: Feature Not Supported
  if (
    sqlCode.startsWith("22") ||
    sqlCode.startsWith("23") ||
    sqlCode.startsWith("28") ||
    sqlCode.startsWith("42") ||
    sqlCode.startsWith("0A")
  ) {
    return false;
  }

  // Retryable PostgreSQL SQLSTATE codes:
  // 08xxx: Connection Exception
  // 40001: serialization_failure, 40P01: deadlock_detected
  // 53xxx: Insufficient Resources (too_many_connections, out_of_memory)
  // 57P01/57P02/57P03: admin_shutdown / crash_shutdown / cannot_connect_now
  if (
    sqlCode.startsWith("08") ||
    sqlCode === "40001" ||
    sqlCode === "40P01" ||
    sqlCode.startsWith("53") ||
    sqlCode === "57P01" ||
    sqlCode === "57P02" ||
    sqlCode === "57P03"
  ) {
    return true;
  }

  // Retryable Node.js network / transport errors
  const networkCodes = new Set([
    "ECONNRESET",
    "ETIMEDOUT",
    "ECONNREFUSED",
    "EPIPE",
    "EAI_AGAIN",
    "ENOTFOUND",
  ]);
  if (networkCodes.has(sqlCode)) {
    return true;
  }

  const message = String(errObj.message ?? errObj.cause?.message ?? "").toLowerCase();
  return (
    message.includes("connection terminated unexpectedly") ||
    message.includes("connection timeout") ||
    message.includes("timeout expired") ||
    message.includes("deadlock detected") ||
    message.includes("could not serialize access") ||
    message.includes("too many clients") ||
    message.includes("server closed the connection unexpectedly")
  );
}

/**
 * Execute database operation with retryable-error classification and
 * capped exponential backoff with full jitter.
 */
export async function executeWithRetry<T>(
  operation: () => Promise<T>,
  maxRetries: number = 3,
  delayMs: number = 250
): Promise<T> {
  const maxDelayCapMs = 30_000;
  let lastError: Error | undefined;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));

      if (!isRetryableDatabaseError(error) || attempt >= maxRetries) {
        if (!isRetryableDatabaseError(error)) {
          logger.debug("Database operation failed with non-retryable error; aborting retries", {
            error: lastError.message,
            code: (error as { code?: string })?.code,
          });
        } else {
          logger.error("Database operation failed after all retries", {
            error: lastError.message,
            maxRetries,
          });
        }
        throw lastError;
      }

      // Exponential backoff with full jitter: random in [0, min(cap, base * 2^(attempt-1))]
      const ceilingMs = Math.min(maxDelayCapMs, delayMs * Math.pow(2, attempt - 1));
      const sleepMs = Math.max(10, Math.floor(Math.random() * ceilingMs));

      logger.warn(`Transient database error, retrying (${attempt}/${maxRetries}) in ${sleepMs}ms`, {
        error: lastError.message,
        code: (error as { code?: string })?.code,
        attempt,
        sleepMs,
      });

      await new Promise((resolve) => setTimeout(resolve, sleepMs));
    }
  }

  throw lastError ?? new Error("Database operation failed after retries");
}

/**
 * Gracefully close active database connections (cloud pool or local PGlite)
 * and ALWAYS reset initialization state so reconnection succeeds cleanly.
 */
export async function closeDatabaseConnections(): Promise<void> {
  initPromise = null;

  const poolsToClose = new Set<PgPool>();
  if (pool) {
    poolsToClose.add(pool);
  }
  const registeredPool = getActivePostgresPool()?.pool;
  if (registeredPool) {
    poolsToClose.add(registeredPool);
  }
  pool = null;

  for (const closingPool of poolsToClose) {
    _db = null;
    clearActivePostgresPool(closingPool);
    await closingPool.end();
    logger.info("[Postgres] Connection pool closed gracefully");
  }

  const pglitesToClose = new Set<PGlite>();
  if (pgInstance) {
    pglitesToClose.add(pgInstance);
  }
  const registeredPglite = getActivePglite()?.instance;
  if (registeredPglite) {
    pglitesToClose.add(registeredPglite);
  }
  pgInstance = null;

  for (const closingPg of pglitesToClose) {
    _db = null;
    clearActivePglite(closingPg);
    if (!(closingPg as unknown as { closed?: boolean }).closed) {
      await closingPg.close();
    }
    logger.info("[PGlite] Connection closed gracefully");
  }

  _db = null;
}

export function getLocalDatabasePath(): string {
  return pgDataDir || getLocalDataDir();
}

/**
 * Create a consistent local PGlite backup using CHECKPOINT + `dumpDataDir('gzip')`
 * writing a portable `.tar.gz` archive and a signed `.integrity.json` sidecar.
 */
export async function backupLocalDatabase(destinationPath: string): Promise<string> {
  const resolvedDestination = path.resolve(destinationPath);
  const destinationDir = path.dirname(resolvedDestination);
  if (!fs.existsSync(destinationDir)) {
    fs.mkdirSync(destinationDir, { recursive: true });
  }

  if (!pgInstance) {
    await initializePgliteConnection();
  }

  const activePg = pgInstance;
  if (!activePg) {
    throw new Error("PGlite instance is not available for local database backup.");
  }

  const sourceDir = pgDataDir || getLocalDataDir();

  // Flush dirty pages & WAL before dumping archive
  await activePg.exec("CHECKPOINT;");
  const dumpBlob = await activePg.dumpDataDir("gzip");
  const archiveBuffer = Buffer.from(await dumpBlob.arrayBuffer());

  // Atomic file write via temp file + rename
  const tempPath = `${resolvedDestination}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tempPath, archiveBuffer);
  fs.renameSync(tempPath, resolvedDestination);

  const sidecarPath = writeLocalBackupIntegritySidecar(
    resolvedDestination,
    sourceDir,
    archiveBuffer
  );

  logger.info("PGlite backup completed", {
    destinationPath: resolvedDestination,
    sidecarPath,
    bytes: archiveBuffer.length,
  });
  return resolvedDestination;
}

/**
 * Restore local PGlite database from a `.tar.gz` archive (or legacy backup directory)
 * with SHA-256 + HMAC integrity verification and an atomic staged directory swap
 * (`targetDir.staging` -> `targetDir.bak` -> `targetDir` with rollback on failure).
 */
export async function restoreLocalDatabase(sourcePath: string): Promise<void> {
  const resolvedSourcePath = path.resolve(sourcePath);
  if (!fs.existsSync(resolvedSourcePath)) {
    throw new Error(`Backup source does not exist: ${resolvedSourcePath}`);
  }

  const targetDir = pgDataDir || getLocalDataDir();
  const stats = fs.statSync(resolvedSourcePath);
  const ts = `${process.pid}-${Date.now()}`;
  const stagingDir = `${targetDir}.staging-${ts}`;
  const backupOldDir = `${targetDir}.bak-${ts}`;

  // 1. Verify integrity and validate archive in isolated staging directory before touching live data
  try {
    if (stats.isFile()) {
      const archiveBuffer = fs.readFileSync(resolvedSourcePath);
      verifyLocalBackupIntegritySidecar(resolvedSourcePath, archiveBuffer);

      fs.mkdirSync(stagingDir, { recursive: true });
      const stagedPg = new PGlite({
        dataDir: stagingDir,
        extensions: { vector },
        loadDataDir: new Blob([archiveBuffer]),
      });
      await stagedPg.waitReady;
      await stagedPg.query("SELECT 1");
      await stagedPg.close();
    } else if (stats.isDirectory()) {
      fs.cpSync(resolvedSourcePath, stagingDir, { recursive: true });
      const stagedPg = new PGlite({
        dataDir: stagingDir,
        extensions: { vector },
      });
      await stagedPg.waitReady;
      await stagedPg.query("SELECT 1");
      await stagedPg.close();
    } else {
      throw new Error(`Unsupported backup source at ${resolvedSourcePath}`);
    }
  } catch (stageError) {
    if (fs.existsSync(stagingDir)) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
    throw stageError;
  }

  // 2. Close active PGlite instance and ALWAYS reset initPromise so re-init succeeds
  initPromise = null;
  if (pgInstance) {
    const closingPg = pgInstance;
    pgInstance = null;
    _db = null;
    clearActivePglite(closingPg);
    await closingPg.close();
  } else {
    _db = null;
    clearActivePglite();
  }

  // 3. Atomic staged directory swap with full rollback on failure
  let movedOriginal = false;
  try {
    if (fs.existsSync(targetDir)) {
      fs.renameSync(targetDir, backupOldDir);
      movedOriginal = true;
    }

    fs.renameSync(stagingDir, targetDir);

    await initializePgliteConnection();

    if (movedOriginal && fs.existsSync(backupOldDir)) {
      fs.rmSync(backupOldDir, { recursive: true, force: true });
    }

    logger.info("PGlite restore completed", { sourcePath: resolvedSourcePath, targetDir });
  } catch (swapError) {
    logger.error("[PGlite] Restore swap failed; rolling back to previous data directory", {
      error: swapError instanceof Error ? swapError.message : String(swapError),
    });

    initPromise = null;
    pgInstance = null;
    _db = null;
    clearActivePglite();

    if (fs.existsSync(targetDir) && movedOriginal) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    }
    if (movedOriginal && fs.existsSync(backupOldDir)) {
      fs.renameSync(backupOldDir, targetDir);
    }
    if (fs.existsSync(stagingDir)) {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }

    throw swapError;
  }
}

export async function runLocalDatabaseMaintenance(): Promise<void> {
  if (isCloudPostgresMode()) {
    await initializePostgresConnection();
    await pool!.query("ANALYZE;");
    logger.info("PostgreSQL maintenance (ANALYZE) completed");
    return;
  }

  if (!pgInstance) {
    await initializePgliteConnection();
  }
  await pgInstance!.exec("VACUUM ANALYZE;");
  logger.info("PGlite maintenance (VACUUM ANALYZE) completed");
}
