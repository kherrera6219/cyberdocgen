import express, { type Express } from "express";
import fs from "fs";
import type { Server } from "http";
import { registerRoutes } from "./routes";
import { validateEnvironment } from "./utils/validation";
import { logger, flushLogger } from "./utils/logger";
import {
  healthCheckHandler,
  readinessCheckHandler,
  livenessCheckHandler,
  setMigrationsReady,
  setShuttingDown,
} from "./utils/health";
import { getRuntimeConfig, isLocalMode, logRuntimeConfig } from "./config/runtime";
import { getProviders } from "./providers";
import { closeDatabaseConnections, getDbAsync } from "./db";
import { initializeSentry, setupSentryExpressErrorHandler, closeSentry, captureException } from "./monitoring/sentry";
import { initTelemetry, shutdownTelemetry } from "./monitoring/telemetry";
import { initializeGoogleCloudOperations, mountGcpErrorHandler, reportGcpError } from "./monitoring/googleCloud";
import { startDiskMonitor, stopDiskMonitor } from "./monitoring/diskMonitor";
import { securityHeaders } from "./middleware/security";
import { tracingMiddleware } from "./middleware/tracing";
import { maintenanceReadOnlyGuard } from "./config/featureFlags";
import { globalErrorHandler } from "./utils/errorHandling";

type LocalApiKeyEnvironmentVariable =
  | "OPENAI_API_KEY"
  | "ANTHROPIC_API_KEY"
  | "GOOGLE_GENERATIVE_AI_KEY"
  | "GEMINI_API_KEY";

function setKnownLocalApiKeyEnvironmentValue(envKey: LocalApiKeyEnvironmentVariable, value: string): void {
  switch (envKey) {
    case "OPENAI_API_KEY":
      process.env.OPENAI_API_KEY = value;
      return;
    case "ANTHROPIC_API_KEY":
      process.env.ANTHROPIC_API_KEY = value;
      return;
    case "GOOGLE_GENERATIVE_AI_KEY":
      process.env.GOOGLE_GENERATIVE_AI_KEY = value;
      return;
    case "GEMINI_API_KEY":
      process.env.GEMINI_API_KEY = value;
      return;
  }
}

/**
 * Detect whether the process is executing inside Firebase Cloud Functions.
 * Standalone Node/Docker/Kubernetes/Cloud Run/Electron runtimes always start
 * an HTTP listener without requiring `LOCAL_SERVER=true` (OPS-01, ARCH-04).
 */
export function isFirebaseFunctionsRuntime(): boolean {
  return Boolean(process.env.FUNCTION_TARGET || process.env.FIREBASE_CONFIG);
}

async function hydrateLocalAIKeysFromSecrets(providers: Awaited<ReturnType<typeof getProviders>>): Promise<void> {
  if (!isLocalMode()) {
    return;
  }

  try {
    const { LLM_API_KEYS } = await import("./providers/secrets/windowsCredMan");
    const mappings: Array<{ secretName: string; envKeys: LocalApiKeyEnvironmentVariable[] }> = [
      { secretName: LLM_API_KEYS.OPENAI, envKeys: ["OPENAI_API_KEY"] },
      { secretName: LLM_API_KEYS.ANTHROPIC, envKeys: ["ANTHROPIC_API_KEY"] },
      { secretName: LLM_API_KEYS.GOOGLE_AI, envKeys: ["GOOGLE_GENERATIVE_AI_KEY", "GEMINI_API_KEY"] },
    ];

    for (const mapping of mappings) {
      const value = await providers.secrets.get(mapping.secretName);
      if (!value) {
        continue;
      }
      for (const envKey of mapping.envKeys) {
        setKnownLocalApiKeyEnvironmentValue(envKey, value);
      }
    }

    const [{ resetAIClients }, { resetGeminiClient }, { resetAgentModelClients }] = await Promise.all([
      import("./services/aiClients"),
      import("./services/gemini"),
      import("./mcp/agentClient"),
    ]);
    resetAIClients();
    resetGeminiClient();
    resetAgentModelClients();

    logger.info("Hydrated local AI API keys from secrets provider");
  } catch (error) {
    logger.warn("Failed to hydrate local AI API keys from secrets provider", { error });
  }
}

export interface InitializedApp {
  app: Express;
  httpServer: Server;
}

export interface InitializeAppOptions {
  /** Mount static client / Vite dev middleware (true in standalone server mode) */
  serveClient?: boolean;
}

export function createApp(): Express {
  return express();
}

