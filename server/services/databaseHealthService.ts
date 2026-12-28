/**
 * Database Health Service
 * Provides health checks, integrity verification, and diagnostics for database.
 *
 * Hardening applied (OBS-12, PS-L3, Wave 1 handoff #6):
 * - Reads real pool telemetry from `getPoolMetrics()` in `server/db.ts` (never `global.dbPool`).
 * - Queries Drizzle's canonical `drizzle.__drizzle_migrations` tracking table.
 * - Scans `server/migrations/pglite` and `server/migrations/postgres` (plus `dist/migrations/*`) accurately.
 */

import { db, getPoolMetrics } from "../db";
import { sql } from "drizzle-orm";
import { logger } from "../utils/logger";
import fs from "fs";
import path from "path";
import { getRuntimeConfig } from "../config/runtime";

export interface DatabaseHealth {
  status: "healthy" | "degraded" | "unhealthy";
  checks: {
    connection: boolean;
    migrations: { current: number; latest: number; upToDate: boolean };
    poolMetrics: {
      total: number;
      idle: number;
      waiting: number;
    };
  };
  issues: string[];
  lastChecked: Date;
}

export class DatabaseHealthService {
  /**
   * Perform comprehensive database health check
   */
  async checkHealth(): Promise<DatabaseHealth> {
    const issues: string[] = [];
    let connectionOk = false;
    let migrationsOk = { current: 0, latest: 0, upToDate: false };

    try {
      await db.execute(sql`SELECT 1`);
      connectionOk = true;
    } catch (error) {
      issues.push(
        `Connection failed: ${error instanceof Error ? error.message : "Unknown error"}`
      );
    }

    try {
      const currentCount = await this.getAppliedMigrationCount();
      const latestCount = await this.getExpectedMigrationCount();

      migrationsOk = {
        current: currentCount,
        latest: latestCount,
        upToDate: latestCount === 0 ? true : currentCount >= latestCount,
      };

      if (latestCount > 0 && currentCount < latestCount) {
        issues.push(`Database schema is outdated (${currentCount}/${latestCount})`);
      }
    } catch (error) {
      issues.push(
        `Migration check failed: ${error instanceof Error ? error.message : "Unknown error"}`
      );
    }

    // Read real pool telemetry directly from server/db.ts (OBS-12, PS-L3)
    let poolMetrics = {
      total: 0,
      idle: 0,
      waiting: 0,
    };

    try {
      const realMetrics = getPoolMetrics();
      poolMetrics = {
        total: realMetrics.totalCount,
        idle: realMetrics.idleCount,
        waiting: realMetrics.waitingCount,
      };
    } catch (error) {
      logger.debug("Could not retrieve pool metrics", {
        error: error instanceof Error ? error.message : String(error),
      });
    }

    let status: "healthy" | "degraded" | "unhealthy" = "healthy";
    if (!connectionOk) {
      status = "unhealthy";
    } else if (issues.length > 0) {
      status = "degraded";
    }

    const health: DatabaseHealth = {
      status,
      checks: {
        connection: connectionOk,
        migrations: migrationsOk,
        poolMetrics,
      },
      issues,
      lastChecked: new Date(),
    };

    logger.info("Database health check completed", {
      status,
      issueCount: issues.length,
    });

    return health;
  }

  /**
   * Query Drizzle's canonical migration ledger (`drizzle.__drizzle_migrations`).
   */
  private async getAppliedMigrationCount(): Promise<number> {
    try {
      const result = await db.execute(
        sql`SELECT COUNT(*)::int AS applied_count FROM drizzle.__drizzle_migrations`
      );
      const countVal = Number(
        (result.rows?.[0] as { applied_count?: unknown } | undefined)?.applied_count ?? 0
      );
      return Number.isFinite(countVal) ? countVal : 0;
    } catch {
      // Fallback check for legacy `_migrations` table if upgrading from older desktop build
      try {
        const legacy = await db.execute(
          sql`SELECT COUNT(*)::int AS applied_count FROM public._migrations`
        );
        const countVal = Number(
          (legacy.rows?.[0] as { applied_count?: unknown } | undefined)?.applied_count ?? 0
        );
        return Number.isFinite(countVal) ? countVal : 0;
      } catch {
        return 0;
      }
    }
  }

