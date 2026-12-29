import { Request, Response, NextFunction } from 'express';
import {
  Registry,
  collectDefaultMetrics,
  Histogram,
  Counter,
} from 'prom-client';

interface ConnectorTypeMetrics {
  requests: number;
  errors: number;
  avgResponseTime: number;
  lastResponseTime: number;
}

interface Metrics {
  requests: {
    total: number;
    byStatus: Record<number, number>;
    byEndpoint: Record<string, number>;
    responseTimes: number[];
  };
  ai: {
    documentsGenerated: number;
    analysisRequests: number;
    chatbotInteractions: number;
    errorRate: number;
  };
  database: {
    queries: number;
    errors: number;
    avgResponseTime: number;
  };
  security: {
    authAttempts: number;
    failedAuths: number;
    rateLimitHits: number;
  };
  connectors: {
    totalRequests: number;
    totalErrors: number;
    avgResponseTime: number;
    byType: Record<string, ConnectorTypeMetrics>;
  };
  counters?: Record<string, number>;
  uptime: number;
  startTime: Date;
}

const MAX_ENDPOINT_CARDINALITY = 200;
const MAX_CUSTOM_COUNTERS = 200;

const UUID_SEGMENT_RE = /\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi;
const NUMERIC_SEGMENT_RE = /\/\d+(?=\/|$)/g;
const LONG_HEX_SEGMENT_RE = /\/[0-9a-f]{24,}(?=\/|$)/gi;

function normalizeRouteLabel(req: Request, statusCode: number): string {
  // Prefer Express matched route template to guarantee bounded cardinality (OBS-09)
  const routePath = req.route?.path;
  if (routePath) {
    const base = req.baseUrl || '';
    const suffix = Array.isArray(routePath) ? String(routePath[0]) : String(routePath);
    return `${base}${suffix}` || '/';
  }

  // Unmatched 404/405 scanner paths must collapse to UNMATCHED
  if (statusCode === 404 || statusCode === 405) {
    return 'UNMATCHED';
  }

  // Fallback for middleware-handled paths or unit test mocks without req.route:
  // normalize dynamic ID segments to :id
  const rawPath = req.path || 'UNMATCHED';
  return rawPath
    .replace(UUID_SEGMENT_RE, '/:id')
    .replace(LONG_HEX_SEGMENT_RE, '/:id')
    .replace(NUMERIC_SEGMENT_RE, '/:id');
}

// Dedicated Prometheus Registry (OBS-04, OPS-12)
const promRegistry = new Registry();
promRegistry.setDefaultLabels({
  service: process.env.OTEL_SERVICE_NAME || 'cyberdocgen',
});

if (process.env.NODE_ENV !== 'test') {
  collectDefaultMetrics({ register: promRegistry });
}

const httpRequestDurationSeconds = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'Duration of HTTP requests in seconds',
  labelNames: ['method', 'route', 'status_code'] as const,
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
  registers: [promRegistry],
});

const httpRequestsTotal = new Counter({
  name: 'http_requests_total',
  help: 'Total number of HTTP requests',
  labelNames: ['method', 'route', 'status_code'] as const,
  registers: [promRegistry],
});

const aiRequestDurationSeconds = new Histogram({
  name: 'ai_request_duration_seconds',
  help: 'Duration of AI provider requests in seconds',
  labelNames: ['operation', 'status'] as const,
  buckets: [0.1, 0.5, 1, 2, 5, 10, 20, 30, 60],
  registers: [promRegistry],
});

const dbQueryDurationSeconds = new Histogram({
  name: 'db_query_duration_seconds',
  help: 'Duration of database queries in seconds',
  labelNames: ['status'] as const,
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [promRegistry],
});

const storageOperationsTotal = new Counter({
  name: 'storage_operations_total',
  help: 'Total storage and custom subsystem operations',
  labelNames: ['category', 'label'] as const,
  registers: [promRegistry],
});

class MetricsCollector {
  private metrics: Metrics;
  private statusCounts = new Map<number, number>();
  private endpointCounts = new Map<string, number>();
  private connectorTypeMetrics = new Map<string, ConnectorTypeMetrics>();
  private customCounters = new Map<string, number>();

  constructor() {
    this.metrics = this.createEmptyMetrics();
  }

