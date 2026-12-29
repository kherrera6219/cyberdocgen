/**
 * Electron Main Process
 * Enterprise Hardened Desktop Runtime, IPC Sandbox & Crash Recovery
 *
 * Security features:
 * - Strict Content Security Policy (with form-action 'self')
 * - Per-launch random LOCAL_IPC_TOKEN injected via session webRequest
 * - OS-backed safeStorage local backend secrets (ENCRYPTION_KEY, DATA_INTEGRITY_SECRET, AUDIT_LOG_SECRET, SESSION_SECRET)
 * - Isolated exports-only file IPC sandbox with size, extension, symlink, and protected-dir checks
 * - Strict URL origin enforcement on will-navigate
 * - DevTools disabled in packaged production builds
 *
 * Reliability features:
 * - Electron crashReporter + process-level uncaughtException/unhandledRejection handlers
 * - Renderer (render-process-gone) and child process (child-process-gone) recovery
 * - Bounded exponential-backoff backend auto-restart (max 3 retries)
 * - Graceful backend shutdown with 5s PGlite drain before fallback termination
 * - Legacy userData migration from `rest-express` -> `cyberdocgen`
 */

import {
  app,
  BrowserWindow,
  crashReporter,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  safeStorage,
  session,
  shell,
  Tray,
  utilityProcess,
  type IpcMainEvent,
  type IpcMainInvokeEvent,
} from 'electron';
import electronUpdater from 'electron-updater';
const { autoUpdater } = electronUpdater;
import crypto from 'crypto';
import fs from 'fs';
import { createServer } from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { startupLogger } from './startup-logger.js';
import { resolveLocalBackendSecrets } from './local-backend-secrets.js';
import type { ElectronAppInfo, ElectronBackendStatus } from '../shared/types/electron.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CANONICAL_APP_NAME = 'cyberdocgen';
const LEGACY_APP_NAME = 'rest-express';
const LEGACY_MIGRATION_MARKER = '.migrated-from-rest-express';
const EXPORTS_SUBDIR = 'exports';
const MAX_IPC_FILE_BYTES = 25 * 1024 * 1024; // 25 MB
const DENIED_USER_DATA_DIRS = new Set(['security', 'pgdata', 'settings', 'logs']);
const ALLOWED_IPC_FILE_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.json',
  '.csv',
  '.html',
  '.htm',
  '.xml',
  '.yaml',
  '.yml',
  '.pdf',
  '.docx',
  '.xlsx',
  '.rego',
  '.tf',
  '.oscal',
]);
const BACKUP_FILE_FILTERS: Electron.FileFilter[] = [
  { name: 'CyberDocGen Backups (*.tar.gz, *.pgbackup)', extensions: ['tar.gz', 'pgbackup', 'gz'] },
  { name: 'All Files', extensions: ['*'] },
];

const MAX_BACKEND_RESTART_ATTEMPTS = 3;
const BACKEND_RESTART_BASE_DELAY_MS = 1000;
const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 5000;

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let serverProcess: Electron.UtilityProcess | null = null;
let serverProcessExited = false;
let serverProcessExitCode: number | null = null;
let serverStartupTimeoutHandle: NodeJS.Timeout | null = null;
let autoUpdaterInitialTimeout: NodeJS.Timeout | null = null;
let autoUpdaterInterval: NodeJS.Timeout | null = null;
let backendRestartTimer: NodeJS.Timeout | null = null;

let currentServerPort = 5231;
let localIpcToken: string | null = null;
let backendReady = false;
let backendRestartAttempts = 0;
let isQuitting = false;
let isShutdownInProgress = false;
let isShutdownComplete = false;
let shutdownPromise: Promise<void> | null = null;
let isHandlingFatalException = false;
let sessionSecurityConfigured = false;

/**
 * CFG-14: Standardize userData directory on `cyberdocgen` and perform a safe,
 * one-time copy migration if existing data lives under legacy `rest-express`.
 * Must run before `app.whenReady()`.
 */
function configureCanonicalUserDataPath(): void {
  try {
    const appDataRoot = app.getPath('appData');
    const canonicalUserData = path.join(appDataRoot, CANONICAL_APP_NAME);
    const legacyUserData = path.join(appDataRoot, LEGACY_APP_NAME);

    if (app.getName() !== CANONICAL_APP_NAME) {
      app.setName(CANONICAL_APP_NAME);
    }
    if (path.resolve(app.getPath('userData')) !== path.resolve(canonicalUserData)) {
      app.setPath('userData', canonicalUserData);
    }

    const markerPath = path.join(canonicalUserData, LEGACY_MIGRATION_MARKER);
    const hasLegacyDir = fs.existsSync(legacyUserData);
    const hasCanonicalData =
      fs.existsSync(path.join(canonicalUserData, 'pgdata'))
      || fs.existsSync(path.join(canonicalUserData, 'security'))
      || fs.existsSync(markerPath);

    if (hasLegacyDir && !hasCanonicalData) {
      fs.mkdirSync(canonicalUserData, { recursive: true });
      const itemsToMigrate = ['pgdata', 'security', 'settings', 'storage', 'exports', 'window-state.json'];
      const migratedItems: string[] = [];

      for (const item of itemsToMigrate) {
        const sourcePath = path.join(legacyUserData, item);
        const destPath = path.join(canonicalUserData, item);
        if (fs.existsSync(sourcePath) && !fs.existsSync(destPath)) {
          fs.cpSync(sourcePath, destPath, { recursive: true });
          migratedItems.push(item);
        }
      }

      fs.writeFileSync(
        markerPath,
        JSON.stringify(
          {
            migratedAt: new Date().toISOString(),
            from: legacyUserData,
            items: migratedItems,
          },
          null,
          2,
        ),
        'utf8',
      );
    }
  } catch (error) {
    console.error('[Electron] Legacy userData path migration warning:', error);
  }
}

/**
 * EHR-02: Initialize Electron local crashReporter (no external upload in local-first mode)
 * and register process-level crash handlers.
 */
