/**
 * Visual Regression Tests (TST-H3)
 *
 * Uses Playwright's visual comparison capabilities against real existing routes,
 * landmarks, and deterministic API fixtures (replacing all legacy non-existent
 * selectors/routes).
 */

import { test, expect, type Page } from "@playwright/test";

const VISUAL_DOCUMENTS = [
  {
    id: "vis-doc-1",
    title: "Information Security Policy",
    description: "Enterprise ISMS governance policy",
    framework: "ISO27001",
    category: "policy",
    status: "complete",
    version: 3,
    updatedAt: "2026-03-01T12:00:00.000Z",
    createdAt: "2026-01-15T12:00:00.000Z",
  },
  {
    id: "vis-doc-2",
    title: "SOC 2 Access Control Standard",
    description: "Logical access and MFA enforcement standard",
    framework: "SOC2",
    category: "procedure",
    status: "in_progress",
    version: 1,
    updatedAt: "2026-03-05T12:00:00.000Z",
    createdAt: "2026-02-20T12:00:00.000Z",
  },
];

async function mockDeterministicAuthenticatedApis(page: Page) {
  await page.route("**/api/config", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        deploymentMode: "cloud",
        isProduction: false,
        airGapMode: false,
        egressGated: false,
        databaseEngine: "postgres",
        environment: "visual-test",
        appVersion: "2.4.0",
      }),
    });
  });

  await page.route("**/api/auth/user", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "visual-user-1",
        email: "ciso@acme.com",
        firstName: "Visual",
        lastName: "Tester",
        role: "admin",
      }),
    });
  });

  await page.route("**/api/company-profiles*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        {
          id: "profile-visual-1",
          companyName: "Acme Security Corp",
          industry: "Technology",
          size: "51-200",
          location: "United States",
        },
      ]),
    });
  });

  await page.route("**/api/documents*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(VISUAL_DOCUMENTS),
    });
  });

  await page.route("**/api/document-templates*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([]),
    });
  });

  await page.route("**/api/frameworks/*/control-statuses*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        {
          id: "st-1",
          organizationId: "org-visual",
          framework: "soc2",
          controlId: "CC1.1",
          status: "implemented",
          evidenceStatus: "complete",
          notes: null,
          updatedBy: "visual-user-1",
          updatedAt: "2026-03-01T12:00:00.000Z",
        },
      ]),
    });
  });

  await page.route("**/api/evidence*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ evidence: [], count: 0 }),
    });
  });

  await page.route("**/api/notifications*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ notifications: [], unreadCount: 0 }),
    });
  });

  await page.route("**/api/analytics/**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        totalDocuments: 2,
        completedDocuments: 1,
        averageQualityScore: 88,
        totalRiskScore: 24,
        frameworkProgress: { ISO27001: 75, SOC2: 60 },
        recentActivity: [],
        qualityTrends: [],
        complianceGaps: [],
      }),
    });
  });
}

test.describe("Visual Regression - Public Surfaces", () => {
  test("landing page renders primary hero landmark consistently", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");

    await expect(page.locator("main#main-content")).toBeVisible();
    await expect(page.getByTestId("button-get-started")).toBeVisible();

    await expect(page).toHaveScreenshot("landing-public.png", {
      maxDiffPixelRatio: 0.02,
      animations: "disabled",
    });
  });

  test("enterprise login page renders form landmark consistently", async ({ page }) => {
    await page.goto("/login");
    await page.waitForLoadState("networkidle");

    await expect(page.locator("main#main-content")).toBeVisible();
    await expect(page.locator("input[name='identifier']")).toBeVisible();

    await expect(page).toHaveScreenshot("enterprise-login.png", {
      maxDiffPixelRatio: 0.02,
      animations: "disabled",
    });
  });
});

test.describe("Visual Regression - Core Authenticated Views", () => {
  test.beforeEach(async ({ page }) => {
    await mockDeterministicAuthenticatedApis(page);
  });

  test("authenticated dashboard renders main landmark consistently", async ({ page }) => {
    await page.goto("/");
    await page.waitForLoadState("networkidle");

    await expect(page.locator("main#main-content")).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

    await expect(page).toHaveScreenshot("dashboard-desktop.png", {
      maxDiffPixelRatio: 0.02,
      animations: "disabled",
    });
  });

  test("gap analysis view renders heading and compliance cards consistently", async ({ page }) => {
    await page.goto("/gap-analysis");
    await page.waitForLoadState("networkidle");

    await expect(page.locator("main#main-content")).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();

    await expect(page).toHaveScreenshot("gap-analysis-view.png", {
      maxDiffPixelRatio: 0.02,
      animations: "disabled",
    });
  });

  test("SOC 2 framework page renders progress bar and control tracker consistently", async ({
    page,
  }) => {
    await page.goto("/soc2-framework");
    await page.waitForLoadState("networkidle");

    await expect(page.getByTestId("text-page-title")).toBeVisible();
    await expect(page.getByTestId("progress-compliance")).toBeVisible();

    await expect(page).toHaveScreenshot("soc2-framework-view.png", {
      maxDiffPixelRatio: 0.03,
      animations: "disabled",
    });
  });

  test("documents library renders search bar and document rows consistently", async ({ page }) => {
    await page.goto("/documents");
    await page.waitForLoadState("networkidle");

    await expect(page.getByTestId("input-search-documents")).toBeVisible();
    await expect(page.getByText("Documents (2)")).toBeVisible();

    await expect(page).toHaveScreenshot("documents-library.png", {
      maxDiffPixelRatio: 0.02,
      animations: "disabled",
    });
  });
});

test.describe("Visual Regression - Responsive Layout", () => {
  test.beforeEach(async ({ page }) => {
    await mockDeterministicAuthenticatedApis(page);
  });

  test("dashboard renders correctly on mobile", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 667 });
    await page.goto("/");
    await page.waitForLoadState("networkidle");

    await expect(page.locator("main#main-content")).toBeVisible();

    await expect(page).toHaveScreenshot("dashboard-mobile.png", {
      maxDiffPixelRatio: 0.02,
      animations: "disabled",
    });
  });

  test("dashboard renders correctly on tablet", async ({ page }) => {
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.goto("/");
    await page.waitForLoadState("networkidle");

    await expect(page.locator("main#main-content")).toBeVisible();

    await expect(page).toHaveScreenshot("dashboard-tablet.png", {
      maxDiffPixelRatio: 0.02,
      animations: "disabled",
    });
  });
});

test.describe("Visual Regression - Dark Mode", () => {
  test("dashboard renders correctly in dark mode", async ({ page }) => {
    await mockDeterministicAuthenticatedApis(page);
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto("/");
    await page.waitForLoadState("networkidle");

    await expect(page.locator("main#main-content")).toBeVisible();

    await expect(page).toHaveScreenshot("dashboard-dark-mode.png", {
      maxDiffPixelRatio: 0.02,
      animations: "disabled",
    });
  });
});