  private createEmptyMetrics(): Metrics {
    return {
      requests: {
        total: 0,
        byStatus: Object.create(null) as Record<number, number>,
        byEndpoint: Object.create(null) as Record<string, number>,
        responseTimes: [],
      },
      ai: {
        documentsGenerated: 0,
        analysisRequests: 0,
        chatbotInteractions: 0,
        errorRate: 0,
      },
      database: {
        queries: 0,
        errors: 0,
        avgResponseTime: 0,
      },
      security: {
        authAttempts: 0,
        failedAuths: 0,
        rateLimitHits: 0,
      },
      connectors: {
        totalRequests: 0,
        totalErrors: 0,
        avgResponseTime: 0,
        byType: {},
      },
      counters: {},
      uptime: 0,
      startTime: new Date(),
    };
  }

  // Middleware to collect request metrics with bounded route-template cardinality
  requestMetrics() {
    return (req: Request, res: Response, next: NextFunction) => {
      const startTime = Date.now();

      res.on('finish', () => {
        const responseTimeMs = Date.now() - startTime;
        const statusCode = res.statusCode || 200;
        const method = (req.method || 'GET').toUpperCase();
        const route = normalizeRouteLabel(req, statusCode);

        this.metrics.requests.total++;
        const nextStatusCount = (this.statusCounts.get(statusCode) ?? 0) + 1;
        this.statusCounts.set(statusCode, nextStatusCount);
        Reflect.set(this.metrics.requests.byStatus, statusCode, nextStatusCount);

        let endpointKey = route;
        if (!this.endpointCounts.has(endpointKey)) {
          if (this.endpointCounts.size >= MAX_ENDPOINT_CARDINALITY) {
            endpointKey = 'OTHER';
          }
        }
        const nextEndpointCount = (this.endpointCounts.get(endpointKey) ?? 0) + 1;
        this.endpointCounts.set(endpointKey, nextEndpointCount);
        Reflect.set(this.metrics.requests.byEndpoint, endpointKey, nextEndpointCount);

        this.metrics.requests.responseTimes.push(responseTimeMs);
        if (this.metrics.requests.responseTimes.length > 1000) {
          this.metrics.requests.responseTimes.shift();
        }

        // Record into Prometheus registry
        const statusLabel = String(statusCode);
        httpRequestsTotal.inc({ method, route: endpointKey, status_code: statusLabel });
        httpRequestDurationSeconds.observe(
          { method, route: endpointKey, status_code: statusLabel },
          responseTimeMs / 1000
        );
      });

      next();
    };
  }

  // Track AI operations (optional durationMs for Prometheus histogram)
  trackAIOperation(
    type: 'generation' | 'analysis' | 'chat' | 'vision_analysis' | 'multimodal_chat',
    success: boolean = true,
    durationMs?: number
  ) {
    switch (type) {
      case 'generation':
        this.metrics.ai.documentsGenerated++;
        break;
      case 'analysis':
      case 'vision_analysis':
        this.metrics.ai.analysisRequests++;
        break;
      case 'chat':
      case 'multimodal_chat':
        this.metrics.ai.chatbotInteractions++;
        break;
    }

    if (!success) {
      this.metrics.ai.errorRate = (this.metrics.ai.errorRate * 0.95) + (1 * 0.05);
    } else {
      this.metrics.ai.errorRate = this.metrics.ai.errorRate * 0.95;
    }

    if (typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0) {
      aiRequestDurationSeconds.observe(
        { operation: type, status: success ? 'success' : 'error' },
        durationMs / 1000
      );
    }
  }

  // Track database operations
  trackDatabaseOperation(responseTime: number, success: boolean = true) {
    this.metrics.database.queries++;

    if (!success) {
      this.metrics.database.errors++;
    }

    if (this.metrics.database.avgResponseTime === 0) {
      this.metrics.database.avgResponseTime = responseTime;
    } else {
      this.metrics.database.avgResponseTime =
        (this.metrics.database.avgResponseTime * 0.9) + (responseTime * 0.1);
    }

    if (Number.isFinite(responseTime) && responseTime >= 0) {
      dbQueryDurationSeconds.observe(
        { status: success ? 'success' : 'error' },
        responseTime / 1000
      );
    }
  }

  /**
   * Track subsystem/storage counters in a dedicated bounded counter map and Prometheus counter.
   * NEVER mutates `this.metrics.requests.total` (fixes OBS-09).
   */
  incrementCounter(category: string, label?: string) {
    const safeCategory = (category || 'unknown').trim().slice(0, 64);
    const safeLabel = (label || 'default').trim().slice(0, 64);
    const compositeKey = label ? `${safeCategory}:${safeLabel}` : safeCategory;

    if (!this.customCounters.has(compositeKey) && this.customCounters.size >= MAX_CUSTOM_COUNTERS) {
      storageOperationsTotal.inc({ category: 'other', label: 'overflow' });
      return;
    }

    this.customCounters.set(compositeKey, (this.customCounters.get(compositeKey) || 0) + 1);
    this.metrics.counters = Object.fromEntries(this.customCounters.entries());
    storageOperationsTotal.inc({ category: safeCategory, label: safeLabel });
  }