function initializeCrashHandling(): void {
  try {
    crashReporter.start({
      productName: 'CyberDocGen',
      companyName: 'CyberDocGen',
      uploadToServer: false,
      compress: true,
    });
  } catch (error) {
    console.error('[Electron] Failed to start crashReporter:', error);
  }

  process.on('uncaughtException', (error: Error) => {
    startupLogger.error('Uncaught exception in Electron main process', {
      name: error.name,
      message: error.message,
      stack: error.stack,
    });

    if (isHandlingFatalException) {
      return;
    }
    isHandlingFatalException = true;
    isQuitting = true;

    void (async () => {
      try {
        if (app.isReady()) {
          dialog.showErrorBox(
            'Unexpected Error',
            `CyberDocGen encountered a fatal error and needs to close.\n\nDetail: ${error.message}\nLog file: ${startupLogger.getLogPath()}`,
          );
        }
        cleanupTimers();
        await stopServerGracefully(GRACEFUL_SHUTDOWN_TIMEOUT_MS);
        removePidFile();
        await startupLogger.close();
      } catch {
        // Best-effort cleanup before fail-fast exit
      } finally {
        process.exit(1);
      }
    })();
  });

  process.on('unhandledRejection', (reason: unknown) => {
    startupLogger.error('Unhandled promise rejection in Electron main process', {
      reason: reason instanceof Error
        ? { name: reason.name, message: reason.message, stack: reason.stack }
        : String(reason),
    });
  });

  app.on('child-process-gone', (_event, details) => {
    startupLogger.error('Electron child process exited unexpectedly', {
      type: details.type,
      reason: details.reason,
      exitCode: details.exitCode,
      name: details.name,
      serviceName: details.serviceName,
    });
  });
}

// Configure canonical userData path & crash handling before anything accesses userData
configureCanonicalUserDataPath();
initializeCrashHandling();

// Window state persistence
interface WindowState {
  x?: number;
  y?: number;
  width: number;
  height: number;
  isMaximized: boolean;
}

const defaultWindowState: WindowState = {
  width: 1400,
  height: 900,
  isMaximized: false,
};

function getWindowStatePath(): string {
  return path.join(app.getPath('userData'), 'window-state.json');
}

function getExportsRootPath(): string {
  return path.resolve(app.getPath('userData'), EXPORTS_SUBDIR);
}

function loadWindowState(): WindowState {
  try {
    const statePath = getWindowStatePath();
    if (fs.existsSync(statePath)) {
      const data = fs.readFileSync(statePath, 'utf8');
      return { ...defaultWindowState, ...JSON.parse(data) };
    }
  } catch (error) {
    startupLogger.warn('Failed to load window state', { error: String(error) });
  }
  return defaultWindowState;
}

function saveWindowState(state: WindowState): void {
  try {
    const statePath = getWindowStatePath();
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
  } catch (error) {
    startupLogger.warn('Failed to save window state', { error: String(error) });
  }
}

function isPathWithinRoot(rootPath: string, targetPath: string): boolean {
  const relative = path.relative(rootPath, targetPath);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function isStrictDescendantOfRoot(rootPath: string, targetPath: string): boolean {
  const relative = path.relative(rootPath, targetPath);
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * SEC-C13 / API-09: Confine renderer file IPC strictly to `<userData>/exports/`,
 * explicitly denying `security/`, `pgdata/`, `settings/`, `logs/`, symlinks, and
 * unsafe file extensions.
 */
async function resolveSafeExportPath(requestedPath: string, forWrite: boolean): Promise<string> {
  if (typeof requestedPath !== 'string' || requestedPath.trim().length === 0 || requestedPath.includes('\0')) {
    throw new Error('Invalid file path: access denied');
  }

  const userDataRoot = path.resolve(app.getPath('userData'));
  const exportsRoot = getExportsRootPath();
  await fs.promises.mkdir(exportsRoot, { recursive: true });

  const resolvedPath = path.isAbsolute(requestedPath)
    ? path.resolve(requestedPath)
    : path.resolve(exportsRoot, requestedPath);

  // Explicitly deny sensitive userData subdirectories
  const relFromUserData = path.relative(userDataRoot, resolvedPath);
  const firstUserDataSegment = relFromUserData.split(path.sep).filter(Boolean)[0]?.toLowerCase();
  if (firstUserDataSegment && DENIED_USER_DATA_DIRS.has(firstUserDataSegment)) {
    throw new Error(`Invalid file path: access to protected directory '${firstUserDataSegment}' is denied`);
  }

  // Enforce strict confinement inside `<userData>/exports`
  if (!isStrictDescendantOfRoot(exportsRoot, resolvedPath)) {
    throw new Error('Invalid file path: access is restricted to the exports directory');
  }

  // Note: DENIED_USER_DATA_DIRS is enforced only against the top-level directory directly
  // under userData (above), so legitimate nested export paths like `exports/security/policy.md`
  // are permitted while traversal (`..`), symlinks, and protected userData dirs remain blocked.
  const relativeFromExports = path.relative(exportsRoot, resolvedPath);
  const segments = relativeFromExports.split(path.sep).filter(Boolean);

  // Enforce safe file extension allowlist
  const ext = path.extname(resolvedPath).toLowerCase();
  if (!ext || !ALLOWED_IPC_FILE_EXTENSIONS.has(ext)) {
    throw new Error(`Invalid file path: file extension '${ext || '(none)'}' is not permitted`);
  }

  // Verify realpath and reject any symbolic links along the path
  const canonicalExportsRoot = await fs.promises.realpath(exportsRoot);

  let currentPath = exportsRoot;
  for (const segment of segments) {
    currentPath = path.join(currentPath, segment);
    try {
      const entryStats = await fs.promises.lstat(currentPath);
      if (entryStats.isSymbolicLink()) {
        throw new Error('Invalid file path: symbolic links are not allowed');
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        break;
      }
      throw error;
    }
  }

  // Check nearest existing ancestor via realpath
  let existingAncestor = resolvedPath;
  while (existingAncestor !== exportsRoot && !fs.existsSync(existingAncestor)) {
    const parent = path.dirname(existingAncestor);
    if (parent === existingAncestor) {
      break;
    }
    existingAncestor = parent;
  }

  if (!forWrite && !fs.existsSync(resolvedPath)) {
    throw new Error('Invalid file path: file does not exist');
  }

  let canonicalExistingPath: string;
  try {
    canonicalExistingPath = await fs.promises.realpath(existingAncestor);
  } catch {
    throw new Error('Invalid file path: target directory does not exist');
  }

  if (!isPathWithinRoot(canonicalExportsRoot, canonicalExistingPath)) {
    throw new Error('Invalid file path: symbolic link escapes exports directory');
  }

  if (forWrite) {
    const parentDir = path.dirname(resolvedPath);
    await fs.promises.mkdir(parentDir, { recursive: true });
    const canonicalParent = await fs.promises.realpath(parentDir);
    if (!isPathWithinRoot(canonicalExportsRoot, canonicalParent)) {
      throw new Error('Invalid file path: parent directory escapes exports directory');
    }
  }

  return resolvedPath;
}

function ensureTrustedIpcSender(event: IpcMainInvokeEvent | IpcMainEvent): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    throw new Error('Main window is not available');
  }

  const senderWindow = BrowserWindow.fromWebContents(event.sender);
  if (!senderWindow || senderWindow.id !== mainWindow.id) {
    throw new Error('Untrusted IPC sender');
  }
}

