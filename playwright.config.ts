import { defineConfig, devices } from "@playwright/test";
import os from "os";
import path from "path";

/**
 * Playwright E2E & Visual Regression Test Configuration
 * @see https://playwright.dev/docs/test-configuration
 */
const runCrossBrowser = process.env.PLAYWRIGHT_CROSS_BROWSER === "true";
const runVisual = process.env.PLAYWRIGHT_VISUAL === "true";

// Use an isolated per-run temporary directory for E2E PGlite state so repeated
// runs never leak state, never pollute the repository root, and never have
// globalSetup delete an active PGlite database after webServer boots.
const hasExternalDataPath = Boolean(process.env.LOCAL_DATA_PATH?.trim());
const e2eLocalDataPath = hasExternalDataPath
  ? path.resolve(process.env.LOCAL_DATA_PATH!.trim())
  : path.join(os.tmpdir(), `cyberdocgen-e2e-${process.pid}-${Date.now()}`);

if (!hasExternalDataPath) {
  process.env.LOCAL_DATA_PATH = e2eLocalDataPath;
  process.env.PLAYWRIGHT_E2E_MANAGED_DATA_PATH = e2eLocalDataPath;
}

const projects = [
  {
    name: "chromium",
    use: { ...devices["Desktop Chrome"] },
  },
];

if (runCrossBrowser) {
  projects.push(
    {
      name: "firefox",
      use: { ...devices["Desktop Firefox"] },
    },
    {
      name: "webkit",
      use: { ...devices["Desktop Safari"] },
    },
  );
}

if (runVisual) {
  projects.push({
    name: "visual-chromium",
    testDir: "./tests/visual",
    use: {
      ...devices["Desktop Chrome"],
      launchOptions: {
        args: ["--font-render-hinting=none", "--disable-gpu"],
      },
    },
  });
}

export default defineConfig({
  testDir: "./tests/e2e",
  globalSetup: "./tests/e2e/globalSetup.ts",
  /* Run tests in files in parallel */
  fullyParallel: true,
  /* Fail the build on CI if you accidentally left test.only in the source code. */
  forbidOnly: !!process.env.CI,
  /* Retry on CI only */
  retries: process.env.CI ? 2 : 0,
  /* Cap parallel workers to avoid Vite dev cold-start contention; serialize on CI. */
  workers: process.env.CI ? 1 : 4,
  /* Reporter to use. See https://playwright.dev/docs/test-reporters */
  reporter: [["html", { open: "never" }], ["list"]],
  /* Global timeout settings to prevent hanging tests */
  timeout: 30 * 1000, // 30 seconds per test
  globalTimeout: 10 * 60 * 1000, // 10 minutes max for entire test run
  expect: {
    timeout: 10000, // 10 seconds for expect assertions (accounts for Vite lazy chunk load)
    toHaveScreenshot: {
      maxDiffPixelRatio: 0.02,
      threshold: 0.2,
      animations: "disabled",
    },
  },
  /* Shared settings for all the projects below. See https://playwright.dev/docs/api/class-testoptions. */
  use: {
    /* Base URL to use in actions like `await page.goto('/')`. */
    baseURL: "http://localhost:5000",
    /* Block /sw.js so PWA service worker cannot bypass Playwright route handlers */
    serviceWorkers: "block",
    /* Collect trace when retrying the failed test. See https://playwright.dev/docs/trace-viewer */
    trace: "on-first-retry",
    /* Take screenshot on failure */
    screenshot: "only-on-failure",
  },

  /* Configure projects for major browsers */
  projects,

  /* Run your local dev server before starting the tests */
  webServer: {
    // Run in development mode (not NODE_ENV=test) so the Vite client bundle does not
    // short-circuit useAuth() and real CSRF/auth middleware is exercised end-to-end,
    // while explicitly disabling both local and dev admin auto-login bypasses.
    command:
      "cross-env DEPLOYMENT_MODE=local LOCAL_AUTH_BYPASS=false ENABLE_DEV_ADMIN_BYPASS=false LOCAL_SERVER=true NODE_ENV=development HOST=127.0.0.1 PORT=5000 LOCAL_PORT=5000 tsx server/index.ts",
    env: {
      ...process.env,
      NODE_ENV: "development",
      DEPLOYMENT_MODE: "local",
      LOCAL_AUTH_BYPASS: "false",
      ENABLE_DEV_ADMIN_BYPASS: "false",
      LOCAL_SERVER: "true",
      LOCAL_DATA_PATH: e2eLocalDataPath,
      RATE_LIMIT_AUTH: "100",
      RATE_LIMIT_AUTH_IP: "200",
      RATE_LIMIT_GENERAL: "5000",
    },
    url: "http://localhost:5000",
    reuseExistingServer: !process.env.CI,
    timeout: 120 * 1000,
  },
});
