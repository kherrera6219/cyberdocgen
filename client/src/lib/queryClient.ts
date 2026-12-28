import { QueryClient, QueryFunction, QueryKey, UseQueryOptions, QueryCache } from "@tanstack/react-query";
import { logger } from "../utils/logger";
import { sanitizePayload } from "@/lib/inputSanitization";
import { getUserFriendlyErrorMessage, parseApiErrorBody } from "@/lib/errorFormatter";

// Cache time constants (in milliseconds)
export const CACHE_TIMES = {
  // User session data - rarely changes, long TTL
  USER: {
    staleTime: 5 * 60 * 1000,     // 5 minutes
    gcTime: 30 * 60 * 1000,       // 30 minutes (garbage collection)
  },
  // Organization data - changes infrequently
  ORGANIZATION: {
    staleTime: 5 * 60 * 1000,     // 5 minutes
    gcTime: 30 * 60 * 1000,       // 30 minutes
  },
  // Documents - may change moderately
  DOCUMENTS: {
    staleTime: 2 * 60 * 1000,     // 2 minutes
    gcTime: 15 * 60 * 1000,       // 15 minutes
  },
  // Analytics and metrics - changes frequently
  ANALYTICS: {
    staleTime: 30 * 1000,         // 30 seconds
    gcTime: 5 * 60 * 1000,        // 5 minutes
  },
  // AI-generated content - rarely refetched
  AI_CONTENT: {
    staleTime: 10 * 60 * 1000,    // 10 minutes
    gcTime: 60 * 60 * 1000,       // 1 hour
  },
  // Templates and static configuration - very stable
  TEMPLATES: {
    staleTime: 15 * 60 * 1000,    // 15 minutes
    gcTime: 60 * 60 * 1000,       // 1 hour
  },
  // Real-time data - always fresh
  REALTIME: {
    staleTime: 0,                 // Always stale
    gcTime: 60 * 1000,            // 1 minute
  },
  // Default for unspecified queries
  DEFAULT: {
    staleTime: 60 * 1000,         // 1 minute
    gcTime: 10 * 60 * 1000,       // 10 minutes
  },
} as const;

// Helper to get cache config based on query key patterns
export function getCacheConfig(queryKey: QueryKey): { staleTime: number; gcTime: number } {
  const keyString = Array.isArray(queryKey) ? queryKey[0] : queryKey;

  if (typeof keyString !== "string") {
    return CACHE_TIMES.DEFAULT;
  }

  if (keyString.includes("/api/user") || keyString.includes("/api/auth")) {
    return CACHE_TIMES.USER;
  }
  if (keyString.includes("/api/organization")) {
    return CACHE_TIMES.ORGANIZATION;
  }
  if (keyString.includes("/api/documents") || keyString.includes("/api/document")) {
    return CACHE_TIMES.DOCUMENTS;
  }
  if (
    keyString.includes("/api/analytics") ||
    keyString.includes("/api/metrics") ||
    keyString.includes("/api/dashboard")
  ) {
    return CACHE_TIMES.ANALYTICS;
  }
  if (keyString.includes("/api/ai") || keyString.includes("/api/generate")) {
    return CACHE_TIMES.AI_CONTENT;
  }
  if (keyString.includes("/api/templates") || keyString.includes("/api/frameworks")) {
    return CACHE_TIMES.TEMPLATES;
  }
  if (keyString.includes("/api/notifications") || keyString.includes("/api/activity")) {
    return CACHE_TIMES.REALTIME;
  }

  return CACHE_TIMES.DEFAULT;
}

// Custom error class that preserves HTTP status codes and parsed error envelope metadata
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
    public readonly details?: unknown,
    public readonly requestId?: string
  ) {
    super(message);
    this.name = "ApiError";
  }

  get isClientError(): boolean {
    return this.status >= 400 && this.status < 500;
  }

  get isServerError(): boolean {
    return this.status >= 500;
  }
}

// Type for cache configuration options
export interface CacheOptions {
  cacheType?: keyof typeof CACHE_TIMES;
  enabled?: boolean;
  refetchOnMount?: boolean | "always";
  refetchOnWindowFocus?: boolean | "always";
}