  /**
   * Count canonical migrations from the active runtime migrations folder
   * (`server/migrations/pglite` or `server/migrations/postgres` / `dist/migrations/*`).
   */
  private async getExpectedMigrationCount(): Promise<number> {
    try {
      const runtimeConfig = getRuntimeConfig();
      const configuredPath = runtimeConfig.database.migrationsPath;
      const dialectDir = runtimeConfig.database.type === "pglite" ? "pglite" : "postgres";
      const altDialectDir = dialectDir === "pglite" ? "postgres" : "pglite";

      const candidates = [
        configuredPath ? path.resolve(configuredPath) : null,
        path.resolve("server", "migrations", dialectDir),
        path.resolve("dist", "migrations", dialectDir),
        path.resolve("server", "migrations", altDialectDir),
        path.resolve("dist", "migrations", altDialectDir),
      ].filter((candidate): candidate is string => Boolean(candidate));

      for (const migrationsPath of candidates) {
        try {
          await fs.promises.access(migrationsPath);
        } catch {
          continue;
        }

        // Prefer Drizzle meta/_journal.json if present for exact migration count
        const journalPath = path.join(migrationsPath, "meta", "_journal.json");
        try {
          const rawJournal = await fs.promises.readFile(journalPath, "utf8");
          const parsed = JSON.parse(rawJournal) as { entries?: unknown[] };
          if (Array.isArray(parsed.entries) && parsed.entries.length > 0) {
            return parsed.entries.length;
          }
        } catch {
          // Fall back to counting .sql files in the directory
        }

        const files = await fs.promises.readdir(migrationsPath);
        const sqlFiles = files.filter((file) => file.toLowerCase().endsWith(".sql"));
        if (sqlFiles.length > 0) {
          return sqlFiles.length;
        }
      }

      return 0;
    } catch (error) {
      logger.warn("Failed to resolve latest migration count from migration files", {
        error: error instanceof Error ? error.message : String(error),
      });
      return 0;
    }
  }

  /**
   * Verify database integrity (PostgreSQL-specific)
   */
  async verifyIntegrity(): Promise<{ ok: boolean; errors: string[] }> {
    const errors: string[] = [];

    try {
      await db.execute(sql`SELECT 1`);
      return { ok: true, errors: [] };
    } catch (error) {
      errors.push(error instanceof Error ? error.message : "Unknown integrity error");
      return { ok: false, errors };
    }
  }

  /**
   * Get database size and statistics
   */
  async getDatabaseStats(): Promise<{
    sizeBytes: number;
    tableCount: number;
    rowCounts: Record<string, number>;
  }> {
    try {
      const sizeResult = await db.execute(sql`
        SELECT pg_database_size(current_database()) as size
      `);

      const sizeBytes = Number((sizeResult.rows[0] as { size?: number })?.size || 0);

      const tableResult = await db.execute(sql`
        SELECT COUNT(*) as count
        FROM information_schema.tables
        WHERE table_schema = 'public'
      `);

      const tableCount = Number((tableResult.rows[0] as { count?: number })?.count || 0);

      const rowCountResult = await db.execute(sql`
        SELECT
          relname::text AS table_name,
          n_live_tup::bigint AS row_count
        FROM pg_stat_user_tables
        ORDER BY n_live_tup DESC, relname ASC
        LIMIT 50
      `);

      const rowCounts: Record<string, number> = {};
      for (const row of rowCountResult.rows as Array<{
        table_name?: unknown;
        row_count?: unknown;
      }>) {
        if (typeof row.table_name !== "string") {
          continue;
        }

        const parsedCount = Number(row.row_count ?? 0);
        rowCounts[row.table_name] = Number.isFinite(parsedCount) ? parsedCount : 0;
      }

      return {
        sizeBytes,
        tableCount,
        rowCounts,
      };
    } catch (error) {
      logger.error("Failed to get database stats", {
        error: error instanceof Error ? error.message : "Unknown error",
      });
      return {
        sizeBytes: 0,
        tableCount: 0,
        rowCounts: {},
      };
    }
  }

  /**
   * Log usage metric (opt-in only)
   */
  async logUsageMetric(
    eventType: string,
    eventData: Record<string, unknown>
  ): Promise<void> {
    const telemetryEnabled = process.env.TELEMETRY_ENABLED === "true";

    if (!telemetryEnabled) {
      return;
    }

    try {
      const { usageMetrics } = await import("@shared/schema");

      await db.insert(usageMetrics).values({
        eventType,
        eventData: JSON.stringify(eventData),
      });

      logger.debug("Usage metric logged", { eventType });
    } catch (error) {
      logger.debug("Failed to log usage metric", {
        error: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }
}

export const databaseHealthService = new DatabaseHealthService();
