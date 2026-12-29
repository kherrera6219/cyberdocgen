import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "../db";
import { usageMetrics } from "@shared/schema";

const AUDITOR_COMMENT_EVENT_TYPE = "auditor_comment";

export interface AuditorCommentRecord {
  id: string;
  organizationId: string;
  documentId?: string;
  controlId?: string;
  parentCommentId?: string;
  authorId: string;
  authorName: string;
  authorRole: string;
  content: string;
  status: "open" | "resolved" | "info";
  createdAt: string;
  updatedAt: string;
}

function parseCommentRow(eventData: string | null): AuditorCommentRecord | null {
  if (!eventData) return null;
  try {
    const parsed = JSON.parse(eventData) as Partial<AuditorCommentRecord>;
    if (
      parsed &&
      typeof parsed.id === "string" &&
      typeof parsed.organizationId === "string" &&
      typeof parsed.content === "string"
    ) {
      return parsed as AuditorCommentRecord;
    }
  } catch {
    // Ignore malformed legacy rows
  }
  return null;
}

export const auditorCommentsRepository = {
  async loadOrganizationComments(organizationId: string): Promise<AuditorCommentRecord[]> {
    const escapedOrgPattern = `%"organizationId":"${organizationId.replace(/[%_\\]/g, "\\$&")}"%`;
    const rows = await db
      .select()
      .from(usageMetrics)
      .where(
        and(
          eq(usageMetrics.eventType, AUDITOR_COMMENT_EVENT_TYPE),
          sql`${usageMetrics.eventData} LIKE ${escapedOrgPattern}`
        )
      )
      .orderBy(desc(usageMetrics.timestamp), desc(usageMetrics.id));

    // Keep latest snapshot per comment ID (supports append-only status updates cleanly)
    const latestById = new Map<string, AuditorCommentRecord>();
    for (const row of rows) {
      const parsed = parseCommentRow(row.eventData);
      if (!parsed || parsed.organizationId !== organizationId) {
        continue;
      }
      if (!latestById.has(parsed.id)) {
        latestById.set(parsed.id, parsed);
      }
    }

    return Array.from(latestById.values()).sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
    );
  },

  async appendComment(comment: AuditorCommentRecord): Promise<void> {
    await db.insert(usageMetrics).values({
      eventType: AUDITOR_COMMENT_EVENT_TYPE,
      eventData: JSON.stringify(comment),
    });
  },
};