function sendBackendStatus(status: ElectronBackendStatus): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('backend-status', status);
  }
}

function removePidFile(): void {
  try {
    const pidPath = path.join(app.getPath('userData'), 'server.pid');
    if (fs.existsSync(pidPath)) {
      fs.unlinkSync(pidPath);
    }
  } catch {
    // Best-effort cleanup
  }
}

function cleanupTimers(): void {
  if (serverStartupTimeoutHandle) {
    clearTimeout(serverStartupTimeoutHandle);
    serverStartupTimeoutHandle = null;
  }
  if (autoUpdaterInitialTimeout) {
    clearTimeout(autoUpdaterInitialTimeout);
    autoUpdaterInitialTimeout = null;
  }
  if (autoUpdaterInterval) {
    clearInterval(autoUpdaterInterval);
    autoUpdaterInterval = null;
  }
  if (backendRestartTimer) {
    clearTimeout(backendRestartTimer);
    backendRestartTimer = null;
  }
}

/**
 * Configure session-wide security policies:
 * - SEC-L05: CSP with `form-action 'self'` and tightened `img-src`
 * - SEC-H14 / CFG-10: Attach per-launch `x-local-ipc-token` only to the exact local backend origin
 */
function setupSessionSecurity(): void {
  if (sessionSecurityConfigured) {
    return;
  }
  sessionSecurityConfigured = true;

  const isDev = !app.isPackaged && process.env.NODE_ENV === 'development';

  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['http://127.0.0.1:*/*'] },
    (details, callback) => {
      const requestHeaders = { ...details.requestHeaders };
      if (localIpcToken) {
        try {
          const parsedUrl = new URL(details.url);
          if (parsedUrl.origin === `http://127.0.0.1:${currentServerPort}`) {
            requestHeaders['x-local-ipc-token'] = localIpcToken;
          }
        } catch {
          // Malformed URL — never attach token
        }
      }
      callback({ requestHeaders });
    },
  );

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    const cspDirectives = isDev
      ? [
          "default-src 'self'",
          "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
          "style-src 'self' 'unsafe-inline'",
          `connect-src 'self' http://127.0.0.1:${currentServerPort} http://localhost:5000 ws://localhost:5000`,
          "img-src 'self' data: blob:",
          "font-src 'self' data:",
          "object-src 'none'",
          "base-uri 'self'",
          "form-action 'self'",
          "frame-ancestors 'none'",
        ]
      : [
          "default-src 'self'",
          "script-src 'self'",
          "style-src 'self' 'unsafe-inline'",
          `connect-src 'self' http://127.0.0.1:${currentServerPort}`,
          "img-src 'self' data: blob:",
          "font-src 'self' data:",
          "object-src 'none'",
          "base-uri 'self'",
          "form-action 'self'",
          "frame-ancestors 'none'",
        ];

    const filteredHeaders = Object.entries(details.responseHeaders ?? {}).filter(
      ([headerName]) => headerName.toLowerCase() !== 'content-security-policy',
    );
    const responseHeaders: Record<string, string[]> = {
      ...Object.fromEntries(filteredHeaders),
      'Content-Security-Policy': [cspDirectives.join('; ')],
    };

    callback({ responseHeaders });
  });
}

/**
 * Schedule bounded exponential-backoff backend auto-restart (max 3 retries)
 * if `serverProcess` terminates unexpectedly after startup.
 */
function handleUnexpectedBackendExit(exitCode: number | null): void {
  if (isQuitting) {
    return;
  }

  if (backendRestartAttempts >= MAX_BACKEND_RESTART_ATTEMPTS) {
    startupLogger.error('Backend server exceeded maximum restart attempts', {
      attempts: backendRestartAttempts,
      maxAttempts: MAX_BACKEND_RESTART_ATTEMPTS,
      exitCode,
    });
    sendBackendStatus({
      status: 'failed',
      exitCode,
      attempt: backendRestartAttempts,
      maxAttempts: MAX_BACKEND_RESTART_ATTEMPTS,
      message: 'Backend server stopped repeatedly and could not be automatically recovered.',
    });

    if (mainWindow && !mainWindow.isDestroyed()) {
      void dialog
        .showMessageBox(mainWindow, {
          type: 'error',
          title: 'Backend Service Stopped',
          message: 'The local CyberDocGen backend service stopped unexpectedly.',
          detail: `Automatic recovery failed after ${MAX_BACKEND_RESTART_ATTEMPTS} attempts (last exit code: ${exitCode ?? 'unknown'}).\n\nLog file: ${startupLogger.getLogPath()}`,
          buttons: ['Retry Backend', 'Quit'],
          defaultId: 0,
          cancelId: 1,
        })
        .then(async (result) => {
          if (result.response === 0 && !isQuitting) {
            backendRestartAttempts = 0;
            await restartBackendNow();
          } else {
            app.quit();
          }
        })
        .catch((err) => {
          startupLogger.error('Failed to display backend recovery dialog', { error: String(err) });
        });
    }
    return;
  }

  backendRestartAttempts += 1;
  const attempt = backendRestartAttempts;
  const delayMs = BACKEND_RESTART_BASE_DELAY_MS * Math.pow(2, attempt - 1);

  startupLogger.warn('Scheduling automatic backend restart after unexpected exit', {
    attempt,
    maxAttempts: MAX_BACKEND_RESTART_ATTEMPTS,
    delayMs,
    exitCode,
  });

  sendBackendStatus({
    status: 'crashed',
    exitCode,
    attempt,
    maxAttempts: MAX_BACKEND_RESTART_ATTEMPTS,
    message: `Backend stopped unexpectedly. Restarting in ${Math.round(delayMs / 1000)}s (attempt ${attempt}/${MAX_BACKEND_RESTART_ATTEMPTS})...`,
  });

  if (backendRestartTimer) {
    clearTimeout(backendRestartTimer);
  }

  backendRestartTimer = setTimeout(() => {
    backendRestartTimer = null;
    if (!isQuitting) {
      void restartBackendNow();
    }
  }, delayMs);
}