  // Track security events
  trackSecurityEvent(type: 'auth_attempt' | 'auth_failure' | 'rate_limit') {
    switch (type) {
      case 'auth_attempt':
        this.metrics.security.authAttempts++;
        break;
      case 'auth_failure':
        this.metrics.security.failedAuths++;
        break;
      case 'rate_limit':
        this.metrics.security.rateLimitHits++;
        break;
    }
  }

  // Track connector API operations
  trackConnectorRequest(type: string, responseTime: number, success: boolean = true) {
    const safeType = typeof type === 'string' && type.trim() ? type.trim().toLowerCase() : 'unknown';
    this.metrics.connectors.totalRequests++;

    if (!success) {
      this.metrics.connectors.totalErrors++;
    }

    if (this.metrics.connectors.avgResponseTime === 0) {
      this.metrics.connectors.avgResponseTime = responseTime;
    } else {
      this.metrics.connectors.avgResponseTime =
        (this.metrics.connectors.avgResponseTime * 0.9) + (responseTime * 0.1);
    }

    if (!this.connectorTypeMetrics.has(safeType)) {
      this.connectorTypeMetrics.set(safeType, {
        requests: 0,
        errors: 0,
        avgResponseTime: 0,
        lastResponseTime: 0,
      });
    }

    const connectorMetrics = this.connectorTypeMetrics.get(safeType)!;
    connectorMetrics.requests++;
    connectorMetrics.lastResponseTime = responseTime;
    connectorMetrics.avgResponseTime =
      connectorMetrics.requests === 1
        ? responseTime
        : (connectorMetrics.avgResponseTime * 0.9) + (responseTime * 0.1);

    if (!success) {
      connectorMetrics.errors++;
    }

    this.metrics.connectors.byType = Object.fromEntries(this.connectorTypeMetrics.entries());
  }

  // Get current JSON metrics snapshot
  getMetrics(): Metrics & { computedMetrics: any } {
    const now = Date.now();
    const uptime = Math.floor((now - this.metrics.startTime.getTime()) / 1000);

    const responseTimes = this.metrics.requests.responseTimes;
    const avgResponseTime = responseTimes.length > 0
      ? responseTimes.reduce((a, b) => a + b, 0) / responseTimes.length
      : 0;

    const p95ResponseTime = responseTimes.length > 0
      ? [...responseTimes].sort((a, b) => a - b)[Math.floor(responseTimes.length * 0.95)]
      : 0;

    let serverErrors = 0;
    for (const [status, count] of this.statusCounts.entries()) {
      if (status >= 500) {
        serverErrors += count;
      }
    }

    return {
      ...this.metrics,
      uptime,
      computedMetrics: {
        avgResponseTime: Math.round(avgResponseTime),
        p95ResponseTime,
        requestsPerSecond: uptime > 0 ? this.metrics.requests.total / uptime : 0,
        errorRate: this.metrics.requests.total > 0
          ? (serverErrors / this.metrics.requests.total) * 100
          : 0,
        connectorErrorRate: this.metrics.connectors.totalRequests > 0
          ? (this.metrics.connectors.totalErrors / this.metrics.connectors.totalRequests) * 100
          : 0,
        authFailureRate: this.metrics.security.authAttempts > 0
          ? (this.metrics.security.failedAuths / this.metrics.security.authAttempts) * 100
          : 0,
      },
    };
  }

  // Reset metrics (for testing or periodic resets)
  reset() {
    this.statusCounts.clear();
    this.endpointCounts.clear();
    this.connectorTypeMetrics.clear();
    this.customCounters.clear();
    this.metrics = this.createEmptyMetrics();
    httpRequestsTotal.reset();
    httpRequestDurationSeconds.reset();
    aiRequestDurationSeconds.reset();
    dbQueryDurationSeconds.reset();
    storageOperationsTotal.reset();
  }
}

export const metricsCollector = new MetricsCollector();

/**
 * Return standard Prometheus text exposition format metrics (OBS-04).
 */
export async function getPrometheusMetrics(): Promise<string> {
  return promRegistry.metrics();
}

export function getPrometheusContentType(): string {
  return promRegistry.contentType;
}

export { promRegistry };
export type { Metrics };
