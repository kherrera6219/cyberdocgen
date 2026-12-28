import { Component, ErrorInfo, ReactNode, ComponentType } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { AlertTriangle, RefreshCw } from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { captureException } from "@/lib/sentry";

interface Props {
  children: ReactNode;
  fallback?: ReactNode;
  onError?: (error: Error, errorInfo: ErrorInfo) => void;
  onRetry?: () => void;
  /** Optional trigger value (e.g., current route location) that auto-resets the boundary when changed. */
  resetTrigger?: string | number;
}

interface State {
  hasError: boolean;
  error?: Error;
  errorId: string;
  resetKey: number;
}

export class ErrorBoundary extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = {
      hasError: false,
      errorId: "",
      resetKey: 0,
    };
  }

  static getDerivedStateFromError(
    error: Error
  ): Pick<State, "hasError" | "error" | "errorId"> {
    return {
      hasError: true,
      error,
      errorId: `error_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
    };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    const isProd = import.meta.env.PROD;

    console.error("ErrorBoundary caught an error:", error, errorInfo);

    // Report to Sentry with component stack and error ID
    captureException(error, {
      componentStack: errorInfo.componentStack,
      errorId: this.state.errorId,
    });

    this.props.onError?.(error, errorInfo);

    if (isProd) {
      void this.logErrorToService(error, errorInfo);
    }
  }

  componentDidUpdate(prevProps: Props): void {
    // Auto-reset error boundary when navigation or resetTrigger changes
    if (
      this.state.hasError &&
      this.props.resetTrigger !== undefined &&
      prevProps.resetTrigger !== this.props.resetTrigger
    ) {
      this.setState((prevState) => ({
        hasError: false,
        error: undefined,
        errorId: "",
        resetKey: prevState.resetKey + 1,
      }));
    }
  }

  private async logErrorToService(error: Error, errorInfo: ErrorInfo): Promise<void> {
    const errorReport = {
      message: error.message,
      stack: error.stack,
      componentStack: errorInfo.componentStack,
      errorId: this.state.errorId,
      timestamp: new Date().toISOString(),
      userAgent: navigator.userAgent,
      url: window.location.href,
    };

    try {
      await apiRequest("/api/client-errors", {
        method: "POST",
        body: errorReport,
      });
    } catch (reportError) {
      console.error("Failed to report client error:", reportError);
    }
  }

  private handleRetry = (): void => {
    queryClient.resetQueries();

    // Incrementing resetKey immediately unmounts and freshly remounts children
    this.setState((prevState) => ({
      hasError: false,
      error: undefined,
      errorId: "",
      resetKey: prevState.resetKey + 1,
    }));
    this.props.onRetry?.();
  };

  private handleReload = (): void => {
    window.location.reload();
  };

  render(): ReactNode {
    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback;
      }

      return (
        <div
          className="min-h-[400px] flex items-center justify-center p-4"
          role="alert"
          aria-live="assertive"
          data-testid="error-boundary-container"
        >
          <Card className="max-w-md w-full">
            <CardHeader className="text-center">
              <div className="mx-auto mb-4 w-12 h-12 rounded-full bg-destructive/10 flex items-center justify-center">
                <AlertTriangle className="w-6 h-6 text-destructive" aria-hidden="true" />
              </div>
              <CardTitle>Something went wrong</CardTitle>
              <CardDescription>
                An unexpected error occurred. Please try again or reload the page.
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {!import.meta.env.PROD && this.state.error && (
                <div className="p-3 bg-muted rounded-md">
                  <p
                    className="text-sm font-mono text-destructive"
                    data-testid="text-error-message"
                  >
                    {this.state.error.message}
                  </p>
                </div>
              )}
              <div className="flex gap-2">
                <Button
                  onClick={this.handleRetry}
                  variant="outline"
                  className="flex-1 hover:bg-primary/10 transition-colors"
                  data-testid="button-error-retry"
                >
                  <RefreshCw className="w-4 h-4 mr-2" aria-hidden="true" />
                  Try Again
                </Button>
                <Button
                  onClick={this.handleReload}
                  variant="default"
                  className="flex-1 bg-gradient-to-r from-primary to-primary/80 hover:from-primary/90 hover:to-primary/70 transition-all"
                  data-testid="button-error-reload"
                >
                  Reload Page
                </Button>
              </div>
              {this.state.errorId && (
                <p
                  className="text-xs text-muted-foreground text-center"
                  data-testid="text-error-id"
                >
                  Error ID: {this.state.errorId}
                </p>
              )}
            </CardContent>
          </Card>
        </div>
      );
    }

    return <div key={this.state.resetKey}>{this.props.children}</div>;
  }
}

// Higher-order component for easier usage
export function withErrorBoundary<P extends object>(
  WrappedComponent: ComponentType<P>,
  fallback?: ReactNode
): ComponentType<P> {
  return function ErrorBoundaryWrapper(props: P) {
    return (
      <ErrorBoundary fallback={fallback}>
        <WrappedComponent {...props} />
      </ErrorBoundary>
    );
  };
}
