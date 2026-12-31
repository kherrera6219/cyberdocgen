import { test, expect, type Page } from "@playwright/test";

/**
 * Authentication E2E Tests (TST-C3, UX-C1, UX-H8)
 *
 * Verifies real form validation messages & ARIA attributes, strict unauthenticated
 * API/route protection (never treating 404 as a passing auth check), enterprise
 * signup with optional blank phone number, inline MFA login verification, and logout.
 */

async function mockFullAuthAndDashboardLifecycle(page: Page) {
  let authenticatedUser: {
    id: string;
    email: string;
    firstName: string;
    lastName: string;
    role: string;
  } | null = null;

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
        environment: "test",
        appVersion: "2.4.0",
      }),
    });
  });

  await page.route("**/api/csrf-token", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ csrfToken: "e2e-auth-csrf-token" }),
    });
  });

  await page.route("**/api/auth/user", async (route) => {
    if (!authenticatedUser) {
      await route.fulfill({
        status: 401,
        contentType: "application/json",
        body: JSON.stringify({ success: false, error: { message: "Unauthorized" } }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(authenticatedUser),
    });
  });

  await page.route("**/api/auth/enterprise/login", async (route) => {
    const body = route.request().postDataJSON() as { identifier?: string; password?: string };
    if (body.identifier === "mfa.e2e@acme.com" && body.password === "StrongPass123!") {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          data: {
            requiresMFA: true,
            mfaChallengeToken: "e2e-mfa-challenge-001",
            user: { id: "user-e2e-1", email: "mfa.e2e@acme.com" },
          },
        }),
      });
      return;
    }
    await route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({
        success: false,
        error: { code: "INVALID_CREDENTIALS", message: "Invalid credentials" },
      }),
    });
  });

  await page.route("**/api/auth/enterprise/verify-mfa-login", async (route) => {
    const body = route.request().postDataJSON() as { token?: string; backupCode?: string };
    if (body.token === "123456" || body.backupCode === "RECOVERY-2026") {
      authenticatedUser = {
        id: "user-e2e-1",
        email: "mfa.e2e@acme.com",
        firstName: "E2E",
        lastName: "Auditor",
        role: "admin",
      };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          success: true,
          data: { verified: true, method: body.backupCode ? "backup_code" : "totp" },
        }),
      });
      return;
    }
    await route.fulfill({
      status: 401,
      contentType: "application/json",
      body: JSON.stringify({
        success: false,
        error: { message: "Invalid MFA verification code" },
      }),
    });
  });

  await page.route("**/api/auth/enterprise/logout", async (route) => {
    authenticatedUser = null;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ success: true }),
    });
  });

  await page.route("**/api/logout", async (route) => {
    authenticatedUser = null;
    await route.fulfill({
      status: 302,
      headers: { location: "/" },
      body: "",
    });
  });

  // Stub authenticated dashboard data queries
  await page.route("**/api/company-profiles*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        {
          id: "profile-e2e",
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
      body: JSON.stringify([]),
    });
  });

  await page.route("**/api/document-templates*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([]),
    });
  });

  await page.route("**/api/notifications**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ notifications: [], unreadCount: 0 }),
    });
  });
}

test.describe("Public Entry & Auth Pages", () => {
  test("landing page loads with title, primary heading, and get-started CTA", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveTitle(/CyberDocGen/i);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByTestId("button-get-started")).toBeVisible();
  });

  test("login page exposes accessible credentials form and password masking", async ({ page }) => {
    await page.goto("/login");
    await expect(page.locator("form")).toBeVisible();
    await expect(page.locator("input[name='identifier']")).toBeVisible();

    const passwordInput = page.locator("input[name='password']");
    await expect(passwordInput).toBeVisible();
    await expect(passwordInput).toHaveAttribute("type", "password");
  });

  test("forgot password link navigates to password recovery form", async ({ page }) => {
    await page.goto("/login");
    await page.getByRole("link", { name: /forgot password/i }).click();
    await expect(page).toHaveURL(/\/forgot-password/);
    await expect(page.getByLabel(/email address/i)).toBeVisible();
  });
});

test.describe("Login Form Validation (Real Error Assertions)", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/login");
  });

  test("empty login submission displays accessible validation alerts and aria-invalid", async ({
    page,
  }) => {
    await page.getByRole("button", { name: /^sign in$/i }).click();

    const identifierError = page.getByText("Email or username is required");
    const passwordError = page.getByText("Password is required");

    await expect(identifierError).toBeVisible();
    await expect(identifierError).toHaveAttribute("role", "alert");
    await expect(passwordError).toBeVisible();
    await expect(passwordError).toHaveAttribute("role", "alert");

    await expect(page.locator("#identifier")).toHaveAttribute("aria-invalid", "true");
    await expect(page.locator("#password")).toHaveAttribute("aria-invalid", "true");
  });

  test("empty password with valid identifier displays password validation error", async ({
    page,
  }) => {
    await page.locator("#identifier").fill("test@example.com");
    await page.getByRole("button", { name: /^sign in$/i }).click();

    await expect(page.getByText("Password is required")).toBeVisible();
    await expect(page.locator("#password")).toHaveAttribute("aria-invalid", "true");
    await expect(page.locator("#identifier")).toHaveAttribute("aria-invalid", "false");
  });

  test("invalid credentials display an alert and keep user on /login", async ({ page }) => {
    await page.locator("#identifier").fill("nonexistent@example.com");
    await page.locator("#password").fill("WrongPassword123!");
    await page.getByRole("button", { name: /^sign in$/i }).click();

    const alert = page.locator("[role='alert']").first();
    await expect(alert).toBeVisible({ timeout: 10000 });
    await expect(page).toHaveURL(/\/login/);
  });
});