async function restartBackendNow(): Promise<void> {
  if (isQuitting) {
    return;
  }

  const previousPort = currentServerPort;
  sendBackendStatus({
    status: 'restarting',
    attempt: backendRestartAttempts,
    maxAttempts: MAX_BACKEND_RESTART_ATTEMPTS,
  });

  const started = await startServer(true);
  if (!started) {
    handleUnexpectedBackendExit(serverProcessExitCode);
    return;
  }

  const baseUrl = `http://127.0.0.1:${currentServerPort}`;
  try {
    await waitForBackend(baseUrl);
    backendReady = true;
    backendRestartAttempts = 0;
    sendBackendStatus({ status: 'ready', port: currentServerPort });

    if (mainWindow && !mainWindow.isDestroyed()) {
      if (currentServerPort !== previousPort) {
        await mainWindow.loadURL(baseUrl);
      } else {
        mainWindow.webContents.reload();
      }
    }
  } catch (err) {
    startupLogger.error('Restarted backend failed readiness check', {
      error: err instanceof Error ? err.message : String(err),
    });
    handleUnexpectedBackendExit(serverProcessExitCode);
  }
}

/**
 * Start the backend server as a child UtilityProcess.
 */
async function startServer(isRestart = false): Promise<boolean> {
  if (!isRestart) {
    startupLogger.startSession();
    startupLogger.info('=== STARTING SERVER STARTUP SEQUENCE ===');
  } else {
    startupLogger.info('=== RESTARTING BACKEND SERVER ===', {
      attempt: backendRestartAttempts,
    });
  }

  if (!app.isPackaged && process.env.NODE_ENV === 'development') {
    startupLogger.info('Development mode detected (not packaged), skipping server spawn');
    return true;
  }

  cleanupOrphanedProcesses();
  serverProcessExited = false;
  serverProcessExitCode = null;
  backendReady = false;

  try {
    startupLogger.info('Starting server in production local mode');

    try {
      currentServerPort = await findAvailablePort(isRestart ? currentServerPort : 5231);
      startupLogger.info(`Using port ${currentServerPort}`);
    } catch (e) {
      startupLogger.error('Failed to find an available port', { error: String(e) });
      if (!isRestart) {
        dialog.showErrorBox('Startup Error', 'Could not find an available port to start the backend server.');
      }
      return false;
    }

    const unpackedServerPath = path.join(process.resourcesPath, 'app.asar.unpacked', 'dist', 'index.cjs');
    const asarServerPath = path.join(app.getAppPath(), 'dist', 'index.cjs');
    const serverPath = app.isPackaged
      ? (fs.existsSync(unpackedServerPath) ? unpackedServerPath : asarServerPath)
      : path.join(__dirname, '../../dist/index.cjs');

    startupLogger.info('Server path resolution', {
      serverPath,
      unpackedServerPath,
      asarServerPath,
      appPath: app.getAppPath(),
      nodeEnv: process.env.NODE_ENV,
    });

    if (!fs.existsSync(serverPath)) {
      startupLogger.error('CRITICAL: Server file missing', { serverPath });
      if (!isRestart) {
        dialog.showErrorBox('Startup Error', 'Critical component missing: Backend server file not found.');
      }
      return false;
    }

    // SEC-C13 / CFG-04 / CMP-C03: Resolve durable OS-backed secrets (fail closed)
    const userDataPath = app.getPath('userData');
    const localBackendSecrets = resolveLocalBackendSecrets(userDataPath, startupLogger, {
      safeStorage,
      requireSafeStorage: true,
    });

    // SEC-H14 / CFG-10: Generate a fresh cryptographically random per-launch IPC token
    if (!localIpcToken) {
      localIpcToken = crypto.randomBytes(32).toString('hex');
    }

    const serverEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PORT: currentServerPort.toString(),
      HOST: '127.0.0.1',
      NODE_ENV: 'production',
      DEPLOYMENT_MODE: 'local',
      LOCAL_SERVER: 'true',
      LOCAL_DATA_PATH: userDataPath,
      ENCRYPTION_KEY: localBackendSecrets.encryptionKey,
      DATA_INTEGRITY_SECRET: localBackendSecrets.dataIntegritySecret,
      AUDIT_LOG_SECRET: localBackendSecrets.auditLogSecret,
      SESSION_SECRET: localBackendSecrets.sessionSecret,
      LOCAL_IPC_TOKEN: localIpcToken,
    };

    // ARCH-02 / OPS-06 / EHR-12 / SEC-L04 / ELECTRON-H5:
    // Prefer app.asar.unpacked before app.asar so PGlite WASM/data/migrations resolve
    // from the real filesystem rather than virtual ASAR entries.
    const unpackedPgliteMigrationsPath = path.join(
      process.resourcesPath,
      'app.asar.unpacked',
      'dist',
      'migrations',
      'pglite',
    );
    const packagedPgliteMigrationsPath = path.join(app.getAppPath(), 'dist', 'migrations', 'pglite');
    const localPgliteMigrationsPath = path.join(__dirname, '../../dist/migrations/pglite');
    if (app.isPackaged && fs.existsSync(unpackedPgliteMigrationsPath)) {
      serverEnv.LOCAL_MIGRATIONS_PATH = unpackedPgliteMigrationsPath;
    } else if (fs.existsSync(packagedPgliteMigrationsPath)) {
      serverEnv.LOCAL_MIGRATIONS_PATH = packagedPgliteMigrationsPath;
    } else if (fs.existsSync(localPgliteMigrationsPath)) {
      serverEnv.LOCAL_MIGRATIONS_PATH = localPgliteMigrationsPath;
    }

    startupLogger.info('Environment variables prepared for local backend', {
      PORT: serverEnv.PORT,
      HOST: serverEnv.HOST,
      NODE_ENV: serverEnv.NODE_ENV,
      DEPLOYMENT_MODE: serverEnv.DEPLOYMENT_MODE,
      LOCAL_DATA_PATH: serverEnv.LOCAL_DATA_PATH,
      LOCAL_MIGRATIONS_PATH: serverEnv.LOCAL_MIGRATIONS_PATH || '(default)',
      LOCAL_BACKEND_SECRETS_SOURCE: localBackendSecrets.source,
      LOCAL_IPC_TOKEN_CONFIGURED: true,
      AUDIT_LOG_SECRET_CONFIGURED: true,
      SESSION_SECRET_CONFIGURED: true,
    });

    startupLogger.info('Forking server process via utilityProcess...');
    const spawnedProcess = utilityProcess.fork(serverPath, [], {
      env: serverEnv,
      stdio: 'pipe',
    });
    serverProcess = spawnedProcess;

    startupLogger.info('UtilityProcess fork initiated', { pid: spawnedProcess.pid });

    if (spawnedProcess.pid) {
      try {
        const pidPath = path.join(userDataPath, 'server.pid');
        fs.writeFileSync(pidPath, spawnedProcess.pid.toString(), { mode: 0o600 });
      } catch (e) {
        startupLogger.error('Failed to write PID file', { error: String(e) });
      }
    }

    spawnedProcess.on('exit', (code: number) => {
      const normalizedCode = typeof code === 'number' ? code : null;
      const isCurrentProcess = serverProcess === spawnedProcess;

      if (isCurrentProcess) {
        serverProcess = null;
        serverProcessExited = true;
        serverProcessExitCode = normalizedCode;
        if (serverStartupTimeoutHandle) {
          clearTimeout(serverStartupTimeoutHandle);
          serverStartupTimeoutHandle = null;
        }
        removePidFile();
      }

      if (isQuitting) {
        startupLogger.info('Backend server process exited during application shutdown', {
          exitCode: normalizedCode,
        });
        return;
      }

      startupLogger.error('Backend server process exited unexpectedly', {
        exitCode: normalizedCode,
        wasReady: backendReady,
      });

      if (isCurrentProcess && backendReady) {
        backendReady = false;
        handleUnexpectedBackendExit(normalizedCode);
      }
    });

    if (spawnedProcess.stdout) {
      spawnedProcess.stdout.on('data', (data: Buffer) => {
        startupLogger.serverOutput(data.toString());
      });
    }

    if (spawnedProcess.stderr) {
      spawnedProcess.stderr.on('data', (data: Buffer) => {
        startupLogger.serverError(data.toString());
      });
    }

    if (serverStartupTimeoutHandle) {
      clearTimeout(serverStartupTimeoutHandle);
    }
    serverStartupTimeoutHandle = setTimeout(() => {
      startupLogger.warn('Server startup timeout - server did not become ready within 30 seconds', {
        pid: spawnedProcess.pid,
      });
    }, 30000);

    startupLogger.info('Server startup sequence initiated successfully', {
      logPath: startupLogger.getLogPath(),
      port: currentServerPort,
    });

    return true;
  } catch (error) {
    const errorDetails = {
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      type: error instanceof Error ? error.constructor.name : typeof error,
    };

    startupLogger.error('CRITICAL: Exception during server startup', errorDetails);

    if (!isRestart) {
      dialog.showErrorBox(
        'Startup Error',
        `Failed to start backend server: ${errorDetails.message}\n\nLog file: ${startupLogger.getLogPath()}`,
      );
    }
    return false;
  }
}

