// Early OpenTelemetry preload MUST execute before Express/HTTP/DB imports (OBS-01)
import "./instrument";

import {
  createApp,
  initializeApp,
  isFirebaseFunctionsRuntime,
  registerActiveHttpServer,
  registerProcessLifecycleHandlers,
} from "./app";
import { createFirebaseApiHandler } from "./firebase";
import { getRuntimeConfig } from "./config/runtime";
import { logger } from "./utils/logger";

registerProcessLifecycleHandlers();

const app = createApp();
const isVitest = process.env.VITEST === "true";
const runStandaloneServer =
  !isFirebaseFunctionsRuntime() &&
  !isVitest &&
  (process.env.LOCAL_SERVER === "true" || process.env.NODE_ENV !== "test");

const initializationPromise = initializeApp(app, {
  serveClient: runStandaloneServer,
});

if (runStandaloneServer) {
  initializationPromise
    .then(({ httpServer }) => {
      registerActiveHttpServer(httpServer);

      const config = getRuntimeConfig();
      const PORT = config.server.port;
      const HOST = config.server.host;

      httpServer.listen(PORT, HOST, () => {
        logger.info(`Server running at http://${HOST}:${PORT}`, {
          mode: config.mode,
          host: HOST,
          port: PORT,
        });
        logger.info(`Health check: http://${HOST}:${PORT}/health`);
      });
    })
    .catch((error) => {
      logger.error("Failed to start server", {
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
      process.exit(1);
    });
}

// Export the Express app as a Firebase HTTPS Cloud Function when deployed on Firebase,
// without crashing standalone Node/Docker/Kubernetes/Electron runtimes (OPS-01, ARCH-04).
export const api = createFirebaseApiHandler(app, initializationPromise);
export { app, initializationPromise };
