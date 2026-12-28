import { db } from "../db";
import { companyProfiles, documents } from "@shared/schema";
import { alertingService } from "./alertingService";
import { windowsEventLogService } from "./windowsEventLogService";
import { logger } from "../utils/logger";
import { eq } from "drizzle-orm";
import crypto from "crypto";
import pLimit from "p-limit";

const telemetryConcurrencyLimit = pLimit(4);

export class ComplianceTelemetryEngine {
  /**
   * Evaluate a real-time audit log entry for compliance/security policy violations
   * with bounded concurrency backpressure (PS-M7).
   */
  async evaluateEvent(event: {
    id: string;
    userId: string | null;
    organizationId: string | null;
    action: string;
    resourceType: string;
    resourceId: string | null;
    riskLevel: string;
    additionalContext: any;
    timestamp: Date;
  }): Promise<void> {
    return telemetryConcurrencyLimit(() => this.processEvent(event));
  }

  private async processEvent(event: {
    id: string;
    userId: string | null;
    organizationId: string | null;
    action: string;
    resourceType: string;
    resourceId: string | null;
    riskLevel: string;
    additionalContext: any;
    timestamp: Date;
  }): Promise<void> {
    try {
      const { action, resourceType, riskLevel, userId, organizationId, timestamp } = event;

      let isViolation = false;
      let violationReason = "";
      let eventId = 1000;

      const actionLower = action.toLowerCase();
      const resourceLower = resourceType.toLowerCase();

      // Rule A: High-risk security settings removals
      if (
        resourceLower === "pdf_security_removed" ||
        (actionLower === "delete" && resourceLower === "pdf_security")
      ) {
        isViolation = true;
        violationReason = "Document security encryption lock or watermark was explicitly removed.";
        eventId = 1002;
      }
      // Rule B: Failed/lockout authentication incidents
      else if (
        actionLower === "failed_login" ||
        (riskLevel === "medium" && resourceLower === "authentication")
      ) {
        const metadata = event.additionalContext || {};
        if (metadata.success === false) {
          isViolation = true;
          violationReason = "Repeated failed user login attempt or authentication block detected.";
          eventId = 1001;
        }
      }
      // Rule C: Critical policy catalog deletions
      else if (actionLower === "delete" && resourceLower === "document") {
        isViolation = true;
        violationReason = "Approved compliance policy or procedural document was deleted.";
        eventId = 1003;
      }
      // Rule D: Deleting active risk factors
      else if (actionLower === "delete" && resourceLower === "risk") {
        isViolation = true;
        violationReason = "Active risk item removed from register without formal residual review.";
        eventId = 1004;
      }

      if (!isViolation) {
        return;
      }

      logger.warn(`[ComplianceTelemetryEngine] GRC Telemetry Policy Breach Detected: ${violationReason}`, {
        eventId,
        userId,
        action,
      });

      // Alert the alertingService
      const currentAlerts = alertingService.getAlertMetrics().total;
      alertingService.updateMetric("security_events", currentAlerts + 1);

      // Log to Windows Event Viewer (or Winston fallback)
      await windowsEventLogService.logEvent(
        eventId,
        "Error",
        `GRC Compliance Violation: ${violationReason}`,
        {
          userId: userId || "system",
          action,
          resourceType,
          timestamp: timestamp.toISOString(),
        }
      );

      // Auto-draft an incident report document if org context exists
      if (organizationId) {
        // Fix: query companyProfiles by `companyProfiles.organizationId` (was erroneously `documents.companyProfileId`)
        const profileRecord = await db.query.companyProfiles.findFirst({
          where: eq(companyProfiles.organizationId, organizationId),
        });

        if (profileRecord) {
          const incidentId = `INC-${crypto.randomUUID().substring(0, 8).toUpperCase()}`;
          const incidentTitle = `Incident Report: GRC Telemetry Violation (${incidentId})`;

          const reportContent = `# Incident Report: Compliance Telemetry Violation (${incidentId})

## Executive Summary
This incident report was auto-drafted by CyberDocGen's real-time **AI Compliance Telemetry Engine** following a flagged security policy violation.

* **Incident ID**: ${incidentId}
* **Timestamp**: ${timestamp.toISOString()}
* **System Event ID**: ${eventId}
* **Trigger Event Action**: ${action}
* **Affected Resource Category**: ${resourceType}
* **Actor Profile**: ${userId || "System Administrator"}

---

## Detailed Policy Violation Assessment
The compliance telemetry engine detected a violation matching the GRC rule: **"${violationReason}"**.

### Action Details
The following security event trace was captured inside the immutable HMAC GRC ledger:
* **Event Log ID**: \`${event.id}\`
* **Risk Severity Index**: \`${riskLevel.toUpperCase()}\`
* **Network Host Trace**: \`${event.additionalContext?.ipAddress || "on-premises-vm"}\`

---

## Proposed Remediation Actions
1. **Access Audit**: Validate the credentials and actions of User ID \`${userId || "system"}\`.
2. **Control Restoral**: Re-establish the core encryption or control settings.
3. **Formal Verification**: Execute the AI Auditor Twin simulation to verify posture readiness.

*Report drafted autonomously by CyberDocGen telemetry systems.*`;

          const validCreatorId = userId || profileRecord.createdBy;
          if (validCreatorId) {
            await db.insert(documents).values({
              organizationId,
              companyProfileId: profileRecord.id,
              createdBy: validCreatorId,
              title: incidentTitle,
              description: `Automated incident report generated for telemetry alarm event ID ${eventId}.`,
              framework: "SOC2",
              category: "assessment",
              documentType: "text",
              content: reportContent,
              status: "draft",
              version: 1,
              aiGenerated: true,
              aiModel: "telemetry-rules-v1",
            });
            logger.info(
              `[ComplianceTelemetryEngine] Auto-drafted incident report document: ${incidentTitle}`
            );
          }
        }
      }
    } catch (error) {
      logger.error("[ComplianceTelemetryEngine] Event evaluation failure", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

export const complianceTelemetryEngine = new ComplianceTelemetryEngine();
