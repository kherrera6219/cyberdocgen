import fs from 'fs';
import os from 'os';
import path from 'path';

const TMP_PREFIX = 'cyberdocgen-pgdata-test-';
const LEGACY_ROOT_PREFIX = '.pgdata-test-';
const STALE_AGE_MS = 60 * 60 * 1000; // 1 hour

function removeDirSafe(targetPath: string): void {
  try {
    if (fs.existsSync(targetPath)) {
      fs.rmSync(targetPath, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  } catch {
    // Best-effort cleanup on Windows when transient handles linger
  }
}

export async function setup(): Promise<void> {
  const runRoot = path.join(
    os.tmpdir(),
    `${TMP_PREFIX}run-${process.pid}-${Date.now()}`
  );
  fs.mkdirSync(runRoot, { recursive: true });
  process.env.CYBERDOCGEN_TEST_TMP_ROOT = runRoot;
}

export async function teardown(): Promise<void> {
  // 1. Clean up this test run's isolated temp root
  const runRoot = process.env.CYBERDOCGEN_TEST_TMP_ROOT;
  if (runRoot) {
    removeDirSafe(runRoot);
    delete process.env.CYBERDOCGEN_TEST_TMP_ROOT;
  }

  // 2. Sweep any stale temp directories in os.tmpdir() from prior aborted runs
  const tmpDir = os.tmpdir();
  const now = Date.now();
  try {
    for (const entry of fs.readdirSync(tmpDir)) {
      if (!entry.startsWith(TMP_PREFIX)) continue;
      const fullPath = path.join(tmpDir, entry);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory() && now - stat.mtimeMs > STALE_AGE_MS) {
          removeDirSafe(fullPath);
        }
      } catch {
        // Ignore entries removed concurrently
      }
    }
  } catch {
    // Ignore tmpdir enumeration errors
  }

  // 3. Sweep any stray legacy .pgdata-test-* directories in repo root
  const cwd = process.cwd();
  try {
    for (const entry of fs.readdirSync(cwd)) {
      if (entry.startsWith(LEGACY_ROOT_PREFIX)) {
        removeDirSafe(path.join(cwd, entry));
      }
    }
  } catch {
    // Ignore cwd enumeration errors
  }
}
