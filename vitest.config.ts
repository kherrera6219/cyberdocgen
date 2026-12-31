import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import path from "path";
import { fileURLToPath } from "node:url";

const dirname = typeof __dirname !== "undefined" ? __dirname : path.dirname(fileURLToPath(import.meta.url));

const sharedConfig = {
  resolve: {
    alias: {
      "@": path.resolve(dirname, "./client/src"),
      "@shared": path.resolve(dirname, "./shared"),
      "@server": path.resolve(dirname, "./server"),
      "@assets": path.resolve(dirname, "./attached_assets"),
    },
  },
};

const nodeTestInclude = [
  "tests/unit/**/*.test.ts",
  "tests/integration/**/*.test.ts",
  "tests/ai/**/*.test.ts",
  "tests/migrations/**/*.test.ts",
  "server/**/*.test.ts",
];

const jsdomTestInclude = [
  "tests/components/**/*.test.tsx",
  "tests/accessibility/**/*.test.tsx",
  "tests/pages/**/*.test.tsx",
];

export default defineConfig({
  plugins: [react()],
  esbuild: {
    jsx: "automatic",
    jsxImportSource: "react",
  },
  ...sharedConfig,
  test: {
    globals: true,
    globalSetup: ["./tests/globalTeardown.ts"],
    setupFiles: ["./tests/setup.ts"],
    projects: [
      {
        extends: true,
        test: {
          name: "node",
          environment: "node",
          include: nodeTestInclude,
        },
      },
      {
        extends: true,
        test: {
          name: "jsdom",
          environment: "jsdom",
          include: jsdomTestInclude,
        },
      },
    ],
    server: {
      deps: {
        inline: [/html-encoding-sniffer/, /@exodus\/bytes/],
      },
    },
    maxWorkers: process.env.GITHUB_ACTIONS ? 2 : undefined,
    minWorkers: process.env.GITHUB_ACTIONS ? 1 : undefined,
    testTimeout: 60000,
    hookTimeout: 60000,
    teardownTimeout: 30000,
    coverage: {
      provider: "v8",
      reporter: ["text", "json", "html"],
      include: [
        "client/src/**/*.{ts,tsx}",
        "server/**/*.{ts,tsx}",
        "shared/**/*.{ts,tsx}",
      ],
      exclude: [
        "node_modules/**",
        "tests/**",
        "dist/**",
        "scripts/**",
        "electron/**",
        "client/public/**",
        "public/**",
        "client/src/components/ui/**",
        "**/*.test.{ts,tsx}",
        "**/*.spec.{ts,tsx}",
        "**/*.stories.{ts,tsx}",
        "**/*.d.ts",
        ".storybook/**",
      ],
      thresholds: {
        lines: 54,
        functions: 54,
        branches: 44,
        statements: 53,
      },
    },
  },
});
