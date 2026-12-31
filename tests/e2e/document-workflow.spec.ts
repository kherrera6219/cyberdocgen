import { test, expect, type Page } from "@playwright/test";

/**
 * Document & Compliance Framework Workflow E2E Tests (TST-C3)
 *
 * Exercises authenticated document management (listing, search, status filtering,
 * creation dialog, export controls), AI document generator wizard, and unified
 * ComplianceFrameworkPage interactions (status updates, evidence linking).
 */

const MOCK_DOCUMENTS = [
  {
    id: "doc-1",
    title: "Information Security Policy",
    description: "Enterprise ISMS governance policy",
    framework: "ISO27001",
    category: "policy",
    status: "complete",
    version: 2,
    updatedAt: "2026-03-01T12:00:00.000Z",
    createdAt: "2026-02-01T12:00:00.000Z",
  },
  {
    id: "doc-2",
    title: "Access Control Procedure",
    description: "Role-based logical access and MFA onboarding procedure",
    framework: "SOC2",
    category: "procedure",
    status: "draft",
    version: 1,
    updatedAt: "2026-03-05T12:00:00.000Z",
    createdAt: "2026-03-01T12:00:00.000Z",
  },
];

async function mockAuthenticatedDocumentSession(page: Page) {
  const controlStatuses: Record<string, Array<Record<string, unknown>>> = {
    soc2: [],
    nist: [],
    iso27001: [],
    fedramp: [],
  };

  const evidenceMappings: Array<{
    id: string;
    evidenceId: string;
    framework: string;
    controlId: string;
    organizationId: string;
  }> = [
    {
      id: "map-cc11-1",
      evidenceId: "ev-linked-1",
      framework: "soc2",
      controlId: "CC1.1",
      organizationId: "org-1",
    },
  ];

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
      body: JSON.stringify({ csrfToken: "e2e-doc-csrf-token" }),
    });
  });

  await page.route("**/api/auth/user", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "user-doc-e2e",
        email: "compliance@acme.com",
        firstName: "Compliance",
        lastName: "Lead",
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
          id: "profile-1",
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
      body: JSON.stringify(MOCK_DOCUMENTS),
    });
  });

  await page.route("**/api/notifications**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ notifications: [], unreadCount: 0 }),
    });
  });

  await page.route(/\/api\/frameworks\/[^/]+\/control-statuses(?:\/.*|\?.*)?$/, async (route) => {
    const url = route.request().url();
    const method = route.request().method();
    const fwMatch = url.match(/\/api\/frameworks\/(soc2|nist|iso27001|fedramp)\/control-statuses/);
    const fw = fwMatch?.[1] ?? "soc2";

    if (method === "PUT") {
      const controlIdMatch = url.match(/control-statuses\/([^/?]+)/);
      const controlId = controlIdMatch ? decodeURIComponent(controlIdMatch[1]!) : "CC1.1";
      const body = route.request().postDataJSON() as {
        status?: string;
        evidenceStatus?: string;
      };
      const record = {
        id: `status-${fw}-${controlId}`,
        organizationId: "org-1",
        framework: fw,
        controlId,
        status: body.status ?? "implemented",
        evidenceStatus: body.evidenceStatus ?? "none",
        notes: null,
        updatedBy: "user-doc-e2e",
        updatedAt: new Date().toISOString(),
      };
      controlStatuses[fw] = [
        ...(controlStatuses[fw] ?? []).filter((item) => item.controlId !== controlId),
        record,
      ];
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(record),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(controlStatuses[fw] ?? []),
    });
  });

  await page.route("**/api/evidence/mappings*", async (route) => {
    const method = route.request().method();
    if (method === "POST") {
      const body = route.request().postDataJSON() as {
        evidenceId: string;
        framework: string;
        controlId: string;
        organizationId?: string;
      };
      const created = {
        id: `map-${evidenceMappings.length + 1}`,
        evidenceId: body.evidenceId,
        framework: body.framework,
        controlId: body.controlId,
        organizationId: body.organizationId ?? "org-1",
      };
      evidenceMappings.push(created);
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ success: true, data: created }),
      });
      return;
    }

    if (method === "DELETE") {
      const url = route.request().url();
      const id = decodeURIComponent(url.split("/").pop() ?? "");
      const idx = evidenceMappings.findIndex((m) => m.id === id);
      if (idx !== -1) {
        evidenceMappings.splice(idx, 1);
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ success: true }),
      });
      return;
    }

    const urlObj = new URL(route.request().url());
    const fw = urlObj.searchParams.get("framework");
    const filtered = fw
      ? evidenceMappings.filter((m) => m.framework === fw)
      : evidenceMappings;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(filtered),
    });
  });

  await page.route(/\/api\/evidence(?:\?.*)?$/, async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        evidence: [
          {
            id: "ev-linked-1",
            fileName: "iam-policy-2026.pdf",
            fileType: "pdf",
            fileSize: 2048,
            mimeType: "application/pdf",
            downloadUrl: "https://example.com/iam-policy-2026.pdf",
            createdAt: "2026-03-01T00:00:00.000Z",
            metadata: { tags: ["control:CC1.1"] },
          },
          {
            id: "ev-unlinked-2",
            fileName: "mfa-audit-report.pdf",
            fileType: "pdf",
            fileSize: 4096,
            mimeType: "application/pdf",
            downloadUrl: "https://example.com/mfa-audit-report.pdf",
            createdAt: "2026-03-02T00:00:00.000Z",
            metadata: { tags: [] },
          },
        ],
        count: 2,
      }),
    });
  });
}

