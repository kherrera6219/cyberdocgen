import type { PoolClient } from "pg";
import { db, executeWithRetry, pool } from "../db";
import { getActivePostgresPool } from "../providers/db/registry";
import { organizations } from "@shared/schema";
import { eq, sql } from "drizzle-orm";
import { dataRetentionService } from "./dataRetentionService";
import { logger } from "../utils/logger";

export interface RetentionRunSummary {
  runAt: string;
  organizationsScanned: number;
  archived: number;
  deleted: number;
  errors: number;
  skippedDueToLock?: boolean;
}

// Deterministic advisory lock key pair for multi-replica retention scheduler deduplication (CRM-13)
const RETENTION_LOCK_CLASS_ID = 72910;
const RETENTION_LOCK_OBJ_ID = 42101;

class RetentionSchedulerService {
  private timer: NodeJS.Timeout | null = null;
  private runningPromise: Promise<RetentionRunSummary> | null = null;
  private lastRun: RetentionRunSummary | null = null;
  private readonly intervalMs: number;

  constructor() {
    const configured = Number(process.env.RETENTION_SCHEDULER_INTERVAL_MS || 6 * 60 * 60 * 1000);
    this.intervalMs =
      Number.isFinite(configured) && configured >= 60_000 ? configured : 6 * 60 * 60 * 1000;
  }

