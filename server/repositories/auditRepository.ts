import { db } from "../db";
import { eq, and, desc, asc, count, gte, lte, isNull, sql } from "drizzle-orm";
import { randomUUID } from "crypto";
import { auditLogs, type AuditLog, type InsertAuditLog } from "@shared/schema";
import { computeAuditSignature } from "../utils/auditSignature";
import {
  buildAuditSignableData,
  computeAdvisoryLockPair,
  normalizePagination,
  runInTransaction,
  safeCompareStrings,
  type PaginationParams,
} from "./utils";

export function createAuditRepository(dbClient: typeof db) {
  /**
   * Per-organization in-process async mutex queue (CRM-01).
   * Single-connection embedded PGlite executes all queries on one PostgreSQL backend session
   * where `pg_advisory_xact_lock` is re-entrant, so this in-process mutex guarantees strict
   * serialization on PGlite while `pg_advisory_xact_lock` guarantees cross-replica serialization
   * on multi-node PostgreSQL.
   */
  const orgWriteQueues = new Map<string, Promise<void>>();

  async function runSerialized<T>(queueKey: string, task: () => Promise<T>): Promise<T> {
    const previous = orgWriteQueues.get(queueKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    orgWriteQueues.set(queueKey, chained);

    await previous;
    try {
      return await task();
    } finally {
      release();
      if (orgWriteQueues.get(queueKey) === chained) {
        orgWriteQueues.delete(queueKey);
      }
    }
  }

  return {
    /**
     * Atomically append a tamper-evident HMAC-chained audit entry (CRM-01, CMP-C03, SEC-L02).
     * Serializes chain head reads and inserts per organization using BOTH an in-process mutex
     * and PostgreSQL `pg_advisory_xact_lock` inside a DB transaction, enforcing strictly
     * monotonic timestamps per chain so burst writes within the same millisecond never fork
     * or reorder during verification.
     */
    async createAuditEntry(entry: InsertAuditLog): Promise<AuditLog> {
      const id = entry.id || randomUUID();
      const ipAddress = entry.ipAddress ?? "127.0.0.1";
      const resourceType = entry.resourceType ?? "system";
      const riskLevel = entry.riskLevel ?? "low";
      const organizationId = entry.organizationId ?? null;
      const queueKey = organizationId ?? "__global__";

      return await runSerialized(queueKey, async () => {
        return await runInTransaction(dbClient, async (tx) => {
          // Acquire per-organization transaction-scoped PostgreSQL advisory lock for multi-replica cloud Postgres
          if (typeof (tx as any).execute === "function") {
            const [lockA, lockB] = computeAdvisoryLockPair("audit_chain", queueKey);
            await tx.execute(sql`SELECT pg_advisory_xact_lock(${lockA}, ${lockB})`);
          }

          let timestamp = entry.timestamp ? new Date(entry.timestamp) : new Date();
          let previousSignature = entry.previousSignature;

          if (previousSignature === undefined) {
            const orgCondition = organizationId
              ? eq(auditLogs.organizationId, organizationId)
              : isNull(auditLogs.organizationId);

            const [latest] = await tx
              .select({
                signature: auditLogs.signature,
                timestamp: auditLogs.timestamp,
              })
              .from(auditLogs)
              .where(orgCondition)
              .orderBy(desc(auditLogs.timestamp), desc(auditLogs.id))
              .limit(1);

            previousSignature = latest?.signature ?? null;

            // Guarantee strictly monotonic timestamp within the org chain when caller didn't force an older explicit timestamp
            if (
              !entry.timestamp &&
              latest?.timestamp &&
              timestamp.getTime() <= new Date(latest.timestamp).getTime()
            ) {
              timestamp = new Date(new Date(latest.timestamp).getTime() + 1);
            }
          }

          const recordForSigning = {
            id,
            userId: entry.userId ?? null,
            organizationId,
            action: entry.action,
            resourceType,
            resourceId: entry.resourceId ?? null,
            oldValues: entry.oldValues ?? null,
            newValues: entry.newValues ?? null,
            ipAddress,
            userAgent: entry.userAgent ?? null,
            riskLevel,
            additionalContext: entry.additionalContext ?? null,
            timestamp,
          };

          const signature =
            entry.signature ??
            computeAuditSignature(buildAuditSignableData(recordForSigning), previousSignature);

          const [audit] = await tx
            .insert(auditLogs)
            .values({
              ...entry,
              id,
              organizationId,
              resourceType,
              riskLevel,
              timestamp,
              ipAddress,
              previousSignature,
              signature,
            })
            .returning();

          return audit;
        });
      });
    },

    async getLatestAuditSignature(organizationId?: string): Promise<string | null> {
      const baseQuery = dbClient.select({ signature: auditLogs.signature }).from(auditLogs);
      const [latest] = organizationId
        ? await baseQuery
            .where(eq(auditLogs.organizationId, organizationId))
            .orderBy(desc(auditLogs.timestamp), desc(auditLogs.id))
            .limit(1)
        : await baseQuery
            .orderBy(desc(auditLogs.timestamp), desc(auditLogs.id))
            .limit(1);
      return latest?.signature ?? null;
    },

    async getAuditLogById(id: string, organizationId: string): Promise<AuditLog | null> {
      const [log] = await dbClient
        .select()
        .from(auditLogs)
        .where(and(eq(auditLogs.id, id), eq(auditLogs.organizationId, organizationId)))
        .limit(1);
      return log || null;
    },

    async getAuditLogsByDateRange(
      startDate: Date,
      endDate: Date,
      organizationId?: string,
      pagination?: PaginationParams
    ): Promise<AuditLog[]> {
      const { limit, offset } = normalizePagination(pagination, {
        limit: 100,
        maxLimit: 1000,
      });

      const conditions = [
        gte(auditLogs.timestamp, startDate),
        lte(auditLogs.timestamp, endDate),
      ];
      if (organizationId) {
        conditions.push(eq(auditLogs.organizationId, organizationId));
      }

      return await dbClient
        .select()
        .from(auditLogs)
        .where(and(...conditions))
        .orderBy(desc(auditLogs.timestamp))
        .limit(limit)
        .offset(offset);
    },

    /**
     * Verify HMAC chain integrity using constant-time comparison (CMP-C03, SEC-M02).
     * Rejects unsigned / null-signature rows (no silent chain resets allowed).
     */
    async verifyAuditChain(
      limit: number,
      organizationId?: string
    ): Promise<{ valid: boolean; failedId?: string; count: number }> {
      const boundedLimit = Math.min(Math.max(0, Math.floor(limit || 0)), 10_000);
      if (boundedLimit === 0) {
        return { valid: true, count: 0 };
      }

      const baseQuery = dbClient.select().from(auditLogs);
      const logs = organizationId
        ? await baseQuery
            .where(eq(auditLogs.organizationId, organizationId))
            .orderBy(desc(auditLogs.timestamp), desc(auditLogs.id))
            .limit(boundedLimit)
        : await baseQuery
            .orderBy(desc(auditLogs.timestamp), desc(auditLogs.id))
            .limit(boundedLimit);

      if (logs.length === 0) {
        return { valid: true, count: 0 };
      }

      const chains = new Map<string, AuditLog[]>();
      for (const log of logs) {
        const key = log.organizationId ?? "__global__";
        const bucket = chains.get(key) ?? [];
        bucket.push(log);
        chains.set(key, bucket);
      }

      let verifiedCount = 0;

      for (const chainLogs of chains.values()) {
        const orderedLogs = chainLogs.slice().sort((a, b) => {
          const diff = (a.timestamp?.getTime() || 0) - (b.timestamp?.getTime() || 0);
          if (diff !== 0) return diff;
          return (a.id || "").localeCompare(b.id || "");
        });

        let expectedPreviousSignature: string | null = orderedLogs[0].previousSignature ?? null;

        for (const log of orderedLogs) {
          verifiedCount += 1;
          const signature = log.signature ?? null;

          // CMP-C03: Reject unsigned/null-signature entries — never treat null as a valid chain reset.
          if (!signature) {
            return { valid: false, failedId: log.id, count: verifiedCount };
          }

          if (!safeCompareStrings(log.previousSignature ?? null, expectedPreviousSignature)) {
            return { valid: false, failedId: log.id, count: verifiedCount };
          }

          const expectedSignature = computeAuditSignature(
            buildAuditSignableData(log),
            expectedPreviousSignature
          );

          if (!safeCompareStrings(signature, expectedSignature)) {
            return { valid: false, failedId: log.id, count: verifiedCount };
          }

          expectedPreviousSignature = signature;
        }
      }

      return { valid: true, count: verifiedCount };
    },

    async getAuditLogsDetailed(
      organizationId: string,
      query: {
        page?: number;
        limit?: number;
        entityType?: string;
        action?: string;
        dateFrom?: Date;
        dateTo?: Date;
      }
    ): Promise<{ data: AuditLog[]; total: number }> {
      const { limit, offset } = normalizePagination(
        { page: query.page, limit: query.limit },
        { limit: 50, maxLimit: 100 }
      );

      const conditions = [eq(auditLogs.organizationId, organizationId)];
      if (query.entityType) conditions.push(eq(auditLogs.resourceType, query.entityType));
      if (query.action) conditions.push(eq(auditLogs.action, query.action));
      if (query.dateFrom) conditions.push(gte(auditLogs.timestamp, query.dateFrom));
      if (query.dateTo) conditions.push(lte(auditLogs.timestamp, query.dateTo));

      const [countResult] = await dbClient
        .select({ total: count() })
        .from(auditLogs)
        .where(and(...conditions));

      const total = Number(countResult?.total ?? 0);

      const data = await dbClient
        .select()
        .from(auditLogs)
        .where(and(...conditions))
        .orderBy(desc(auditLogs.timestamp), desc(auditLogs.id))
        .limit(limit)
        .offset(offset);

      return { data, total };
    },

    /**
     * SQL-aggregated audit statistics replacing the 10,000-row JS loop (PS-H2).
     */
    async getAuditStats(organizationId: string): Promise<{
      totalEvents: number;
      highRiskEvents: number;
      actions: Record<string, number>;
      entities: Record<string, number>;
      totalActions: number;
      activeUsers: number;
      actionsByType: Record<string, number>;
      recentActivity: Array<{ date: string; count: number }>;
    }> {
      const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const orgCondition = eq(auditLogs.organizationId, organizationId);

      const summaryRows = await dbClient
        .select({
          totalEvents: sql<number>`COUNT(*)::int`,
          highRiskEvents: sql<number>`COUNT(*) FILTER (WHERE ${auditLogs.riskLevel} IN ('high', 'critical'))::int`,
          activeUsers: sql<number>`COUNT(DISTINCT ${auditLogs.userId})::int`,
          recentCount: sql<number>`COUNT(*) FILTER (WHERE ${auditLogs.timestamp} >= ${oneDayAgo})::int`,
        })
        .from(auditLogs)
        .where(orgCondition);

      const summary = summaryRows[0];

      const actionRows = await dbClient
        .select({
          action: auditLogs.action,
          count: sql<number>`COUNT(*)::int`,
        })
        .from(auditLogs)
        .where(orgCondition)
        .groupBy(auditLogs.action)
        .orderBy(asc(auditLogs.action));

      const entityRows = await dbClient
        .select({
          resourceType: auditLogs.resourceType,
          count: sql<number>`COUNT(*)::int`,
        })
        .from(auditLogs)
        .where(orgCondition)
        .groupBy(auditLogs.resourceType)
        .orderBy(asc(auditLogs.resourceType));

      const actions: Record<string, number> = {};
      for (const row of actionRows) {
        if (row.action) {
          actions[row.action] = Number(row.count ?? 0);
        }
      }

      const entities: Record<string, number> = {};
      for (const row of entityRows) {
        if (row.resourceType) {
          entities[row.resourceType] = Number(row.count ?? 0);
        }
      }

      const totalEvents = Number(summary?.totalEvents ?? 0);
      const highRiskEvents = Number(summary?.highRiskEvents ?? 0);
      const activeUsers = Number(summary?.activeUsers ?? 0);
      const recentCount = Number(summary?.recentCount ?? 0);

      return {
        totalEvents,
        highRiskEvents,
        actions,
        entities,
        totalActions: totalEvents,
        activeUsers,
        actionsByType: actions,
        recentActivity: [
          {
            date: "Last 24h",
            count: recentCount,
          },
        ],
      };
    },
  };
}
