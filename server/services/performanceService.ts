import { LRUCache } from 'lru-cache';
import { logger } from '../utils/logger';
import { alertingService } from './alertingService';

interface PerformanceMetrics {
  requestCount: number;
  errorCount: number;
  clientErrorCount: number;
  totalResponseTime: number;
  slowQueries: number;
  memoryUsage: number;
  cpuUsage: number;
  activeConnections: number;
}

interface EndpointMetricStats {
  requests: number;
  errors: number;
  clientErrors: number;
  totalTime: number;
  avgTime: number;
  minTime: number;
  maxTime: number;
}

interface PerformanceServiceOptions {
  enableBackgroundTasks?: boolean;
}

const MAX_CACHE_ENTRIES = 500;
const MAX_ENDPOINT_ENTRIES = 500;
const ENDPOINT_METRICS_TTL_MS = 60 * 60 * 1000; // 1 hour

export class PerformanceService {
  private metrics: PerformanceMetrics = {
    requestCount: 0,
    errorCount: 0,
    clientErrorCount: 0,
    totalResponseTime: 0,
    slowQueries: 0,
    memoryUsage: 0,
    cpuUsage: 0,
    activeConnections: 0
  };

  private readonly CACHE_TTL = 5 * 60 * 1000; // 5 minutes
  private readonly SLOW_QUERY_THRESHOLD = 1000; // 1 second
  private readonly cache = new LRUCache<string, { data: any; expiry: number; hits: number }>({
    max: MAX_CACHE_ENTRIES,
    ttl: this.CACHE_TTL,
  });
  private readonly endpointMetrics = new LRUCache<string, EndpointMetricStats>({
    max: MAX_ENDPOINT_ENTRIES,
    ttl: ENDPOINT_METRICS_TTL_MS,
  });
  private cacheHits = 0;
  private cacheMisses = 0;
  private startTime = Date.now();
  private monitoringInterval: NodeJS.Timeout | null = null;
  private cacheCleanupInterval: NodeJS.Timeout | null = null;

  constructor(options: PerformanceServiceOptions = {}) {
    const enableBackgroundTasks = options.enableBackgroundTasks !== false;
    if (enableBackgroundTasks) {
      this.startPerformanceMonitoring();
      this.startCacheCleanup();
    }
  }

  /**
   * Normalize dynamic route parameters (UUIDs, ObjectIDs, numeric IDs) so
   * high-cardinality paths cannot cause unbounded metric cardinality.
   */
  normalizeEndpoint(endpoint: string): string {
    const pathOnly = endpoint.split('?')[0];
    return pathOnly
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
      .replace(/(?<=\/)[0-9a-f]{24}(?=\/|$)/gi, ':id')
      .replace(/(?<=\/)\d+(?=\/|$)/g, ':id');
  }

  /**
   * Record HTTP request telemetry.
   * When a numeric HTTP status code is provided (as 2nd or 4th arg), only statusCode >= 500
   * increments server errorCount; 4xx responses are tracked separately in clientErrorCount.
   * Boolean callers remain fully supported for backward compatibility.
   */
  recordRequest(
    responseTime: number,
    isErrorOrStatusCode: boolean | number,
    endpoint?: string,
    statusCode?: number
  ): void {
    const resolvedStatusCode =
      typeof isErrorOrStatusCode === 'number'
        ? isErrorOrStatusCode
        : typeof statusCode === 'number'
        ? statusCode
        : undefined;

    const isServerError =
      resolvedStatusCode !== undefined
        ? resolvedStatusCode >= 500
        : Boolean(isErrorOrStatusCode);
    const isClientError =
      resolvedStatusCode !== undefined
        ? resolvedStatusCode >= 400 && resolvedStatusCode < 500
        : false;

    this.metrics.requestCount++;
    this.metrics.errorCount += isServerError ? 1 : 0;
    this.metrics.clientErrorCount += isClientError ? 1 : 0;
    this.metrics.totalResponseTime += responseTime;

    // Track endpoint-specific metrics under normalized route key
    if (endpoint) {
      const normalizedKey = this.normalizeEndpoint(endpoint);
      let endpointStats = this.endpointMetrics.get(normalizedKey);
      if (!endpointStats) {
        endpointStats = {
          requests: 0,
          errors: 0,
          clientErrors: 0,
          totalTime: 0,
          avgTime: 0,
          minTime: Infinity,
          maxTime: 0
        };
      }

      endpointStats.requests++;
      endpointStats.errors += isServerError ? 1 : 0;
      endpointStats.clientErrors += isClientError ? 1 : 0;
      endpointStats.totalTime += responseTime;
      endpointStats.avgTime = endpointStats.totalTime / endpointStats.requests;
      endpointStats.minTime = Math.min(endpointStats.minTime, responseTime);
      endpointStats.maxTime = Math.max(endpointStats.maxTime, responseTime);
      this.endpointMetrics.set(normalizedKey, endpointStats);
    }

    // Keep errorCount as an absolute counter and publish derived rates separately.
    const errorRate = this.getErrorRate();
    alertingService.updateMetric('error_rate', errorRate);

    // Update average response time
    const avgResponseTime = this.getAverageResponseTime();
    alertingService.updateMetric('avg_response_time', avgResponseTime);

    // Track performance trends
    this.recordPerformanceTrend(responseTime, isServerError);
  }

  private performanceTrends: Array<{
    timestamp: Date;
    responseTime: number;
    isError: boolean;
  }> = [];

