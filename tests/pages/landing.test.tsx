import { render, screen } from "@testing-library/react";
import { describe, it, expect, vi } from "vitest";
import { Landing } from "../../client/src/pages/landing";

// Mock Link and useLocation from wouter
vi.mock("wouter", () => ({
  Link: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
  useLocation: vi.fn(),
  useRoute: vi.fn(),
}));

// Mock PublicHeader and PublicFooter to isolate Landing content
vi.mock("../../client/src/components/layout/PublicHeader", () => ({
  PublicHeader: () => <div data-testid="public-header">Header</div>,
  PublicFooter: () => <footer data-testid="public-footer">Footer</footer>,
}));

// Mock TemporaryLoginDialog to isolate trigger logic
vi.mock("../../client/src/components/TemporaryLoginDialog", () => ({
  TemporaryLoginDialog: ({ trigger }: { trigger: React.ReactNode }) => (
    <div data-testid="login-dialog-trigger">{trigger}</div>
  ),
}));

describe("Landing Page", () => {
  it("renders hero section correctly", () => {
    render(<Landing />);
    const heroHeading = screen.getByRole("heading", { level: 1 });
    expect(heroHeading).toHaveTextContent(/Compliance Documentation/i);
    expect(heroHeading).toHaveTextContent(/Powered by AI/i);
    expect(screen.getByText(/Generate audit-ready documentation/i)).toBeInTheDocument();
  });

  it("renders AI models section", () => {
    render(<Landing />);
    expect(screen.getByText(/Powered by Leading AI Models/i)).toBeTruthy();
    expect(screen.getByText("GPT-5.4")).toBeTruthy();
    expect(screen.getByText("Claude Sonnet 4.6")).toBeTruthy();
    expect(screen.getByText("Gemini 3.1 Pro Preview")).toBeTruthy();
  });

  it("renders features grid", () => {
    render(<Landing />);
    expect(screen.getByText("Multi-Framework Support")).toBeTruthy();
    expect(screen.getByText("AI Document Generation")).toBeTruthy();
    expect(screen.getByText("Gap Analysis")).toBeTruthy();
  });

  it("renders frameworks section", () => {
    render(<Landing />);
    expect(screen.getByText("ISO 27001")).toBeTruthy();
    expect(screen.getByText("SOC 2 Type II")).toBeTruthy();
    expect(screen.getByText("FedRAMP")).toBeTruthy();
  });

  it("renders login buttons and public footer", () => {
    render(<Landing />);
    const loginButtons = screen
      .getAllByTestId("button-get-started")
      .concat(screen.getAllByTestId("button-start-free-trial"));
    expect(loginButtons.length).toBeGreaterThan(0);
    expect(screen.getByTestId("public-footer")).toBeInTheDocument();
  });

  it("renders theme-aware layout and features navigation link", () => {
    const { container } = render(<Landing />);
    expect(container.firstElementChild?.className).toContain("dark:from-gray-900");
    expect(screen.getByRole("link", { name: /see how it works/i })).toHaveAttribute(
      "href",
      "/features",
    );
  });
});
