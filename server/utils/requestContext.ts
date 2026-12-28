import { AsyncLocalStorage } from 'async_hooks';
import crypto from 'crypto';

export interface RequestContext {
  requestId: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  userId?: string;
  organizationId?: string;
  traceFlags?: string;
}

export const requestContextStorage = new AsyncLocalStorage<RequestContext>();

/**
 * Execute a callback inside a request correlation context.
 */
export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return requestContextStorage.run(context, fn);
}

/**
 * Retrieve the active request context, if inside an async request scope.
 */
export function getRequestContext(): RequestContext | undefined {
  return requestContextStorage.getStore();
}

/**
 * Mutate fields on the active request context (e.g., once auth/tenant middleware resolves userId/organizationId).
 */
export function updateRequestContext(updates: Partial<RequestContext>): void {
  const store = requestContextStorage.getStore();
  if (!store) return;
  if (updates.userId !== undefined) store.userId = updates.userId;
  if (updates.organizationId !== undefined) store.organizationId = updates.organizationId;
  if (updates.traceId !== undefined) store.traceId = updates.traceId;
  if (updates.spanId !== undefined) store.spanId = updates.spanId;
  if (updates.parentSpanId !== undefined) store.parentSpanId = updates.parentSpanId;
  if (updates.requestId !== undefined) store.requestId = updates.requestId;
}

export function getRequestId(): string | undefined {
  return requestContextStorage.getStore()?.requestId;
}

export function getTraceId(): string | undefined {
  return requestContextStorage.getStore()?.traceId;
}

export function getSpanId(): string | undefined {
  return requestContextStorage.getStore()?.spanId;
}

export function getContextUserId(): string | undefined {
  return requestContextStorage.getStore()?.userId;
}

export function getContextOrganizationId(): string | undefined {
  return requestContextStorage.getStore()?.organizationId;
}

/**
 * Generate W3C Trace Context compatible hex IDs.
 */
export function generateW3CTraceId(): string {
  return crypto.randomBytes(16).toString('hex');
}

export function generateW3CSpanId(): string {
  return crypto.randomBytes(8).toString('hex');
}

const TRACEPARENT_REGEX = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;

/**
 * Parse a W3C `traceparent` header (`version-traceId-parentId-traceFlags`).
 */
export function parseTraceparent(headerValue: string | undefined): {
  traceId: string;
  parentSpanId: string;
  traceFlags: string;
} | null {
  if (!headerValue || typeof headerValue !== 'string') {
    return null;
  }
  const match = TRACEPARENT_REGEX.exec(headerValue.trim());
  if (!match) {
    return null;
  }
  const [, version, traceId, parentSpanId, traceFlags] = match;
  if (version.toLowerCase() === 'ff') return null;
  if (/^0+$/.test(traceId) || /^0+$/.test(parentSpanId)) return null;
  return {
    traceId: traceId.toLowerCase(),
    parentSpanId: parentSpanId.toLowerCase(),
    traceFlags: traceFlags.toLowerCase(),
  };
}

/**
 * Build a W3C `traceparent` header from the active or provided context.
 */
export function formatTraceparent(context?: Pick<RequestContext, 'traceId' | 'spanId' | 'traceFlags'>): string | undefined {
  const ctx = context ?? requestContextStorage.getStore();
  if (!ctx) return undefined;

  const cleanTrace = ctx.traceId.replace(/-/g, '').toLowerCase();
  const traceId = /^[0-9a-f]{32}$/.test(cleanTrace) ? cleanTrace : cleanTrace.padEnd(32, '0').slice(0, 32);

  const cleanSpan = ctx.spanId.replace(/-/g, '').toLowerCase();
  const spanId = /^[0-9a-f]{16}$/.test(cleanSpan) ? cleanSpan : cleanSpan.padEnd(16, '0').slice(0, 16);

  const flags = ctx.traceFlags && /^[0-9a-f]{2}$/.test(ctx.traceFlags) ? ctx.traceFlags : '01';
  return `00-${traceId}-${spanId}-${flags}`;
}

/**
 * Return standard outbound correlation headers (`X-Request-ID`, `traceparent`) for propagating traces.
 */
export function getOutboundTraceHeaders(): Record<string, string> {
  const ctx = requestContextStorage.getStore();
  if (!ctx) return {};
  const headers: Record<string, string> = {
    'X-Request-ID': ctx.requestId,
  };
  const traceparent = formatTraceparent(ctx);
  if (traceparent) {
    headers['traceparent'] = traceparent;
  }
  return headers;
}