/**
 * EHR-09 / OPS-13: Gracefully shut down backend process so PGlite flushes cleanly
 * before falling back to forced termination after timeoutMs (default 5s).
 */
async function stopServerGracefully(timeoutMs = GRACEFUL_SHUTDOWN_TIMEOUT_MS): Promise<void> {
  const proc = serverProcess;
  if (!proc) {
    return;
  }

  const pid = proc.pid;
  startupLogger.info('Initiating graceful backend server shutdown', { pid, timeoutMs });

  await new Promise<void>((resolve) => {
    let settled = false;
    let forceKillTimer: NodeJS.Timeout | null = null;
    let postKillTimer: NodeJS.Timeout | null = null;

    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
      if (postKillTimer) {
        clearTimeout(postKillTimer);
        postKillTimer = null;
      }
      if (serverProcess === proc) {
        serverProcess = null;
      }
      resolve();
    };

    proc.once('exit', () => {
      finish();
    });

    // Signal graceful shutdown over Electron UtilityProcess IPC port
    try {
      proc.postMessage({ type: 'shutdown' });
    } catch {
      // UtilityProcess port may already be closed
    }

    // On POSIX, send SIGTERM so Node's SIGTERM handler drains HTTP and closes PGlite cleanly.
    // On Windows, process.kill(pid, 'SIGTERM') invokes TerminateProcess immediately, so we rely
    // on the IPC shutdown message and bounded grace period before falling back to proc.kill().
    if (pid && process.platform !== 'win32') {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Process may already have exited
      }
    }

    forceKillTimer = setTimeout(() => {
      startupLogger.warn('Backend graceful shutdown timed out; forcing process termination', {
        pid,
        timeoutMs,
      });
      try {
        proc.kill();
      } catch {
        // Ignore if already terminated
      }
      if (pid && process.platform !== 'win32') {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // Ignore if already exited
        }
      }
      postKillTimer = setTimeout(finish, 250);
    }, timeoutMs);
  });
}

/**
 * Resolve an existing desktop window/tray icon, preferring unpacked assets
 * when packaged and gracefully returning undefined if no icon file is present.
 */
function resolveWindowIconPath(): string | undefined {
  const candidates = app.isPackaged
    ? [
        path.join(process.resourcesPath, 'app.asar.unpacked', 'build', 'icon.ico'),
        path.join(process.resourcesPath, 'build', 'icon.ico'),
        path.join(app.getAppPath(), 'build', 'icon.ico'),
        path.join(process.resourcesPath, 'app.asar.unpacked', 'public', 'favicon.ico'),
        path.join(app.getAppPath(), 'public', 'favicon.ico'),
      ]
    : [
        path.join(__dirname, '../../build/icon.ico'),
        path.join(__dirname, '../build/icon.ico'),
        path.join(process.cwd(), 'build/icon.ico'),
        path.join(__dirname, '../../public/favicon.ico'),
      ];

  return candidates.find((candidate) => fs.existsSync(candidate));
}

/**
 * Create the main application window
 */
