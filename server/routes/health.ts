/**
 * Database Health API Routes (SEC-H02)
 * Endpoints for monitoring database health, integrity verification, and retention scheduling.
 * Database internals and global retention controls require System Administrator privileges.
 */

import { Router } from 'express';
import { z } from 'zod';
import { databaseHealthService } from '../services/databaseHealthService';
import { secureHandler, validateInput } from '../utils/errorHandling';
import { isAuthenticated, requireSystemAdmin } from '../replitAuth';
import { retentionSchedulerService } from '../services/retentionSchedulerService';

const ALLOWED_TELEMETRY_EVENT_REGEX =
  /^(web_vital|ui_perf|client_metric|page_load|page\.|interaction|ai:)[a-zA-Z0-9._:-]*$/;

const FORBIDDEN_INTERNAL_EVENT_TYPES = new Set([
  'auditor_comment',
  'dsar_deletion_request',
]);

const metricsSchema = z.object({
  eventType: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .refine((val) => !FORBIDDEN_INTERNAL_EVENT_TYPES.has(val.toLowerCase()), {
      message: 'Internal system event types cannot be submitted via telemetry metrics',
    })
    .refine((val) => ALLOWED_TELEMETRY_EVENT_REGEX.test(val), {
      message:
        'Event type must start with an allowed telemetry prefix (web_vital, ui_perf, client_metric, page_load, page., interaction, ai:)',
    }),
  eventData: z.record(z.unknown()).optional(),
});

const router = Router();

/**
 * GET /api/health/database
 * Get comprehensive database health status (System Admin only - SEC-H02)
 */
router.get(
  '/database',
  isAuthenticated,
  requireSystemAdmin(),
  secureHandler(async (_req, res) => {
    const health = await databaseHealthService.checkHealth();

    res.json({
      success: true,
      data: health,
    });
  })
);

/**
 * GET /api/health/database/stats
 * Get database statistics (System Admin only - SEC-H02)
 */
router.get(
  '/database/stats',
  isAuthenticated,
  requireSystemAdmin(),
  secureHandler(async (_req, res) => {
    const stats = await databaseHealthService.getDatabaseStats();

    res.json({
      success: true,
      data: stats,
    });
  })
);

/**
 * POST /api/health/database/verify
 * Verify database integrity (System Admin only - SEC-H02)
 */
router.post(
  '/database/verify',
  isAuthenticated,
  requireSystemAdmin(),
  secureHandler(async (_req, res) => {
    const result = await databaseHealthService.verifyIntegrity();

    res.json({
      success: result.ok,
      data: result,
    });
  })
);

/**
 * POST /api/health/metrics
 * Log usage metric (authenticated opt-in)
 */
router.post(
  '/metrics',
  isAuthenticated,
  validateInput(metricsSchema),
  secureHandler(async (req, res) => {
    const { eventType, eventData } = req.body as z.infer<typeof metricsSchema>;

    await databaseHealthService.logUsageMetric(eventType, eventData ?? {});

    res.json({
      success: true,
      message: 'Metric logged',
    });
  })
);

/**
 * GET /api/health/retention
 * Get retention scheduler status (System Admin only - SEC-H02)
 */
router.get(
  '/retention',
  isAuthenticated,
  requireSystemAdmin(),
  secureHandler(async (_req, res) => {
    const status = retentionSchedulerService.getStatus();
    res.json({
      success: true,
      data: status,
    });
  })
);

/**
 * POST /api/health/retention/run
 * Trigger retention policy run immediately (System Admin only - SEC-H02)
 */
router.post(
  '/retention/run',
  isAuthenticated,
  requireSystemAdmin(),
  secureHandler(async (_req, res) => {
    const result = await retentionSchedulerService.runNow();
    res.json({
      success: true,
      data: result,
    });
  }, { audit: { action: 'update', entityType: 'retention_scheduler' } })
);

export default router;
