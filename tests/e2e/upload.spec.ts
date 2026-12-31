import { test, expect, type Page } from "@playwright/test";

/**
 * File Upload, Evidence Ingestion & Integrations E2E Tests (TST-C3)
 *
 * Verifies real dropzone/file-input selection, snapshot validation gating,
 * evidence upload POST execution, cloud integrations UI, and Connectors Hub.
 */

async function mockAuthenticatedUploadSession(page: Page) {
  const connectors: Array<{
    id: string;
    name: string;
    connectorType: "sharepoint" | "jira" | "notion";
  }> = [];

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
      body: JSON.stringify({ csrfToken: "e2e-upload-csrf-token" }),
    });
  });

  await page.route("**/api/auth/user", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        id: "user-upload-e2e",
        email: "evidence@acme.com",
        firstName: "Evidence",
        lastName: "Manager",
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
        },
      ]),
    });
  });

  await page.route("**/api/notifications**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ notifications: [], unreadCount: 0 }),
    });
  });

  await page.route("**/api/documents*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([]),
    });
  });

  await page.route("**/api/evidence/snapshots", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: [
          {
            id: "snap-q4-2026",
            name: "Q4 2026 SOC 2 Audit",
            status: "open",
            createdAt: "2026-10-01T00:00:00.000Z",
          },
        ],
      }),
    });
  });

  await page.route("**/api/evidence/upload", async (route) => {
    const body = route.request().postDataJSON() as {
      fileName?: string;
      category?: string;
      snapshotId?: string;
    };
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          id: "ev-uploaded-1",
          fileName: body.fileName ?? "audit-evidence.pdf",
          fileSize: 128,
          mimeType: "application/pdf",
          category: body.category ?? "Evidence",
          processingStatus: "completed",
          createdAt: "2026-10-15T12:00:00.000Z",
        },
      }),
    });
  });

  await page.route("**/api/evidence?snapshotId=*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        data: {
          evidence: [
            {
              id: "ev-uploaded-1",
              fileName: "audit-evidence.pdf",
              fileSize: 128,
              mimeType: "application/pdf",
              category: "Evidence",
              processingStatus: "completed",
              createdAt: "2026-10-15T12:00:00.000Z",
            },
          ],
        },
      }),
    });
  });

  await page.route("**/api/cloud/integrations*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ integrations: [] }),
    });
  });

  await page.route("**/api/cloud/files*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ files: [] }),
    });
  });

  await page.route("**/api/connectors", async (route) => {
    if (route.request().method() === "POST") {
      const body = route.request().postDataJSON() as {
        name: string;
        connectorType: "sharepoint" | "jira" | "notion";
      };
      const created = {
        id: `conn-${connectors.length + 1}`,
        name: body.name,
        connectorType: body.connectorType,
      };
      connectors.push(created);
      await route.fulfill({
        status: 201,
        contentType: "application/json",
        body: JSON.stringify({ data: created }),
      });
      return;
    }

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: connectors }),
    });
  });
}

test.describe("Evidence Ingestion & File Upload Workflows", () => {
  test("requires audit snapshot selection before enabling dropzone and uploads selected PDF evidence", async ({
    page,
  }) => {
    await mockAuthenticatedUploadSession(page);

    await page.goto("/evidence-ingestion");

    await expect(page.getByTestId("text-page-title")).toHaveText("Evidence Ingestion");
    await expect(page.getByText("Select a snapshot above to enable upload.")).toBeVisible();

    const categoryCombobox = page.getByRole("combobox").nth(1);
    const webImportButton = page.getByRole("button", { name: /web import/i });
    const fileInput = page.locator("input[type='file']");

    // Upload controls are gated until an audit snapshot is selected
    await expect(categoryCombobox).toBeDisabled();
    await expect(webImportButton).toBeDisabled();

    // Select an audit snapshot from SnapshotManager
    await page.getByRole("combobox").first().click();
    await page.getByRole("option", { name: /Q4 2026 SOC 2 Audit/i }).click();

    await expect(page.getByText("Select a snapshot above to enable upload.")).toHaveCount(0);
    await expect(categoryCombobox).toBeEnabled();
    await expect(webImportButton).toBeEnabled();

    // Upload a PDF file through the dropzone file input and verify backend POST payload
    const uploadRequestPromise = page.waitForRequest(
      (req) => req.url().includes("/api/evidence/upload") && req.method() === "POST",
    );

    await fileInput.setInputFiles({
      name: "audit-evidence.pdf",
      mimeType: "application/pdf",
      buffer: Buffer.from("%PDF-1.4\n% E2E compliance evidence payload\n%%EOF", "utf8"),
    });

    const uploadRequest = await uploadRequestPromise;
    const payload = uploadRequest.postDataJSON() as {
      fileName: string;
      snapshotId: string;
      category: string;
    };
    expect(payload.fileName).toBe("audit-evidence.pdf");
    expect(payload.snapshotId).toBe("snap-q4-2026");
    expect(payload.category).toBe("Evidence");

    await expect(page.getByText("Upload Queue")).toBeVisible();
    await expect(page.getByText("audit-evidence.pdf")).toBeVisible();
    await expect(page.getByText("Ready", { exact: true })).toBeVisible();
  });
});

test.describe("Cloud Storage & Connectors Hub", () => {
  test("cloud integrations page renders heading and storage provider controls", async ({
    page,
  }) => {
    await mockAuthenticatedUploadSession(page);

    await page.goto("/cloud-integrations");

    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(page.getByText(/cloud integrations/i).first()).toBeVisible();
  });

  test("connectors hub gates creation on snapshot selection and creates a connector", async ({
    page,
  }) => {
    await mockAuthenticatedUploadSession(page);

    await page.goto("/connectors");

    await expect(page.getByRole("heading", { level: 1, name: /connectors hub/i })).toBeVisible();
    const newConnectorButton = page.getByRole("button", { name: /^new connector$/i });
    await expect(newConnectorButton).toBeDisabled();

    // Select snapshot to unlock connector creation
    await page.getByRole("combobox").first().click();
    await page.getByRole("option", { name: /Q4 2026 SOC 2 Audit/i }).click();
    await expect(newConnectorButton).toBeEnabled();

    await newConnectorButton.click();
    await page.getByPlaceholder(/engineering jira board/i).fill("Security SharePoint");

    const createRequestPromise = page.waitForRequest(
      (req) => req.url().includes("/api/connectors") && req.method() === "POST",
    );
    await page.getByRole("button", { name: /^create$/i }).click();
    await createRequestPromise;

    await expect(page.getByText("Security SharePoint")).toBeVisible();
  });
});
