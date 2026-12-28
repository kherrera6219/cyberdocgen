import type { ErrorRequestHandler, Express } from 'express';
import { logger, setExternalLogger } from '../utils/logger';
import { LoggingWinston } from '@google-cloud/logging-winston';
import { ErrorReporting } from '@google-cloud/error-reporting';
import winston from 'winston';

let gcpErrorReporting: ErrorReporting | null = null;
let gcpLoggerInstance: winston.Logger | null = null;
let gcpInitialized = false;

/**
 * Initialize Google Cloud Logging and Error Reporting.
 * NOTE: Error middleware is exported separately via `getGcpErrorMiddleware()` / `mountGcpErrorHandler(app)`
 * so `server/index.ts` mounts it AFTER all routes (OBS-02).
 * Process crash handlers are registered centrally in `server/index.ts` to guarantee fail-fast shutdown (EHR-02).
 */
export function initializeGoogleCloudOperations(app?: Express) {
  if (gcpInitialized) {
    return;
  }

  logger.info('[GoogleCloud] Initializing Google Cloud Operations...');

  try {
    const loggingWinston = new LoggingWinston();

    gcpLoggerInstance = winston.createLogger({
      level: process.env.LOG_LEVEL || 'info',
      format: winston.format.combine(
        winston.format.timestamp(),
        winston.format.json()
      ),
      transports: [loggingWinston],
    });

    // Wire application logger to GCP Winston (without duplicating stdout console logging)
    setExternalLogger(gcpLoggerInstance);

    gcpErrorReporting = new ErrorReporting();
    gcpInitialized = true;

    // Preserve backward compatibility if a caller passes `app` explicitly after routes,
    // while `server/index.ts` calls `initializeGoogleCloudOperations()` early and `mountGcpErrorHandler(app)` late.
    if (app) {
      app.use(getGcpErrorMiddleware());
    }

    gcpLoggerInstance.info('[GoogleCloud] Google Cloud Operations initialized with LoggingWinston & ErrorReporting.');
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn('[GoogleCloud] Failed to initialize GCP Operations. Falling back to stdout JSON logging.', {
      error: message,
    });
  }
}

/**
 * Express error-reporting middleware to mount AFTER all routes and BEFORE globalErrorHandler.
 */
export function getGcpErrorMiddleware(): ErrorRequestHandler {
  return (err, req, res, next) => {
    if (gcpErrorReporting?.express) {
      return gcpErrorReporting.express(err, req, res, next);
    }
    return next(err);
  };
}

/**
 * Mount GCP Error Reporting middleware on Express if initialized.
 */
export function mountGcpErrorHandler(app: Express): void {
  if (gcpErrorReporting?.express) {
    app.use(gcpErrorReporting.express as unknown as ErrorRequestHandler);
  }
}

/**
 * Report a fatal or unhandled error to GCP Error Reporting (used by centralized crash handlers).
 */
export function reportGcpError(err: unknown): void {
  if (!gcpErrorReporting) return;
  try {
    const errorObj = err instanceof Error ? err : new Error(String(err));
    gcpErrorReporting.report(errorObj);
    gcpLoggerInstance?.error('Fatal Process Error', {
      error: errorObj.message,
      stack: errorObj.stack,
    });
  } catch {
    // Ignore secondary reporting failure during crash
  }
}