function createWindow(): void {
  const windowState = loadWindowState();
  const isDev = !app.isPackaged && process.env.NODE_ENV === 'development';
  const windowIconPath = resolveWindowIconPath();

  mainWindow = new BrowserWindow({
    x: windowState.x,
    y: windowState.y,
    width: windowState.width,
    height: windowState.height,
    minWidth: 1024,
    minHeight: 768,
    title: 'CyberDocGen',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
      webSecurity: true,
      allowRunningInsecureContent: false,
      // SEC-H14: Disable DevTools in packaged production builds
      devTools: !app.isPackaged,
    },
    ...(windowIconPath ? { icon: windowIconPath } : {}),
    show: false,
    frame: true,
  });

  mainWindow.once('ready-to-show', () => {
    if (windowState.isMaximized) {
      mainWindow?.maximize();
    }
    mainWindow?.show();
  });

  const url = isDev ? 'http://localhost:5000' : `http://127.0.0.1:${currentServerPort}`;

  if (!isDev) {
    waitForBackend(url)
      .then(() => {
        backendReady = true;
        backendRestartAttempts = 0;
        sendBackendStatus({ status: 'ready', port: currentServerPort });
        return mainWindow?.loadURL(url);
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        startupLogger.error('Backend readiness check failed', { error: message });
        if (!isQuitting) {
          dialog.showErrorBox('Startup Error', `The application backend failed to start. Detail: ${message}`);
        }
      });
  } else {
    void mainWindow.loadURL(url);
    mainWindow.webContents.openDevTools();
  }

  // EHR-02: Recover from renderer process crashes
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    startupLogger.error('Renderer process gone', {
      reason: details.reason,
      exitCode: details.exitCode,
    });

    if (isQuitting || details.reason === 'clean-exit') {
      return;
    }

    const targetWindow = mainWindow;
    if (!targetWindow || targetWindow.isDestroyed()) {
      return;
    }

    void dialog
      .showMessageBox(targetWindow, {
        type: 'error',
        title: 'Renderer Crashed',
        message: 'The CyberDocGen window stopped responding unexpectedly.',
        detail: `Reason: ${details.reason} (exit code: ${details.exitCode}). Would you like to reload the window?`,
        buttons: ['Reload Window', 'Quit'],
        defaultId: 0,
        cancelId: 1,
      })
      .then((result) => {
        if (result.response === 0 && !isQuitting) {
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.reload();
          } else {
            createWindow();
          }
        } else {
          app.quit();
        }
      })
      .catch((err) => {
        startupLogger.error('Failed to display renderer recovery dialog', { error: String(err) });
      });
  });

  // Security: Open external HTTP(S) links in system browser only; block non-http(s) schemes
  mainWindow.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    try {
      const parsed = new URL(targetUrl);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        void shell.openExternal(parsed.toString());
      } else {
        startupLogger.warn('Blocked external window with disallowed scheme', {
          protocol: parsed.protocol,
        });
      }
    } catch {
      startupLogger.warn('Blocked malformed external window URL');
    }
    return { action: 'deny' };
  });

  // SEC-H14 / MED-08: Strict origin comparison on will-navigate; safely open external http(s)
  // URLs in the system browser while blocking non-http(s) schemes (`file:`, `javascript:`, etc.)
  mainWindow.webContents.on('will-navigate', (event, navigationUrl) => {
    try {
      const parsed = new URL(navigationUrl);
      const allowedOrigin = isDev
        ? 'http://localhost:5000'
        : `http://127.0.0.1:${currentServerPort}`;

      if (parsed.origin !== allowedOrigin) {
        event.preventDefault();
        if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
          startupLogger.info('Opening external navigation URL in system browser', {
            origin: parsed.origin,
          });
          void shell.openExternal(parsed.toString());
        } else {
          startupLogger.warn('Blocked navigation to disallowed URL scheme', {
            protocol: parsed.protocol,
            allowedOrigin,
          });
        }
      }
    } catch {
      event.preventDefault();
      startupLogger.warn('Blocked navigation to malformed URL');
    }
  });

  mainWindow.on('close', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      const bounds = mainWindow.getBounds();
      saveWindowState({
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
        isMaximized: mainWindow.isMaximized(),
      });
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function getDefaultBackupFilename(): string {
  return `cyberdocgen-backup-${new Date().toISOString().split('T')[0]}.tar.gz`;
}

/**
 * Create native application menu
 */
function createMenu(): void {
  const viewSubmenu: Electron.MenuItemConstructorOptions[] = [
    { role: 'reload' },
    { role: 'forceReload' },
    // SEC-H14: Omit toggleDevTools in packaged production builds
    ...(!app.isPackaged ? [{ role: 'toggleDevTools' as const }] : []),
    { type: 'separator' },
    { role: 'resetZoom' },
    { role: 'zoomIn' },
    { role: 'zoomOut' },
    { type: 'separator' },
    { role: 'togglefullscreen' },
  ];

  const template: Electron.MenuItemConstructorOptions[] = [
    {
      label: 'File',
      submenu: [
        {
          label: 'New Document',
          accelerator: 'CmdOrCtrl+N',
          click: () => {
            mainWindow?.webContents.send('menu-new-document');
          },
        },
        { type: 'separator' },
        {
          label: 'Settings',
          accelerator: 'CmdOrCtrl+,',
          click: () => {
            mainWindow?.webContents.send('menu-settings');
          },
        },
        { type: 'separator' },
        {
          label: 'Exit',
          accelerator: 'Alt+F4',
          click: () => {
            app.quit();
          },
        },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: viewSubmenu,
    },
    {
      label: 'Database',
      submenu: [
        {
          label: 'Backup Database',
          click: async () => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            const result = await dialog.showSaveDialog(mainWindow, {
              title: 'Save Database Backup',
              defaultPath: getDefaultBackupFilename(),
              filters: BACKUP_FILE_FILTERS,
            });

            if (!result.canceled && result.filePath) {
              mainWindow.webContents.send('menu-backup-database', result.filePath);
            }
          },
        },
        {
          label: 'Restore Database',
          click: async () => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            const result = await dialog.showOpenDialog(mainWindow, {
              title: 'Restore Database Backup',
              filters: BACKUP_FILE_FILTERS,
              properties: ['openFile'],
            });

            if (!result.canceled && result.filePaths.length > 0) {
              mainWindow.webContents.send('menu-restore-database', result.filePaths[0]);
            }
          },
        },
        { type: 'separator' },
        {
          label: 'Database Information',
          click: () => {
            mainWindow?.webContents.send('menu-database-info');
          },
        },
      ],
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'Documentation',
          click: () => {
            void shell.openExternal('https://docs.cyberdocgen.com');
          },
        },
        {
          label: 'Report Issue',
          click: () => {
            void shell.openExternal('https://github.com/cyberdocgen/cyberdocgen/issues');
          },
        },
        { type: 'separator' },
        {
          label: 'About CyberDocGen',
          click: () => {
            if (!mainWindow || mainWindow.isDestroyed()) return;
            void dialog.showMessageBox(mainWindow, {
              type: 'info',
              title: 'About CyberDocGen',
              message: 'CyberDocGen',
              detail: `Version: ${app.getVersion()}\nElectron: ${process.versions.electron}\nChrome: ${process.versions.chrome}\nNode: ${process.versions.node}\n\nLocal Mode - All data stored securely on your computer.`,
              buttons: ['OK'],
            });
          },
        },
      ],
    },
  ];

  const menu = Menu.buildFromTemplate(template);
  Menu.setApplicationMenu(menu);
}

