import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import EnterpriseLogin from "../../../client/src/pages/enterprise-login";
import EnterpriseSignup from "../../../client/src/pages/enterprise-signup";
import { renderWithProviders } from "../utils/renderWithProviders";

const toastMock = vi.hoisted(() => vi.fn());
const setLocationMock = vi.hoisted(() => vi.fn());
const refetchQueriesMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock("wouter", () => ({
  useLocation: () => ["/login", setLocationMock],
  Link: ({ href, children, ...props }: any) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({
    user: null,
    isAuthenticated: false,
    isLoading: false,
  }),
}));

vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

vi.mock("@/lib/queryClient", async () => {
  const actual = await vi.importActual<typeof import("@/lib/queryClient")>("@/lib/queryClient");
  return {
    ...actual,
    queryClient: {
      ...actual.queryClient,
      refetchQueries: (...args: unknown[]) => refetchQueriesMock(...args),
    },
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

describe("EnterpriseLogin inline MFA verification (UX-C1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.cookie = "csrf-token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("verifies inline 6-digit TOTP code without redirecting to /mfa-setup and navigates to /dashboard", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = resolveUrl(input);
      if (url.includes("/api/csrf-token")) {
        return jsonResponse({ csrfToken: "login-csrf-token" });
      }
      if (url === "/api/auth/enterprise/login" && init?.method === "POST") {
        return jsonResponse({
          success: true,
          data: {
            requiresMFA: true,
            mfaChallengeToken: "challenge-xyz",
            user: { id: "user-mfa", email: "mfa.user@acme.com" },
          },
        });
      }
      if (url === "/api/auth/enterprise/verify-mfa-login" && init?.method === "POST") {
        return jsonResponse({
          success: true,
          data: { verified: true, method: "totp" },
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<EnterpriseLogin />);

    await user.type(screen.getByLabelText(/email or username/i), "mfa.user@acme.com");
    await user.type(screen.getByLabelText(/^password$/i), "SuperSecure123!");
    await user.click(screen.getByRole("button", { name: /^sign in$/i }));

    expect(await screen.findByText(/two-factor authentication required/i)).toBeInTheDocument();
    expect(screen.getByText(/mfa\.user@acme\.com/i)).toBeInTheDocument();
    // Never redirects to /mfa-setup for login MFA challenge
    expect(setLocationMock).not.toHaveBeenCalledWith("/mfa-setup");

    const codeInput = screen.getByTestId("input-mfa-code");
    await user.type(codeInput, "123456");
    await user.click(screen.getByTestId("button-verify-mfa"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/auth/enterprise/verify-mfa-login",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({ "X-CSRF-Token": "login-csrf-token" }),
          body: JSON.stringify({
            token: "123456",
            challengeToken: "challenge-xyz",
          }),
        }),
      );
      expect(refetchQueriesMock).toHaveBeenCalledWith({ queryKey: ["/api/auth/user"] });
      expect(setLocationMock).toHaveBeenCalledWith("/dashboard");
    });
  });

  it("supports switching to recovery backup-code verification mode", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = resolveUrl(input);
      if (url.includes("/api/csrf-token")) {
        return jsonResponse({ csrfToken: "backup-csrf-token" });
      }
      if (url === "/api/auth/enterprise/login" && init?.method === "POST") {
        return jsonResponse({
          success: true,
          data: {
            requiresMFA: true,
            challengeToken: "backup-challenge",
            user: { id: "user-mfa", email: "mfa.user@acme.com" },
          },
        });
      }
      if (url === "/api/auth/enterprise/verify-mfa-login" && init?.method === "POST") {
        return jsonResponse({
          success: true,
          data: { verified: true, method: "backup_code" },
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<EnterpriseLogin />);

    await user.type(screen.getByLabelText(/email or username/i), "mfa.user@acme.com");
    await user.type(screen.getByLabelText(/^password$/i), "SuperSecure123!");
    await user.click(screen.getByRole("button", { name: /^sign in$/i }));

    expect(await screen.findByTestId("button-toggle-mfa-mode")).toBeInTheDocument();
    await user.click(screen.getByTestId("button-toggle-mfa-mode"));
    expect(screen.getByLabelText(/recovery backup code/i)).toBeInTheDocument();

    await user.type(screen.getByTestId("input-mfa-code"), "ABCD-9876");
    await user.click(screen.getByTestId("button-verify-mfa"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/auth/enterprise/verify-mfa-login",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            backupCode: "ABCD-9876",
            challengeToken: "backup-challenge",
          }),
        }),
      );
      expect(setLocationMock).toHaveBeenCalledWith("/dashboard");
    });
  });

  it("falls back to /api/auth/mfa/verify/totp when enterprise verify endpoint returns 404", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = resolveUrl(input);
      if (url.includes("/api/csrf-token")) {
        return jsonResponse({ csrfToken: "fallback-csrf" });
      }
      if (url === "/api/auth/enterprise/login" && init?.method === "POST") {
        return jsonResponse({ requiresMFA: true, user: { email: "fallback@acme.com" } });
      }
      if (url === "/api/auth/enterprise/verify-mfa-login" && init?.method === "POST") {
        return jsonResponse({ error: "Not found" }, 404);
      }
      if (url === "/api/auth/mfa/verify/totp" && init?.method === "POST") {
        return jsonResponse({ verified: true });
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<EnterpriseLogin />);

    await user.type(screen.getByLabelText(/email or username/i), "fallback@acme.com");
    await user.type(screen.getByLabelText(/^password$/i), "SuperSecure123!");
    await user.click(screen.getByRole("button", { name: /^sign in$/i }));

    await user.type(await screen.findByTestId("input-mfa-code"), "654321");
    await user.click(screen.getByTestId("button-verify-mfa"));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/auth/mfa/verify/totp",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ token: "654321" }),
        }),
      );
      expect(setLocationMock).toHaveBeenCalledWith("/dashboard");
    });
  });

  it("surfaces accessible validation errors with aria-invalid and role=alert on invalid submissions", async () => {
    const user = userEvent.setup();
    renderWithProviders(<EnterpriseLogin />);

    await user.click(screen.getByRole("button", { name: /^sign in$/i }));

    const identifierInput = screen.getByLabelText(/email or username/i);
    const passwordInput = screen.getByLabelText(/^password$/i);

    await waitFor(() => {
      expect(identifierInput).toHaveAttribute("aria-invalid", "true");
      expect(identifierInput).toHaveAttribute("aria-describedby", "identifier-error");
      expect(passwordInput).toHaveAttribute("aria-invalid", "true");
      expect(passwordInput).toHaveAttribute("aria-describedby", "password-error");
    });

    expect(screen.getByText(/email or username is required/i)).toHaveAttribute("role", "alert");
    expect(screen.getByText(/password is required/i)).toHaveAttribute("role", "alert");
  });
});

