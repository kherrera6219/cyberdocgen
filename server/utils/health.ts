import { Request, Response } from 'express';
import v8 from 'v8';
import { sql } from 'drizzle-orm';
import { logger } from './logger';
import { db } from '../db';
import { getProviders } from '../providers';
import { getRuntimeConfig, isLocalMode } from '../config/runtime';
import { CircuitState, getAllCircuitBreakerStats } from './circuitBreaker';
import { checkDiskSpace } from '../monitoring/diskMonitor';

interface HealthCheckResult {
  status: "pass" | "fail" | "warn";
  message: string;
  responseTime?: number;
  details?: Record<string, unknown>;
}

interface HealthCheck {
  status: "healthy" | "unhealthy" | "degraded";
  timestamp: string;
  version: string;
  uptime: number;
  uptimeSeconds: number;
  checks: {
    database: HealthCheckResult;
    memory: HealthCheckResult;
    disk: HealthCheckResult;
    external_services: HealthCheckResult;
  };
}

let shuttingDown = false;
let migrationsCompleted = false;

export function setShuttingDown(value: boolean): void {
  shuttingDown = value;
}

export function isServerShuttingDown(): boolean {
  return shuttingDown;
}

export function setMigrationsReady(value: boolean): void {
  migrationsCompleted = value;
}