/**
 * Create system tray
 */
function createTray(): void {
  const iconPath = resolveWindowIconPath();
  let icon = nativeImage.createEmpty();
  if (iconPath) {
    const loadedIcon = nativeImage.createFromPath(iconPath);
    if (!loadedIcon.isEmpty()) {
      icon = loadedIcon;
    } else {
      startupLogger.warn('Tray icon file loaded as empty; falling back to empty image', {
        iconPath,
      });
    }
  } else {
    startupLogger.warn('Tray icon not found; falling back to empty image');
  }

  tray = new Tray(icon);
  tray.setToolTip('CyberDocGen');

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Open CyberDocGen',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.show();
          mainWindow.focus();
        } else {
          createWindow();
        }
      },
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(contextMenu);

  tray.on('click', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isVisible()) {
        mainWindow.hide();
      } else {
        mainWindow.show();
        mainWindow.focus();
      }
    }
  });
}

/**
 * Setup secure IPC handlers
 */
function setupIpcHandlers(): void {
  // SEC-C13 / API-09: Confined to `<userData>/exports/` with size & extension limits
  ipcMain.handle('read-file', async (event, filePath: string): Promise<string> => {
    ensureTrustedIpcSender(event);
    const safePath = await resolveSafeExportPath(filePath, false);
    const stats = await fs.promises.stat(safePath);
    if (!stats.isFile()) {
      throw new Error('Invalid file path: target is not a regular file');
    }
    if (stats.size > MAX_IPC_FILE_BYTES) {
      throw new Error('File exceeds maximum allowed read size of 25 MB');
    }
    return fs.promises.readFile(safePath, 'utf8');
  });

  ipcMain.handle('write-file', async (event, filePath: string, data: string): Promise<void> => {
    ensureTrustedIpcSender(event);
    if (typeof data !== 'string') {
      throw new Error('Invalid file payload: expected UTF-8 string');
    }
    const byteLength = Buffer.byteLength(data, 'utf8');
    if (byteLength > MAX_IPC_FILE_BYTES) {
      throw new Error('File write exceeds maximum allowed size of 25 MB');
    }
    const safePath = await resolveSafeExportPath(filePath, true);
    await fs.promises.writeFile(safePath, data, 'utf8');
  });

  ipcMain.handle('get-app-info', (event): ElectronAppInfo => {
    ensureTrustedIpcSender(event);
    return {
      version: app.getVersion(),
      userDataPath: app.getPath('userData'),
      exportsPath: getExportsRootPath(),
      platform: process.platform,
    };
  });

  // API-14: PGlite archive backup/restore dialogs (.tar.gz / .pgbackup)
  ipcMain.handle('select-backup-destination', async (event, defaultPath?: string): Promise<string | null> => {
    ensureTrustedIpcSender(event);
    if (!mainWindow || mainWindow.isDestroyed()) {
      return null;
    }

    const suggestedPath =
      typeof defaultPath === 'string' && defaultPath.trim().length > 0
        ? defaultPath
        : getDefaultBackupFilename();

    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Save Database Backup',
      defaultPath: suggestedPath,
      filters: BACKUP_FILE_FILTERS,
    });

    return result.canceled ? null : result.filePath ?? null;
  });

  ipcMain.handle('select-restore-source', async (event): Promise<string | null> => {
    ensureTrustedIpcSender(event);
    if (!mainWindow || mainWindow.isDestroyed()) {
      return null;
    }

    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Restore Database Backup',
      filters: BACKUP_FILE_FILTERS,
      properties: ['openFile'],
    });

    if (result.canceled || result.filePaths.length === 0) {
      return null;
    }

    return result.filePaths[0];
  });

  // API-09: Properly typed IpcMainEvent sender verification (no `event as any`)
  ipcMain.on('window-minimize', (event: IpcMainEvent) => {
    ensureTrustedIpcSender(event);
    mainWindow?.minimize();
  });

  ipcMain.on('window-maximize', (event: IpcMainEvent) => {
    ensureTrustedIpcSender(event);
    if (mainWindow?.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow?.maximize();
    }
  });

  ipcMain.on('window-close', (event: IpcMainEvent) => {
    ensureTrustedIpcSender(event);
    mainWindow?.close();
  });
}

type WindowsStoreProcess = NodeJS.Process & { windowsStore?: boolean };

function isWindowsStoreBuild(): boolean {
  return (process as WindowsStoreProcess).windowsStore === true;
}

/**
 * Setup auto-updater with error handling and clean timer management (EHR-02, CRM-08, OPS-13).
 */
