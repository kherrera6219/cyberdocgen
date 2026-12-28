/**
 * Service Worker Registration and PWA Utilities
 *
 * Handles service worker registration, updates, and PWA features.
 * Dispatches custom DOM events handled by React UI components instead of
 * mutating document.body with raw innerHTML or low-contrast inline banners.
 */

import { logger } from "../utils/logger";

interface ServiceWorkerConfig {
  onUpdate?: (registration: ServiceWorkerRegistration) => void;
  onSuccess?: (registration: ServiceWorkerRegistration) => void;
  onOffline?: () => void;
  onOnline?: () => void;
}

let swRegistration: ServiceWorkerRegistration | null = null;

/**
 * Register service worker with update handling
 */
export function registerServiceWorker(config: ServiceWorkerConfig = {}) {
  if (!("serviceWorker" in navigator)) {
    if (import.meta.env.DEV) {
      logger.debug("[SW] Service workers not supported in this environment");
    }
    return;
  }

  const isDev = import.meta.env.DEV;

  window.addEventListener("load", async () => {
    try {
      const registration = await navigator.serviceWorker.register("/sw.js", {
        scope: "/",
      });

      swRegistration = registration;

      if (isDev) {
        logger.info("[SW] Service worker registered:", registration.scope);
      }

      // Handle updates
      registration.addEventListener("updatefound", () => {
        const newWorker = registration.installing;

        if (!newWorker) return;

        newWorker.addEventListener("statechange", () => {
          if (newWorker.state === "installed" && navigator.serviceWorker.controller) {
            if (isDev) {
              logger.info("[SW] New version available");
            }

            if (config.onUpdate) {
              config.onUpdate(registration);
            } else {
              notifyUpdateAvailable(registration);
            }
          }
        });
      });

      if (config.onSuccess) {
        config.onSuccess(registration);
      }

      // Check for updates every hour
      setInterval(() => {
        void registration.update();
      }, 60 * 60 * 1000);
    } catch (error) {
      logger.error("[SW] Registration failed:", error);
    }
  });

  setupOnlineOfflineDetection(config);
}

/**
 * Unregister service worker
 */
export async function unregisterServiceWorker(): Promise<boolean> {
  if (!("serviceWorker" in navigator)) return false;

  const registration = await navigator.serviceWorker.getRegistration();

  if (registration) {
    return registration.unregister();
  }

  return false;
}

/**
 * Notify React UI via custom event when a new service worker version is available.
 * Avoids raw DOM innerHTML / inline styles that violate strict CSP and accessibility.
 */
function notifyUpdateAvailable(registration: ServiceWorkerRegistration) {
  window.dispatchEvent(
    new CustomEvent("sw:update-available", {
      detail: { registration },
    })
  );
}

/**
 * Tell service worker to skip waiting and activate
 */
export function skipWaiting(registration: ServiceWorkerRegistration) {
  const waiting = registration.waiting;

  if (!waiting) return;

  waiting.postMessage({ type: "SKIP_WAITING" });

  navigator.serviceWorker.addEventListener(
    "controllerchange",
    () => {
      window.location.reload();
    },
    { once: true }
  );
}

/**
 * Setup online/offline detection callbacks.
 * Visual offline status is rendered exclusively by the single accessible React <NetworkBanner />.
 */
function setupOnlineOfflineDetection(config: ServiceWorkerConfig) {
  const updateOnlineStatus = () => {
    if (navigator.onLine) {
      logger.info("[SW] Online");
      if (config.onOnline) config.onOnline();
    } else {
      logger.info("[SW] Offline");
      if (config.onOffline) config.onOffline();
    }
  };

  window.addEventListener("online", updateOnlineStatus);
  window.addEventListener("offline", updateOnlineStatus);

  if (!navigator.onLine && config.onOffline) {
    config.onOffline();
  }
}

/**
 * Get current service worker registration
 */
export function getServiceWorkerRegistration(): ServiceWorkerRegistration | null {
  return swRegistration;
}

/**
 * Check if app is running in standalone mode (installed as PWA)
 */
export function isStandalone(): boolean {
  return (
    window.matchMedia("(display-mode: standalone)").matches ||
    (window.navigator as Navigator & { standalone?: boolean }).standalone === true ||
    document.referrer.includes("android-app://")
  );
}

/**
 * Check if device is iOS
 */
export function isIOS(): boolean {
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent) &&
    !(window as Window & { MSStream?: unknown }).MSStream
  );
}

/**
 * Check if device is Android
 */
export function isAndroid(): boolean {
  return /Android/.test(navigator.userAgent);
}

/**
 * PWA install prompt interface
 */
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let deferredPrompt: BeforeInstallPromptEvent | null = null;

/**
 * Setup PWA install prompt
 */
export function setupInstallPrompt(
  onPromptAvailable?: (event: BeforeInstallPromptEvent) => void
) {
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredPrompt = e as BeforeInstallPromptEvent;

    logger.info("[PWA] Install prompt available");

    if (onPromptAvailable) {
      onPromptAvailable(deferredPrompt);
    }
  });

  window.addEventListener("appinstalled", () => {
    logger.info("[PWA] App installed");
    deferredPrompt = null;
  });
}

/**
 * Show PWA install prompt
 */
export async function showInstallPrompt(): Promise<boolean> {
  if (!deferredPrompt) {
    logger.info("[PWA] Install prompt not available");
    return false;
  }

  try {
    await deferredPrompt.prompt();
    const choiceResult = await deferredPrompt.userChoice;

    logger.info("[PWA] User choice:", choiceResult.outcome);

    deferredPrompt = null;

    return choiceResult.outcome === "accepted";
  } catch (error) {
    logger.error("[PWA] Install prompt error:", error);
    return false;
  }
}

/**
 * Check if install prompt is available
 */
export function isInstallPromptAvailable(): boolean {
  return deferredPrompt !== null;
}
