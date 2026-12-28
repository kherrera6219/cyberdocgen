import { afterAll, afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { useEffect } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ErrorBoundary } from "../../client/src/components/ErrorBoundary";

const captureExceptionMock = vi.hoisted(() => vi.fn());
const resetQueriesMock = vi.hoisted(() => vi.fn());
const apiRequestMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock("@/lib/queryClient", () => ({
  apiRequest: (...args: unknown[]) => apiRequestMock(...args),
  queryClient: { resetQueries: (...args: unknown[]) => resetQueriesMock(...args) },
}));

vi.mock("@/lib/sentry", () => ({
  captureException: (...args: unknown[]) => captureExceptionMock(...args),
}));

// Component that throws an error for testing
const ThrowError = ({ shouldThrow }: { shouldThrow: boolean }) => {
  if (shouldThrow) {
    throw new Error("Test error");
  }
  return <div>No error</div>;
};

const suppressExpectedRenderError = (event: ErrorEvent) => {
  if (event.error instanceof Error && event.error.message === "Test error") {
    event.preventDefault();
  }
};

describe("ErrorBoundary", () => {
  const originalConsoleError = console.error;

  beforeEach(() => {
    vi.clearAllMocks();
    console.error = vi.fn();
    window.addEventListener("error", suppressExpectedRenderError);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    window.removeEventListener("error", suppressExpectedRenderError);
  });

  afterAll(() => {
    console.error = originalConsoleError;
  });

  it("should render children when there is no error", () => {
    render(
      <ErrorBoundary>
        <ThrowError shouldThrow={false} />
      </ErrorBoundary>
    );

    expect(screen.getByText("No error")).toBeInTheDocument();
  });

  it("should render error UI with alert semantics and report to Sentry when there is an error", () => {
    render(
      <ErrorBoundary>
        <ThrowError shouldThrow={true} />
      </ErrorBoundary>
    );

    const container = screen.getByTestId("error-boundary-container");
    expect(container).toHaveAttribute("role", "alert");
    expect(container).toHaveAttribute("aria-live", "assertive");
    expect(screen.getByText("Something went wrong")).toBeInTheDocument();
    expect(
      screen.getByText("An unexpected error occurred. Please try again or reload the page.")
    ).toBeInTheDocument();

    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Test error" }),
      expect.objectContaining({
        componentStack: expect.any(String),
        errorId: expect.stringMatching(/^error_/),
      })
    );
  });

  it("should display error message in development mode", () => {
    render(
      <ErrorBoundary>
        <ThrowError shouldThrow={true} />
      </ErrorBoundary>
    );

    expect(screen.getByTestId("text-error-message")).toHaveTextContent("Test error");
  });

  it("should hide error message and report client error in production mode", () => {
    const originalProd = import.meta.env.PROD;
    (import.meta.env as Record<string, unknown>).PROD = true;

    try {
      render(
        <ErrorBoundary>
          <ThrowError shouldThrow={true} />
        </ErrorBoundary>
      );

      expect(screen.queryByTestId("text-error-message")).not.toBeInTheDocument();
      expect(screen.queryByText("Test error")).not.toBeInTheDocument();
      expect(apiRequestMock).toHaveBeenCalledWith(
        "/api/client-errors",
        expect.objectContaining({
          method: "POST",
          body: expect.objectContaining({ message: "Test error" }),
        })
      );
    } finally {
      (import.meta.env as Record<string, unknown>).PROD = originalProd;
    }
  });

  it("should call onError callback when error occurs", () => {
    const onErrorSpy = vi.fn();

    render(
      <ErrorBoundary onError={onErrorSpy}>
        <ThrowError shouldThrow={true} />
      </ErrorBoundary>
    );

    expect(onErrorSpy).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        componentStack: expect.any(String),
      })
    );
  });

  it("should render custom fallback when provided", () => {
    const customFallback = <div>Custom error message</div>;

    render(
      <ErrorBoundary fallback={customFallback}>
        <ThrowError shouldThrow={true} />
      </ErrorBoundary>
    );

    expect(screen.getByText("Custom error message")).toBeInTheDocument();
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument();
  });

  it("should genuinely remount children without rendering a blank screen when Try Again is clicked (UX-C2)", async () => {
    const user = userEvent.setup();
    const onRetrySpy = vi.fn();
    let shouldFail = true;
    let mountCount = 0;

    function RecoverableChild() {
      useEffect(() => {
        mountCount += 1;
      }, []);

      if (shouldFail) {
        throw new Error("Test error");
      }
      return <div data-testid="recovered-child">Recovered content</div>;
    }

    const { container } = render(
      <ErrorBoundary onRetry={onRetrySpy}>
        <RecoverableChild />
      </ErrorBoundary>
    );

    expect(screen.getByText("Something went wrong")).toBeInTheDocument();
    expect(mountCount).toBe(0);

    // Fix the underlying failure condition WITHOUT triggering any parent rerender
    shouldFail = false;

    await user.click(screen.getByTestId("button-error-retry"));

    // Must immediately remount children (never returning a blank null screen)
    expect(container.innerHTML).not.toBe("");
    expect(screen.getByTestId("recovered-child")).toHaveTextContent("Recovered content");
    expect(screen.queryByText("Something went wrong")).not.toBeInTheDocument();
    expect(mountCount).toBe(1);
    expect(resetQueriesMock).toHaveBeenCalledTimes(1);
    expect(onRetrySpy).toHaveBeenCalledTimes(1);
  });

  it("should auto-reset error boundary when resetTrigger changes", () => {
    let shouldFail = true;

    function RouteChild() {
      if (shouldFail) {
        throw new Error("Test error");
      }
      return <div>New route content</div>;
    }

    const { rerender } = render(
      <ErrorBoundary resetTrigger="/broken">
        <RouteChild />
      </ErrorBoundary>
    );

    expect(screen.getByText("Something went wrong")).toBeInTheDocument();

    shouldFail = false;
    rerender(
      <ErrorBoundary resetTrigger="/healthy">
        <RouteChild />
      </ErrorBoundary>
    );

    expect(screen.getByText("New route content")).toBeInTheDocument();
  });

  it("should display error ID", () => {
    render(
      <ErrorBoundary>
        <ThrowError shouldThrow={true} />
      </ErrorBoundary>
    );

    expect(screen.getByTestId("text-error-id")).toHaveTextContent(/Error ID:/);
  });

  it("should have Reload Page button", () => {
    render(
      <ErrorBoundary>
        <ThrowError shouldThrow={true} />
      </ErrorBoundary>
    );

    expect(screen.getByTestId("button-error-reload")).toHaveTextContent("Reload Page");
  });
});
