import { db } from '../db';
import { agentMessageInbox, type AgentMessage, type InsertAgentMessage } from '@shared/schema';
import { eq, and, desc, asc, inArray, sql } from 'drizzle-orm';
import { logger } from '../utils/logger';

const DEFAULT_LEASE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 60_000;

interface RawAgentMessageRow {
  id: string;
  organization_id?: string | null;
  organizationId?: string | null;
  sender_agent?: string;
  senderAgent?: string;
  recipient_agent?: string;
  recipientAgent?: string;
  topic: string;
  payload: unknown;
  priority: number | null;
  status: string | null;
  attempts: number | null;
  queued_at?: Date | string;
  queuedAt?: Date | string;
  processed_at?: Date | string | null;
  processedAt?: Date | string | null;
}

function normalizeMessageRow(row: RawAgentMessageRow): AgentMessage {
  const queuedAtRaw = row.queuedAt ?? row.queued_at;
  const processedAtRaw = row.processedAt ?? row.processed_at;
  return {
    id: row.id,
    organizationId: (row.organizationId ?? row.organization_id ?? null) as AgentMessage['organizationId'],
    senderAgent: (row.senderAgent ?? row.sender_agent ?? '') as string,
    recipientAgent: (row.recipientAgent ?? row.recipient_agent ?? '') as string,
    topic: row.topic,
    payload: row.payload,
    priority: row.priority ?? 0,
    status: row.status ?? 'queued',
    attempts: row.attempts ?? 0,
    queuedAt: queuedAtRaw instanceof Date ? queuedAtRaw : new Date(queuedAtRaw ?? Date.now()),
    processedAt:
      processedAtRaw == null
        ? null
        : processedAtRaw instanceof Date
        ? processedAtRaw
        : new Date(processedAtRaw),
  };
}

function extractRows(result: unknown): RawAgentMessageRow[] {
  if (Array.isArray(result)) {
    return result as RawAgentMessageRow[];
  }
  if (result && typeof result === 'object' && Array.isArray((result as { rows?: unknown }).rows)) {
    return (result as { rows: RawAgentMessageRow[] }).rows;
  }
  return [];
}

function isSkipLockedUnsupportedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return (
    message.includes('skip locked') ||
    message.includes('for update') ||
    message.includes('syntax error')
  );
}

export class AgentQueueService {
  private readonly leaseTtlMs: number;
  private readonly maxAttempts: number;

  constructor(options?: { leaseTtlMs?: number; maxAttempts?: number }) {
    this.leaseTtlMs = options?.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
    this.maxAttempts = options?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  }

  /**
   * Send a message to another agent (enqueue)
   */
  async enqueueMessage(
    senderAgent: string,
    recipientAgent: string,
    topic: string,
    payload: any,
    priority: number = 0
  ): Promise<AgentMessage> {
    try {
      const [msg] = await db.insert(agentMessageInbox).values({
        senderAgent,
        recipientAgent,
        topic,
        payload,
        priority,
        status: 'queued',
        attempts: 0,
      }).returning();

      logger.debug(`[AgentQueue] Enqueued message from ${senderAgent} -> ${recipientAgent} on topic "${topic}"`, {
        messageId: msg.id
      });

      return msg as AgentMessage;
    } catch (error) {
      logger.error('[AgentQueue] Failed to enqueue agent message', { error });
      throw new Error('Failed to enqueue message');
    }
  }

  /**
   * Recover stale 'processing' leases older than leaseTtlMs.
   * Rows that have exhausted maxAttempts are transitioned to 'failed';
   * remaining stale rows are re-queued for another worker to claim.
   */
  async recoverStaleLocks(leaseTtlMs: number = this.leaseTtlMs): Promise<number> {
    const staleCutoff = new Date(Date.now() - leaseTtlMs);
    const staleCutoffIso = staleCutoff.toISOString();

    try {
      const result = await db.execute(sql`
        UPDATE agent_message_inbox
        SET
          status = CASE
            WHEN COALESCE(attempts, 0) >= ${this.maxAttempts} THEN 'failed'
            ELSE 'queued'
          END,
          processed_at = CASE
            WHEN COALESCE(attempts, 0) >= ${this.maxAttempts} THEN NOW()
            ELSE NULL
          END,
          payload = CASE
            WHEN jsonb_typeof(payload) = 'object' THEN
              payload || jsonb_build_object(
                'lastError', 'Lease expired while processing',
                '_recoveredAt', ${new Date().toISOString()}::text
              )
            ELSE payload
          END
        WHERE status = 'processing'
          AND COALESCE(processed_at, queued_at) <= ${staleCutoffIso}::timestamptz
        RETURNING id
      `);

      const recovered = extractRows(result).length;
      if (recovered > 0) {
        logger.warn(`[AgentQueue] Recovered ${recovered} stale processing lease(s)`, {
          leaseTtlMs,
          staleCutoffIso,
        });
      }
      return recovered;
    } catch (error) {
      logger.error('[AgentQueue] Failed to recover stale processing leases', { error, leaseTtlMs });
      throw error;
    }
  }