// Query options factory for consistent cache configuration
export function createQueryOptions<TData = unknown, TError = ApiError>(
  queryKey: QueryKey,
  options?: CacheOptions
): Pick<
  UseQueryOptions<TData, TError, TData, QueryKey>,
  "queryKey" | "staleTime" | "gcTime" | "enabled" | "refetchOnMount" | "refetchOnWindowFocus"
> {
  const cacheConfig = options?.cacheType
    ? CACHE_TIMES[options.cacheType]
    : getCacheConfig(queryKey);

  return {
    queryKey,
    staleTime: cacheConfig.staleTime,
    gcTime: cacheConfig.gcTime,
    enabled: options?.enabled,
    refetchOnMount: options?.refetchOnMount ?? true,
    refetchOnWindowFocus: options?.refetchOnWindowFocus ?? false,
  };
}

const CSRF_COOKIE_NAME = "csrf-token";
const CSRF_HEADER_NAME = "X-CSRF-Token";

let cachedCsrfToken: string | null = null;
let csrfCacheInvalidated = false;

export function setCsrfTokenCache(token: string | null): void {
  cachedCsrfToken = token && token.trim().length > 0 ? token.trim() : null;
  csrfCacheInvalidated = false;
}

export function clearCsrfTokenCache(): void {
  cachedCsrfToken = null;
  csrfCacheInvalidated = true;
}

export function getCsrfTokenFromCookie(): string | null {
  if (typeof document === "undefined") {
    return null;
  }
  const cookies = document.cookie.split(";");
  for (const cookie of cookies) {
    const eqIdx = cookie.indexOf("=");
    if (eqIdx === -1) continue;
    const name = cookie.slice(0, eqIdx).trim();
    const value = cookie.slice(eqIdx + 1).trim();
    if (name === CSRF_COOKIE_NAME) {
      return decodeURIComponent(value);
    }
  }
  return null;
}

async function ensureCsrfToken(signal?: AbortSignal): Promise<string | null> {
  if (cachedCsrfToken) {
    return cachedCsrfToken;
  }
  let token = csrfCacheInvalidated ? null : getCsrfTokenFromCookie();
  if (!token) {
    try {
      const res = await fetch("/api/csrf-token", {
        credentials: "include",
        signal,
      });
      if (res.ok) {
        const data = await res.json();
        token = data?.csrfToken ?? data?.data?.csrfToken ?? null;
        if (token) {
          cachedCsrfToken = token;
          csrfCacheInvalidated = false;
        }
      }
    } catch {
      logger.warn("Failed to fetch CSRF token");
    }
  }
  return token;
}

async function throwIfResNotOk(res: Response) {
  if (!res.ok) {
    const text = (await res.text()) || res.statusText;
    const parsed = parseApiErrorBody(res.status, text);
    throw new ApiError(
      parsed.status,
      parsed.message,
      parsed.code,
      parsed.details,
      parsed.requestId
    );
  }
}

export interface ApiRequestOptions {
  method?: string;
  body?: unknown;
  sanitize?: boolean;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);

