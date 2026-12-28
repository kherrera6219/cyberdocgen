import type { Express, Request, Response } from "express";
import { onRequest } from "firebase-functions/v2/https";
import { logger } from "./utils/logger";

/**
 * Firebase Cloud Functions v2 HTTPS Adapter (ARCH-04, OPS-01)
 *
 * Isolates `firebase-functions/v2/https` from standalone Node/Docker/Kubernetes/Electron
 * runtime startup while cleanly exporting the cold-start-synchronized `api` handler
 * for Firebase Hosting / Cloud Functions deployments.
 */
export function createFirebaseApiHandler(
  app: Express,
  initializationPromise: Promise<unknown>
) {
  try {
    return onRequest(async (req, res) => {
      try {
        await initializationPromise;
        app(req as unknown as Request, res as unknown as Response);
      } catch (error) {
        logger.error("Critical error during Firebase function execution:", {
          error: error instanceof Error ? error.message : String(error),
        });
        res.status(500).json({
          success: false,
          error: {
            code: "INTERNAL_ERROR",
            message: "Internal Server Error",
          },
        });
      }
    });
  } catch (error) {
    logger.warn("Firebase Functions adapter inactive in this runtime", {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}
