import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import ForgotPassword from "../../../client/src/pages/forgot-password";
import ResetPassword from "../../../client/src/pages/reset-password";
import UserProfile from "../../../client/src/pages/user-profile";
import ExportCenter from "../../../client/src/pages/export-center";
import NotFound from "../../../client/src/pages/not-found";
import { renderWithProviders } from "../utils/renderWithProviders";

const toastMock = vi.hoisted(() => vi.fn());
const apiRequestMock = vi.hoisted(() => vi.fn());
const authState = vi.hoisted(() => ({
  user: null as any,
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => authState,
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({
    toast: toastMock,
  }),
}));

vi.mock("@/contexts/ThemeContext", () => ({
  useTheme: () => ({
    theme: "dark",
    resolvedTheme: "dark",
    setTheme: vi.fn(),
    enterpriseOverride: null,
    setEnterpriseOverride: vi.fn(),
    clearEnterpriseOverride: vi.fn(),
  }),
}));

vi.mock("@/lib/queryClient", async () => {
  const actual = await vi.importActual<typeof import("@/lib/queryClient")>("@/lib/queryClient");
  return {
    ...actual,
    apiRequest: apiRequestMock,
  };
});

describe("Account and auth page coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authState.user = {
      id: "user-1",
      email: "kevin@example.com",
      firstName: "Kevin",
      lastName: "Herrera",
      role: "admin",
      isActive: true,
      createdAt: "2025-01-01T00:00:00.000Z",
      profileImageUrl: null,
    };
  });

  it("renders and updates user profile", async () => {
    apiRequestMock.mockResolvedValue({ success: true });

    const user = userEvent.setup();
    renderWithProviders(<UserProfile />);

    expect(await screen.findByText(/user profile/i)).toBeInTheDocument();
    expect(screen.getAllByText("kevin@example.com").length).toBeGreaterThan(0);

    await user.click(screen.getByRole("button", { name: /^edit$/i }));
    await user.clear(screen.getByLabelText(/first name/i));
    await user.type(screen.getByLabelText(/first name/i), "Kevin Updated");
    await user.clear(screen.getByLabelText(/last name/i));
    await user.type(screen.getByLabelText(/last name/i), "Herrera Updated");
    await user.click(screen.getByRole("button", { name: /save changes/i }));

    expect(apiRequestMock).toHaveBeenCalledWith("PATCH", "/api/profile/me", {
      firstName: "Kevin Updated",
      lastName: "Herrera Updated",
    });
    expect(toastMock).toHaveBeenCalled();
  });

  it("renders forgot-password flow and success step", async () => {
    apiRequestMock.mockResolvedValue({
      resetToken: "reset-token-123",
    });

    const user = userEvent.setup();
    renderWithProviders(<ForgotPassword />);

    await user.type(screen.getByLabelText(/email address/i), "kevin@example.com");
    await user.click(screen.getByRole("button", { name: /send reset link/i }));

    expect(await screen.findByText(/password reset email sent/i)).toBeInTheDocument();
    expect(screen.getByText(/development mode/i)).toBeInTheDocument();
  });

  it("renders reset-password invalid-token and success flows", async () => {
    const user = userEvent.setup();

    window.history.pushState({}, "", "/reset-password");
    const invalidRender = renderWithProviders(<ResetPassword />);
    expect(await screen.findByText(/invalid reset link/i)).toBeInTheDocument();
    invalidRender.unmount();

    apiRequestMock.mockResolvedValue({ success: true });
    window.history.pushState({}, "", "/reset-password?token=token-abc");
    renderWithProviders(<ResetPassword />);

    await user.type(screen.getByLabelText(/^new password$/i), "StrongPass123!");
    await user.type(screen.getByLabelText(/confirm new password/i), "StrongPass123!");
    await user.click(screen.getByRole("button", { name: /^reset password$/i }));

    expect(await screen.findByText(/password updated/i)).toBeInTheDocument();
    expect(apiRequestMock).toHaveBeenCalledWith("/api/auth/enterprise/reset-password", "POST", {
      token: "token-abc",
      newPassword: "StrongPass123!",
    });
  });

  it("renders export center and not-found pages", async () => {
    const user = userEvent.setup();
    apiRequestMock.mockResolvedValueOnce({
      data: [
        {
          id: "doc-1",
          title: "SOC 2 Access Policy",
          framework: "SOC 2",
          content: "# Access Policy\nAll access is least-privilege.",
        },
      ],
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/csrf-token")) {
        return new Response(JSON.stringify({ csrfToken: "test-csrf" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/api/auditor/export")) {
        return new Response("Control,Status\nCC6.1,Approved\n", {
          status: 200,
          headers: {
            "Content-Type": "text/csv",
            "Content-Disposition": 'attachment; filename="audit-export.csv"',
          },
        });
      }
      return new Response("%PDF-1.4\n", {
        status: 200,
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": 'attachment; filename="soc-2-access-policy.pdf"',
        },
      });
    });
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:mock-export-url");
    URL.revokeObjectURL = vi.fn();

    try {
      renderWithProviders(<ExportCenter />);
      expect(screen.getByText(/export center/i)).toBeInTheDocument();
      await waitFor(() => {
        expect(screen.getByTestId("select-export-document")).toBeInTheDocument();
      });

      await user.click(screen.getByTestId("button-export-pdf"));
      await waitFor(() => {
        expect(toastMock).toHaveBeenCalledTimes(1);
      });

      await user.click(screen.getByTestId("button-export-docx"));
      await waitFor(() => {
        expect(toastMock).toHaveBeenCalledTimes(2);
      });

      await user.click(screen.getByTestId("button-export-excel"));
      await waitFor(() => {
        expect(toastMock).toHaveBeenCalledTimes(3);
      });

      expect(screen.getByTestId("button-export-json")).toBeInTheDocument();
      expect(screen.getByTestId("button-export-docx")).toBeInTheDocument();
    } finally {
      fetchSpy.mockRestore();
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    }

    renderWithProviders(<NotFound fullScreen />);
    expect(screen.getByText(/404 page not found/i)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("button-go-home"));
  });
});
