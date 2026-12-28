import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { QueryClient } from "@tanstack/react-query";
import AuditorWorkspace from "../../../client/src/pages/auditor-workspace";
import { createTestQueryClient, renderWithProviders } from "../utils/renderWithProviders";

const toastMock = vi.hoisted(() => vi.fn());
const activeClientRef = vi.hoisted(() => ({ current: null as QueryClient | null }));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

vi.mock("@/lib/queryClient", async () => {
  const actual = await vi.importActual<typeof import("@/lib/queryClient")>("@/lib/queryClient");
  const proxyQueryClient = {
    invalidateQueries: (...args: Parameters<QueryClient["invalidateQueries"]>) =>
      activeClientRef.current?.invalidateQueries(...args),
  };
  return {
    ...actual,
    queryClient: proxyQueryClient,
  };
});

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function resolveUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

const sampleDocument = {
  id: "doc-audit-1",
  title: "Access Control & MFA Standard",
  category: "Policy",
  framework: "SOC2",
  version: 2,
  status: "approved",
  updatedAt: "2026-03-10T14:30:00.000Z",
  approvedBy: "ciso@acme.com",
};

describe("AuditorWorkspace backend Q&A persistence (UX-H6)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.cookie = "csrf-token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
  });

  afterEach(() => {
    activeClientRef.current = null;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("loads, creates, and resolves Q&A comments via /api/auditor/comments without touching localStorage", async () => {
    const user = userEvent.setup();
    const getItemSpy = vi.spyOn(Storage.prototype, "getItem");
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");

    const commentsStore = [
      {
        id: "comment-1",
        organizationId: "org-1",
        documentId: "doc-audit-1",
        authorId: "auditor-1",
        authorName: "External Auditor",
        authorRole: "auditor",
        content: "Please confirm MFA enforcement scope for contractors.",
        status: "open" as "open" | "resolved",
        createdAt: "2026-03-11T09:00:00.000Z",
        updatedAt: "2026-03-11T09:00:00.000Z",
      },
    ];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = resolveUrl(input);
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.includes("/api/csrf-token")) {
        return jsonResponse({ csrfToken: "auditor-csrf-token" });
      }
      if (url.includes("/api/audit-trail")) {
        return jsonResponse({
          success: true,
          data: {
            logs: [
              {
                id: "log-1",
                action: "document_approved",
                entityType: "document",
                entityId: "doc-audit-1",
                userId: "ciso@acme.com",
                timestamp: "2026-03-10T14:30:00.000Z",
                riskLevel: "low",
              },
            ],
            pagination: { page: 1, limit: 50, total: 1, totalPages: 1 },
          },
        });
      }
      if (url.startsWith("/api/auditor/comments?documentId=") && method === "GET") {
        return jsonResponse({ success: true, data: { comments: [...commentsStore] } });
      }
      if (url === "/api/auditor/comments" && method === "POST") {
        const body = JSON.parse(String(init?.body));
        const created = {
          id: `comment-${commentsStore.length + 1}`,
          organizationId: "org-1",
          documentId: body.documentId,
          authorId: "admin-1",
          authorName: "Compliance Admin",
          authorRole: "admin",
          content: body.content,
          status: "open" as const,
          createdAt: "2026-03-11T10:15:00.000Z",
          updatedAt: "2026-03-11T10:15:00.000Z",
        };
        commentsStore.push(created);
        return jsonResponse({ success: true, data: created }, 201);
      }
      if (url === "/api/auditor/comments/comment-1" && method === "PATCH") {
        const body = JSON.parse(String(init?.body));
        commentsStore[0]!.status = body.status;
        return jsonResponse({ success: true, data: commentsStore[0] });
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const queryClient = createTestQueryClient({
      "/api/documents": [sampleDocument],
    });
    activeClientRef.current = queryClient;

    renderWithProviders(<AuditorWorkspace />, { queryClient });

    expect(await screen.findByText("Access Control & MFA Standard")).toBeInTheDocument();

    // Open Q&A drawer for document
    await user.click(screen.getByTestId("button-qa-doc-audit-1"));

    expect(
      await screen.findByText("Please confirm MFA enforcement scope for contractors."),
    ).toBeInTheDocument();

    // Post a new comment via backend API
    const commentInput = screen.getByLabelText(/auditor comment/i);
    await user.type(commentInput, "All contractors require hardware or TOTP MFA.");
    await user.click(screen.getByLabelText(/send comment/i));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/auditor/comments",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({ "X-CSRF-Token": "auditor-csrf-token" }),
          body: JSON.stringify({
            documentId: "doc-audit-1",
            content: "All contractors require hardware or TOTP MFA.",
            status: "open",
          }),
        }),
      );
    });

    expect(
      await screen.findByText("All contractors require hardware or TOTP MFA."),
    ).toBeInTheDocument();

    // Resolve the first comment via PATCH /api/auditor/comments/:id
    const resolveButtons = screen.getAllByRole("button", { name: /^resolve$/i });
    await user.click(resolveButtons[0]!);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/auditor/comments/comment-1",
        expect.objectContaining({
          method: "PATCH",
          headers: expect.objectContaining({ "X-CSRF-Token": "auditor-csrf-token" }),
          body: JSON.stringify({ status: "resolved" }),
        }),
      );
    });

    // Verify localStorage is NEVER used for auditor_qa_comments
    expect(
      getItemSpy.mock.calls.some(([key]) => String(key).includes("auditor_qa_comments")),
    ).toBe(false);
    expect(
      setItemSpy.mock.calls.some(([key]) => String(key).includes("auditor_qa_comments")),
    ).toBe(false);
  });

  it("renders a retryable ErrorCard when /api/auditor/comments fails", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = resolveUrl(input);
      if (url.includes("/api/audit-trail")) {
        return jsonResponse({ logs: [], pagination: { page: 1, limit: 50, total: 0, totalPages: 1 } });
      }
      if (url.startsWith("/api/auditor/comments")) {
        return jsonResponse({ error: "Service unavailable" }, 503);
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const queryClient = createTestQueryClient({
      "/api/documents": [sampleDocument],
    });
    activeClientRef.current = queryClient;

    renderWithProviders(<AuditorWorkspace />, { queryClient });
    await user.click(await screen.findByTestId("button-qa-doc-audit-1"));

    expect(await screen.findByText(/failed to load comments/i)).toBeInTheDocument();
  });
});
