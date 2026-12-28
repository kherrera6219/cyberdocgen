import type { PropsWithChildren } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCsrfTokenCache } from "../../../client/src/lib/queryClient";
import {
  useAnalysisStatus,
  useDeleteRepository,
  useFindings,
  useRepositories,
  useRepository,
  useReviewFinding,
  useStartAnalysis,
  useTasks,
  useUpdateTask,
  useUploadRepository,
} from "../../../client/src/hooks/useRepositoryAPI";

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json",
    },
  });
}

function resolveUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
      },
      mutations: {
        retry: false,
      },
    },
  });

  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );

  return { queryClient, wrapper };
}

describe("useRepositoryAPI hooks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearCsrfTokenCache();
    document.cookie = "csrf-token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("fetches repositories and single repository details", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = resolveUrl(input);
      if (url === "/api/repository") {
        return jsonResponse({ data: { snapshots: [{ id: "repo-1", name: "Repo 1" }] } });
      }
      if (url === "/api/repository/repo-1") {
        return jsonResponse({ data: { snapshot: { id: "repo-1", name: "Repo 1" } } });
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const reposCtx = createWrapper();
    const repoList = renderHook(() => useRepositories(), { wrapper: reposCtx.wrapper });
    await waitFor(() => expect(repoList.result.current.isSuccess).toBe(true));
    expect(repoList.result.current.data).toEqual([{ id: "repo-1", name: "Repo 1" }]);

    const repoCtx = createWrapper();
    const repo = renderHook(() => useRepository("repo-1"), { wrapper: repoCtx.wrapper });
    await waitFor(() => expect(repo.result.current.isSuccess).toBe(true));
    expect(repo.result.current.data).toEqual({ id: "repo-1", name: "Repo 1" });

    const disabledCtx = createWrapper();
    renderHook(() => useRepository(""), { wrapper: disabledCtx.wrapper });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/repository",
      expect.objectContaining({ credentials: "include" }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/repository/repo-1",
      expect.objectContaining({ credentials: "include" }),
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uploads a repository with CSRF token and handles upload failures", async () => {
    let uploadAttempt = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = resolveUrl(input);
      if (url.includes("/api/csrf-token")) {
        return jsonResponse({ csrfToken: "repo-csrf-token" });
      }
      if (url === "/api/repository/upload") {
        uploadAttempt += 1;
        if (uploadAttempt === 1) {
          return jsonResponse({ data: { snapshotId: "snap-1" } });
        }
        return jsonResponse({ message: "Upload rejected" }, 400);
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const successCtx = createWrapper();
    const upload = renderHook(() => useUploadRepository(), { wrapper: successCtx.wrapper });
    const uploaded = await upload.result.current.mutateAsync({
      file: new File(["zip-content"], "repo.zip"),
      organizationId: "org-1",
      companyProfileId: "profile-1",
      name: "Repo Upload",
    });

    expect(uploaded).toEqual({ snapshotId: "snap-1" });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/repository/upload",
      expect.objectContaining({
        method: "POST",
        body: expect.any(FormData),
        headers: expect.objectContaining({ "X-CSRF-Token": "repo-csrf-token" }),
      }),
    );

    const failCtx = createWrapper();
    const uploadFailure = renderHook(() => useUploadRepository(), { wrapper: failCtx.wrapper });
    await expect(
      uploadFailure.result.current.mutateAsync({
        file: new File(["bad"], "bad.zip"),
        organizationId: "org-1",
        companyProfileId: "profile-1",
        name: "Bad Upload",
      }),
    ).rejects.toThrow("Upload rejected");
  });

  it("starts analysis and polls analysis status", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = resolveUrl(input);
      if (url.includes("/api/csrf-token")) {
        return jsonResponse({ csrfToken: "analysis-csrf-token" });
      }
      if (url === "/api/repository/snap-1/analyze") {
        return jsonResponse({ data: { runId: "analysis-1" } });
      }
      if (url === "/api/repository/snap-1/analysis") {
        return jsonResponse({
          data: {
            analysisRun: {
              phaseStatus: "running",
              phase: "Gap Identification",
              progress: 42,
              filesAnalyzed: 7,
              findingsGenerated: 3,
              llmCallsMade: 2,
              tokensUsed: 1000,
            },
            snapshot: {
              id: "snap-1",
            },
          },
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const mutationCtx = createWrapper();
    const start = renderHook(() => useStartAnalysis(), { wrapper: mutationCtx.wrapper });
    const payload = await start.result.current.mutateAsync({
      snapshotId: "snap-1",
      frameworks: ["SOC2"],
      depth: "security_relevant",
    });
    expect(payload).toEqual({ runId: "analysis-1" });

    const statusCtx = createWrapper();
    const status = renderHook(() => useAnalysisStatus("snap-1"), { wrapper: statusCtx.wrapper });
    await waitFor(() => expect(status.result.current.isSuccess).toBe(true));
    expect(status.result.current.data?.analysisRun?.phaseStatus).toBe("running");

    const disabledCtx = createWrapper();
    renderHook(() => useAnalysisStatus(""), { wrapper: disabledCtx.wrapper });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/repository/snap-1/analyze",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-CSRF-Token": "analysis-csrf-token" }),
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/repository/snap-1/analysis",
      expect.objectContaining({ credentials: "include" }),
    );
  });

  it("fetches findings/tasks and updates review/task states", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = resolveUrl(input);
      if (url.includes("/api/csrf-token")) {
        return jsonResponse({ csrfToken: "findings-csrf-token" });
      }
      if (url.includes("/api/repository/snap-1/findings?")) {
        return jsonResponse({
          data: {
            findings: [{ id: "finding-1" }],
            total: 1,
            summary: {},
          },
        });
      }
      if (url === "/api/repository/snap-1/tasks") {
        return jsonResponse({ data: { tasks: [{ id: "task-1" }] } });
      }
      if (url === "/api/repository/snap-1/findings/finding-1") {
        return jsonResponse({ data: { finding: { id: "finding-1", status: "pass" } } });
      }
      if (url === "/api/repository/snap-1/tasks/task-1") {
        return jsonResponse({ data: { task: { id: "task-1", status: "completed" } } });
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const findingsCtx = createWrapper();
    const findings = renderHook(
      () =>
        useFindings("snap-1", {
          framework: "SOC2",
          status: "fail",
          page: 1,
          limit: 10,
        }),
      { wrapper: findingsCtx.wrapper },
    );
    await waitFor(() => expect(findings.result.current.isSuccess).toBe(true));
    expect(findings.result.current.data?.total).toBe(1);

    const tasksCtx = createWrapper();
    const tasks = renderHook(() => useTasks("snap-1"), { wrapper: tasksCtx.wrapper });
    await waitFor(() => expect(tasks.result.current.isSuccess).toBe(true));
    expect(tasks.result.current.data).toEqual([{ id: "task-1" }]);

    const reviewCtx = createWrapper();
    const review = renderHook(() => useReviewFinding(), { wrapper: reviewCtx.wrapper });
    const reviewed = await review.result.current.mutateAsync({
      snapshotId: "snap-1",
      findingId: "finding-1",
      status: "pass",
      humanOverride: { note: "confirmed" },
    });
    expect(reviewed).toEqual({ id: "finding-1", status: "pass" });

    const updateCtx = createWrapper();
    const updateTask = renderHook(() => useUpdateTask(), { wrapper: updateCtx.wrapper });
    const updated = await updateTask.result.current.mutateAsync({
      snapshotId: "snap-1",
      taskId: "task-1",
      status: "completed",
    });
    expect(updated).toEqual({ id: "task-1", status: "completed" });

    const calledUrls = fetchMock.mock.calls.map(([input]) => resolveUrl(input as RequestInfo | URL));
    expect(calledUrls.some((url) => url.includes("/api/repository/snap-1/findings?"))).toBe(true);
    expect(calledUrls).toContain("/api/repository/snap-1/tasks");
    expect(calledUrls).toContain("/api/repository/snap-1/findings/finding-1");
    expect(calledUrls).toContain("/api/repository/snap-1/tasks/task-1");
  });

  it("deletes repositories and throws sanitized error on failed responses", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = resolveUrl(input);
      if (url.includes("/api/csrf-token")) {
        return jsonResponse({ csrfToken: "delete-csrf-token" });
      }
      if (url === "/api/repository/snap-1") {
        return jsonResponse({}, 200);
      }
      if (url === "/api/repository/snap-2") {
        return jsonResponse({ error: "Database failure" }, 500);
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const successCtx = createWrapper();
    const removeSuccess = renderHook(() => useDeleteRepository(), { wrapper: successCtx.wrapper });
    await expect(removeSuccess.result.current.mutateAsync("snap-1")).resolves.toBe("snap-1");

    const failureCtx = createWrapper();
    const removeFail = renderHook(() => useDeleteRepository(), { wrapper: failureCtx.wrapper });
    await expect(removeFail.result.current.mutateAsync("snap-2")).rejects.toThrow(
      /internal server error/i,
    );
  });
});