  start(): void {
    if (process.env.NODE_ENV === "test") {
      return;
    }
    if (process.env.DISABLE_RETENTION_SCHEDULER === "true") {
      logger.info("Retention scheduler disabled via environment flag");
      return;
    }
    if (this.timer) {
      return;
    }

    this.timer = setInterval(() => {
      this.runNow().catch((error) => {
        logger.error("Retention scheduler run failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }, this.intervalMs);
    this.timer.unref?.();
    logger.info("Retention scheduler started", { intervalMs: this.intervalMs });
  }

  stop(): void {
    if (!this.timer) {
      return;
    }

    clearInterval(this.timer);
    this.timer = null;
    logger.info("Retention scheduler stopped");
  }

  /**
   * Graceful shutdown cleanup hook (CRM-13).
   */
  dispose(): void {
    this.stop();
  }

  private async tryAcquireDistributedLock(): Promise<{
    acquired: boolean;
    release: () => Promise<void>;
  }> {
    const activePool = pool || getActivePostgresPool()?.pool;

    // BE-H01: Acquire and release session-level pg_try_advisory_lock on the SAME
    // dedicated checked-out pg.Pool client so the lock is never orphaned on a random pooled connection.
    if (activePool) {
      let client: PoolClient | null = null;
      try {
        client = await activePool.connect();
        const result = await client.query<{ locked?: boolean }>(
          "SELECT pg_try_advisory_lock($1, $2) AS locked",
          [RETENTION_LOCK_CLASS_ID, RETENTION_LOCK_OBJ_ID]
        );
        const locked = result.rows?.[0]?.locked === true;
        if (!locked) {
          client.release();
          return { acquired: false, release: async () => {} };
        }

        const lockedClient = client;
        let released = false;
        return {
          acquired: true,
          release: async () => {
            if (released) return;
            released = true;
            try {
              await lockedClient.query("SELECT pg_advisory_unlock($1, $2)", [
                RETENTION_LOCK_CLASS_ID,
                RETENTION_LOCK_OBJ_ID,
              ]);
            } catch (error) {
              logger.debug("Retention scheduler advisory unlock warning", {
                error: error instanceof Error ? error.message : String(error),
              });
            } finally {
              lockedClient.release();
            }
          },
        };
      } catch (error) {
        if (client) {
          try {
            client.release(error instanceof Error ? error : undefined);
          } catch {
            // ignore client release error
          }
        }
        logger.warn("Retention scheduler advisory lock unavailable; proceeding locally", {
          error: error instanceof Error ? error.message : String(error),
        });
        return { acquired: true, release: async () => {} };
      }
    }

    // Embedded single-connection PGlite fallback
    try {
      const result = await db.execute(
        sql`SELECT pg_try_advisory_lock(${RETENTION_LOCK_CLASS_ID}, ${RETENTION_LOCK_OBJ_ID}) AS locked`
      );
      const row = (result as { rows?: Array<{ locked?: boolean }> })?.rows?.[0];
      const acquired = row?.locked !== false;
      if (!acquired) {
        return { acquired: false, release: async () => {} };
      }
      return {
        acquired: true,
        release: async () => {
          try {
            await db.execute(
              sql`SELECT pg_advisory_unlock(${RETENTION_LOCK_CLASS_ID}, ${RETENTION_LOCK_OBJ_ID})`
            );
          } catch (error) {
            logger.debug("Retention scheduler advisory unlock warning", {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        },
      };
    } catch (error) {
      logger.warn("Retention scheduler advisory lock unavailable; proceeding locally", {
        error: error instanceof Error ? error.message : String(error),
      });
      return { acquired: true, release: async () => {} };
    }
  }

  /**
   * Run a retention sweep with in-process re-entrancy guard (`runningPromise`),
   * multi-replica PostgreSQL advisory lock deduplication, and exponential backoff with jitter
   * on transient DB failures (CRM-13, EHR-05).
   */
  async runNow(): Promise<RetentionRunSummary> {
    if (this.runningPromise) {
      logger.info("Retention sweep already in progress; coalescing concurrent trigger");
      return this.runningPromise;
    }

    this.runningPromise = this.executeSweep().finally(() => {
      this.runningPromise = null;
    });

    return this.runningPromise;
  }

  private async executeSweep(): Promise<RetentionRunSummary> {
    const lock = await this.tryAcquireDistributedLock();
    if (!lock.acquired) {
      const skippedSummary: RetentionRunSummary = {
        runAt: new Date().toISOString(),
        organizationsScanned: 0,
        archived: 0,
        deleted: 0,
        errors: 0,
        skippedDueToLock: true,
      };
      logger.info("Retention sweep skipped because another replica holds the distributed lock");
      return skippedSummary;
    }

    try {
      // EHR-05: Exponential backoff with full jitter & retryable error classification
      const activeOrgs = await executeWithRetry(
        async () =>
          db
            .select({ id: organizations.id })
            .from(organizations)
            .where(eq(organizations.isActive, true)),
        3,
        500
      );

      let archived = 0;
      let deleted = 0;
      let errors = 0;

      for (const org of activeOrgs) {
        try {
          const result = await dataRetentionService.enforceRetentionPolicies(org.id);
          archived += result.archived;
          deleted += result.deleted;
          errors += result.errors;
        } catch (error) {
          errors += 1;
          logger.error("Retention policy enforcement failed for organization", {
            organizationId: org.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      // DM-H4: Clean up expired sessions, tokens, and stale temp directories
      try {
        await dataRetentionService.cleanupEphemeralData();
      } catch (cleanupErr) {
        errors += 1;
        logger.error("Ephemeral retention cleanup failed", {
          error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        });
      }

      const summary: RetentionRunSummary = {
        runAt: new Date().toISOString(),
        organizationsScanned: activeOrgs.length,
        archived,
        deleted,
        errors,
      };

      this.lastRun = summary;
      logger.info("Retention scheduler run completed", summary);
      return summary;
    } finally {
      await lock.release();
    }
  }

  getStatus(): {
    running: boolean;
    inProgress: boolean;
    intervalMs: number;
    lastRun: RetentionRunSummary | null;
  } {
    return {
      running: Boolean(this.timer),
      inProgress: Boolean(this.runningPromise),
      intervalMs: this.intervalMs,
      lastRun: this.lastRun,
    };
  }
}

export const retentionSchedulerService = new RetentionSchedulerService();