function setupAutoUpdater(): void {
  if (isWindowsStoreBuild()) {
    startupLogger.info(
      'Auto-updater disabled for Microsoft Store packages (updates are delivered by Microsoft Store).',
    );
    return;
  }

  const autoUpdatesEnabled = process.env.ENABLE_AUTO_UPDATES?.toLowerCase() === 'true';
  if (!app.isPackaged || !autoUpdatesEnabled) {
    startupLogger.info('Auto-updater disabled (set ENABLE_AUTO_UPDATES=true in packaged builds to enable).');
    return;
  }

  autoUpdater.logger = {
    info: (m: string) => startupLogger.info(`[AutoUpdater] ${m}`),
    warn: (m: string) => startupLogger.warn(`[AutoUpdater] ${m}`),
    error: (m: string) => startupLogger.error(`[AutoUpdater] ${m}`),
    debug: (m: string) => startupLogger.debug(`[AutoUpdater] ${m}`),
  };
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  const checkForUpdatesSafely = () => {
    if (isQuitting) return;
    void autoUpdater.checkForUpdatesAndNotify().catch((error: unknown) => {
      startupLogger.warn('AutoUpdater check failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };

  autoUpdaterInitialTimeout = setTimeout(() => {
    autoUpdaterInitialTimeout = null;
    checkForUpdatesSafely();
  }, 5000);

  autoUpdaterInterval = setInterval(() => {
    checkForUpdatesSafely();
  }, 4 * 60 * 60 * 1000);

  autoUpdater.on('checking-for-update', () => {
    startupLogger.info('Checking for updates...');
  });

  autoUpdater.on('update-available', (info) => {
    startupLogger.info(`Update available: ${info.version}`);
    mainWindow?.webContents.send('update-available', info);
  });

  autoUpdater.on('update-not-available', (info) => {
    startupLogger.info(`Update not available: ${info.version}`);
  });

  autoUpdater.on('download-progress', (progress) => {
    startupLogger.info(`Download progress: ${progress.percent.toFixed(1)}%`);
    mainWindow?.webContents.send('update-download-progress', progress);
  });

  autoUpdater.on('update-downloaded', (info) => {
    startupLogger.info(`Update downloaded: ${info.version}`);
    mainWindow?.webContents.send('update-downloaded', info);

    if (!mainWindow || mainWindow.isDestroyed()) {
      return;
    }

    void dialog
      .showMessageBox(mainWindow, {
        type: 'info',
        title: 'Update Ready',
        message: 'A new version has been downloaded',
        detail: `Version ${info.version} will be installed when you restart the application. Restart now?`,
        buttons: ['Restart Now', 'Later'],
        defaultId: 0,
        cancelId: 1,
      })
      .then(async (result) => {
        if (result.response === 0) {
          startupLogger.info('Stopping embedded backend gracefully before installing update');
          isQuitting = true;
          await performGracefulShutdown();
          autoUpdater.quitAndInstall();
        }
      })
      .catch((error: unknown) => {
        startupLogger.warn('Failed to show update-downloaded dialog', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  });

  autoUpdater.on('error', (error) => {
    startupLogger.error('AutoUpdater error', { error: error.message });
    mainWindow?.webContents.send('update-error', error.message);
  });
}

/**
 * Application lifecycle
 */
void app.whenReady().then(async () => {
  startupLogger.info('Local mode configured', {
    userDataPath: app.getPath('userData'),
    exportsPath: getExportsRootPath(),
    initialPort: currentServerPort,
  });

  setupSessionSecurity();
  await startServer();
  createWindow();
  createMenu();
  createTray();
  setupIpcHandlers();
  setupAutoUpdater();

  startupLogger.info('Application ready');
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('activate', () => {
  if (mainWindow === null) {
    createWindow();
  }
});

/**
 * Idempotent graceful shutdown shared by `before-quit` and auto-updater install flow.
 */
function performGracefulShutdown(): Promise<void> {
  if (shutdownPromise) {
    return shutdownPromise;
  }

  isQuitting = true;
  isShutdownInProgress = true;

  shutdownPromise = (async () => {
    try {
      startupLogger.info('Application shutting down');
      cleanupTimers();
      await stopServerGracefully(GRACEFUL_SHUTDOWN_TIMEOUT_MS);
      removePidFile();
      if (tray && !tray.isDestroyed()) {
        tray.destroy();
        tray = null;
      }
      await startupLogger.close();
    } catch (error) {
      console.error('[Electron] Error during graceful shutdown:', error);
    } finally {
      isShutdownComplete = true;
    }
  })();

  return shutdownPromise;
}

// EHR-09 / CRM-08 / OPS-13: Coordinated async graceful shutdown
app.on('before-quit', (event) => {
  if (isShutdownComplete) {
    return;
  }

  event.preventDefault();
  isQuitting = true;

  if (isShutdownInProgress) {
    return;
  }

  void performGracefulShutdown().finally(() => {
    app.quit();
  });
});

/**
 * Cleanup orphaned backend PID files from previous crashes
 */
function cleanupOrphanedProcesses(): void {
  const pidPath = path.join(app.getPath('userData'), 'server.pid');
  if (fs.existsSync(pidPath)) {
    try {
      const data = fs.readFileSync(pidPath, 'utf8').trim();
      const oldPid = parseInt(data, 10);
      if (oldPid && !Number.isNaN(oldPid)) {
        try {
          process.kill(oldPid, 0);
          startupLogger.warn(
            `Potential orphan server process detected: ${oldPid}. ` +
              'Skipping forced termination to avoid PID-reuse killing of unrelated processes.',
          );
        } catch {
          // Process does not exist
        }
      }
    } catch (error) {
      startupLogger.error('Error cleaning up orphans', { error: String(error) });
    }

    try {
      fs.unlinkSync(pidPath);
    } catch (rmErr) {
      startupLogger.warn('Failed to remove stale PID file', { error: String(rmErr) });
    }
  }
}

/**
 * Find an available port starting from basePort
 */
async function findAvailablePort(basePort: number, maxAttempts = 10): Promise<number> {
  for (let i = 0; i < maxAttempts; i++) {
    const port = basePort + i;
    const isAvailable = await new Promise<boolean>((resolve) => {
      const server = createServer();
      server.listen(port, '127.0.0.1');
      server.on('listening', () => {
        server.close(() => resolve(true));
      });
      server.on('error', () => {
        resolve(false);
      });
    });

    if (isAvailable) return port;
  }
  throw new Error(`Could not find available port after ${maxAttempts} attempts`);
}

/**
 * Poll the backend health endpoint until it responds or times out
 */
async function waitForBackend(baseUrl: string, maxAttempts = 30): Promise<void> {
  startupLogger.info(`Polling backend readiness at ${baseUrl}/health...`);

  const headers: Record<string, string> = {};
  if (localIpcToken) {
    headers['x-local-ipc-token'] = localIpcToken;
  }

  for (let i = 0; i < maxAttempts; i++) {
    if (isQuitting) {
      throw new Error('Application is shutting down');
    }

    try {
      const response = await fetch(`${baseUrl}/health`, { headers });
      if (response.ok) {
        if (serverStartupTimeoutHandle) {
          clearTimeout(serverStartupTimeoutHandle);
          serverStartupTimeoutHandle = null;
        }
        startupLogger.info('Backend is ready!');
        return;
      }
    } catch {
      // Not ready yet
    }

    if (serverProcessExited) {
      const exitSuffix =
        serverProcessExitCode === null ? '' : ` (exit code ${serverProcessExitCode})`;
      throw new Error(`Backend server process exited unexpectedly during startup${exitSuffix}.`);
    }

    await new Promise((r) => setTimeout(r, 500));
  }

  throw new Error('Timeout waiting for backend server to start.');
}
