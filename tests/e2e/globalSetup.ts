import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FullConfig } from "@playwright/test";

const DEFAULT_E2E_SUBDIR = "cyberdocgen-e2e-local";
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

function resetAndInitializeDataDir(dataDir: string, runId: string): void {
  if (!isSafeToClean(dataDir)) {
    throw new Error(
      `Refusing to reset unsafe LOCAL_DATA_PATH "${dataDir}". Must reside inside os.tmpdir() or ./test-data/.`,
    );
  }

  fs.rmSync(dataDir, { recursive: true, force: true });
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

/**
 * Playwright globalSetup (TST-M5)
 *
 * Cleanly resets and initializes an isolated E2E LOCAL_DATA_PATH directory before
 * every Playwright run so tests never inherit stale state from prior executions.
 * Returns a teardown callback that removes temporary E2E directories created in os.tmpdir().
 */
export default async function globalSetup(_config?: FullConfig): Promise<() => Promise<void>> {
  const runId = `e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const configuredPath = process.env.LOCAL_DATA_PATH?.trim();

  const isolatedDir = configuredPath
    ? path.resolve(configuredPath)
    : path.join(os.tmpdir(), `${DEFAULT_E2E_SUBDIR}-${runId}`);

  resetAndInitializeDataDir(isolatedDir, runId);
  process.env.LOCAL_DATA_PATH = isolatedDir;

  // Also reset the default ./test-data/e2e-local directory if used by playwright.config.ts webServer
  if (
    isolatedDir !== LEGACY_LOCAL_E2E_DIR &&
    fs.existsSync(LEGACY_LOCAL_E2E_DIR) &&
    isSafeToClean(LEGACY_LOCAL_E2E_DIR)
  ) {
    resetAndInitializeDataDir(LEGACY_LOCAL_E2E_DIR, runId);
  }

  const shouldTeardownTempDir = !configuredPath && isSafeToClean(isolatedDir);

  return async () => {
    if (shouldTeardownTempDir && fs.existsSync(isolatedDir)) {
      fs.rmSync(isolatedDir, { recursive: true, force: true });
    }
  };
}
