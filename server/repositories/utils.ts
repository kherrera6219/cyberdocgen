import crypto from "crypto";
import { db } from "../db";
import type { AuditLog } from "@shared/schema";
import { stableStringify } from "../utils/dataIntegrity";

export interface UserFilters {
  search?: string;
  role?: string;
  status?: string;
  organizationId?: string;
  isActive?: boolean;
}

export interface PaginationParams {
  page?: number;
  limit?: number;
  offset?: number;
  sortBy?: string;
  sortOrder?: "asc" | "desc";
}

export interface PaginatedResult<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export const DEFAULT_PAGE_LIMIT = 25;
export const MAX_PAGE_LIMIT = 100;

export function normalizePagination(
  pagination?: PaginationParams,
  defaults?: { limit?: number; maxLimit?: number }
): { page: number; limit: number; offset: number } {
  const maxLimit = defaults?.maxLimit ?? MAX_PAGE_LIMIT;
  const defaultLimit = Math.min(defaults?.limit ?? DEFAULT_PAGE_LIMIT, maxLimit);

  const rawPage = Number(pagination?.page);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;

  const rawLimit = Number(pagination?.limit);
  const limit =
    Number.isFinite(rawLimit) && rawLimit >= 1
      ? Math.min(Math.floor(rawLimit), maxLimit)
      : defaultLimit;

  const rawOffset = Number(pagination?.offset);
  const hasExplicitPage = Number.isFinite(rawPage) && rawPage >= 1;
  const offset =
    !hasExplicitPage && Number.isFinite(rawOffset) && rawOffset >= 0
      ? Math.floor(rawOffset)
      : (page - 1) * limit;

  return {
    page,
    limit,
    offset,
  };
}

export function isTestEnvironment(): boolean {
  return process.env.NODE_ENV === "test" || process.env.VITEST === "true";
}

/**
 * Canonical forensic payload signed by HMAC for tamper-evident audit logs (CMP-C03).
 * Uses deterministic key sorting (`stableStringify`) so JSONB column roundtrips
 * through PostgreSQL never cause false-positive signature mismatches.
 */
export function buildAuditSignableData(
  log: Pick<
    AuditLog,
    | "id"
    | "userId"
    | "organizationId"
    | "action"
    | "resourceType"
    | "resourceId"
    | "oldValues"
    | "newValues"
    | "ipAddress"
    | "userAgent"
    | "riskLevel"
    | "additionalContext"
    | "timestamp"
  >
): string {
  const timestamp = log.timestamp
    ? new Date(log.timestamp).toISOString()
    : new Date(0).toISOString();

  return stableStringify({
    id: log.id ?? null,
    userId: log.userId ?? null,
    organizationId: log.organizationId ?? null,
    action: log.action,
    resourceType: log.resourceType,
    resourceId: log.resourceId ?? null,
    oldValues: log.oldValues ?? null,
    newValues: log.newValues ?? null,
    ipAddress: log.ipAddress ?? null,
    userAgent: log.userAgent ?? null,
    riskLevel: log.riskLevel ?? "low",
    additionalContext: log.additionalContext ?? null,
    timestamp,
  });
}

/**
 * Constant-time string comparison for HMAC signatures and secrets (SEC-M02).
 */
export function safeCompareStrings(a: string | null | undefined, b: string | null | undefined): boolean {
  if (a == null && b == null) {
    return true;
  }
  if (a == null || b == null) {
    return false;
  }
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Strip `passwordHash` before returning user objects to API consumers (SEC-H04).
 */
export type SafeUser<T extends { passwordHash?: unknown } = { passwordHash?: unknown }> = Omit<
  T,
  "passwordHash"
>;

export function sanitizeUser<T extends { passwordHash?: unknown }>(user: T): SafeUser<T> {
  const { passwordHash: _omitted, ...safe } = user;
  return safe;
}

/**
 * Execute `fn` inside a database transaction whenever the dbClient supports `.transaction()`.
 * Always runs inside a real PostgreSQL/PGlite transaction in runtime and integration tests,
 * while remaining resilient to lightweight unit-test DB mocks that omit `.transaction`.
 */
export async function runInTransaction<T>(
  dbClient: typeof db,
  fn: (tx: typeof db) => Promise<T>
): Promise<T> {
  const candidate = dbClient as unknown as {
    transaction?: (cb: (tx: typeof db) => Promise<T>) => Promise<T>;
  };
  if (typeof candidate.transaction === "function") {
    return await candidate.transaction(async (tx) => fn(tx));
  }
  return await fn(dbClient);
}

/**
 * Deterministically map a `(namespace, key)` pair to two signed 32-bit integers
 * suitable for `pg_advisory_xact_lock(int4, int4)` / `pg_try_advisory_lock(int4, int4)`.
 */
export function computeAdvisoryLockPair(namespace: string, key: string): [number, number] {
  const digest = crypto.createHash("sha256").update(`${namespace}:${key}`).digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
}