/**
 * Full application bootstrap sequence (OPS-01, OBS-01, OBS-02, EHR-01):
 * 1. Initialize telemetry, Sentry, and GCP logging (without early GCP error middleware).
 * 2. Validate environment variables and log non-sensitive runtime config.
 * 3. Configure trust proxy, security headers, correlation tracing, and canonical health probes ONCE.
 * 4. Connect database, execute migrations, start schedulers/monitors, initialize auth & MCP.
 * 5. Register all API routes, then mount static/Vite middleware.
 * 6. Mount GCP Error Reporting, Sentry Express error handler, and canonical globalErrorHandler LAST.
 */
export async function initializeApp(
  app: Express,
  options: InitializeAppOptions = {}
): Promise<InitializedApp> {
  const serveClient = options.serveClient ?? !isFirebaseFunctionsRuntime();

  // 1. Telemetry & Error Monitoring Boot
  try {
    initTelemetry();
  } catch (error) {
    logger.warn("[Server] Telemetry initialization failed (non-critical)", { error });
  }

  try {
    initializeSentry();
  } catch (error) {
    logger.warn("[Server] Sentry initialization failed (non-critical)", { error });
  }

  if (getRuntimeConfig().mode === "cloud") {
    try {
      // Do NOT pass `app` here — mount GCP error middleware AFTER routes! (OBS-02)
      initializeGoogleCloudOperations();
    } catch (error) {
      logger.warn("[Server] Google Cloud Operations initialization failed (non-critical)", { error });
    }
  }

  // 2. Fail-fast environment validation
  validateEnvironment();
  logRuntimeConfig();

  // 3. Trust proxy & early baseline middleware
  app.set("trust proxy", isLocalMode() ? false : 1);

  // Register security headers + correlation tracing + health probes ONCE before rate limiters/auth (PS-M2)
  app.use(securityHeaders);
  app.use(tracingMiddleware());
  app.get("/health", healthCheckHandler);
  app.get("/ready", readinessCheckHandler);
  app.get("/live", livenessCheckHandler);
  app.use(maintenanceReadOnlyGuard);

  // 4. Initialize core providers (DB, storage, secrets, auth)
  logger.info("Initializing providers...");
  const providers = await getProviders();
  const runtimeConfig = getRuntimeConfig();

  if (
    runtimeConfig.mode === "local" &&
    (!runtimeConfig.database.migrationsPath || !fs.existsSync(runtimeConfig.database.migrationsPath))
  ) {
    throw new Error(
      `Local database migrations path is not available: ${runtimeConfig.database.migrationsPath || "undefined"}`
    );
  }

  await hydrateLocalAIKeysFromSecrets(providers);
  await providers.db.connect();
  logger.info("Database connection established");

  await providers.db.migrate();
  await getDbAsync();
  setMigrationsReady(true);
  logger.info("Database migrations complete");

  const { retentionSchedulerService } = await import("./services/retentionSchedulerService");
  retentionSchedulerService.start();
  startDiskMonitor();

  if (providers.auth.initialize) {
    await providers.auth.initialize();
    logger.info("Auth provider initialized");
  }
  logger.info("All providers initialized successfully");

  // 5. Initialize MCP subsystem (non-fatal)
  try {
    const { initializeMCP } = await import("./mcp/initialize.js");
    initializeMCP();
    logger.info("MCP system initialized");
  } catch (error) {
    logger.error("Failed to initialize MCP system", { error });
  }

  // 6. Register API routes
  const httpServer = await registerRoutes(app);

  // 7. Mount static frontend or Vite dev server
  if (serveClient) {
    if (process.env.NODE_ENV === "production") {
      const { serveStatic } = await import("./static");
      serveStatic(app);
      logger.info("Static client middleware enabled");
    } else {
      const { setupVite } = await import("./vite");
      await setupVite(app, httpServer);
      logger.info("Vite middleware enabled");
    }
  }

  // 8. Mount error reporting & single canonical sanitized error handler LAST (after routes AND static/Vite)
  mountGcpErrorHandler(app);
  setupSentryExpressErrorHandler(app);
  app.use(globalErrorHandler);

  logger.info("Application initialization complete");
  return { app, httpServer };
}

let activeHttpServer: Server | null = null;
let shutdownPromise: Promise<void> | null = null;

export function registerActiveHttpServer(server: Server | null): void {
  activeHttpServer = server;
}

const HTTP_DRAIN_TIMEOUT_MS = 25_000;

async function drainHttpServer(server: Server | null): Promise<void> {
  if (!server || !server.listening) {
    return;
  }

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(drainTimer);
      resolve();
    };

    const drainTimer = setTimeout(() => {
      logger.warn("[Shutdown] HTTP server drain timeout reached (25s); closing remaining connections");
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
      finish();
    }, HTTP_DRAIN_TIMEOUT_MS);
    drainTimer.unref?.();

    server.close((err) => {
      if (err) {
        logger.warn("[Shutdown] Error while closing HTTP server", { error: err.message });
      }
      finish();
    });

    if (typeof server.closeIdleConnections === "function") {
      server.closeIdleConnections();
    }
  });
}

