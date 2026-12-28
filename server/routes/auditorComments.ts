/**
 * Auditor Q&A Comments Routes (UX-H6)
 *
 * Provides org-scoped, audit-logged backend persistence for auditor comments & Q&A threads
 * (replacing insecure browser localStorage persistence in auditor-workspace.tsx).
 */

import crypto from "crypto";
import { Router, Response } from "express";
import { z } from "zod";
import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "../db";
import { usageMetrics } from "@shared/schema";
import { storage } from "../storage";
import { isAuthenticated, getRequiredUserId } from "../replitAuth";
import {
  requireOrganization,
  getDocumentWithOrgCheck,
  type MultiTenantRequest,
} from "../middleware/multiTenant";
import {
  secureHandler,
  validateInput,
  NotFoundError,
  getClientIp,
} from "../utils/errorHandling";
import { auditService, AuditAction, RiskLevel } from "../services/auditService";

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

const listCommentsQuerySchema = z.object({
  documentId: z.string().trim().max(128).optional(),
  controlId: z.string().trim().max(128).optional(),
  status: z.enum(["open", "resolved", "info"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const createCommentSchema = z.object({
  content: z.string().trim().min(1, "Comment content is required").max(4000),
  documentId: z.string().trim().min(1).max(128).optional(),
  controlId: z.string().trim().min(1).max(128).optional(),
  parentCommentId: z.string().trim().min(1).max(128).optional(),
  status: z.enum(["open", "resolved", "info"]).optional().default("open"),
});

const commentIdParamSchema = z.object({
  id: z.string().trim().min(1, "Comment ID is required").max(128),
});

const updateCommentStatusSchema = z.object({
  status: z.enum(["open", "resolved", "info"]),
});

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

async function loadOrganizationComments(organizationId: string): Promise<AuditorCommentRecord[]> {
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
}

const router = Router();

/**
 * GET /api/auditor/comments
 * List org-scoped auditor comments with optional documentId/controlId/status filters and pagination.
 */
router.get(
  "/",
  isAuthenticated,
  requireOrganization,
  validateInput(listCommentsQuerySchema, { source: "query" }),
  secureHandler(async (req: MultiTenantRequest, res: Response) => {
    const organizationId = req.organizationId!;
    const validated = (res.locals.validated?.query ?? req.query) as z.infer<
      typeof listCommentsQuerySchema
    >;
    const { documentId, controlId, status, limit = 50, offset = 0 } = validated;

    let comments = await loadOrganizationComments(organizationId);
    if (documentId) {
      comments = comments.filter((c) => c.documentId === documentId);
    }
    if (controlId) {
      comments = comments.filter((c) => c.controlId === controlId);
    }
    if (status) {
      comments = comments.filter((c) => c.status === status);
    }

    const total = comments.length;
    const paged = comments.slice(offset, offset + limit);

    res.json({
      success: true,
      data: {
        comments: paged,
        pagination: {
          total,
          limit,
          offset,
          hasMore: offset + paged.length < total,
        },
      },
    });
  })
);

/**
 * POST /api/auditor/comments
 * Persist a new org-scoped, audit-logged auditor Q&A comment.
 */
router.post(
  "/",
  isAuthenticated,
  requireOrganization,
  validateInput(createCommentSchema),
  secureHandler(async (req: MultiTenantRequest, res: Response) => {
    const userId = getRequiredUserId(req);
    const organizationId = req.organizationId!;
    const { content, documentId, controlId, parentCommentId, status } = req.body as z.infer<
      typeof createCommentSchema
    >;

    if (documentId) {
      const { authorized } = await getDocumentWithOrgCheck(documentId, organizationId);
      if (!authorized) {
        throw new NotFoundError("Document not found");
      }
    }

    if (parentCommentId) {
      const existingOrgComments = await loadOrganizationComments(organizationId);
      const parentExists = existingOrgComments.some((c) => c.id === parentCommentId);
      if (!parentExists) {
        throw new NotFoundError("Parent comment not found");
      }
    }

    const user = await storage.getUser(userId);
    const authorName =
      user && (user.firstName || user.lastName)
        ? `${user.firstName || ""} ${user.lastName || ""}`.trim()
        : user?.email || req.session?.tempUserName || "Auditor";
    const authorRole = req.organizationRole || user?.role || "auditor";

    const now = new Date().toISOString();
    const comment: AuditorCommentRecord = {
      id: `cmt_${crypto.randomUUID()}`,
      organizationId,
      ...(documentId ? { documentId } : {}),
      ...(controlId ? { controlId } : {}),
      ...(parentCommentId ? { parentCommentId } : {}),
      authorId: userId,
      authorName,
      authorRole,
      content,
      status,
      createdAt: now,
      updatedAt: now,
    };

    await db.insert(usageMetrics).values({
      eventType: AUDITOR_COMMENT_EVENT_TYPE,
      eventData: JSON.stringify(comment),
    });

    res.locals.auditEntityId = comment.id;

    await auditService.logAuditEvent({
      userId,
      organizationId,
      action: AuditAction.CREATE,
      resourceType: "auditor_comment",
      resourceId: comment.id,
      ipAddress: getClientIp(req),
      userAgent: req.get("User-Agent"),
      riskLevel: RiskLevel.LOW,
      additionalContext: {
        documentId: comment.documentId,
        controlId: comment.controlId,
        status: comment.status,
      },
    });

    res.status(201).json({
      success: true,
      data: comment,
    });
  })
);

/**
 * PATCH /api/auditor/comments/:id
 * Update the status of an existing org-scoped auditor comment.
 */
router.patch(
  "/:id",
  isAuthenticated,
  requireOrganization,
  validateInput(commentIdParamSchema, { source: "params" }),
  validateInput(updateCommentStatusSchema),
  secureHandler(async (req: MultiTenantRequest, res: Response) => {
    const userId = getRequiredUserId(req);
    const organizationId = req.organizationId!;
    const commentId = req.params.id;
    const { status } = req.body as z.infer<typeof updateCommentStatusSchema>;

    const comments = await loadOrganizationComments(organizationId);
    const existing = comments.find((c) => c.id === commentId);
    if (!existing) {
      throw new NotFoundError("Auditor comment not found");
    }

    const updated: AuditorCommentRecord = {
      ...existing,
      status,
      updatedAt: new Date().toISOString(),
    };

    await db.insert(usageMetrics).values({
      eventType: AUDITOR_COMMENT_EVENT_TYPE,
      eventData: JSON.stringify(updated),
    });

    await auditService.logAuditEvent({
      userId,
      organizationId,
      action: AuditAction.UPDATE,
      resourceType: "auditor_comment",
      resourceId: commentId,
      ipAddress: getClientIp(req),
      userAgent: req.get("User-Agent"),
      riskLevel: RiskLevel.LOW,
      oldValues: { status: existing.status },
      newValues: { status },
    });

    res.json({
      success: true,
      data: updated,
    });
  })
);

export default router;