test.describe("Protected Routes & Unauthenticated Enforcement", () => {
  test("protected backend API endpoints strictly reject unauthenticated requests with 401", async ({
    request,
  }) => {
    const protectedEndpoints = [
      "/api/auth/user",
      "/api/documents",
      "/api/approvals",
      "/api/company-profiles",
    ];

    for (const endpoint of protectedEndpoints) {
      const response = await request.get(endpoint);
      expect(
        response.status(),
        `Expected ${endpoint} to return 401 when unauthenticated`,
      ).toBe(401);
    }
  });

  test("unauthenticated browser visits to protected routes never render authenticated shell or data", async ({
    page,
  }) => {
    const protectedRoutes = ["/dashboard", "/documents", "/profile", "/admin"];

    for (const routePath of protectedRoutes) {
      await page.goto(routePath);

      // Wait for the public fallback / redirect UI to finish mounting before asserting
      const publicFallback = page
        .locator("input[name='identifier']")
        .or(page.getByTestId("button-go-home"))
        .or(page.getByTestId("button-get-started"));
      await expect(publicFallback.first()).toBeVisible({ timeout: 10000 });

      // Authenticated navigation shell and protected page titles must never appear
      await expect(page.getByTestId("button-user-menu")).toHaveCount(0);
      await expect(page.getByRole("heading", { name: /document library/i })).toHaveCount(0);
      await expect(page.getByRole("heading", { name: /admin settings/i })).toHaveCount(0);
    }
  });
});

test.describe("Enterprise Signup Flow (UX-H8 Optional Phone)", () => {
  test("creates enterprise account successfully with blank optional phone number and rejects duplicate email", async ({
    page,
  }) => {
    const uniqueEmail = `e2e.signup.${Date.now()}@example.com`;

    await page.goto("/enterprise-signup");
    await page.locator("#firstName").fill("Grace");
    await page.locator("#lastName").fill("Hopper");
    await page.locator("#email").fill(uniqueEmail);
    // Intentionally leave #phoneNumber blank to verify UX-H8 fix
    await page.locator("#password").fill("StrongPass123!");
    await page.locator("#confirmPassword").fill("StrongPass123!");

    const [signupResponse] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.url().includes("/api/auth/enterprise/signup") &&
          res.request().method() === "POST",
      ),
      page.getByRole("button", { name: /create enterprise account/i }).click(),
    ]);

    expect(signupResponse.status()).toBe(201);
    await expect(page.getByText("Account Created Successfully!")).toBeVisible();
    await expect(page.getByText("Email Verification Required")).toBeVisible();
    await expect(page.getByText(uniqueEmail)).toBeVisible();

    // Duplicate email signup must surface an accessible validation alert
    await page.goto("/enterprise-signup");
    await page.locator("#firstName").fill("Grace");
    await page.locator("#lastName").fill("Hopper");
    await page.locator("#email").fill(uniqueEmail);
    await page.locator("#password").fill("StrongPass123!");
    await page.locator("#confirmPassword").fill("StrongPass123!");
    await page.getByRole("button", { name: /create enterprise account/i }).click();

    const duplicateAlert = page.locator("[role='alert']").first();
    await expect(duplicateAlert).toBeVisible({ timeout: 10000 });
  });
});

test.describe("Authenticated Login, Inline MFA (UX-C1) & Logout Flow", () => {
  test("completes inline 6-digit TOTP MFA challenge, loads dashboard, and signs out cleanly", async ({
    page,
  }) => {
    await mockFullAuthAndDashboardLifecycle(page);

    await page.goto("/login");
    await page.locator("#identifier").fill("mfa.e2e@acme.com");
    await page.locator("#password").fill("StrongPass123!");
    await page.getByRole("button", { name: /^sign in$/i }).click();

    // Must show inline MFA verification step (never redirect to /mfa-setup)
    await expect(page.getByText("Two-Factor Authentication Required")).toBeVisible();
    await expect(page).toHaveURL(/\/login/);

    // Verify 6-digit TOTP code inline
    await page.getByTestId("input-mfa-code").fill("123456");
    await page.getByTestId("button-verify-mfa").click();

    // Authenticated shell should render with user menu and Cloud Mode indicator
    await expect(page.getByTestId("button-user-menu")).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("button-runtime-status")).toHaveText(/Cloud Mode/);

    // Sign out via user menu and verify return to unauthenticated landing view
    await page.getByTestId("button-user-menu").click();
    await page.getByRole("menuitem", { name: /sign out/i }).click();

    await expect(page.getByTestId("button-get-started")).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("button-user-menu")).toHaveCount(0);
  });
});

test.describe("Security Headers", () => {
  test("sets clickjacking protection and X-Content-Type-Options: nosniff", async ({ page }) => {
    const response = await page.goto("/");
    const headers = response?.headers() ?? {};
    const hasXFrameOptions = "x-frame-options" in headers;
    const hasCspFrameAncestors = (headers["content-security-policy"] ?? "").includes(
      "frame-ancestors",
    );

    expect(hasXFrameOptions || hasCspFrameAncestors).toBe(true);
    expect(headers["x-content-type-options"]).toBe("nosniff");
  });
});
