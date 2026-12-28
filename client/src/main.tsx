import React from "react";
import ReactDOM, { createRoot } from "react-dom/client";
import "./i18n";
import App from "./App";
import "./index.css";
import "./styles/focusStyles.css";
import { registerServiceWorker } from "./lib/serviceWorker";
import { initRUM } from "./utils/performance";
import { initializeSentry } from "./lib/sentry";
import { fetchRuntimeConfig } from "./lib/runtimeConfig";

// Initialize Sentry synchronously if a build-time DSN is present, then check runtime /api/config
initializeSentry();
void fetchRuntimeConfig().then((cfg) => {
  if (cfg.sentryDsn) {
    initializeSentry({
      dsn: cfg.sentryDsn,
      environment: cfg.environment,
      release: cfg.appVersion,
    });
  }
});

// Initialize runtime WCAG accessibility auditing in development mode only
if (import.meta.env.DEV) {
  void import("@axe-core/react")
    .then((axeModule) => {
      const axe = axeModule.default;
      if (typeof axe === "function") {
        axe(React, ReactDOM, 1000);
      }
    })
    .catch(() => {
      // Optional dev-only dependency; ignore if unavailable
    });
}

createRoot(document.getElementById("root")!).render(<App />);

registerServiceWorker();
initRUM();
