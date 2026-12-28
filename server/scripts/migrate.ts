/**
 * Unified Database Migration CLI
 *
 * Runs Drizzle migrations against either:
 * - Cloud PostgreSQL (`DEPLOYMENT_MODE=cloud` or `DATABASE_URL` set): uses `PostgresDbProvider`
 *   with advisory lock serialization (`pg_advisory_lock(8842109)`) -> `drizzle.__drizzle_migrations`.
 * - Local PGlite (`DEPLOYMENT_MODE=local` or no `DATABASE_URL`): uses `PgliteDbProvider`
 *   with Drizzle's official `drizzle-orm/pglite/migrator` -> `drizzle.__drizzle_migrations`.
 */

import path from "path";
import os from "os";
import fs from "fs";
import { logger } from "../utils/logger";

async function runMigration() {
  const deploymentMode = (process.env.DEPLOYMENT_MODE || "").toLowerCase();
  const databaseUrl = process.env.DATABASE_URL?.trim();
  const useCloudPostgres =
    deploymentMode === "cloud" || (deploymentMode !== "local" && Boolean(databaseUrl));

  if (useCloudPostgres) {
    if (!databaseUrl) {
      throw new Error(
        "DATABASE_URL is required to run PostgreSQL migrations in cloud mode."
      );
    }

    const migrationsPath = path.resolve(
      process.env.PG_MIGRATIONS_PATH?.trim() || "./server/migrations/postgres"
    );
    logger.info(`Running cloud PostgreSQL migrations from ${migrationsPath}...`);

    const { PostgresDbProvider } = await import("../providers/db/postgres");
    const provider = new PostgresDbProvider(databaseUrl, migrationsPath);
    try {
      await provider.connect();
      await provider.migrate();
      logger.info("Cloud PostgreSQL migrations completed!");
    } finally {
      await provider.close();
    }
    return;
  }

  const configuredDataPath = process.env.LOCAL_DATA_PATH?.trim();
  const localAppData = process.env.LOCALAPPDATA?.trim();
  const pgDataDir = configuredDataPath
    ? path.resolve(configuredDataPath, "pgdata")
    : localAppData
      ? path.resolve(localAppData, "CyberDocGen", "pgdata")
      : path.resolve(os.homedir(), ".cyberdocgen", "pgdata");

  if (!fs.existsSync(pgDataDir)) {
    fs.mkdirSync(pgDataDir, { recursive: true });
  }

  const migrationsPath = path.resolve(
    process.env.LOCAL_MIGRATIONS_PATH?.trim() || "./server/migrations/pglite"
  );
  logger.info(`Running PGlite migrations at ${pgDataDir} from ${migrationsPath}...`);

  const { PgliteDbProvider } = await import("../providers/db/pglite");
  const provider = new PgliteDbProvider(pgDataDir, migrationsPath);
  try {
    await provider.connect();
    await provider.migrate();
    logger.info("PGlite migrations completed!");
  } finally {
    await provider.close();
  }
}

runMigration().catch((err) => {
  logger.error("Migration failed!", err);
  process.exit(1);
});
