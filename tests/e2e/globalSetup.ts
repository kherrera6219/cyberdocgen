import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FullConfig } from "@playwright/test";

const DEFAULT_E2E_SUBDIR = "cyberdocgen-e2e-local";
const MANAGED_E2E_PREFIX = "cyberdocgen-e2e-";
const STALE_E2E_DIR_MAX_AGE_MS = 60 * 60 * 1000;
const LEGACY_LOCAL_E2E_DIR = path.resolve(process.cwd(), "test-data", "e2e-local");

function isSafeToClean(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  const tmpRoot = path.resolve(os.tmpdir());
  const testDataRoot = path.resolve(process.cwd(), "test-data");

  const inTmp =
    resolved !== tmpRoot && resolved.startsWith(`${tmpRoot}${path.sep}`);
  const inTestData =
    resolved !== testDataRoot && resolved.startsWith(`${testDataRoot}${path.sep}`);

  return inTmp || inTestData;
}

function ensureDataDirLayout(dataDir: string, runId: string): void {
  fs.mkdirSync(dataDir, { recursive: true });

  for (const subdir of ["storage", "uploads", "backups"]) {
    fs.mkdirSync(path.join(dataDir, subdir), { recursive: true });
  }

  fs.writeFileSync(
    path.join(dataDir, ".e2e-run-metadata.json"),
    JSON.stringify(
      {
        runId,
        initializedAt: new Date().toISOString(),
        pid: process.pid,
        dataDir,
      },
      null,
      2,
    ),
    "utf8",
  );
}

function resetAndInitializeDataDir(dataDir: string, runId: string): void {
  if (!isSafeToClean(dataDir)) {
    throw new Error(
      `Refusing to reset unsafe LOCAL_DATA_PATH "${dataDir}". Must reside inside os.tmpdir() or ./test-data/.`,
    );
  }

  fs.rmSync(dataDir, { recursive: true, force: true });
  ensureDataDirLayout(dataDir, runId);
}

function pruneStaleTempE2eDirs(activeDir: string): void {
  const tmpRoot = path.resolve(os.tmpdir());
  const cutoff = Date.now() - STALE_E2E_DIR_MAX_AGE_MS;

  try {
    for (const entry of fs.readdirSync(tmpRoot, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith(MANAGED_E2E_PREFIX)) {
        continue;
      }
      const candidate = path.join(tmpRoot, entry.name);
      if (candidate === activeDir || !isSafeToClean(candidate)) {
        continue;
      }
      try {
        const stats = fs.statSync(candidate);
        if (stats.mtimeMs < cutoff) {
          fs.rmSync(candidate, { recursive: true, force: true });
        }
      } catch {
        // Ignore locked or concurrently deleted temporary directories
      }
    }
  } catch {
    // Best-effort cleanup only
  }
}

/**
 * Playwright globalSetup (TST-M5)
 *
 * Ensures an isolated E2E LOCAL_DATA_PATH directory is initialized before tests
 * run without deleting an active `pgdata` directory already started by Playwright's
 * webServer. Returns a best-effort teardown callback for managed temp directories.
 */
export default async function globalSetup(_config?: FullConfig): Promise<() => Promise<void>> {
  const runId = `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const configuredPath = process.env.LOCAL_DATA_PATH?.trim();
  const managedPath = process.env.PLAYWRIGHT_E2E_MANAGED_DATA_PATH?.trim();

  const isolatedDir = configuredPath
    ? path.resolve(configuredPath)
    : path.join(os.tmpdir(), `${DEFAULT_E2E_SUBDIR}-${runId}`);

  // Playwright boots `webServer` before invoking `globalSetup`. If PGlite has
  // already initialized `pgdata` inside `isolatedDir`, preserve it so the live
  // database is never deleted out from under the running server.
  const activePgDataDir = path.join(isolatedDir, "pgdata");
  if (fs.existsSync(activePgDataDir)) {
    ensureDataDirLayout(isolatedDir, runId);
  } else {
    resetAndInitializeDataDir(isolatedDir, runId);
  }
  process.env.LOCAL_DATA_PATH = isolatedDir;

  pruneStaleTempE2eDirs(isolatedDir);

  // Also reset the legacy ./test-data/e2e-local directory if present and not active
  if (
    isolatedDir !== LEGACY_LOCAL_E2E_DIR &&
    fs.existsSync(LEGACY_LOCAL_E2E_DIR) &&
    isSafeToClean(LEGACY_LOCAL_E2E_DIR)
  ) {
    resetAndInitializeDataDir(LEGACY_LOCAL_E2E_DIR, runId);
  }

  const isManagedTempDir =
    (!configuredPath || (managedPath && path.resolve(managedPath) === isolatedDir)) &&
    isSafeToClean(isolatedDir);

  return async () => {
    if (isManagedTempDir && fs.existsSync(isolatedDir)) {
      try {
        fs.rmSync(isolatedDir, { recursive: true, force: true });
      } catch {
        // Ignore EBUSY on Windows if webServer PGlite is still draining;
        // stale directories are pruned automatically on the next run.
      }
    }
  };
}
