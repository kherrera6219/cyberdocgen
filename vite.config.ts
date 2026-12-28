import { defineConfig, type PluginOption } from "vite";
import react from "@vitejs/plugin-react";
import { visualizer } from "rollup-plugin-visualizer";
import path from "path";

const devCspPlugin: PluginOption = {
  name: "dev-csp-hmr-relaxation",
  apply: "serve",
  transformIndexHtml(html) {
    // Allow Vite HMR / React Refresh inline preamble in dev mode only;
    // production builds keep the strict CSP in client/index.html untouched.
    return html.replace(
      "script-src 'self';",
      "script-src 'self' 'unsafe-inline';"
    );
  },
};

const plugins: PluginOption[] = [react(), devCspPlugin];

if (process.env.ANALYZE === "true") {
  plugins.push(
    visualizer({
      filename: path.resolve(import.meta.dirname, "dist/stats.html"),
      gzipSize: true,
      brotliSize: true,
      open: false,
    })
  );
}

const RADIX_OVERLAY_PACKAGES = [
  "@radix-ui/react-dialog",
  "@radix-ui/react-alert-dialog",
  "@radix-ui/react-dropdown-menu",
  "@radix-ui/react-popover",
  "@radix-ui/react-tooltip",
  "@radix-ui/react-hover-card",
  "@radix-ui/react-context-menu",
  "@radix-ui/react-menubar",
  "@radix-ui/react-navigation-menu",
  "@radix-ui/react-toast",
];

function normalizeModuleId(id: string): string {
  return id.replace(/\\/g, "/");
}

function resolveManualChunk(rawId: string): string | undefined {
  const id = normalizeModuleId(rawId);
  if (!id.includes("/node_modules/")) {
    return undefined;
  }

  // React core and router
  if (
    id.includes("/node_modules/react/") ||
    id.includes("/node_modules/react-dom/") ||
    id.includes("/node_modules/scheduler/") ||
    id.includes("/node_modules/wouter/")
  ) {
    return "vendor-react";
  }

  // Data fetching
  if (id.includes("/node_modules/@tanstack/")) {
    return "vendor-query";
  }

  // Monitoring & i18n (split replay from core Sentry SDK to stay under 250 KB)
  if (id.includes("/node_modules/@sentry-internal/replay")) {
    return "vendor-sentry-replay";
  }
  if (
    id.includes("/node_modules/@sentry/") ||
    id.includes("/node_modules/@sentry-internal/")
  ) {
    return "vendor-sentry";
  }
  if (
    id.includes("/node_modules/i18next/") ||
    id.includes("/node_modules/react-i18next/")
  ) {
    return "vendor-i18n";
  }

  // Animations & icons split into separate chunks to stay well under 250 KB
  if (id.includes("/node_modules/framer-motion/")) {
    return "vendor-motion";
  }
  if (id.includes("/node_modules/lucide-react/")) {
    return "vendor-icons";
  }
  if (id.includes("/node_modules/react-icons/")) {
    return "vendor-react-icons";
  }

  // Recharts vs external chart math/animation dependencies (zero circular chunks)
  if (
    id.includes("/node_modules/d3-") ||
    id.includes("/node_modules/victory-vendor/") ||
    id.includes("/node_modules/recharts-scale/") ||
    id.includes("/node_modules/react-smooth/") ||
    id.includes("/node_modules/decimal.js-light/") ||
    id.includes("/node_modules/eventemitter3/") ||
    id.includes("/node_modules/lodash/")
  ) {
    return "vendor-charts-deps";
  }
  if (id.includes("/node_modules/recharts/")) {
    return "vendor-recharts";
  }

  // Radix UI split into overlays vs interactive controls
  if (id.includes("/node_modules/@radix-ui/")) {
    if (RADIX_OVERLAY_PACKAGES.some((pkg) => id.includes(`/node_modules/${pkg}/`))) {
      return "vendor-radix-overlays";
    }
    return "vendor-radix-controls";
  }

  // Forms and validation split so zod & react-hook-form stay below 250 KB
  if (
    id.includes("/node_modules/zod/") ||
    id.includes("/node_modules/zod-validation-error/")
  ) {
    return "vendor-zod";
  }
  if (
    id.includes("/node_modules/react-hook-form/") ||
    id.includes("/node_modules/@hookform/")
  ) {
    return "vendor-forms";
  }

  // General lightweight utilities
  if (
    id.includes("/node_modules/date-fns/") ||
    id.includes("/node_modules/clsx/") ||
    id.includes("/node_modules/tailwind-merge/") ||
    id.includes("/node_modules/class-variance-authority/")
  ) {
    return "vendor-utils";
  }

  return undefined;
}

export default defineConfig({
  plugins,
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "client", "src"),
      "@shared": path.resolve(import.meta.dirname, "shared"),
      "@assets": path.resolve(import.meta.dirname, "attached_assets"),
      react: path.resolve(import.meta.dirname, "node_modules/react"),
      "react-dom": path.resolve(import.meta.dirname, "node_modules/react-dom"),
    },
    dedupe: ["react", "react-dom"],
  },
  root: path.resolve(import.meta.dirname, "client"),
  build: {
    outDir: path.resolve(import.meta.dirname, "dist/public"),
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks: resolveManualChunk,
      },
    },
    chunkSizeWarningLimit: 250,
  },
  server: {
    fs: {
      strict: true,
      deny: ["**/.*"],
    },
  },
  optimizeDeps: {
    include: ["react", "react-dom", "react/jsx-runtime", "react/jsx-dev-runtime"],
  },
});
