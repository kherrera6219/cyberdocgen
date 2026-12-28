/**
 * Native Local-Mode Disk Space Monitor (OBS-14, OPS-03, ARCH-07, PS-H10)
 *
 * Uses Node.js 22 native `fs.promises.statfs()` with zero child process spawning
 * (no PowerShell/wmic/df), reports exact errors instead of fabricating 100 GB free,
 * only runs in local desktop mode (`isLocalMode()`), and breaks the circular dependency
 * between `logger.ts` and `alertingService.ts`.
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../utils/logger';
import { getRuntimeConfig, isLocalMode } from '../config/runtime';
import { alertingService } from '../services/alertingService';

export interface DiskSpaceReport {
  available: boolean;
  targetPath: string;
  freeBytes?: number;
  totalBytes?: number;
  freeGB?: number;
  totalGB?: number;
  usedPercent?: number;
  error?: string;
}

const LOW_DISK_WARNING_GB = 10;
const POLL_INTERVAL_MS = 5 * 60 * 1000;
const STARTUP_DELAY_MS = 5_000;

let startupTimer: ReturnType<typeof setTimeout> | null = null;
let pollingInterval: ReturnType<typeof setInterval> | null = null;

export function resolveMonitoredDiskPath(customPath?: string): string {
  if (customPath) {
    return path.resolve(customPath);
  }
  const config = getRuntimeConfig();
  const candidate =
    config.database.dataDir ||
    config.storage.basePath ||
    process.env.LOCAL_DATA_PATH ||
    process.cwd();

  const resolved = path.resolve(candidate);
  // Walk up to an existing ancestor directory so statfs succeeds even before dataDir is created
  let current = resolved;
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) {
      return process.cwd();
    }
    current = parent;
  }
  return current;
}

/**
 * Inspect real filesystem capacity via Node.js native `fs.promises.statfs()`.
 */
export async function checkDiskSpace(customPath?: string): Promise<DiskSpaceReport> {
  const targetPath = resolveMonitoredDiskPath(customPath);

  try {
    const stats = await fs.promises.statfs(targetPath);
    const blockSize = Number(stats.bsize);
    const totalBytes = Number(stats.blocks) * blockSize;
    const freeBytes = Number(stats.bavail) * blockSize;
    const freeGB = freeBytes / (1024 ** 3);
    const totalGB = totalBytes / (1024 ** 3);
    const usedPercent = totalBytes > 0 ? ((totalBytes - freeBytes) / totalBytes) * 100 : 0;

    return {
      available: true,
      targetPath,
      freeBytes,
      totalBytes,
      freeGB,
      totalGB,
      usedPercent,
    };
  } catch (error) {
    return {
      available: false,
      targetPath,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

async function runLocalDiskCheck(): Promise<void> {
  const report = await checkDiskSpace();
  if (!report.available || report.freeGB === undefined) {
    logger.warn('Disk space telemetry check unavailable', {
      targetPath: report.targetPath,
      error: report.error,
    });
    return;
  }

  if (report.freeGB < LOW_DISK_WARNING_GB) {
    logger.warn(
      `SYSTEM WARNING: Low free disk space on ${report.targetPath}: ${report.freeGB.toFixed(2)} GB remaining.`,
      {
        targetPath: report.targetPath,
        freeGB: Number(report.freeGB.toFixed(2)),
        usedPercent: report.usedPercent !== undefined ? Number(report.usedPercent.toFixed(1)) : undefined,
      }
    );
  }

  try {
    alertingService.updateMetric('low_disk_space_alert', report.freeGB < LOW_DISK_WARNING_GB ? 1 : 0);
  } catch (error) {
    logger.warn('Failed to report disk telemetry metric', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Start background disk monitoring strictly in local desktop mode.
 */
export function startDiskMonitor(): void {
  if (!isLocalMode() || process.env.NODE_ENV === 'test') {
    return;
  }

  if (startupTimer || pollingInterval) {
    return;
  }

  startupTimer = setTimeout(() => {
    startupTimer = null;
    void runLocalDiskCheck();
  }, STARTUP_DELAY_MS);
  startupTimer.unref?.();

  pollingInterval = setInterval(() => {
    void runLocalDiskCheck();
  }, POLL_INTERVAL_MS);
  pollingInterval.unref?.();
}

/**
 * Stop background disk monitoring cleanly during graceful shutdown.
 */
export function stopDiskMonitor(): void {
  if (startupTimer) {
    clearTimeout(startupTimer);
    startupTimer = null;
  }
  if (pollingInterval) {
    clearInterval(pollingInterval);
    pollingInterval = null;
  }
}
