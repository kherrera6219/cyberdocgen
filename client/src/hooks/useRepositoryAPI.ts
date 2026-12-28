/**
 * API Hooks for Repository Analysis
 * React Query hooks for fetching and mutating repository data via unified apiRequest.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";

const API_BASE = "/api/repository";

// Types
export interface RepositorySnapshot {
  id: string;
  name: string;
  status: "extracting" | "indexed" | "analyzing" | "completed" | "failed";
  uploadedFileName: string;
  fileCount: number;
  repositorySize: number;
  detectedLanguages: string[];
  detectedFrameworks: string[];
  detectedInfraTools: string[];
  analysisPhase?: string;
  createdAt: string;
}

export interface AnalysisRun {
  id: string;
  snapshotId: string;
  frameworks: string[];
  analysisDepth: string;
  phase: string;
  phaseStatus: string;
  progress: number;
  filesAnalyzed: number;
  findingsGenerated: number;
  llmCallsMade: number;
  tokensUsed: number;
  createdAt: string;
}

export interface Finding {
  id: string;
  controlId: string;
  framework: string;
  status: "pass" | "partial" | "fail" | "not_observed" | "needs_human";
  confidenceLevel: "high" | "medium" | "low";
  summary: string;
  signalType: string;
  evidenceReferences: Array<{
    filePath: string;
    lineStart?: number;
    lineEnd?: number;
    snippet?: string;
  }>;
  recommendation: string;
  createdAt: string;
}

export interface Task {
  id: string;
  title: string;
  description: string;
  category: "code_change" | "missing_evidence" | "policy_needed" | "procedure_needed";
  priority: "critical" | "high" | "medium" | "low";
  status: "open" | "in_progress" | "completed" | "dismissed";
  findingId?: string;
  createdAt: string;
}

// Fetch all repositories
export function useRepositories() {
  return useQuery({
    queryKey: ["repositories"],
    queryFn: async ({ signal }) => {
      const data = await apiRequest(API_BASE, { method: "GET", signal });
      return (data?.data?.snapshots ?? []) as RepositorySnapshot[];
    },
  });
}

// Fetch single repository
export function useRepository(id: string) {
  return useQuery({
    queryKey: ["repository", id],
    queryFn: async ({ signal }) => {
      const data = await apiRequest(`${API_BASE}/${id}`, { method: "GET", signal });
      return data?.data?.snapshot as RepositorySnapshot;
    },
    enabled: !!id,
  });
}

// Upload repository
export function useUploadRepository() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      file,
      organizationId,
      companyProfileId,
      name,
      signal,
    }: {
      file: File;
      organizationId: string;
      companyProfileId: string;
      name: string;
      signal?: AbortSignal;
    }) => {
      const formData = new FormData();
      formData.append("file", file);
      formData.append("organizationId", organizationId);
      formData.append("companyProfileId", companyProfileId);
      formData.append("name", name);

      const data = await apiRequest(`${API_BASE}/upload`, {
        method: "POST",
        body: formData,
        signal,
      });

      return data?.data ?? data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["repositories"] });
    },
  });
}

// Start analysis
export function useStartAnalysis() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      snapshotId,
      frameworks,
      depth = "security_relevant",
      signal,
    }: {
      snapshotId: string;
      frameworks: string[];
      depth?: string;
      signal?: AbortSignal;
    }) => {
      const data = await apiRequest(`${API_BASE}/${snapshotId}/analyze`, {
        method: "POST",
        body: { frameworks, depth },
        signal,
      });

      return data?.data ?? data;
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: ["repository", variables.snapshotId] });
      queryClient.invalidateQueries({ queryKey: ["analysis", variables.snapshotId] });
    },
  });
}

// Get analysis status
export function useAnalysisStatus(snapshotId: string) {
  return useQuery({
    queryKey: ["analysis", snapshotId],
    queryFn: async ({ signal }) => {
      const data = await apiRequest(`${API_BASE}/${snapshotId}/analysis`, {
        method: "GET",
        signal,
      });
      return data?.data as {
        analysisRun: AnalysisRun | null;
        snapshot: Partial<RepositorySnapshot>;
      };
    },
    enabled: !!snapshotId,
    refetchInterval: (query) => {
      const data = query.state.data as
        | { analysisRun: AnalysisRun | null; snapshot: Partial<RepositorySnapshot> }
        | undefined;
      const status = data?.analysisRun?.phaseStatus;
      return status === "running" || status === "pending" ? 3000 : false;
    },
  });
}

// Get findings
export function useFindings(
  snapshotId: string,
  filters?: {
    framework?: string;
    status?: string;
    confidenceLevel?: string;
    page?: number;
    limit?: number;
  }
) {
  const params = new URLSearchParams();
  if (filters) {
    for (const [key, value] of Object.entries(filters)) {
      if (value !== undefined && value !== "") {
        params.set(key, String(value));
      }
    }
  }
  const queryString = params.toString();

  return useQuery({
    queryKey: ["findings", snapshotId, filters],
    queryFn: async ({ signal }) => {
      const url = queryString
        ? `${API_BASE}/${snapshotId}/findings?${queryString}`
        : `${API_BASE}/${snapshotId}/findings`;
      const data = await apiRequest(url, { method: "GET", signal });
      return data?.data as {
        findings: Finding[];
        total: number;
        summary: unknown;
      };
    },
    enabled: !!snapshotId,
  });
}

// Review finding
export function useReviewFinding() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      snapshotId,
      findingId,
      status,
      humanOverride,
    }: {
      snapshotId: string;
      findingId: string;
      status?: string;
      humanOverride?: unknown;
    }) => {
      const data = await apiRequest(`${API_BASE}/${snapshotId}/findings/${findingId}`, {
        method: "PATCH",
        body: { status, humanOverride },
      });

      return data?.data?.finding;
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: ["findings", variables.snapshotId] });
    },
  });
}

// Get tasks
export function useTasks(snapshotId: string) {
  return useQuery({
    queryKey: ["tasks", snapshotId],
    queryFn: async ({ signal }) => {
      const data = await apiRequest(`${API_BASE}/${snapshotId}/tasks`, {
        method: "GET",
        signal,
      });
      return (data?.data?.tasks ?? []) as Task[];
    },
    enabled: !!snapshotId,
  });
}

// Update task
export function useUpdateTask() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async ({
      snapshotId,
      taskId,
      status,
    }: {
      snapshotId: string;
      taskId: string;
      status: string;
    }) => {
      const data = await apiRequest(`${API_BASE}/${snapshotId}/tasks/${taskId}`, {
        method: "PATCH",
        body: { status },
      });

      return data?.data?.task;
    },
    onSuccess: (_, variables) => {
      queryClient.invalidateQueries({ queryKey: ["tasks", variables.snapshotId] });
    },
  });
}

// Delete repository
export function useDeleteRepository() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (snapshotId: string) => {
      await apiRequest(`${API_BASE}/${snapshotId}`, { method: "DELETE" });
      return snapshotId;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["repositories"] });
    },
  });
}
