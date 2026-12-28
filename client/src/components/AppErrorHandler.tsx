import { useEffect, useRef } from "react";
import { toast } from "@/hooks/use-toast";
import { ToastAction } from "@/components/ui/toast";
import { apiRequest } from "@/lib/queryClient";
import { getUserFriendlyErrorMessage } from "@/lib/errorFormatter";
import { captureException } from "@/lib/sentry";
import { skipWaiting } from "@/lib/serviceWorker";

interface AppErrorEventDetail {
  title?: string;
  message?: string;
}

interface SwUpdateEventDetail {
  registration: ServiceWorkerRegistration;
}

const ERROR_TOAST_DEDUPE_MS = 5000;

function extractTechnicalDetails(reason: unknown): {
  error: Error;
  message: string;
  stack?: string;
} {
  if (reason instanceof Error) {
    return { error: reason, message: reason.message, stack: reason.stack };
  }

  if (typeof reason === "string") {
    return { error: new Error(reason), message: reason };
  }

  try {
    const serialized = JSON.stringify(reason);
    return {
      error: new Error(serialized || "Unknown client error"),
      message: serialized || "Unknown client error",
    };
  } catch {
    return {
      error: new Error("Unknown client error"),
      message: "Unknown client error",
    };
  }
}

export function AppErrorHandler() {
  const lastToastAtRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    const shouldShowToast = (message: string) => {
      const now = Date.now();
      const lastAt = lastToastAtRef.current.get(message) ?? 0;
      if (now - lastAt < ERROR_TOAST_DEDUPE_MS) {
        return false;
      }
      lastToastAtRef.current.set(message, now);
      return true;
    };

    const reportClientError = async (
      reason: unknown,
      source: "window.error" | "unhandledrejection"
    ) => {
      const details = extractTechnicalDetails(reason);
      captureException(details.error, { source });

      if (!import.meta.env.PROD) {
        return;
      }

      try {
        await apiRequest("/api/client-errors", "POST", {
          message: details.message,
          stack: details.stack,
          timestamp: new Date().toISOString(),
          userAgent: navigator.userAgent,
          url: window.location.href,
        });
      } catch {
        // Intentionally silent: never throw from global error reporting path.
      }
    };

    const onAppError = (event: Event) => {
      const detail = (event as CustomEvent<AppErrorEventDetail>).detail ?? {};
      const message = getUserFriendlyErrorMessage(
        detail.message,
        "An unexpected error occurred. Please try again."
      );
      const title = detail.title ?? "Action Failed";

      if (shouldShowToast(message)) {
        toast({
          title,
          description: message,
          variant: "destructive",
        });
      }
    };

    const onWindowError = (event: ErrorEvent) => {
      const raw = event.error ?? event.message;
      const friendlyMessage = getUserFriendlyErrorMessage(
        raw,
        "An unexpected application error occurred. Please try again."
      );
      if (shouldShowToast(friendlyMessage)) {
        toast({
          title: "Something Went Wrong",
          description: friendlyMessage,
          variant: "destructive",
        });
      }
      void reportClientError(raw, "window.error");
    };

    const onUnhandledRejection = (event: PromiseRejectionEvent) => {
      const friendlyMessage = getUserFriendlyErrorMessage(
        event.reason,
        "An operation could not be completed. Please try again."
      );
      if (shouldShowToast(friendlyMessage)) {
        toast({
          title: "Something Went Wrong",
          description: friendlyMessage,
          variant: "destructive",
        });
      }
      void reportClientError(event.reason, "unhandledrejection");
    };

    const onSwUpdateAvailable = (event: Event) => {
      const detail = (event as CustomEvent<SwUpdateEventDetail>).detail;
      if (!detail?.registration) return;

      toast({
        title: "Update Available",
        description: "A new version of CyberDocGen is ready.",
        action: (
          <ToastAction
            altText="Update to the latest version"
            onClick={() => skipWaiting(detail.registration)}
          >
            Update Now
          </ToastAction>
        ),
      });
    };

    window.addEventListener("app:error", onAppError as EventListener);
    window.addEventListener("error", onWindowError);
    window.addEventListener("unhandledrejection", onUnhandledRejection);
    window.addEventListener(
      "sw:update-available",
      onSwUpdateAvailable as EventListener
    );

    return () => {
      window.removeEventListener("app:error", onAppError as EventListener);
      window.removeEventListener("error", onWindowError);
      window.removeEventListener("unhandledrejection", onUnhandledRejection);
      window.removeEventListener(
        "sw:update-available",
        onSwUpdateAvailable as EventListener
      );
    };
  }, []);

  return null;
}