/**
 * Centralized Graceful Shutdown Coordinator (OPS-04, EHR-02, EHR-09).
 *
 * 1. Marks `/ready` as 503 (`setShuttingDown(true)`).
 * 2. Stops schedulers, monitors, and background intervals.
 * 3. Closes HTTP server + idle connections with a 25s drain timeout.
 * 4. Closes PostgreSQL/PGlite database connections cleanly.
 * 5. Flushes OpenTelemetry, Sentry, and Winston loggers.
 */
export async function gracefulShutdown(reason: string, exitCode?: number): Promise<void> {
  if (shutdownPromise) {
    return shutdownPromise;
  }

  shutdownPromise = (async () => {
    logger.info(`[Shutdown] Initiating graceful shutdown (reason: ${reason})`);
    setShuttingDown(true);

    // Stop background timers & schedulers
    stopDiskMonitor();
    try {
      const { retentionSchedulerService } = await import("./services/retentionSchedulerService");
      retentionSchedulerService.stop();
    } catch {
      // ignore if not loaded
    }
    try {
      const { performanceService } = await import("./services/performanceService");
      performanceService.dispose();
    } catch {
      // ignore if not loaded
    }
    try {
      const { threatDetectionService } = await import("./services/threatDetectionService");
      threatDetectionService.dispose();
    } catch {
      // ignore if not loaded
    }

    // Drain active HTTP connections
    await drainHttpServer(activeHttpServer);
    activeHttpServer = null;

    // Close database connections (Postgres pool / PGlite)
    try {
      await closeDatabaseConnections();
    } catch (err) {
      logger.warn("[Shutdown] Error closing database connections", {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // Flush observability pipelines
    await shutdownTelemetry();
    await closeSentry(2000);
    await flushLogger();

    if (typeof exitCode === "number") {
      process.exit(exitCode);
    }
  })();

  return shutdownPromise;
}

let processHandlersRegistered = false;

/**
 * Register unified crash safety (`uncaughtException`, `unhandledRejection`) and
 * graceful shutdown (`SIGTERM`, `SIGINT`, Electron IPC `{ type: 'shutdown' }`) handlers (EHR-02, EHR-09, OPS-04).
 */
export function registerProcessLifecycleHandlers(): void {
  if (processHandlersRegistered) {
    return;
  }
  processHandlersRegistered = true;

  const handleFatalCrash = (label: string, err: unknown) => {
    const errorObj = err instanceof Error ? err : new Error(String(err));
    logger.error(`[Fatal] ${label}`, {
      error: errorObj.message,
      stack: errorObj.stack,
    });
    captureException(errorObj, { fatalHandler: label });
    reportGcpError(errorObj);

    // Bounded fail-fast shutdown so supervisor/Kubernetes/Electron restarts cleanly
    const hardExitTimer = setTimeout(() => {
      process.exit(1);
    }, 5_000);
    hardExitTimer.unref?.();

    void gracefulShutdown(label, 1);
  };

  process.on("uncaughtException", (err) => {
    handleFatalCrash("uncaughtException", err);
  });

  process.on("unhandledRejection", (reason) => {
    handleFatalCrash("unhandledRejection", reason);
  });

  process.on("SIGTERM", () => {
    void gracefulShutdown("SIGTERM", 0);
  });

  process.on("SIGINT", () => {
    void gracefulShutdown("SIGINT", 0);
  });

  // Electron IPC graceful shutdown handshake (`electron/main.ts` sends `{ type: 'shutdown' }`).
  // Support both Node `child_process` IPC (`process.on('message')`) and Electron `utilityProcess`
  // (`process.parentPort.on('message')`).
  const handleIpcShutdownMessage = (msg: unknown, label: string) => {
    if (msg && typeof msg === "object" && (msg as { type?: unknown }).type === "shutdown") {
      void gracefulShutdown(label, 0);
    }
  };

  process.on("message", (msg: unknown) => {
    handleIpcShutdownMessage(msg, "electron_ipc_shutdown");
  });

  const parentPort = (
    process as NodeJS.Process & {
      parentPort?: {
        on?: (event: "message", cb: (event: { data?: unknown }) => void) => void;
      };
    }
  ).parentPort;
  parentPort?.on?.("message", (event) => {
    handleIpcShutdownMessage(event?.data ?? event, "electron_utility_ipc_shutdown");
  });
}
