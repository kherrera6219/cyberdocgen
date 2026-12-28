/**
 * Early OpenTelemetry Instrumentation Preload (OBS-01)
 *
 * Must be imported FIRST before Express, HTTP, or PostgreSQL modules so
 * OpenTelemetry auto-instrumentation can patch core Node.js and Express modules.
 *
 * Activates only when OTEL_EXPORTER_OTLP_ENDPOINT is set and SKIP_TELEMETRY !== 'true'.
 */

import { initTelemetry } from './monitoring/telemetry';

if (
  process.env.SKIP_TELEMETRY !== 'true' &&
  process.env.NODE_ENV !== 'test' &&
  Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim())
) {
  initTelemetry();
}
