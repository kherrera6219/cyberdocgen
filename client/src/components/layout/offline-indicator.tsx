import { WifiOff } from "lucide-react";
import { cn } from "@/lib/utils";

interface OfflineIndicatorProps {
  className?: string;
}

export function OfflineIndicator({ className }: OfflineIndicatorProps) {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className={cn(
        "flex items-center gap-2 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-foreground shadow-sm",
        className
      )}
    >
      <WifiOff className="h-4 w-4 text-destructive" aria-hidden="true" />
      <span className="font-medium">You are currently offline.</span>
      <span className="text-muted-foreground">
        Some features may be unavailable until your connection is restored.
      </span>
    </div>
  );
}