  /**
   * Atomically claim queued messages for a recipient agent in a single SQL statement
   * using FOR UPDATE SKIP LOCKED (with a safe transactional fallback if unsupported).
   */
  async dequeueMessages(recipientAgent: string, limit: number = 5): Promise<AgentMessage[]> {
    const safeLimit = Math.max(1, Math.min(Math.floor(limit), 100));
    const nowIso = new Date().toISOString();

    try {
      // Reclaim expired 'processing' leases before claiming new work.
      await this.recoverStaleLocks();

      try {
        const result = await db.execute(sql`
          UPDATE agent_message_inbox
          SET
            status = 'processing',
            attempts = COALESCE(attempts, 0) + 1,
            processed_at = NOW()
          WHERE id IN (
            SELECT id
            FROM agent_message_inbox
            WHERE recipient_agent = ${recipientAgent}
              AND status = 'queued'
              AND (
                jsonb_typeof(payload) <> 'object'
                OR payload->>'_nextAttemptAt' IS NULL
                OR payload->>'_nextAttemptAt' <= ${nowIso}
              )
            ORDER BY priority DESC, queued_at ASC
            FOR UPDATE SKIP LOCKED
            LIMIT ${safeLimit}
          )
          AND status = 'queued'
          RETURNING *
        `);

        return extractRows(result).map(normalizeMessageRow);
      } catch (skipLockedError) {
        if (!isSkipLockedUnsupportedError(skipLockedError)) {
          throw skipLockedError;
        }

        logger.warn('[AgentQueue] FOR UPDATE SKIP LOCKED unsupported; falling back to transactional claim', {
          recipientAgent,
          error: skipLockedError instanceof Error ? skipLockedError.message : String(skipLockedError),
        });

        return await db.transaction(async (tx) => {
          const candidates = await tx
            .select()
            .from(agentMessageInbox)
            .where(
              and(
                eq(agentMessageInbox.recipientAgent, recipientAgent),
                eq(agentMessageInbox.status, 'queued'),
                sql`(jsonb_typeof(${agentMessageInbox.payload}) <> 'object' OR ${agentMessageInbox.payload}->>'_nextAttemptAt' IS NULL OR ${agentMessageInbox.payload}->>'_nextAttemptAt' <= ${nowIso})`
              )
            )
            .orderBy(desc(agentMessageInbox.priority), asc(agentMessageInbox.queuedAt))
            .limit(safeLimit);

          if (candidates.length === 0) {
            return [];
          }

          const candidateIds = candidates.map((c) => c.id);
          const updatedMessages = await tx
            .update(agentMessageInbox)
            .set({
              status: 'processing',
              attempts: sql`COALESCE(${agentMessageInbox.attempts}, 0) + 1`,
              processedAt: new Date(),
            })
            .where(
              and(
                inArray(agentMessageInbox.id, candidateIds),
                eq(agentMessageInbox.status, 'queued')
              )
            )
            .returning();

          return updatedMessages as AgentMessage[];
        });
      }
    } catch (error) {
      logger.error('[AgentQueue] Failed to dequeue agent messages', { error, recipientAgent });
      throw error;
    }
  }

  /**
   * Mark a message as successfully processed
   */
  async markProcessed(messageId: string): Promise<void> {
    try {
      await db.update(agentMessageInbox)
        .set({
          status: 'delivered',
          processedAt: new Date()
        })
        .where(eq(agentMessageInbox.id, messageId));

      logger.debug(`[AgentQueue] Marked message ${messageId} as delivered`);
    } catch (error) {
      logger.error('[AgentQueue] Failed to mark message processed', { error, messageId });
      throw error;
    }
  }

  /**
   * Mark a message as failed with exponential backoff before retry
   */
  async markFailed(messageId: string, errorMsg?: string): Promise<void> {
    try {
      const [msg] = await db.select()
        .from(agentMessageInbox)
        .where(eq(agentMessageInbox.id, messageId))
        .limit(1);

      if (!msg) return;

      const attempts = msg.attempts ?? 0;
      const willRetry = attempts < this.maxAttempts;
      const exponentialDelay = Math.min(
        MAX_BACKOFF_MS,
        BASE_BACKOFF_MS * Math.pow(2, Math.max(0, attempts - 1))
      );
      const jitterFactor = 0.75 + Math.random() * 0.5;
      const backoffMs = Math.round(exponentialDelay * jitterFactor);
      const nextAttemptAt = willRetry ? new Date(Date.now() + backoffMs).toISOString() : undefined;

      const existingPayload =
        msg.payload && typeof msg.payload === 'object' && !Array.isArray(msg.payload)
          ? (msg.payload as Record<string, any>)
          : { value: msg.payload };

      const updatedPayload: Record<string, any> = {
        ...existingPayload,
        lastError: errorMsg || 'Unknown error',
        lastFailedAt: new Date().toISOString(),
      };

      if (willRetry && nextAttemptAt) {
        updatedPayload._nextAttemptAt = nextAttemptAt;
        updatedPayload._backoffMs = backoffMs;
      } else {
        delete updatedPayload._nextAttemptAt;
        delete updatedPayload._backoffMs;
      }

      await db.update(agentMessageInbox)
        .set({
          status: willRetry ? 'queued' : 'failed',
          processedAt: willRetry ? null : new Date(),
          payload: updatedPayload,
        })
        .where(eq(agentMessageInbox.id, messageId));

      logger.warn(
        `[AgentQueue] Message ${messageId} failed. ${willRetry ? `Scheduled for retry in ${backoffMs}ms.` : 'Moved to failed queue.'}`,
        {
          attempts,
          backoffMs: willRetry ? backoffMs : undefined,
          nextAttemptAt,
          error: errorMsg,
        }
      );
    } catch (error) {
      logger.error('[AgentQueue] Failed to process message failure status', { error, messageId });
      throw error;
    }
  }
}

export const agentQueueService = new AgentQueueService();