describe("EnterpriseSignup optional phoneNumber handling (UX-H8)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    document.cookie = "csrf-token=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("submits successfully when optional phoneNumber is left blank", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = resolveUrl(input);
      if (url.includes("/api/csrf-token")) {
        return jsonResponse({ csrfToken: "signup-csrf-token" });
      }
      if (url === "/api/auth/enterprise/signup" && init?.method === "POST") {
        return jsonResponse(
          {
            success: true,
            data: {
              user: { id: "new-user-1", email: "new.admin@acme.com" },
            },
          },
          201,
        );
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<EnterpriseSignup />);

    await user.type(screen.getByLabelText(/first name/i), "Ada");
    await user.type(screen.getByLabelText(/last name/i), "Lovelace");
    await user.type(screen.getByLabelText(/^email$/i), "new.admin@acme.com");
    // Deliberately leave optional Phone Number blank
    await user.type(screen.getByLabelText(/^password$/i), "StrongPass123!");
    await user.type(screen.getByLabelText(/confirm password/i), "StrongPass123!");

    await user.click(screen.getByRole("button", { name: /create enterprise account/i }));

    expect(
      await screen.findByRole("heading", { name: /account created successfully/i }),
    ).toBeInTheDocument();
    expect(screen.getByText(/new\.admin@acme\.com/i)).toBeInTheDocument();

    const signupCall = fetchMock.mock.calls.find(
      ([input, init]) =>
        resolveUrl(input as RequestInfo | URL) === "/api/auth/enterprise/signup" &&
        init?.method === "POST",
    );
    expect(signupCall).toBeDefined();
    const parsedBody = JSON.parse(String(signupCall?.[1]?.body));
    expect(parsedBody).toEqual({
      email: "new.admin@acme.com",
      password: "StrongPass123!",
      firstName: "Ada",
      lastName: "Lovelace",
    });
    expect("phoneNumber" in parsedBody).toBe(false);
  });

  it("still rejects malformed non-empty phoneNumber with accessible alert", async () => {
    const user = userEvent.setup();
    renderWithProviders(<EnterpriseSignup />);

    await user.type(screen.getByLabelText(/first name/i), "Ada");
    await user.type(screen.getByLabelText(/last name/i), "Lovelace");
    await user.type(screen.getByLabelText(/^email$/i), "ada@acme.com");
    await user.type(screen.getByLabelText(/phone number/i), "invalid-phone");
    await user.type(screen.getByLabelText(/^password$/i), "StrongPass123!");
    await user.type(screen.getByLabelText(/confirm password/i), "StrongPass123!");

    await user.click(screen.getByRole("button", { name: /create enterprise account/i }));

    const phoneError = await screen.findByText(/invalid phone number format/i);
    expect(phoneError).toHaveAttribute("role", "alert");
    expect(screen.getByLabelText(/phone number/i)).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText(/phone number/i)).toHaveAttribute(
      "aria-describedby",
      "phoneNumber-error",
    );
  });
});
