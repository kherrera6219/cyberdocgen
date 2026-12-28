import React, { useState, useEffect } from "react";
import { WifiOff } from "lucide-react";

export const NetworkBanner: React.FC = () => {
  const [isOffline, setIsOffline] = useState(
    typeof navigator !== "undefined" ? !navigator.onLine : false
  );

  useEffect(() => {
    const handleOnline = () => setIsOffline(false);
    const handleOffline = () => setIsOffline(true);

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  if (!isOffline) return null;

  return (
    <div
      className="fixed top-0 left-0 right-0 z-[9999] bg-destructive text-destructive-foreground px-4 py-2 flex items-center justify-center gap-2 animate-in slide-in-from-top duration-300"
      role="status"
      aria-live="polite"
      aria-atomic="true"
      data-testid="network-offline-banner"
    >
      <WifiOff className="w-4 h-4 shrink-0" aria-hidden="true" />
      <span className="text-sm font-medium">
        You are currently offline. Some features may be unavailable until your connection is restored.
      </span>
    </div>
  );
};
