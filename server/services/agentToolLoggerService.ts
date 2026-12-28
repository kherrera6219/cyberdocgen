import crypto from "crypto";
import { storage } from "../storage";
import { logger } from "../utils/logger";
import { resolveAuditLogSecret } from "../utils/auditSignature";

export class AgentToolLoggerService {
  /**
   * Build the canonical signable payload for an agent tool execution record.
   */
  private buildHmacPayload(params: {
    organizationId: string;
    agentId: string;
    agentName: string;
    toolName: string;
    inputs: any;
    outputs: any;
    status: string;
    durationMs: number;
  }): string {
    const inputsStr = JSON.stringify(params.inputs || {});
    const outputsStr = JSON.stringify(params.outputs || {});
    return `${params.organizationId}:${params.agentId}:${params.agentName}:${params.toolName}:${inputsStr}:${outputsStr}:${params.status}:${params.durationMs}`;
  }

  /**
   * Log an automated agent tool execution in our tamper-proof compliance ledger
   */
  async logToolCall(params: {
    organizationId: string;
    agentId: string;
    agentName: string;
    toolName: string;
    inputs: any;
    outputs: any;
    status: 'success' | 'error' | 'denied';
    durationMs: number;
    ipAddress?: string;
  }) {
    try {
      // Lazily resolve AUDIT_LOG_SECRET via resolveAuditLogSecret() (CFG-02: fails closed in cloud prod, no hardcoded fallback).
      const hmacPayload = this.buildHmacPayload(params);
      const hmacSeal = crypto
        .createHmac("sha256", resolveAuditLogSecret())
        .update(hmacPayload)
        .digest("hex");

      const log = await storage.createAgentToolLog({
        organizationId: params.organizationId,
        agentId: params.agentId,
        agentName: params.agentName,
        toolName: params.toolName,
        inputs: params.inputs || {},
        outputs: params.outputs || {},
        status: params.status,
        durationMs: params.durationMs,
        ipAddress: params.ipAddress || "127.0.0.1",
        hmacSeal,
      });

      logger.info("[AgentToolLoggerService] Recorded tamper-proof agent tool execution", {
        id: log.id,
        toolName: params.toolName,
        agentName: params.agentName,
      });

      return log;
    } catch (error) {
      logger.error("[AgentToolLoggerService] Failed to record agent tool log:", error);
      throw error;
    }
  }

  /**
   * Verify the integrity of a tool log record using timing-safe comparison
   */
  verifyLogIntegrity(log: any): boolean {
    try {
      if (!log || typeof log.hmacSeal !== "string" || log.hmacSeal.length === 0) {
        return false;
      }

      const hmacPayload = this.buildHmacPayload(log);
      const calculatedSeal = crypto
        .createHmac("sha256", resolveAuditLogSecret())
        .update(hmacPayload)
        .digest("hex");

      const expectedBuf = Buffer.from(calculatedSeal, "utf8");
      const actualBuf = Buffer.from(log.hmacSeal, "utf8");
      if (expectedBuf.length !== actualBuf.length) {
        return false;
      }

      return crypto.timingSafeEqual(expectedBuf, actualBuf);
    } catch {
      return false;
    }
  }
}

export const agentToolLoggerService = new AgentToolLoggerService();