test.describe("Document Library Workflows", () => {
  test("lists, searches, filters, opens create modal, and exposes export on /documents", async ({
    page,
  }) => {
    await mockAuthenticatedDocumentSession(page);

    await page.goto("/documents");

    await expect(page.getByRole("heading", { level: 1, name: /document library/i })).toBeVisible();
    await expect(page.getByText("Documents (2)")).toBeVisible();
    await expect(page.getByRole("row", { name: /Information Security Policy/i })).toBeVisible();
    await expect(page.getByRole("row", { name: /Access Control Procedure/i })).toBeVisible();

    // Search filters visible documents
    await page.getByTestId("input-search-documents").fill("Information Security");
    await expect(page.getByText("Documents (1)")).toBeVisible();
    await expect(page.getByRole("row", { name: /Access Control Procedure/i })).toHaveCount(0);

    // Clear search and filter by Draft status
    await page.getByTestId("input-search-documents").fill("");
    await expect(page.getByText("Documents (2)")).toBeVisible();

    await page.getByTestId("select-status-filter").click();
    await page.getByRole("option", { name: /^draft$/i }).click();
    await expect(page.getByText("Documents (1)")).toBeVisible();
    await expect(page.getByRole("row", { name: /Access Control Procedure/i })).toBeVisible();

    // Open New Document dialog
    await page.getByTestId("button-new-document").click();
    await expect(page.getByRole("heading", { name: /add new document/i })).toBeVisible();
    await expect(page.getByPlaceholder(/information security policy/i)).toBeVisible();
    await page.getByRole("button", { name: /^cancel$/i }).click();

    // Export All action is visible and enabled
    await expect(page.getByTestId("button-export-all")).toBeVisible();
    await expect(page.getByTestId("button-export-all")).toBeEnabled();
  });

  test("AI document generator page renders wizard heading and framework controls", async ({
    page,
  }) => {
    await mockAuthenticatedDocumentSession(page);

    await page.goto("/ai-doc-generator");

    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByText(/ai document generator/i).first()).toBeVisible();
    await expect(page.getByText(/ISO 27001/i).first()).toBeVisible();
  });

  test("public features page showcases compliance document capabilities", async ({ page }) => {
    await page.goto("/features");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByText(/ISO 27001|SOC 2|Compliance/i).first()).toBeVisible();
  });
});

test.describe("Unified Compliance Framework Pages", () => {
  test("SOC 2 framework page supports control status persistence and evidence linking", async ({
    page,
  }) => {
    await mockAuthenticatedDocumentSession(page);

    await page.goto("/soc2-framework");

    await expect(page.getByTestId("text-page-title")).toHaveText(/SOC 2 Type II Framework/i);
    await expect(page.getByTestId("text-stat-implemented")).toHaveText("0");

    // Expand Common Criteria accordion and update CC1.1 status to Implemented
    await page.getByTestId("accordion-principle-CC").getByRole("button").first().click();

    const putPromise = page.waitForRequest(
      (req) =>
        req.url().includes("/api/frameworks/soc2/control-statuses/CC1.1") &&
        req.method() === "PUT",
    );
    await page.getByTestId("select-status-CC1.1").click();
    await page.getByRole("option", { name: "Implemented" }).click();

    await putPromise;
    await expect(page.getByTestId("text-stat-implemented")).toHaveText("1");

    // Open Evidence dialog and link an available evidence file
    await page.getByTestId("button-evidence-CC1.1").click();
    await expect(page.getByText(/Evidence for CC1\.1/i)).toBeVisible();

    const linkPromise = page.waitForRequest(
      (req) =>
        req.url().includes("/api/evidence/mappings") &&
        req.method() === "POST",
    );
    await page.getByTestId("button-link-evidence-ev-unlinked-2").click();
    const linkReq = await linkPromise;
    expect(linkReq.postDataJSON()).toMatchObject({
      evidenceId: "ev-unlinked-2",
      framework: "soc2",
      controlId: "CC1.1",
    });
    await expect(page.getByTestId("button-unlink-evidence-ev-unlinked-2")).toBeVisible();
  });

  test("NIST, ISO 27001, and FedRAMP framework pages render compliance trackers and filters", async ({
    page,
  }) => {
    await mockAuthenticatedDocumentSession(page);

    const frameworks = [
      { route: "/nist-framework", titlePattern: /NIST Cybersecurity Framework/i },
      { route: "/iso27001-framework", titlePattern: /ISO 27001:2022 Framework/i },
      { route: "/fedramp-framework", titlePattern: /FedRAMP Compliance Framework/i },
    ];

    for (const fw of frameworks) {
      await page.goto(fw.route);
      await expect(page.getByTestId("text-page-title")).toHaveText(fw.titlePattern);
      await expect(page.getByTestId("text-compliance-score")).toBeVisible();
      await expect(page.getByTestId("input-search-controls")).toBeVisible();
    }
  });
});
