import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { ConsoleSpanExporter } from '@opentelemetry/sdk-trace-node';
import { logger } from '../utils/logger';

let sdk: NodeSDK | null = null;
let started = false;

function buildOtlpTraceUrl(rawEndpoint: string): string {
  const trimmed = rawEndpoint.trim().replace(/\/+$/, '');
  if (trimmed.endsWith('/v1/traces')) {
    return trimmed;
  }
  return `${trimmed}/v1/traces`;
}

/**
 * Initialize OpenTelemetry tracing.
 * - Disabled when SKIP_TELEMETRY=true or NODE_ENV=test.
 * - Uses OTLPTraceExporter whenever OTEL_EXPORTER_OTLP_ENDPOINT is configured.
 * - NO-OP in production when OTEL_EXPORTER_OTLP_ENDPOINT is unset (never floods stdout with ConsoleSpanExporter).
 * - Optional ConsoleSpanExporter in development ONLY when OTEL_DEBUG_CONSOLE=true.
 * - Does NOT register SIGTERM -> process.exit(0) (shutdown is coordinated centrally in server/index.ts).
 */
export function initTelemetry(): boolean {
  if (started) {
    return true;
  }

  if (process.env.SKIP_TELEMETRY === 'true' || process.env.NODE_ENV === 'test') {
    return false;
  }

  const otlpEndpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  const isProduction = process.env.NODE_ENV === 'production';

  if (!otlpEndpoint) {
    if (isProduction) {
      // Production without an OTLP collector must be a clean NO-OP (OBS-01)
      logger.info('[Telemetry] OTEL_EXPORTER_OTLP_ENDPOINT not configured; OpenTelemetry tracing disabled (no-op)');
      return false;
    }

    if (process.env.OTEL_DEBUG_CONSOLE !== 'true') {
      return false;
    }
  }

  try {
    const traceExporter = otlpEndpoint
      ? new OTLPTraceExporter({
          url: buildOtlpTraceUrl(otlpEndpoint),
        })
      : new ConsoleSpanExporter();

    sdk = new NodeSDK({
      traceExporter,
      instrumentations: [
        getNodeAutoInstrumentations({
          '@opentelemetry/instrumentation-fs': { enabled: false },
        }),
      ],
    });

    sdk.start();
    started = true;

    logger.info('[Telemetry] OpenTelemetry SDK initialized', {
      exporter: otlpEndpoint ? 'otlp-http' : 'console',
      serviceName: process.env.OTEL_SERVICE_NAME || 'cyberdocgen',
    });
    return true;
  } catch (error) {
    logger.warn('[Telemetry] Failed to initialize OpenTelemetry SDK', {
      error: error instanceof Error ? error.message : String(error),
    });
    sdk = null;
    started = false;
    return false;
  }
}

/**
 * Gracefully flush and shut down the OpenTelemetry SDK (called by centralized shutdown coordinator).
 */
export async function shutdownTelemetry(): Promise<void> {
  if (!sdk || !started) {
    return;
  }
  const activeSdk = sdk;
  sdk = null;
  started = false;

  try {
    await activeSdk.shutdown();
    logger.info('[Telemetry] OpenTelemetry SDK shut down cleanly');
  } catch (error) {
    logger.warn('[Telemetry] Error shutting down OpenTelemetry SDK', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
