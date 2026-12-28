import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { QueryClient } from "@tanstack/react-query";
import ISO27001Framework from "../../../client/src/pages/iso27001-framework";
import SOC2Framework from "../../../client/src/pages/soc2-framework";
import FedRAMPFramework from "../../../client/src/pages/fedramp-framework";
import NISTFramework from "../../../client/src/pages/nist-framework";
import { clearCsrfTokenCache } from "../../../client/src/lib/queryClient";
import {
  createTestQueryClient,
  renderWithProviders,
} from "../utils/renderWithProviders";

const toastMock = vi.hoisted(() => vi.fn());
const activeClientRef = vi.hoisted(() => ({ current: null as QueryClient | null }));

vi.mock("@/components/compliance/FrameworkSpreadsheet", () => ({
  FrameworkSpreadsheet: () => <div data-testid="framework-spreadsheet">FrameworkSpreadsheet</div>,
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

// Route ComplianceFrameworkPage's direct `queryClient` calls into the active test QueryClient
// so DB-persisted optimistic cache updates & rollbacks execute against the rendered QueryClientProvider.
vi.mock("@/lib/queryClient", async () => {
  const actual = await vi.importActual<typeof import("@/lib/queryClient")>("@/lib/queryClient");
  const proxyQueryClient = {
    invalidateQueries: (...args: Parameters<QueryClient["invalidateQueries"]>) =>
      activeClientRef.current?.invalidateQueries(...args),
    cancelQueries: (...args: Parameters<QueryClient["cancelQueries"]>) =>
      activeClientRef.current?.cancelQueries(...args) ?? Promise.resolve(),
    getQueryData: (...args: Parameters<QueryClient["getQueryData"]>) =>
      activeClientRef.current?.getQueryData(...args),
    setQueryData: (...args: Parameters<QueryClient["setQueryData"]>) =>
      activeClientRef.current?.setQueryData(...args),
  };
  return {
    ...actual,
    queryClient: proxyQueryClient,
  };
});

interface EvidenceFile {
  id: string;
  fileName: string;
  fileType: string;
  fileSize: number;
  mimeType: string;
  downloadUrl: string | null;
  createdAt: string;
  metadata: { tags?: string[]; description?: string } | null;
}

function buildEvidence(id: string, controlId?: string): EvidenceFile {
  return {
    id,
    fileName: `${id}.pdf`,
    fileType: "pdf",
    fileSize: 1024,
    mimeType: "application/pdf",
    downloadUrl: "https://example.com/file.pdf",
    createdAt: "2026-01-01T00:00:00.000Z",
    metadata: controlId ? { tags: [`control:${controlId}`] } : { tags: [] },
  };
}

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

function stubFrameworkApi(options: {
  evidence?: Partial<Record<"iso27001" | "soc2" | "fedramp" | "nist", EvidenceFile[]>>;
  failStatusPut?: boolean;
}) {
  const savedStatuses = new Map<string, Array<{
    id: string;
    organizationId: string;
    framework: string;
    controlId: string;
    status: string;
    evidenceStatus: string;
    notes: string | null;
    updatedBy: string | null;
    updatedAt: string;
  }>>();

  const savedMappings: Array<{
    id: string;
    evidenceId: string;
    framework: string;
    controlId: string;
  }> = [];

  for (const [fw, files] of Object.entries(options.evidence ?? {})) {
    for (const file of files ?? []) {
      for (const tag of file.metadata?.tags ?? []) {
        if (tag.startsWith("control:")) {
          savedMappings.push({
            id: `map-${file.id}-${tag.slice(8)}`,
            evidenceId: file.id,
            framework: fw,
            controlId: tag.slice(8),
          });
        }
      }
    }
  }

  const allEvidenceFiles = Object.values(options.evidence ?? {}).flatMap((list) => list ?? []);

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = resolveUrl(input);
    const method = (init?.method ?? "GET").toUpperCase();

    if (url.includes("/api/csrf-token")) {
      return jsonResponse({ csrfToken: "framework-csrf-token" });
    }

    const getStatusesMatch = url.match(/\/api\/frameworks\/(iso27001|soc2|fedramp|nist)\/control-statuses(?:\?.*)?$/);
    if (getStatusesMatch && method === "GET") {
      const fw = getStatusesMatch[1]!;
      return jsonResponse(savedStatuses.get(fw) ?? []);
    }

    if (url.startsWith("/api/evidence/mappings") && method === "GET") {
      const match = url.match(/framework=(iso27001|soc2|fedramp|nist)/);
      const fw = match?.[1];
      const filtered = fw ? savedMappings.filter((m) => m.framework === fw) : savedMappings;
      return jsonResponse(filtered);
    }

    if (url === "/api/evidence/mappings" && method === "POST") {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const record = {
        id: `map-${savedMappings.length + 1}`,
        evidenceId: body.evidenceId,
        framework: body.framework,
        controlId: body.controlId,
      };
      savedMappings.push(record);
      return jsonResponse(record, 201);
    }

    if (url.startsWith("/api/evidence") && method === "GET") {
      const match = url.match(/framework=(iso27001|soc2|fedramp|nist)/);
      const fw = match?.[1] as "iso27001" | "soc2" | "fedramp" | "nist" | undefined;
      const list = fw ? (options.evidence?.[fw] ?? []) : allEvidenceFiles;
      return jsonResponse({ evidence: list, count: list.length });
    }

    const putMatch = url.match(/\/api\/frameworks\/(iso27001|soc2|fedramp|nist)\/control-statuses\/(.+)$/);
    if (putMatch && method === "PUT") {
      if (options.failStatusPut) {
        return jsonResponse({ error: "Save failed" }, 500);
      }
      const fw = putMatch[1]!;
      const controlId = decodeURIComponent(putMatch[2]!);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      const existingList = savedStatuses.get(fw) ?? [];
      const existing = existingList.find((item) => item.controlId === controlId);
      const updatedRecord = {
        id: existing?.id ?? `status-${controlId}`,
        organizationId: "org-1",
        framework: fw,
        controlId,
        status: body.status ?? existing?.status ?? "not_started",
        evidenceStatus: body.evidenceStatus ?? existing?.evidenceStatus ?? "none",
        notes: body.notes ?? existing?.notes ?? null,
        updatedBy: "user-1",
        updatedAt: new Date().toISOString(),
      };
      const nextList = existing
        ? existingList.map((item) => (item.controlId === controlId ? updatedRecord : item))
        : [...existingList, updatedRecord];
      savedStatuses.set(fw, nextList);
      return jsonResponse(updatedRecord);
    }

    return jsonResponse({});
  });

  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, savedStatuses };
}

