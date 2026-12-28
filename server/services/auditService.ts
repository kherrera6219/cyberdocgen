import { Request, Response, NextFunction } from "express";
import crypto from "crypto";
import { storage } from "../storage";
import { logger } from "../utils/logger";
import { type AuditLog, type AuditActionType } from "@shared/schema";
import { complianceTelemetryEngine } from "./complianceTelemetryEngine";
import { alertingService } from "./alertingService";

export enum RiskLevel {
  LOW = "low",
  MEDIUM = "medium",
  HIGH = "high",
  CRITICAL = "critical",
}

export const AuditAction = {
  READ: "view",
  VIEW: "view",
  CREATE: "create",
  UPDATE: "update",
  DELETE: "delete",
  DOWNLOAD: "download",
  APPROVE: "approve",
  REJECT: "reject",
  PUBLISH: "publish",
  ARCHIVE: "archive",
  GENERATE_INSIGHTS: "generate_insights",
  ANALYZE: "analyze",
  EXTRACT: "extract",
  CHAT: "chat",
  ASSESS: "assess",
  SCORE: "score",
  DATA_EXPORT: "download",
} as const;

export interface AuditLogEntry {
  userId?: string;
  organizationId?: string;
  action: AuditActionType | string;
  resourceType?: string;
  resourceId?: string;
  entityType?: string;
  entityId?: string;
  oldValues?: Record<string, any>;
  newValues?: Record<string, any>;
  ipAddress: string;
  userAgent?: string;
  sessionId?: string;
  metadata?: Record<string, any>;
  riskLevel?: RiskLevel;
  additionalContext?: Record<string, any>;
  details?: Record<string, any>;
}

export class AuditService {
  /**
   * Per-organization in-process async mutex queue (CRM-01).
   * Prevents concurrent audit writes on single-node PGlite (or within one Node worker)
   * from racing, while PostgreSQL `pg_advisory_xact_lock` inside `auditRepository.createAuditEntry`
   * serializes writes across multi-replica cloud instances.
   */
  private readonly orgWriteQueues = new Map<string, Promise<void>>();
  private auditWriteFailureCount = 0;