export async function apiRequest(
  urlOrMethod: string,
  methodOrUrlOrOptions?: string | ApiRequestOptions,
  body?: unknown
): Promise<any> {
  let url = urlOrMethod;
  let method = "GET";
  let payload: unknown;
  let shouldSanitizePayload = true;
  let signal: AbortSignal | undefined;
  let extraHeaders: Record<string, string> | undefined;

  if (typeof methodOrUrlOrOptions === "string") {
    const isLegacyMethodFirst =
      HTTP_METHODS.has(urlOrMethod.toUpperCase()) &&
      (methodOrUrlOrOptions.startsWith("/") ||
        methodOrUrlOrOptions.startsWith("http://") ||
        methodOrUrlOrOptions.startsWith("https://"));

    if (isLegacyMethodFirst) {
      // Backward compatibility for legacy call sites: apiRequest("POST", "/api/...", body)
      method = urlOrMethod.toUpperCase();
      url = methodOrUrlOrOptions;
      payload = body;
    } else {
      method = methodOrUrlOrOptions.toUpperCase();
      payload = body;
    }
  } else if (methodOrUrlOrOptions) {
    method = (methodOrUrlOrOptions.method ?? "GET").toUpperCase();
    payload = methodOrUrlOrOptions.body;
    shouldSanitizePayload = methodOrUrlOrOptions.sanitize !== false;
    signal = methodOrUrlOrOptions.signal;
    extraHeaders = methodOrUrlOrOptions.headers;
  }

  const headers: Record<string, string> = { ...(extraHeaders ?? {}) };
  const hasPayload = payload !== undefined;
  const isFormData = typeof FormData !== "undefined" && payload instanceof FormData;

  const requestBody =
    hasPayload && !isFormData && shouldSanitizePayload
      ? sanitizePayload(payload)
      : payload;

  if (hasPayload && !isFormData && !headers["Content-Type"]) {
    headers["Content-Type"] = "application/json";
  }

  if (["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    const csrfToken = await ensureCsrfToken(signal);
    if (csrfToken) {
      headers[CSRF_HEADER_NAME] = csrfToken;
    }
  }

  const serializedBody: BodyInit | undefined = !hasPayload
    ? undefined
    : isFormData
      ? (requestBody as FormData)
      : typeof requestBody === "string"
        ? requestBody
        : JSON.stringify(requestBody);

  const res = await fetch(url, {
    method,
    headers,
    body: serializedBody,
    credentials: "include",
    signal,
  });

  await throwIfResNotOk(res);
  if (res.status === 204 || res.status === 205) {
    return null;
  }

  const responseText = await res.text();
  if (!responseText) {
    return null;
  }

  try {
    return JSON.parse(responseText);
  } catch {
    return responseText;
  }
}

type UnauthorizedBehavior = "returnNull" | "throw";
export const getQueryFn: <T>(options: {
  on401: UnauthorizedBehavior;
}) => QueryFunction<T> =
  ({ on401: unauthorizedBehavior }) =>
  async ({ queryKey, signal }) => {
    const res = await fetch(queryKey.join("/"), {
      credentials: "include",
      signal,
    });

    if (unauthorizedBehavior === "returnNull" && res.status === 401) {
      return null;
    }

    await throwIfResNotOk(res);
    const parsedData = await res.json();
    if (
      parsedData &&
      typeof parsedData === "object" &&
      parsedData.success === true &&
      "data" in parsedData
    ) {
      return parsedData.data;
    }
    return parsedData;
  };

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      queryFn: getQueryFn({ on401: "throw" }),
      refetchInterval: false,
      refetchOnWindowFocus: false,
      staleTime: CACHE_TIMES.DEFAULT.staleTime,
      gcTime: CACHE_TIMES.DEFAULT.gcTime,
      retry: (failureCount, error) => {
        if (error instanceof ApiError && error.isClientError) {
          return false;
        }
        if (error instanceof Error && error.name === "AbortError") {
          return false;
        }
        if (error instanceof TypeError && error.message === "Failed to fetch") {
          return failureCount < 1;
        }
        return failureCount < 2;
      },
      retryDelay: (attemptIndex) => Math.min(1000 * 2 ** attemptIndex, 30000),
    },
    mutations: {
      retry: false,
      onError: (error) => {
        if (error instanceof Error && error.name === "AbortError") {
          return;
        }
        const message = getUserFriendlyErrorMessage(
          error,
          "Unable to complete this action. Please try again."
        );
        logger.error("Mutation Error:", message);

        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("app:error", {
              detail: { message, title: "Action Failed" },
            })
          );
        }
      },
    },
  },
  queryCache: new QueryCache({
    onError: (error, query) => {
      if (query.meta?.silentError) {
        return;
      }
      if (error instanceof Error && error.name === "AbortError") {
        return;
      }
      // Do not toast expected 401 auth checks
      if (error instanceof ApiError && error.status === 401) {
        return;
      }

      const message = getUserFriendlyErrorMessage(
        error,
        "Unable to load data. Please try again."
      );
      logger.error("Query Error:", message);

      if (typeof window !== "undefined") {
        const title =
          error instanceof ApiError && error.status === 403
            ? "Access Denied"
            : "Data Load Failed";
        window.dispatchEvent(
          new CustomEvent("app:error", {
            detail: { message, title },
          })
        );
      }
    },
  }),
});
