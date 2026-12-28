import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Header from "../../../client/src/components/layout/header";
import { renderWithProviders } from "../utils/renderWithProviders";

const setThemeMock = vi.hoisted(() => vi.fn());
const setLocationMock = vi.hoisted(() => vi.fn());

vi.mock("wouter", () => ({
  useLocation: () => ["/", setLocationMock],
  Link: ({ href, children, ...props }: any) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock("@/hooks/useAuth", () => ({
  useAuth: () => ({
    user: { id: "user-1", email: "ciso@acme.com" },
    isAuthenticated: true,
    isLoading: false,
  }),
}));

vi.mock("@/contexts/ThemeContext", () => ({
  useTheme: () => ({
    theme: "light",
    resolvedTheme: "light",
    setTheme: setThemeMock,
  }),
}));

vi.mock("@/components/navigation/GlobalSearch", () => ({
  GlobalSearch: () => <div data-testid="global-search-stub" />,
}));

vi.mock("@/components/notifications/NotificationDropdown", () => ({
  default: () => <div data-testid="notification-dropdown-stub" />,
}));

vi.mock("../../../client/src/components/layout/mobile-sidebar", () => ({
  default: () => <div data-testid="mobile-sidebar-stub" />,
}));

// Bypass module-level singleton cache in runtimeConfig.ts so each test observes its own /api/config response.
vi.mock("@/lib/runtimeConfig", async () => {
  const actual = await vi.importActual<typeof import("@/lib/runtimeConfig")>("@/lib/runtimeConfig");
  return {
    ...actual,
    fetchRuntimeConfig: async () => {
      const res = await fetch(actual.resolveApiUrl("/api/config"), { credentials: "include" });
      if (!res.ok) return actual.normalizeRuntimeConfig();
      const payload = await res.json();
      return actual.normalizeRuntimeConfig(payload);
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

describe("Header runtime deployment status (UX-H7 & UX-H4)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("displays Cloud Mode (never Off-Grid Secure or 24.8 MB) when /api/config reports deploymentMode: 'cloud'", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (resolveUrl(input).includes("/api/config")) {
        return jsonResponse({
          deploymentMode: "cloud",
          isProduction: true,
          airGapMode: false,
          egressGated: false,
          databaseEngine: "postgres",
          environment: "production",
          appVersion: "2.4.0",
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const { container } = renderWithProviders(<Header />);

    const statusButton = await screen.findByTestId("button-runtime-status");
    expect(statusButton).toHaveTextContent("Cloud Mode");
    expect(screen.queryByText(/off-grid secure/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/24\.8 MB/i)).not.toBeInTheDocument();

    // Navbar brand must NOT render an <h1> (prevents duplicate <h1> landmarks across pages)
    expect(container.querySelectorAll("h1")).toHaveLength(0);

    await user.click(statusButton);

    expect(await screen.findByText("Enterprise Cloud Mode")).toBeInTheDocument();
    expect(screen.getByText("PostgreSQL")).toBeInTheDocument();
    expect(screen.getByText("Managed Cloud")).toBeInTheDocument();
    expect(screen.queryByText(/zero egress air-gap/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/24\.8 MB/i)).not.toBeInTheDocument();
  });

  it("displays Off-Grid Secure with live local metadata (and no fake 24.8 MB) when /api/config reports local air-gap mode", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (resolveUrl(input).includes("/api/config")) {
        return jsonResponse({
          deploymentMode: "local",
          isProduction: false,
          airGapMode: true,
          egressGated: true,
          databaseEngine: "pglite",
          environment: "local",
          appVersion: "2.4.0",
        });
      }
      return jsonResponse({});
    });
    vi.stubGlobal("fetch", fetchMock);

    renderWithProviders(<Header />);

    const statusButton = await screen.findByTestId("button-runtime-status");
    expect(await screen.findByText("Off-Grid Secure")).toBeInTheDocument();
    expect(statusButton).toHaveTextContent("Off-Grid Secure");

    await user.click(statusButton);

    expect(await screen.findByText("Zero Egress Air-Gap")).toBeInTheDocument();
    expect(screen.getByText("PGlite WASM")).toBeInTheDocument();
    expect(screen.getByText("Gated")).toBeInTheDocument();
    expect(screen.queryByText(/24\.8 MB/i)).not.toBeInTheDocument();
  });
});
