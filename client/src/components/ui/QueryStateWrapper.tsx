import type { ReactNode } from "react";
import { LoadingCard, ErrorCard, EmptyStateCard } from "@/components/ui/loading-error-states";
import { getUserFriendlyErrorMessage } from "@/lib/errorFormatter";

export interface QueryStateWrapperProps {
  isLoading?: boolean;
  isError?: boolean;
  error?: unknown;
  isEmpty?: boolean;
  onRetry?: () => void;
  loadingTitle?: string;
  loadingFallback?: ReactNode;
  errorTitle?: string;
  errorFallback?: ReactNode;
  emptyTitle?: string;
  emptyMessage?: string;
  emptyIcon?: ReactNode;
  emptyAction?: {
    label: string;
    onClick: () => void;
  };
  emptyFallback?: ReactNode;
  className?: string;
  children: ReactNode | (() => ReactNode);
}

/**
 * Reusable accessible wrapper standardizing loading skeletons, retryable error cards,
 * and empty states across TanStack Query data-fetching views.
 */
export function QueryStateWrapper({
  isLoading = false,
  isError = false,
  error,
  isEmpty = false,
  onRetry,
  loadingTitle,
  loadingFallback,
  errorTitle = "Unable to load data",
  errorFallback,
  emptyTitle = "No data available",
  emptyMessage = "There is nothing to display here yet.",
  emptyIcon,
  emptyAction,
  emptyFallback,
  className,
  children,
}: QueryStateWrapperProps) {
  if (isLoading) {
    return (
      <div aria-busy="true" aria-live="polite" className={className}>
        {loadingFallback ?? <LoadingCard title={loadingTitle} />}
      </div>
    );
  }

  if (isError) {
    if (errorFallback) {
      return <>{errorFallback}</>;
    }

    return (
      <ErrorCard
        title={errorTitle}
        message={getUserFriendlyErrorMessage(
          error,
          "We could not load this information. Please try again."
        )}
        onRetry={onRetry}
        className={className}
      />
    );
  }

  if (isEmpty) {
    if (emptyFallback) {
      return <>{emptyFallback}</>;
    }

    return (
      <EmptyStateCard
        title={emptyTitle}
        message={emptyMessage}
        icon={emptyIcon}
        action={emptyAction}
        className={className}
      />
    );
  }

  return <>{typeof children === "function" ? children() : children}</>;
}
