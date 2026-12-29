import { beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  DocumentComments,
  type AuditorComment,
} from "../../../client/src/components/collaboration/DocumentComments";
import { renderWithProviders } from "../utils/renderWithProviders";

const toastMock = vi.hoisted(() => vi.fn());
const apiRequestMock = vi.hoisted(() => vi.fn());

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

vi.mock("@/lib/queryClient", async () => {
  const actual = await vi.importActual<typeof import("@/lib/queryClient")>("@/lib/queryClient");
  return {
    ...actual,
    apiRequest: (...args: unknown[]) => apiRequestMock(...args),
  };
});

const sampleComments: AuditorComment[] = [
  {
    id: "comment-1",
    organizationId: "org-1",
    documentId: "doc-1",
    authorId: "user-1",
    authorName: "Alice Auditor",
    authorRole: "auditor",
    content: "Please clarify the encryption standards for data at rest.",
    status: "open",
    createdAt: new Date(Date.now() - 3600_000).toISOString(),
    updatedAt: new Date(Date.now() - 3600_000).toISOString(),
  },
  {
    id: "comment-2",
    organizationId: "org-1",
    documentId: "doc-1",
    authorId: "user-2",
    authorName: "Bob Compliance",
    authorRole: "compliance",
    content: "Approved. This section meets SOC 2 CC6.1.",
    status: "resolved",
    createdAt: new Date(Date.now() - 1800_000).toISOString(),
    updatedAt: new Date(Date.now() - 1800_000).toISOString(),
  },
];

function getMenuButtons(container: HTMLElement): HTMLButtonElement[] {
  return Array.from(container.querySelectorAll('button[aria-haspopup="menu"]'))
    .filter((button): button is HTMLButtonElement => button instanceof HTMLButtonElement);
}

describe("DocumentComments interactions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    apiRequestMock.mockImplementation(async (arg1: string) => {
      if (arg1 === "GET") {
        return { success: true, data: { comments: sampleComments } };
      }
      return { success: true };
    });
  });

  it("loads comments from /api/auditor/comments and supports add, resolve, and reply actions", async () => {
    const user = userEvent.setup();
    const { container } = renderWithProviders(<DocumentComments documentId="doc-1" />);

    expect(await screen.findByText(/comments & reviews/i)).toBeInTheDocument();
    expect(await screen.findByText(/encryption standards/i)).toBeInTheDocument();
    expect(screen.getByText(/approved\. this section/i)).toBeInTheDocument();
    expect(apiRequestMock).toHaveBeenCalledWith("GET", "/api/auditor/comments?documentId=doc-1");

    await user.click(screen.getByRole("button", { name: /^add comment$/i }));
    await user.selectOptions(screen.getByRole("combobox", { name: /comment status/i }), "info");
    await user.type(
      screen.getByPlaceholderText(/add your comment or feedback/i),
      "Please include a key management section."
    );
    await user.click(screen.getAllByRole("button", { name: /^add comment$/i })[1]);

    await waitFor(() => {
      expect(apiRequestMock).toHaveBeenCalledWith(
        "/api/auditor/comments",
        "POST",
        expect.objectContaining({
          documentId: "doc-1",
          content: "Please include a key management section.",
          status: "info",
        })
      );
    });

    const [firstMenu] = getMenuButtons(container);
    expect(firstMenu).toBeDefined();

    await user.click(firstMenu);
    await user.click(await screen.findByText(/mark resolved/i));

    await waitFor(() => {
      expect(apiRequestMock).toHaveBeenCalledWith(
        "/api/auditor/comments/comment-1",
        "PATCH",
        { status: "resolved" }
      );
    });

    await user.click(firstMenu);
    await user.click(await screen.findByText(/^reply$/i));
    await user.type(screen.getByPlaceholderText(/write a reply/i), "Agree, will update this section.");
    await user.click(screen.getByRole("button", { name: /^reply$/i }));

    await waitFor(() => {
      expect(apiRequestMock).toHaveBeenCalledWith(
        "/api/auditor/comments",
        "POST",
        expect.objectContaining({
          documentId: "doc-1",
          content: "Agree, will update this section.",
          parentCommentId: "comment-1",
          status: "open",
        })
      );
    });

    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Comment Added" })
    );
    expect(toastMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Comment Updated" })
    );
  });

  it("allows reopening a resolved comment via PATCH /api/auditor/comments/:id", async () => {
    const user = userEvent.setup();
    const { container } = renderWithProviders(<DocumentComments documentId="doc-1" />);
    expect(await screen.findByText("Bob Compliance")).toBeInTheDocument();

    const menus = getMenuButtons(container);
    expect(menus.length).toBeGreaterThanOrEqual(2);
    await user.click(menus[1]);
    await user.click(await screen.findByText(/^reopen$/i));

    await waitFor(() => {
      expect(apiRequestMock).toHaveBeenCalledWith(
        "/api/auditor/comments/comment-2",
        "PATCH",
        { status: "open" }
      );
    });
  });

  it("renders empty state when backend returns no comments", async () => {
    apiRequestMock.mockResolvedValueOnce({ success: true, data: { comments: [] } });

    renderWithProviders(
      <DocumentComments documentId="doc-empty" section="Access Control" />
    );

    expect(await screen.findByText(/no comments yet/i)).toBeInTheDocument();
    expect(screen.getByText(/comments for section: access control/i)).toBeInTheDocument();
    expect(screen.queryByText(/encryption standards/i)).not.toBeInTheDocument();
  });
});
