import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { logger } from "../utils/logger";
import type { User } from "@shared/types/schema";
import { resolveApiUrl, type RuntimeFeatures } from "@/lib/runtimeConfig";
import { useRuntimeConfig } from "@/hooks/useRuntimeConfig";
import { setUserContext, clearUserContext } from "@/lib/sentry";

export function useAuth() {
  const runtime = useRuntimeConfig();
  const config = runtime.config;

  const { data: user, isLoading, isFetching, status } = useQuery<User | null>({
    queryKey: ["/api/auth/user"],
    queryFn: async ({ signal }) => {
      const isVitestRuntime =
        Boolean((globalThis as { __vitest_worker__?: unknown }).__vitest_worker__) ||
        Boolean(import.meta.env?.VITEST);
      if (isVitestRuntime) {
        return null;
      }
      try {
        const res = await fetch(resolveApiUrl("/api/auth/user"), {
          credentials: "include",
          signal,
        });
        if (res.status === 401) {
          return null;
        }
        if (!res.ok) {
          return null;
        }
        return await res.json();
      } catch (error) {
        logger.error("Auth check failed:", error);
        return null;
      }
    },
    retry: false,
    staleTime: 1000 * 60 * 5, // 5 minutes
    gcTime: 1000 * 60 * 10, // 10 minutes
  });

  // Sync opaque user ID context with Sentry across login/logout lifecycle
  useEffect(() => {
    if (user?.id) {
      setUserContext(String(user.id));
    } else if (!isLoading) {
      clearUserContext();
    }
  }, [user?.id, isLoading]);

  const showLoading = (status === "pending" && isFetching) || runtime.isLoading;

  const isTemporaryUser =
    (Boolean(user?.id) && String(user?.id).startsWith("temp-")) ||
    (user as (User & { isTemporary?: boolean }) | null | undefined)?.isTemporary === true;
  const hasFeature = (feature: keyof RuntimeFeatures) => config.features[feature] === true;

  return {
    user,
    isLoading: showLoading,
    isAuthenticated: !!user,
    isTemporaryUser,
    deploymentMode: config.deploymentMode,
    isLocalMode: runtime.isLocalMode,
    isCloudMode: runtime.isCloudMode,
    isProduction: config.isProduction,
    features: config.features,
    hasFeature,
    runtimeConfig: config,
  };
}