class HealthCheckService {
  async checkDatabase(): Promise<HealthCheckResult> {
    try {
      const start = Date.now();

      if (isLocalMode()) {
        const providers = await getProviders();
        const isHealthy = await providers.db.healthCheck();

        if (!isHealthy) {
          return {
            status: "fail",
            message: "Database health check failed (local PGlite mode)",
          };
        }

        const responseTime = Date.now() - start;
        return {
          status: responseTime > 1000 ? "warn" : "pass",
          message: responseTime > 1000
            ? "PGlite database responding slowly (local mode)"
            : "PGlite database healthy (local mode)",
          responseTime,
        };
      }

      if (!db) {
        return {
          status: "fail",
          message: "Database not initialized",
        };
      }

      await db.execute(sql`SELECT 1`);
      const responseTime = Date.now() - start;

      return {
        status: responseTime > 1000 ? "warn" : "pass",
        message: responseTime > 1000 ? "Database responding slowly" : "Database connection healthy",
        responseTime,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      logger.error("Database health check failed", { error: message });

      // Never mask real DB errors as "pass" in dev/staging/prod (EHR-10, OPS-05)
      return {
        status: "fail",
        message: "Database connection failed",
        details: process.env.NODE_ENV === 'production' ? undefined : { error: message },
      };
    }
  }

  /**
   * Compute memory health against V8 heap_size_limit (NOT dynamic heapTotal) to avoid false-positive 503s (PS-H8).
   */
  checkMemory(): HealthCheckResult {
    const usage = process.memoryUsage();
    const heapStats = v8.getHeapStatistics();
    const heapUsedMB = Math.round(usage.heapUsed / (1024 * 1024));
    const heapLimitMB = Math.max(1, Math.round(heapStats.heap_size_limit / (1024 * 1024)));
    const rssMB = Math.round(usage.rss / (1024 * 1024));
    const usagePercent = (usage.heapUsed / heapStats.heap_size_limit) * 100;

    return {
      status: usagePercent > 90 ? "fail" : usagePercent > 80 ? "warn" : "pass",
      message: `Heap usage: ${heapUsedMB}MB / ${heapLimitMB}MB (${usagePercent.toFixed(1)}%), RSS: ${rssMB}MB`,
      details: {
        heapUsedMB,
        heapLimitMB,
        rssMB,
        usagePercent: Number(usagePercent.toFixed(1)),
      },
    };
  }

  /**
   * Real disk space check using Node 22 native `fs.promises.statfs()` (OPS-05, OBS-14).
   */
  async checkDisk(): Promise<HealthCheckResult> {
    const report = await checkDiskSpace();
    if (!report.available || report.freeGB === undefined || report.usedPercent === undefined) {
      return {
        status: "warn",
        message: "Disk space check unavailable",
        details: {
          targetPath: report.targetPath,
          ...(process.env.NODE_ENV !== 'production' ? { error: report.error } : {}),
        },
      };
    }

    const freeMB = Math.round((report.freeBytes ?? 0) / (1024 * 1024));
    const freePercent = 100 - report.usedPercent;

    if (freePercent < 2 || freeMB < 100) {
      return {
        status: "fail",
        message: `Critical disk space low: ${report.freeGB.toFixed(2)} GB free (${freePercent.toFixed(1)}%)`,
        details: {
          freeGB: Number(report.freeGB.toFixed(2)),
          totalGB: Number((report.totalGB ?? 0).toFixed(2)),
          usedPercent: Number(report.usedPercent.toFixed(1)),
        },
      };
    }

    if (freePercent < 10 || report.freeGB < 1) {
      return {
        status: "warn",
        message: `Disk space running low: ${report.freeGB.toFixed(2)} GB free (${freePercent.toFixed(1)}%)`,
        details: {
          freeGB: Number(report.freeGB.toFixed(2)),
          totalGB: Number((report.totalGB ?? 0).toFixed(2)),
          usedPercent: Number(report.usedPercent.toFixed(1)),
        },
      };
    }

    return {
      status: "pass",
      message: `Disk space healthy: ${report.freeGB.toFixed(2)} GB free (${freePercent.toFixed(1)}%)`,
      details: {
        freeGB: Number(report.freeGB.toFixed(2)),
        totalGB: Number((report.totalGB ?? 0).toFixed(2)),
        usedPercent: Number(report.usedPercent.toFixed(1)),
      },
    };
  }

  /**
   * Report cached circuit-breaker state for external services — NEVER makes live outbound API calls (EHR-10, PS-H8).
   */
  checkExternalServices(): HealthCheckResult {
    const breakerStats = getAllCircuitBreakerStats();
    const services = Object.entries(breakerStats).map(([name, stats]) => ({
      name,
      state: stats.state,
      status: stats.state === CircuitState.OPEN ? ('fail' as const) : stats.state === CircuitState.HALF_OPEN ? ('warn' as const) : ('pass' as const),
      totalFailures: stats.totalFailures,
      totalRequests: stats.totalRequests,
    }));

    const openServices = services.filter((s) => s.state === CircuitState.OPEN);
    const halfOpenServices = services.filter((s) => s.state === CircuitState.HALF_OPEN);

    if (openServices.length > 0) {
      return {
        status: "warn",
        message: `${openServices.length} external service circuit breaker(s) open: ${openServices.map((s) => s.name).join(', ')}`,
        details: { services },
      };
    }

    if (halfOpenServices.length > 0) {
      return {
        status: "warn",
        message: `${halfOpenServices.length} external service(s) recovering`,
        details: { services },
      };
    }

    return {
      status: "pass",
      message: "All external service circuit breakers closed",
      details: { services },
    };
  }

  async checkStorageReadiness(): Promise<HealthCheckResult> {
    try {
      const config = getRuntimeConfig();
      if (config.storage.type === 'local') {
        const providers = await getProviders();
        await providers.storage.exists('__health_probe__');
        return {
          status: "pass",
          message: "Local filesystem storage ready",
        };
      }

      if (!config.storage.bucket && process.env.NODE_ENV === 'production') {
        return {
          status: "fail",
          message: "Cloud storage bucket not configured",
        };
      }

      return {
        status: "pass",
        message: "Cloud storage configured",
      };
    } catch (error) {
      return {
        status: "fail",
        message: "Storage provider readiness check failed",
        details: process.env.NODE_ENV === 'production'
          ? undefined
          : { error: error instanceof Error ? error.message : String(error) },
      };
    }
  }

  async performHealthCheck(): Promise<HealthCheck> {
    const [database, memory, disk, external_services] = await Promise.all([
      this.checkDatabase(),
      Promise.resolve(this.checkMemory()),
      this.checkDisk(),
      Promise.resolve(this.checkExternalServices()),
    ]);

    const checks = { database, memory, disk, external_services };
    const hasFailures = Object.values(checks).some((check) => check.status === "fail");
    const hasWarnings = Object.values(checks).some((check) => check.status === "warn");

    const uptimeSeconds = Number(process.uptime().toFixed(3));

    return {
      status: hasFailures ? "unhealthy" : hasWarnings ? "degraded" : "healthy",
      timestamp: new Date().toISOString(),
      version: process.env.APP_VERSION || process.env.npm_package_version || "2.4.0",
      uptime: uptimeSeconds,
      uptimeSeconds,
      checks,
    };
  }
}

const healthCheckService = new HealthCheckService();

export async function healthCheckHandler(_req: Request, res: Response) {
  try {
    const healthCheck = await healthCheckService.performHealthCheck();
    // Return 200 for both 'healthy' and 'degraded' so non-critical warnings never trigger restart loops; 503 only for 'unhealthy' (OPS-05, PS-H8)
    const statusCode = healthCheck.status === 'unhealthy' ? 503 : 200;
    res.status(statusCode).json(healthCheck);
  } catch (error) {
    const uptimeSeconds = Number(process.uptime().toFixed(3));
    res.status(503).json({
      status: 'unhealthy',
      timestamp: new Date().toISOString(),
      version: process.env.APP_VERSION || process.env.npm_package_version || '2.4.0',
      uptime: uptimeSeconds,
      uptimeSeconds,
      checks: {
        database: { status: 'fail', message: 'Health check failed' },
        memory: { status: 'fail', message: 'Health check failed' },
        disk: { status: 'fail', message: 'Health check failed' },
        external_services: { status: 'fail', message: 'Health check failed' },
      },
      ...(process.env.NODE_ENV !== 'production'
        ? { error: error instanceof Error ? error.message : 'Unknown error' }
        : {}),
    });
  }
}

export async function readinessCheckHandler(_req: Request, res: Response) {
  try {
    if (shuttingDown) {
      return res.status(503).json({
        status: 'not ready',
        message: 'Server is shutting down',
        timestamp: new Date().toISOString(),
      });
    }

    const [dbCheck, storageCheck] = await Promise.all([
      healthCheckService.checkDatabase(),
      healthCheckService.checkStorageReadiness(),
    ]);

    if (dbCheck.status === 'fail') {
      return res.status(503).json({
        status: 'not ready',
        message: 'Database not available',
        checks: { database: dbCheck, storage: storageCheck, migrationsCompleted },
        timestamp: new Date().toISOString(),
      });
    }

    if (storageCheck.status === 'fail') {
      return res.status(503).json({
        status: 'not ready',
        message: 'Storage not available',
        checks: { database: dbCheck, storage: storageCheck, migrationsCompleted },
        timestamp: new Date().toISOString(),
      });
    }

    res.status(200).json({
      status: 'ready',
      checks: {
        database: dbCheck.status,
        storage: storageCheck.status,
        migrations: migrationsCompleted ? 'complete' : 'pending_or_external',
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    res.status(503).json({
      status: 'not ready',
      message: process.env.NODE_ENV === 'production'
        ? 'Readiness check failed'
        : error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString(),
    });
  }
}

export async function livenessCheckHandler(_req: Request, res: Response) {
  const uptimeSeconds = Number(process.uptime().toFixed(3));
  res.status(200).json({
    status: 'alive',
    timestamp: new Date().toISOString(),
    uptime: uptimeSeconds,
    uptimeSeconds,
  });
}