  private async runSerialized<T>(queueKey: string, task: () => Promise<T>): Promise<T> {
    const previous = this.orgWriteQueues.get(queueKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = previous.then(() => current);
    this.orgWriteQueues.set(queueKey, chained);

    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.orgWriteQueues.get(queueKey) === chained) {
        this.orgWriteQueues.delete(queueKey);
      }
    }
  }

  /**
   * Log an audit event
   */
  async logEvent(entry: AuditLogEntry): Promise<void> {
    await this.logAuditEvent(entry);
  }

  /**
   * Alias for logEvent to match legacy API
   */
  async logAudit(entry: AuditLogEntry): Promise<void> {
    await this.logAuditEvent(entry);
  }

  /**
   * Alias for logEvent to match legacy API from errorHandling
   */
  async logAction(entry: AuditLogEntry): Promise<void> {
    await this.logAuditEvent(entry);
  }

  async logAuditEvent(entry: AuditLogEntry): Promise<void> {
    const resourceType = entry.resourceType || entry.entityType || "unknown";
    const resourceId = entry.resourceId || entry.entityId || null;
    const metadata = entry.metadata ?? entry.additionalContext ?? entry.details ?? null;
    const riskLevel = entry.riskLevel ?? RiskLevel.LOW;
    const organizationId = entry.organizationId || null;
    const queueKey = organizationId ?? "__global__";

    try {
      // Always use cryptographically secure UUIDs in all modes (SEC-L02, DM-H10)
      const auditId = crypto.randomUUID();

      // BE-H02: Do NOT pre-populate `timestamp` before entering the mutex/transaction.
      // `auditRepository.createAuditEntry` assigns a strictly monotonic timestamp inside
      // the advisory-locked transaction to prevent out-of-order HMAC chain failures.
      const auditRecord = {
        id: auditId,
        userId: entry.userId || null,
        organizationId,
        action: String(entry.action),
        resourceType,
        resourceId,
        oldValues: entry.oldValues ?? null,
        newValues: entry.newValues ?? null,
        ipAddress: entry.ipAddress || "unknown",
        userAgent: entry.userAgent || null,
        riskLevel,
        additionalContext: metadata,
      };

      // Serialize per-org chain append in-process AND inside DB transaction + pg_advisory_xact_lock
      // inside `storage.createAuditEntry` (CRM-01, CMP-C03). Never falls back to null previousSignature on error.
      const createdAudit = await this.runSerialized(queueKey, async () => {
        return storage.createAuditEntry(auditRecord);
      });

      const resolvedTimestamp = createdAudit?.timestamp
        ? new Date(createdAudit.timestamp)
        : new Date();

      // Log sanitized operational summary (never raw oldValues/newValues/PII)
      logger.info("AUDIT", {
        id: auditId,
        action: entry.action,
        resource: `${resourceType}:${resourceId ?? "unknown"}`,
        userId: entry.userId ?? null,
        organizationId,
        riskLevel,
        ip: entry.ipAddress || "unknown",
      });

      if (riskLevel === RiskLevel.HIGH || riskLevel === RiskLevel.CRITICAL) {
        logger.warn("HIGH_RISK_AUDIT_EVENT", {
          id: auditId,
          action: auditRecord.action,
          resourceType: auditRecord.resourceType,
          resourceId: auditRecord.resourceId,
          userId: auditRecord.userId,
          organizationId: auditRecord.organizationId,
          riskLevel: auditRecord.riskLevel,
          timestamp: resolvedTimestamp.toISOString(),
          severity: "HIGH_RISK",
        });
      }

      // Trigger GRC Compliance Telemetry Engine via static import (PS-M7)
      complianceTelemetryEngine
        .evaluateEvent({
          id: auditRecord.id,
          userId: auditRecord.userId,
          organizationId: auditRecord.organizationId,
          action: auditRecord.action,
          resourceType: auditRecord.resourceType,
          resourceId: auditRecord.resourceId,
          riskLevel: auditRecord.riskLevel,
          additionalContext: auditRecord.additionalContext,
          timestamp: resolvedTimestamp,
        })
        .catch((telemetryErr) => {
          logger.error("[AuditService] Compliance Telemetry trigger failure", {
            error: telemetryErr instanceof Error ? telemetryErr.message : String(telemetryErr),
          });
        });
    } catch (error: unknown) {
      this.auditWriteFailureCount += 1;
      const errMessage = error instanceof Error ? error.message : "Unknown error";

      // OBS-08: Never log raw `entry` (which may contain sensitive oldValues/newValues/metadata)
      logger.error("Failed to log audit event", {
        error: errMessage,
        action: entry.action,
        resourceType,
        organizationId,
        failureCount: this.auditWriteFailureCount,
      });

      // CMP-M04: Alert on audit persistence failure (FedRAMP AU-5 / SOC 2 CC7.2)
      try {
        alertingService.updateMetric("audit_write_failures", this.auditWriteFailureCount);
        const currentSecEvents = alertingService.getAlertMetrics().total;
        alertingService.updateMetric("security_events", currentSecEvents + 1);
      } catch {
        // Never allow alerting failures to cascade
      }
    }
  }

  /**
   * Create audit log from Express request
   */
  async auditFromRequest(
    req: Request,
    action: string,
    resourceType: string,
    resourceId?: string,
    additionalContext?: Record<string, any>
  ): Promise<void> {
    const session = req.session as Record<string, any> | undefined;
    const user = (req as any).user;
    const userId = session?.userId || user?.claims?.sub || user?.id;
    const organizationId =
      session?.organizationId || user?.organizationId || (req as any).organizationId;

    const entry: AuditLogEntry = {
      userId,
      organizationId,
      action,
      resourceType,
      resourceId,
      ipAddress: req.ip || "unknown",
      userAgent: req.get("User-Agent"),
      sessionId: req.sessionID,
      riskLevel: this.calculateRiskLevel(action, resourceType),
      additionalContext,
    };

    await this.logAuditEvent(entry);
  }

  /**
   * Retrieve audit logs with filtering and pagination
   */
  async retrieve(
    organizationId: string,
    filters: any = {}
  ): Promise<{
    data: AuditLog[];
    total: number;
    page: number;
    limit: number;
  }> {
    try {
      const page = Math.max(1, parseInt(filters.page, 10) || 1);
      const limit = Math.min(Math.max(1, parseInt(filters.limit, 10) || 50), 100);

      const { data, total } = await storage.getAuditLogsDetailed(organizationId, {
        page,
        limit,
        entityType: filters.entityType,
        action: filters.action,
        dateFrom: filters.dateFrom ? new Date(filters.dateFrom) : undefined,
        dateTo: filters.dateTo ? new Date(filters.dateTo) : undefined,
      });

      return {
        data,
        total,
        page,
        limit,
      };
    } catch (error: unknown) {
      const errMessage = error instanceof Error ? error.message : "Unknown error";
      logger.error("Failed to retrieve audit logs", { error: errMessage });
      return { data: [], total: 0, page: 1, limit: 50 };
    }
  }

  /**
   * Alias for retrieve() to match test expectations
   */
  async getAuditLogs(
    organizationId: string,
    filters: any = {}
  ): Promise<{
    data: AuditLog[];
    total: number;
    page: number;
    limit: number;
  }> {
    return this.retrieve(organizationId, filters);
  }

  /**
   * Get a specific audit log by ID
   */
  async getAuditById(id: string, organizationId: string): Promise<AuditLog | null> {
    return await storage.getAuditLogById(id, organizationId);
  }

  /**
   * Get audit statistics for dashboard
   */
  async getStats(organizationId: string): Promise<any> {
    try {
      return await storage.getAuditStats(organizationId);
    } catch (error: unknown) {
      const errMessage = error instanceof Error ? error.message : "Unknown error";
      logger.error("Failed to get audit statistics", { error: errMessage });
      return {
        totalEvents: 0,
        highRiskEvents: 0,
        actions: {},
        entities: {},
      };
    }
  }

  /**
   * Alias for getStats() to match test expectations
   */
  async getAuditStats(organizationId: string): Promise<any> {
    return this.getStats(organizationId);
  }

  /**
   * Log a data access event
   */
  async auditDataAccess(
    userId: string,
    organizationId: string,
    resourceType: string,
    resourceId: string,
    action: string,
    req?: Request
  ): Promise<void> {
    const entry: AuditLogEntry = {
      userId,
      organizationId,
      action,
      resourceType,
      resourceId,
      ipAddress: req?.ip || "unknown",
      userAgent: req?.get("User-Agent"),
      riskLevel: this.calculateRiskLevel(action, resourceType),
    };

    await this.logAuditEvent(entry);
  }

  /**
   * Log an authentication event
   */
  async auditAuthEvent(
    action: string,
    userId: string | null,
    organizationIdOrReq: string | null | Request,
    req?: Request,
    success: boolean = true
  ): Promise<void> {
    const isReqArg =
      organizationIdOrReq !== null &&
      typeof organizationIdOrReq === "object" &&
      ("ip" in organizationIdOrReq || "get" in organizationIdOrReq);
    const resolvedReq = isReqArg ? (organizationIdOrReq as Request) : req;
    const resolvedOrgId = isReqArg ? undefined : (organizationIdOrReq as string | null) || undefined;

    const riskLevel = action === "failed_login" ? RiskLevel.MEDIUM : RiskLevel.LOW;

    const entry: AuditLogEntry = {
      userId: userId || undefined,
      organizationId: resolvedOrgId,
      action,
      resourceType: "authentication",
      ipAddress: resolvedReq?.ip || "unknown",
      userAgent: resolvedReq?.get?.("User-Agent"),
      riskLevel,
      additionalContext: { success },
    };

    await this.logAuditEvent(entry);
  }

  /**
   * Verify the integrity of the audit log chain and alert on tampering/corruption (CMP-M04).
   */
  async verifyChain(
    limit = 100,
    organizationId?: string
  ): Promise<{ valid: boolean; failedId?: string; count: number }> {
    try {
      const result = await storage.verifyAuditChain(limit, organizationId);
      if (!result.valid) {
        logger.error("Audit log HMAC chain integrity verification FAILED", {
          failedId: result.failedId,
          checkedCount: result.count,
          organizationId: organizationId ?? "all",
        });
        try {
          const currentSecEvents = alertingService.getAlertMetrics().total;
          alertingService.updateMetric("security_events", currentSecEvents + 1);
        } catch {
          // Ignore alerting failures
        }
      }
      return result;
    } catch (error) {
      logger.error("Error during audit chain verification", {
        error: error instanceof Error ? error.message : String(error),
      });
      return { valid: false, count: 0 };
    }
  }

  /**
   * Generate a comprehensive audit report
   */
  async generateAuditReport(
    startDate: Date,
    endDate: Date,
    organizationId: string
  ): Promise<any> {
    const logs = await storage.getAuditLogsByDateRange(startDate, endDate, organizationId);

    const stats = {
      totalEvents: logs.length,
      byAction: {} as Record<string, number>,
      byUser: {} as Record<string, number>,
      byRisk: {
        [RiskLevel.LOW]: 0,
        [RiskLevel.MEDIUM]: 0,
        [RiskLevel.HIGH]: 0,
        [RiskLevel.CRITICAL]: 0,
      },
    };

    logs.forEach((log) => {
      stats.byAction[log.action] = (stats.byAction[log.action] || 0) + 1;
      if (log.userId) {
        stats.byUser[log.userId] = (stats.byUser[log.userId] || 0) + 1;
      }

      const risk = (log.riskLevel as RiskLevel) || RiskLevel.LOW;
      switch (risk) {
        case RiskLevel.LOW:
          stats.byRisk[RiskLevel.LOW]++;
          break;
        case RiskLevel.MEDIUM:
          stats.byRisk[RiskLevel.MEDIUM]++;
          break;
        case RiskLevel.HIGH:
          stats.byRisk[RiskLevel.HIGH]++;
          break;
        case RiskLevel.CRITICAL:
          stats.byRisk[RiskLevel.CRITICAL]++;
          break;
        default:
          stats.byRisk[RiskLevel.LOW]++;
      }
    });

    return {
      period: { startDate, endDate },
      organizationId,
      summary: stats,
      events: logs,
    };
  }

  private calculateRiskLevel(action: string, resourceType: string): RiskLevel {
    const actionLower = action.toLowerCase();
    const resourceLower = resourceType.toLowerCase();

    if (actionLower === "delete" && resourceLower === "user") {
      return RiskLevel.CRITICAL;
    }

    const highRiskActions = ["delete", "archive", "reject"];
    if (highRiskActions.includes(actionLower)) {
      return RiskLevel.HIGH;
    }

    if (actionLower === "failed_login" || actionLower === "update") {
      return RiskLevel.MEDIUM;
    }

    return RiskLevel.LOW;
  }
}

export const auditService = new AuditService();

// Middleware to automatically audit API requests
export function auditMiddleware(action: string, resourceType: string) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      await auditService.auditFromRequest(req, action, resourceType);
      next();
    } catch (error: unknown) {
      const errMessage = error instanceof Error ? error.message : "Unknown error";
      logger.error("Audit middleware failed", { error: errMessage });
      next();
    }
  };
}
