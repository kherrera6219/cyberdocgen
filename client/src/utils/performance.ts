import { onLCP, onCLS, onINP, onTTFB, Metric } from "web-vitals";
import { logger } from "./logger";

/**
 * Real User Monitoring (RUM) for Core Web Vitals
 *
 * Posts Web Vitals telemetry to `/api/telemetry/web-vitals` (rate-limited
 * unauthenticated ingestion endpoint) so public pages do not trigger 401s.
 */

function sendToAnalytics(metric: Metric) {
  const payload = {
    id: metric.id,
    name: metric.name,
    value: metric.value,
    rating: metric.rating,
    delta: metric.delta,
    navigationType: metric.navigationType,
    path: typeof window !== "undefined" ? window.location.pathname : "/",
  };
  const body = JSON.stringify(payload);
  const endpoint = "/api/telemetry/web-vitals";

  if (typeof navigator !== "undefined" && navigator.sendBeacon) {
    const blob = new Blob([body], { type: "application/json" });
    navigator.sendBeacon(endpoint, blob);
  } else {
    fetch(endpoint, {
      body,
      method: "POST",
      keepalive: true,
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
      },
    }).catch((err) => logger.error("[RUM] Failed to send metrics:", err));
  }
}

export function initRUM() {
  if (import.meta.env.DEV) {
    const logMetric = (metric: Metric) => {
      logger.info(`[RUM] ${metric.name}: ${Math.round(metric.value * 100) / 100}`);
    };

    onLCP(logMetric);
    onCLS(logMetric);
    onINP(logMetric);
    onTTFB(logMetric);
  } else {
    onLCP(sendToAnalytics);
    onCLS(sendToAnalytics);
    onINP(sendToAnalytics);
    onTTFB(sendToAnalytics);
  }
}
