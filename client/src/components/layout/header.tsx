import {
  ChevronDown,
  Moon,
  Sun,
  Settings,
  Menu,
  Bell,
  WifiOff,
  Database,
  ShieldCheck,
  Cloud,
  Server,
  Tag,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { VisuallyHidden } from "@/components/ui/visually-hidden";
import { Badge } from "@/components/ui/badge";
import { useState } from "react";
import { useLocation } from "wouter";
import { useAuth } from "@/hooks/useAuth";
import { useRuntimeConfig } from "@/hooks/useRuntimeConfig";
import { useTheme } from "@/contexts/ThemeContext";
import { apiRequest, clearCsrfTokenCache, queryClient } from "@/lib/queryClient";
import { GlobalSearch } from "@/components/navigation/GlobalSearch";
import MobileSidebar from "./mobile-sidebar";
import NotificationDropdown from "@/components/notifications/NotificationDropdown";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

export default function Header() {
  const { resolvedTheme, setTheme } = useTheme();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [, setLocation] = useLocation();
  const { user } = useAuth();
  const { config, isLocalMode } = useRuntimeConfig();

  const toggleTheme = () => {
    setTheme(resolvedTheme === "light" ? "dark" : "light");
  };

  const getInitials = (email?: string) => {
    return email?.split("@")[0]?.slice(0, 2)?.toUpperCase() || "U";
  };

  const getUserName = (email?: string) => {
    return email?.split("@")[0] || "User";
  };

  const isAirGappedLocal = config.deploymentMode === "local" || config.airGapMode;
  const isEgressGated = config.egressGated || isAirGappedLocal;
  const dbEngineLabel =
    config.databaseEngine === "pglite"
      ? "PGlite WASM"
      : config.databaseEngine === "postgres"
        ? "PostgreSQL"
        : config.databaseEngine;

  const handleSignOut = async () => {
    try {
      await apiRequest("/api/auth/enterprise/logout", { method: "POST" });
    } catch {
      try {
        await apiRequest("/api/logout", { method: "POST" });
      } catch {
        try {
          await apiRequest("/api/auth/temp-logout", { method: "POST" });
        } catch {
          // Proceed to client state cleanup & fallback redirect if OIDC
        }
      }
    } finally {
      clearCsrfTokenCache();
      queryClient.clear();
      if (config.auth.provider === "replit" || config.auth.provider === "oidc") {
        window.location.href = "/api/logout";
      } else {
        setLocation("/");
      }
    }
  };

  return (
    <header className="bg-white dark:bg-gray-900 border-b border-gray-200 dark:border-gray-700 fixed top-0 left-0 right-0 z-40 backdrop-blur-md bg-opacity-95 dark:bg-opacity-95 [-webkit-app-region:drag]">
      <div className="flex items-center justify-between px-3 sm:px-4 lg:px-6 py-3 sm:py-4 max-w-full">
        {/* Mobile Menu Button & Logo */}
        <div className="flex items-center space-x-2 sm:space-x-4">
          <Sheet open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
            <SheetTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="lg:hidden p-2 text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200 [-webkit-app-region:no-drag]"
                aria-label={mobileMenuOpen ? "Close navigation menu" : "Open navigation menu"}
              >
                <Menu className="h-5 w-5" aria-hidden="true" />
              </Button>
            </SheetTrigger>
            <SheetContent side="left" className="w-80 p-0">
              <VisuallyHidden>
                <SheetHeader>
                  <SheetTitle>Navigation Menu</SheetTitle>
                  <SheetDescription>Main navigation menu for CyberDocGen application</SheetDescription>
                </SheetHeader>
              </VisuallyHidden>
              <MobileSidebar onClose={() => setMobileMenuOpen(false)} />
            </SheetContent>
          </Sheet>

          {/* Logo (uses <span> instead of <h1> to avoid duplicate h1 landmarks across pages) */}
          <div className="flex items-center space-x-2 sm:space-x-3">
            <div className="w-8 h-8 sm:w-10 sm:h-10 bg-primary rounded-lg flex items-center justify-center">
              <svg
                className="w-4 h-4 sm:w-6 sm:h-6 text-white"
                fill="currentColor"
                viewBox="0 0 20 20"
                aria-hidden="true"
              >
                <path
                  fillRule="evenodd"
                  d="M9.38 2.21a.75.75 0 01.24 0l7 2.5a.75.75 0 01.5.7v11.84a.75.75 0 01-.5.7l-7 2.5a.75.75 0 01-.48 0l-7-2.5a.75.75 0 01-.5-.7V5.41a.75.75 0 01.5-.7l7-2.5zM10 3.73L4.25 5.75v8.5L10 16.27l5.75-2.02v-8.5L10 3.73z"
                  clipRule="evenodd"
                />
              </svg>
            </div>
            <span className="text-lg sm:text-xl font-bold text-gray-900 dark:text-white">
              CyberDocGen
            </span>
          </div>
        </div>

        {/* Search Bar - Hidden on small screens */}
        <div className="hidden sm:flex flex-1 max-w-md mx-4 [-webkit-app-region:no-drag]">
          <GlobalSearch />
        </div>

        {/* Right Side Actions */}
        <div className="flex items-center space-x-1 sm:space-x-2 lg:space-x-4 [-webkit-app-region:no-drag]">
          {/* Theme Toggle */}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                onClick={toggleTheme}
                className="p-2 text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200"
                aria-label={
                  resolvedTheme === "light" ? "Switch to dark theme" : "Switch to light theme"
                }
              >
                {resolvedTheme === "light" ? (
                  <Moon className="h-4 w-4 sm:h-5 sm:w-5" aria-hidden="true" />
                ) : (
                  <Sun className="h-4 w-4 sm:h-5 sm:w-5" aria-hidden="true" />
                )}
              </Button>
            </TooltipTrigger>
            <TooltipContent>
              <p className="text-xs">Toggle Color Theme</p>
            </TooltipContent>
          </Tooltip>

          {/* Notifications - Hidden on mobile */}
          <div className="hidden sm:block">
            <NotificationDropdown />
          </div>

          {/* Live Runtime Deployment Status Dropdown (gated strictly on /api/config) */}
          <DropdownMenu>
            <Tooltip>
              <TooltipTrigger asChild>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    data-testid="button-runtime-status"
                    className={
                      isAirGappedLocal
                        ? "hidden lg:flex items-center space-x-2 border-emerald-500/20 bg-emerald-500/5 hover:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 h-9 px-3 rounded-full transition-all duration-300 shadow-sm"
                        : "hidden lg:flex items-center space-x-2 border-blue-500/20 bg-blue-500/5 hover:bg-blue-500/10 text-blue-700 dark:text-blue-400 h-9 px-3 rounded-full transition-all duration-300 shadow-sm"
                    }
                  >
                    {isAirGappedLocal ? (
                      <>
                        <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                        <span className="text-xs font-semibold tracking-wide">
                          Off-Grid Secure
                        </span>
                      </>
                    ) : (
                      <>
                        <Cloud className="h-3.5 w-3.5" aria-hidden="true" />
                        <span className="text-xs font-semibold tracking-wide">
                          Cloud Mode
                        </span>
                      </>
                    )}
                  </Button>
                </DropdownMenuTrigger>
              </TooltipTrigger>
              <TooltipContent className="max-w-[280px]">
                <p className="text-[11px] leading-relaxed">
                  {isAirGappedLocal
                    ? "Local Air-Gap Mode: Data is stored locally using PGlite with gated network egress."
                    : "Cloud Mode: Connected to enterprise cloud infrastructure and managed PostgreSQL storage."}
                </p>
              </TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end" className="w-80 p-4 space-y-3 font-sans">
              <div className="flex items-center space-x-2 pb-2 border-b border-muted-foreground/10">
                {isAirGappedLocal ? (
                  <ShieldCheck className="w-5 h-5 text-emerald-500" aria-hidden="true" />
                ) : (
                  <Cloud className="w-5 h-5 text-blue-500" aria-hidden="true" />
                )}
                <div>
                  <h4 className="text-sm font-bold text-foreground">
                    {isAirGappedLocal ? "Zero Egress Air-Gap" : "Enterprise Cloud Mode"}
                  </h4>
                  <p className="text-[10px] text-muted-foreground">
                    {isAirGappedLocal
                      ? "Local Desktop Deployment"
                      : "Multi-Tenant Cloud Deployment"}
                  </p>
                </div>
              </div>

              <div className="space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <div className="flex items-center space-x-2 text-muted-foreground">
                    <Database className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Database Engine</span>
                  </div>
                  <span className="font-semibold text-foreground font-mono">
                    {dbEngineLabel}
                  </span>
                </div>

                <div className="flex items-center justify-between">
                  <div className="flex items-center space-x-2 text-muted-foreground">
                    <Server className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Environment</span>
                  </div>
                  <span className="font-semibold text-foreground font-mono capitalize">
                    {config.environment}
                  </span>
                </div>

                <div className="flex items-center justify-between">
                  <div className="flex items-center space-x-2 text-muted-foreground">
                    <WifiOff className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Network Egress</span>
                  </div>
                  <Badge
                    variant="outline"
                    className={
                      isEgressGated
                        ? "border-emerald-500/20 bg-emerald-500/5 text-emerald-600 dark:text-emerald-400 text-[10px] font-bold py-0.5"
                        : "border-blue-500/20 bg-blue-500/5 text-blue-600 dark:text-blue-400 text-[10px] font-bold py-0.5"
                    }
                  >
                    {isEgressGated ? "Gated" : "Managed Cloud"}
                  </Badge>
                </div>

                <div className="flex items-center justify-between">
                  <div className="flex items-center space-x-2 text-muted-foreground">
                    <Tag className="w-3.5 h-3.5" aria-hidden="true" />
                    <span>Version</span>
                  </div>
                  <span className="font-semibold text-foreground font-mono">
                    v{config.appVersion}
                  </span>
                </div>
              </div>
            </DropdownMenuContent>
          </DropdownMenu>

          {/* User Menu */}
          <DropdownMenu>
            <Tooltip>
              <TooltipTrigger asChild>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    className="h-auto flex items-center space-x-1 sm:space-x-3 hover:bg-gray-50 dark:hover:bg-gray-800 px-2 sm:px-3 py-2 rounded-lg transition-colors"
                    aria-label="Open user menu"
                    data-testid="button-user-menu"
                  >
                    <div className="w-6 h-6 sm:w-8 sm:h-8 bg-primary rounded-full flex items-center justify-center">
                      <span className="text-white text-xs sm:text-sm font-medium">
                        {getInitials(user?.email)}
                      </span>
                    </div>
                    <span className="hidden sm:block text-sm font-medium text-gray-700 dark:text-gray-200 max-w-24 lg:max-w-none truncate">
                      {getUserName(user?.email)}
                    </span>
                    <ChevronDown
                      className="hidden sm:block h-4 w-4 text-gray-400"
                      aria-hidden="true"
                    />
                  </Button>
                </DropdownMenuTrigger>
              </TooltipTrigger>
              <TooltipContent>
                <p className="text-xs">User Account Menu</p>
              </TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end" className="w-48 sm:w-56">
              <DropdownMenuItem
                className="sm:hidden"
                onClick={() => setLocation("/audit-trail")}
              >
                <Bell className="mr-2 h-4 w-4" aria-hidden="true" />
                Notifications
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => setLocation("/user-profile")}
                data-testid="menu-settings"
              >
                <Settings className="mr-2 h-4 w-4" aria-hidden="true" />
                Settings
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={() => {
                  void handleSignOut();
                }}
                data-testid="menu-sign-out"
              >
                Sign Out
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </header>
  );
}