  private recordPerformanceTrend(responseTime: number, isError: boolean): void {
    this.performanceTrends.push({
      timestamp: new Date(),
      responseTime,
      isError
    });

    // Keep only last 1000 entries
    if (this.performanceTrends.length > 1000) {
      this.performanceTrends.shift();
    }
  }

  getEndpointMetrics(): Map<string, EndpointMetricStats> {
    return new Map(this.endpointMetrics.entries());
  }

  getPerformanceTrends(): any[] {
    return this.performanceTrends.slice(-100); // Last 100 entries
  }

  getDetailedMetrics(): any {
    return {
      ...this.metrics,
      endpoints: Object.fromEntries(this.endpointMetrics.entries()),
      trends: this.getPerformanceTrends(),
      healthStatus: this.getHealthStatus()
    };
  }

  private getHealthStatus(): string {
    const errorRate = this.getErrorRate();
    const avgResponseTime = this.getAverageResponseTime();

    if (errorRate > 10 || avgResponseTime > 5000) return 'critical';
    if (errorRate > 5 || avgResponseTime > 2000) return 'warning';
    return 'healthy';
  }

  // Intelligent caching with bounded LRU storage and accurate hit/miss tracking
  setCache(key: string, data: any, customTTL?: number): void {
    const ttl = customTTL || this.CACHE_TTL;
    this.cache.set(
      key,
      {
        data,
        expiry: Date.now() + ttl,
        hits: 0
      },
      { ttl }
    );
  }

  getCache(key: string): any | null {
    const item = this.cache.get(key);
    if (!item || Date.now() > item.expiry) {
      if (item) {
        this.cache.delete(key);
      }
      this.cacheMisses++;
      return null;
    }

    item.hits++;
    this.cacheHits++;
    return item.data;
  }

  // Query optimization tracking
  recordSlowQuery(query: string, duration: number) {
    logger.warn('Slow query detected', {
      query: query.substring(0, 100) + '...',
      duration,
      threshold: this.SLOW_QUERY_THRESHOLD
    });

    this.metrics.slowQueries++;
  }

  // Resource monitoring
  private startPerformanceMonitoring() {
    this.monitoringInterval = setInterval(() => {
      const memUsage = process.memoryUsage();
      this.metrics.memoryUsage = memUsage.heapUsed;

      // CPU usage approximation
      const cpuUsage = process.cpuUsage();
      this.metrics.cpuUsage = (cpuUsage.user + cpuUsage.system) / 1000000;

      // Log performance metrics
      logger.info('Performance metrics', {
        requestsPerSecond: this.getRequestsPerSecond(),
        avgResponseTime: this.getAverageResponseTime(),
        errorRate: this.getErrorRate(),
        clientErrorRate: this.getClientErrorRate(),
        memoryMB: Math.round(memUsage.heapUsed / 1024 / 1024),
        cacheHitRate: this.getCacheHitRate(),
        slowQueries: this.metrics.slowQueries
      });

      // Reset counters periodically
      if (this.metrics.requestCount > 10000) {
        this.resetMetrics();
      }
    }, 60000); // Every minute
    this.monitoringInterval.unref?.();
  }

  private startCacheCleanup() {
    this.cacheCleanupInterval = setInterval(() => {
      this.cache.purgeStale();
      this.endpointMetrics.purgeStale();
    }, 300000); // Every 5 minutes
    this.cacheCleanupInterval.unref?.();
  }

  dispose() {
    if (this.monitoringInterval) {
      clearInterval(this.monitoringInterval);
      this.monitoringInterval = null;
    }
    if (this.cacheCleanupInterval) {
      clearInterval(this.cacheCleanupInterval);
      this.cacheCleanupInterval = null;
    }
  }

  private resetMetrics() {
    this.metrics = {
      requestCount: 0,
      errorCount: 0,
      clientErrorCount: 0,
      totalResponseTime: 0,
      slowQueries: 0,
      memoryUsage: this.metrics.memoryUsage,
      cpuUsage: this.metrics.cpuUsage,
      activeConnections: this.metrics.activeConnections
    };
    this.cacheHits = 0;
    this.cacheMisses = 0;
  }

  getRequestsPerSecond(): number {
    const uptimeSeconds = Math.max((Date.now() - this.startTime) / 1000, 0.001);
    return this.metrics.requestCount / uptimeSeconds;
  }

  getAverageResponseTime(): number {
    return this.metrics.requestCount > 0
      ? this.metrics.totalResponseTime / this.metrics.requestCount
      : 0;
  }

  getErrorRate(): number {
    return this.metrics.requestCount > 0
      ? (this.metrics.errorCount / this.metrics.requestCount) * 100
      : 0;
  }

  getClientErrorRate(): number {
    return this.metrics.requestCount > 0
      ? (this.metrics.clientErrorCount / this.metrics.requestCount) * 100
      : 0;
  }

  /**
   * Returns cache hit percentage bounded in [0, 100] computed from tracked hits / (hits + misses).
   */
  getCacheHitRate(): number {
    const totalLookups = this.cacheHits + this.cacheMisses;
    if (totalLookups <= 0) {
      return 0;
    }
    return Math.min(100, Math.max(0, (this.cacheHits / totalLookups) * 100));
  }

  getMetrics() {
    return {
      ...this.metrics,
      requestsPerSecond: this.getRequestsPerSecond(),
      averageResponseTime: this.getAverageResponseTime(),
      errorRate: this.getErrorRate(),
      clientErrorRate: this.getClientErrorRate(),
      cacheHitRate: this.getCacheHitRate(),
      uptime: Date.now() - this.startTime
    };
  }
}

export const performanceService = new PerformanceService();
