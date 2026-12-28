import { execSync, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.join(__dirname, '..');
const logFile = path.join(root, 'build-verification.log');

function log(message, data = null) {
  const timestamp = new Date().toISOString();
  const entry = `[${timestamp}] ${message}${data ? '\n' + JSON.stringify(data, null, 2) : ''}\n`;
  console.log(entry);
  fs.appendFileSync(logFile, entry);
}

function run(command, cwd = root) {
  log(`Running command: ${command}`);
  try {
    const output = execSync(command, { cwd, stdio: 'pipe' }).toString();
    log(`Command successful: ${command}`, {
      output: output.slice(0, 500) + (output.length > 500 ? '...' : ''),
    });
    return true;
  } catch (error) {
    log(`ERROR: Command failed: ${command}`, {
      stdout: error.stdout?.toString(),
      stderr: error.stderr?.toString(),
      message: error.message,
    });
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHttp(url, serverProcess, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    if (serverProcess.exitCode !== null) {
      log('ERROR: Server exited before health checks completed', {
        exitCode: serverProcess.exitCode,
      });
      return false;
    }

    try {
      const response = await globalThis.fetch(url);
      if (response.ok) {
        log(`Health probe passed: ${url}`);
        return true;
      }
      log(`Health probe returned non-200 for ${url}`, { status: response.status });
    } catch {
      // Server may still be starting up.
    }

    await sleep(500);
  }

  log(`ERROR: Timed out waiting for health probe: ${url}`);
  return false;
}

async function shutdownProcess(child) {
  if (child.exitCode !== null) return;

  child.kill('SIGTERM');
  const deadline = Date.now() + 5000;
  while (child.exitCode === null && Date.now() < deadline) {
    await sleep(100);
  }

  if (child.exitCode === null) {
    child.kill('SIGKILL');
  }
}

async function verifyBuild() {
  if (fs.existsSync(logFile)) fs.unlinkSync(logFile);
  log('=== STARTING COMPREHENSIVE BUILD VERIFICATION ===');

  let hasFailure = false;
  const isReleaseBuild =
    String(process.env.RELEASE_BUILD || '').toLowerCase() === 'true' ||
    String(process.env.RELEASE_FORCE_CODESIGN || '').toLowerCase() === 'true';

  // 1. Verify Environment
  log('Verifying environment...');
  log('NODE_ENV:', process.env.NODE_ENV);
  log('Project Root:', root);

  // 2. Verify Dependencies
  log('Checking critical dependencies...');
  const criticalDeps = ['vite', 'esbuild', 'axios', '@electric-sql/pglite'];
  const desktopDeps = ['electron', 'electron-builder', 'electron-updater'];

  for (const dep of criticalDeps) {
    const depPath = path.join(root, 'node_modules', ...dep.split('/'));
    if (!fs.existsSync(depPath)) {
      hasFailure = true;
      log(`CRITICAL MISSING DEPENDENCY: ${dep} not found in node_modules`);
    } else {
      log(`Dependency OK: ${dep}`);
    }
  }

  for (const dep of desktopDeps) {
    const depPath = path.join(root, 'node_modules', ...dep.split('/'));
    if (!fs.existsSync(depPath)) {
      if (isReleaseBuild) {
        hasFailure = true;
        log(`CRITICAL MISSING RELEASE DEPENDENCY: ${dep} not found in node_modules`);
      } else {
        log(`WARNING: Optional desktop packaging dependency missing: ${dep}`);
      }
    } else {
      log(`Desktop dependency OK: ${dep}`);
    }
  }

  // 3. Perform Build (vite build + scripts/build-server.js builds client, server, electron, and migrations)
  const skipBuild =
    process.argv.includes('--skip-build') ||
    String(process.env.SKIP_BUILD || '').toLowerCase() === 'true';
  if (skipBuild) {
    log('Skipping build step (--skip-build / SKIP_BUILD=true); verifying existing dist/ output...');
  } else {
    log('Starting build process...');
    if (!run('npm run build')) hasFailure = true;
  }

  // 4. Verify Build Output
  log('Verifying build output...');
  const pathsToVerify = [
    'dist/index.cjs',
    'dist/public/index.html',
    'dist/electron/main.js',
    'dist/electron/preload.js',
    'dist/electron/package.json',
    'dist/pglite.wasm',
    'dist/pglite.data',
    'dist/vector.tar.gz',
    'dist/migrations/pglite',
    'dist/migrations/postgres',
  ];

  for (const relPath of pathsToVerify) {
    if (!fs.existsSync(path.join(root, relPath))) {
      hasFailure = true;
      log(`CRITICAL MISSING BUILD OUTPUT: ${relPath}`);
    } else {
      log(`Build output OK: ${relPath}`);
    }
  }

  // 5. Test Backend Startup in Isolation (using temporary isolated LOCAL_DATA_PATH)
  log('Testing backend server startup in isolation...');
  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cyberdocgen-verify-build-'));
  const testPort = process.env.VERIFY_BUILD_PORT || '5239';

  const serverProcess = spawn('node', ['dist/index.cjs'], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      DEPLOYMENT_MODE: 'local',
      LOCAL_SERVER: 'true',
      LOCAL_DATA_PATH: tempDataDir,
      HOST: '127.0.0.1',
      LOCAL_PORT: testPort,
      PORT: testPort,
      SESSION_SECRET: process.env.SESSION_SECRET || 'local-build-verification-secret-32chars',
      ENCRYPTION_KEY:
        process.env.ENCRYPTION_KEY ||
        'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2',
      DATA_INTEGRITY_SECRET:
        process.env.DATA_INTEGRITY_SECRET || 'local-build-verification-integrity-32ch',
      AUDIT_LOG_SECRET:
        process.env.AUDIT_LOG_SECRET || 'local-build-verification-audit-secret-32c',
    },
    cwd: root,
  });

  serverProcess.stdout.on('data', (data) => {
    log('SERVER STDOUT:', data.toString());
  });

  serverProcess.stderr.on('data', (data) => {
    log('SERVER STDERR:', data.toString());
  });

  try {
    const liveOk = await waitForHttp(`http://127.0.0.1:${testPort}/live`, serverProcess, 25000);
    const readyOk = await waitForHttp(`http://127.0.0.1:${testPort}/ready`, serverProcess, 25000);

    if (!liveOk || !readyOk) {
      hasFailure = true;
      log('ERROR: Backend server health checks failed in isolation.');
    } else {
      log('Backend server successfully started and passed /live and /ready checks.');
    }
  } finally {
    await shutdownProcess(serverProcess);
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }

  if (hasFailure) {
    log('=== BUILD VERIFICATION FAILED ===');
    process.exitCode = 1;
  } else {
    log('=== BUILD VERIFICATION COMPLETED SUCCESSFULLY ===');
  }

  log(`Detailed report available at: ${logFile}`);
}

verifyBuild().catch((err) => {
  log('UNEXPECTED FAILURE', { message: err?.message, stack: err?.stack });
  process.exitCode = 1;
});