function createFrameworkQueryClient(
  savedStatuses?: Map<string, unknown[]>,
) {
  const client = createTestQueryClient({
    "/api/company-profiles": [{ id: "profile-1", companyName: "Lucentry" }],
  });

  // Override default queryFn so control-statuses reads live persisted statuses after invalidation
  const defaultQueryFn = client.getDefaultOptions().queries?.queryFn;
  client.setDefaultOptions({
    queries: {
      ...client.getDefaultOptions().queries,
      queryFn: async (context) => {
        const key = context.queryKey.map(String).join("/");
        const statusMatch = key.match(/^\/api\/frameworks\/(iso27001|soc2|fedramp|nist)\/control-statuses$/);
        if (statusMatch) {
          return savedStatuses?.get(statusMatch[1]!) ?? [];
        }
        if (typeof defaultQueryFn === "function") {
          return defaultQueryFn(context);
        }
        return [];
      },
    },
  });

  activeClientRef.current = client;
  return client;
}

async function openAccordion(user: ReturnType<typeof userEvent.setup>, testId: string) {
  const item = await screen.findByTestId(testId);
  await user.click(within(item).getByRole("button"));
}

async function selectOption(
  user: ReturnType<typeof userEvent.setup>,
  testId: string,
  optionName: string,
) {
  await user.click(screen.getByTestId(testId));
  await user.click(await screen.findByRole("option", { name: optionName }));
}

