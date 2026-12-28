import { useQuery } from "@tanstack/react-query";
import {
  fetchRuntimeConfig,
  normalizeRuntimeConfig,
  type RuntimeConfigResponse,
} from "@/lib/runtimeConfig";

export function useRuntimeConfig() {
  const query = useQuery<RuntimeConfigResponse>({
    queryKey: ["/api/config"],
    queryFn: () => fetchRuntimeConfig(),
    staleTime: Infinity,
    retry: false,
  });

  const config = query.data ?? normalizeRuntimeConfig();

  return {
    ...query,
    config,
    deploymentMode: config.deploymentMode,
    isLocalMode: config.deploymentMode === "local",
    isCloudMode: config.deploymentMode === "cloud",
    features: config.features,
  };
}
