export type DeploymentMode = "cloud" | "local";

export interface RuntimeFeatures {
  organizationManagement: boolean;
  userManagement: boolean;
  multiTenant: boolean;
  sso: boolean;
  mfa: boolean;
}

export interface RuntimeAuthConfig {
  enabled: boolean;
  provider: string;
}

export interface RuntimeConfigResponse {
  deploymentMode: DeploymentMode;
  isProduction: boolean;
  features: RuntimeFeatures;
  auth: RuntimeAuthConfig;
  sentryDsn: string | null;
  appVersion: string;
  environment: string;
  airGapMode: boolean;
  egressGated: boolean;
  databaseEngine: string;
}

const CLOUD_FEATURES: RuntimeFeatures = {
  organizationManagement: true,
  userManagement: true,
  multiTenant: true,
  sso: true,
  mfa: true,
};

const LOCAL_FEATURES: RuntimeFeatures = {
  organizationManagement: false,
  userManagement: false,
  multiTenant: false,
  sso: false,
  mfa: false,
};

function buildDefaultFeatures(mode: DeploymentMode): RuntimeFeatures {
  return mode === "local" ? LOCAL_FEATURES : CLOUD_FEATURES;
}

function normalizeFeatures(
  mode: DeploymentMode,
  incoming?: Partial<RuntimeFeatures>
): RuntimeFeatures {
  return {
    ...buildDefaultFeatures(mode),
    ...(incoming ?? {}),
  };
}

export function normalizeRuntimeConfig(
  raw?: Partial<RuntimeConfigResponse> | null
): RuntimeConfigResponse {
  const mode: DeploymentMode = raw?.deploymentMode === "local" ? "local" : "cloud";
  const isLocal = mode === "local";

  return {
    deploymentMode: mode,
    isProduction: raw?.isProduction ?? false,
    features: normalizeFeatures(mode, raw?.features),
    auth: {
      enabled: raw?.auth?.enabled ?? !isLocal,
      provider: raw?.auth?.provider ?? (isLocal ? "bypass" : "entra-id"),
    },
    sentryDsn:
      typeof raw?.sentryDsn === "string" && raw.sentryDsn.trim().length > 0
        ? raw.sentryDsn.trim()
        : null,
    appVersion:
      typeof raw?.appVersion === "string" && raw.appVersion.trim().length > 0
        ? raw.appVersion.trim()
        : import.meta.env.VITE_APP_VERSION || "2.4.0",
    environment:
      typeof raw?.environment === "string" && raw.environment.trim().length > 0
        ? raw.environment.trim()
        : import.meta.env.MODE || "development",
    airGapMode: typeof raw?.airGapMode === "boolean" ? raw.airGapMode : isLocal,
    egressGated:
      typeof raw?.egressGated === "boolean"
        ? raw.egressGated
        : typeof raw?.airGapMode === "boolean"
          ? raw.airGapMode
          : isLocal,
    databaseEngine:
      typeof raw?.databaseEngine === "string" && raw.databaseEngine.trim().length > 0
        ? raw.databaseEngine.trim()
        : isLocal
          ? "pglite"
          : "postgres",
  };
}

export function resolveApiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) {
    return path;
  }

  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  if (typeof window !== "undefined") {
    return normalizedPath;
  }

  return `http://localhost${normalizedPath}`;
}

let cachedRuntimeConfigPromise: Promise<RuntimeConfigResponse> | null = null;

/**
 * Fetches public runtime configuration from GET /api/config once per session
 * (used at boot for runtime Sentry DSN initialization and shared with React Query).
 */
export function fetchRuntimeConfig(): Promise<RuntimeConfigResponse> {
  if (!cachedRuntimeConfigPromise) {
    cachedRuntimeConfigPromise = fetch(resolveApiUrl("/api/config"), {
      credentials: "include",
    })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error("Failed to load runtime configuration");
        }
        const payload = (await res.json()) as Partial<RuntimeConfigResponse>;
        return normalizeRuntimeConfig(payload);
      })
      .catch(() => {
        cachedRuntimeConfigPromise = null;
        return normalizeRuntimeConfig();
      });
  }

  return cachedRuntimeConfigPromise;
}