describe("Framework page interactions (unified ComplianceFrameworkPage)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearCsrfTokenCache();
    document.cookie = "csrf-token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
  });

  afterEach(() => {
    activeClientRef.current = null;
    vi.unstubAllGlobals();
  });

  it("updates and links controls on ISO 27001 with DB persistence and CSRF token", async () => {
    const user = userEvent.setup();
    const { fetchMock, savedStatuses } = stubFrameworkApi({
      evidence: {
        iso27001: [buildEvidence("iso-linked", "A.5.1"), buildEvidence("iso-new")],
      },
    });
    const queryClient = createFrameworkQueryClient(savedStatuses);
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    renderWithProviders(<ISO27001Framework />, { queryClient });

    expect(screen.getByTestId("text-page-title")).toHaveTextContent(/iso 27001/i);

    await openAccordion(user, "accordion-domain-A.5");
    await selectOption(user, "select-status-A.5.1", "Implemented");

    await waitFor(() => {
      expect(screen.getByTestId("text-stat-implemented")).toHaveTextContent("1");
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/api/frameworks/iso27001/control-statuses/A.5.1"),
        expect.objectContaining({
          method: "PUT",
          headers: expect.objectContaining({ "X-CSRF-Token": "framework-csrf-token" }),
        }),
      );
    });

    await user.click(screen.getByTestId("button-evidence-A.5.1"));
    expect(await screen.findByText(/Evidence for A\.5\.1/i)).toBeInTheDocument();
    await user.click(await screen.findByTestId("button-link-evidence-iso-new"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/evidence/mappings",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({ "X-CSRF-Token": "framework-csrf-token" }),
        }),
      );
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["/api/evidence/mappings", "iso27001"],
    });
  });

  it("handles SOC 2 optimistic DB-persisted status changes and evidence linking", async () => {
    const user = userEvent.setup();
    const { fetchMock, savedStatuses } = stubFrameworkApi({
      evidence: {
        soc2: [buildEvidence("soc2-linked", "CC1.1"), buildEvidence("soc2-new")],
      },
    });
    const queryClient = createFrameworkQueryClient(savedStatuses);

    renderWithProviders(<SOC2Framework />, { queryClient });

    await openAccordion(user, "accordion-principle-CC");
    await selectOption(user, "select-status-CC1.1", "Implemented");

    await waitFor(() => {
      expect(screen.getByTestId("text-stat-implemented")).toHaveTextContent("1");
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/api/frameworks/soc2/control-statuses/CC1.1"),
        expect.objectContaining({ method: "PUT" }),
      );
    });
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Control Updated" }),
    );

    await user.click(screen.getByTestId("button-evidence-CC1.1"));
    await user.click(await screen.findByTestId("button-link-evidence-soc2-new"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/evidence/mappings",
        expect.objectContaining({ method: "POST" }),
      );
    });
  });

  it("supports FedRAMP filtering, DB-persisted status updates, and evidence actions", async () => {
    const user = userEvent.setup();
    const { fetchMock, savedStatuses } = stubFrameworkApi({
      evidence: {
        fedramp: [buildEvidence("fedramp-linked", "AC-1"), buildEvidence("fedramp-new")],
      },
    });
    const queryClient = createFrameworkQueryClient(savedStatuses);

    renderWithProviders(<FedRAMPFramework />, { queryClient });

    await openAccordion(user, "accordion-family-AC");
    await selectOption(user, "select-status-AC-1", "Implemented");

    await waitFor(() => {
      expect(screen.getByTestId("text-stat-implemented")).toHaveTextContent("1");
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/api/frameworks/fedramp/control-statuses/AC-1"),
        expect.objectContaining({ method: "PUT" }),
      );
    });

    await user.type(screen.getByTestId("input-search-controls"), "non-existent-control-id");
    expect(await screen.findByText(/No Controls Found/i)).toBeInTheDocument();
    await user.click(screen.getByTestId("button-clear-filters"));

    await user.click(screen.getByTestId("button-evidence-AC-1"));
    await user.click(await screen.findByTestId("button-link-evidence-fedramp-new"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/evidence/mappings",
        expect.objectContaining({ method: "POST" }),
      );
    });
  });

  it("updates NIST control & evidence status via DB persistence and links evidence", async () => {
    const user = userEvent.setup();
    const { fetchMock, savedStatuses } = stubFrameworkApi({
      evidence: {
        nist: [buildEvidence("nist-linked", "ID.AM-1"), buildEvidence("nist-new")],
      },
    });
    const queryClient = createFrameworkQueryClient(savedStatuses);

    renderWithProviders(<NISTFramework />, { queryClient });

    await openAccordion(user, "accordion-function-ID");
    await selectOption(user, "select-evidence-ID.AM-1", "Complete");
    await selectOption(user, "select-status-ID.AM-1", "Implemented");

    await waitFor(() => {
      expect(screen.getByTestId("text-stat-implemented")).toHaveTextContent("1");
      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringContaining("/api/frameworks/nist/control-statuses/ID.AM-1"),
        expect.objectContaining({ method: "PUT" }),
      );
    });
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Control Updated" }),
    );

    await user.click(screen.getByTestId("button-evidence-ID.AM-1"));
    await user.click(await screen.findByTestId("button-link-evidence-nist-new"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/evidence/mappings",
        expect.objectContaining({ method: "POST" }),
      );
    });
  });

  it("rolls back optimistic status update and shows destructive toast when save fails", async () => {
    const user = userEvent.setup();
    const { savedStatuses } = stubFrameworkApi({
      evidence: { soc2: [] },
      failStatusPut: true,
    });
    const queryClient = createFrameworkQueryClient(savedStatuses);

    renderWithProviders(<SOC2Framework />, { queryClient });

    await openAccordion(user, "accordion-principle-CC");
    await selectOption(user, "select-status-CC1.1", "Implemented");

    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Failed to save",
          variant: "destructive",
        }),
      );
    });

    expect(screen.getByTestId("text-stat-implemented")).toHaveTextContent("0");
  });
});
