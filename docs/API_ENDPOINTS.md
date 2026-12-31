# API Endpoint Reference

All API endpoints are available under both `/api/*` and `/api/v1/*`. Requests to `/api/v1/*` are cleanly rewritten to `/api/*`, and all `/api/*` responses include the `API-Version: 1` response header.

Legacy route aliases (`/api/enterprise-auth/*` and `/api/audit-logs/*`) remain active for backward compatibility and emit RFC 8594 deprecation headers:

- `Deprecation: true`
- `Link: </api/v1/auth/enterprise>; rel="successor-version"` (or `</api/v1/audit-trail>; rel="successor-version"`)

**Base URL:** `http://localhost:5000` (development) or `BASE_URL` (production)

---

## Request & Response Conventions

### Authentication & Required Headers
- **Session Cookie (`connect.sid`)**: Issued with `httpOnly: true`, `sameSite: 'lax'` (preserving OAuth/OIDC redirects), and `secure: true` in cloud production. Obtained via `GET /api/login`, `POST /api/auth/enterprise/login` (which stores only `pendingMfaUserId` and returns `requiresMFA: true` + a refreshed `csrfToken` when TOTP MFA is enabled, followed by `POST /api/auth/enterprise/verify-mfa-login`), `GET /api/auth/microsoft/login`, or (local desktop / non-prod opt-in only) `POST /api/auth/temp-login`.
- **CSRF Token (`X-CSRF-Token`)**: Required on state-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`). Fetch from `GET /api/csrf-token`. Public rate-limited forms/beacons (`/api/contact-messages`, `/api/telemetry/web-vitals`, `/api/health/metrics`, `/api/client-errors`) and pre-auth/pre-MFA endpoints (`/api/auth/enterprise/login`, `/api/auth/enterprise/verify-mfa-login`, etc.) are explicitly CSRF-exempt; authenticated logout routes remain CSRF-protected.
- **Tenant Context (`X-Organization-Id`)**: Optional header selecting an active organization when a user belongs to multiple organizations. Supplying an organization the caller does not belong to fails closed with `403 ORG_ACCESS_DENIED`.
- **Idempotency (`Idempotency-Key`)**: Supported on mutating and job-creation `POST` endpoints (e.g., document creation, generation jobs, gap analysis, company profiles, risks, vendors, connectors, repository/web imports, Git PR creation). Keyed by `(organizationId, userId, method, path, key)` with SHA-256 request-body conflict detection (`409 Conflict` on payload mismatch).
- **Trace Correlation**: `X-Request-ID` and W3C `traceparent` headers are accepted and propagated across logs and outbound calls.

### Standard Envelopes
- **Success:** `{ "success": true, "data": <payload> }` (paginated endpoints also include `pagination` metadata)
- **Error:**
  ```json
  {
    "success": false,
    "error": {
      "code": "ERROR_CODE",
      "message": "Human-readable error description",
      "requestId": "uuid",
      "details": {}
    }
  }
  ```
  All unhandled errors flow into the canonical `globalErrorHandler` (`server/utils/errorHandling.ts`), which sanitizes internal 5xx details in production.

### Pagination Contract
Collection endpoints accept Zod-validated query parameters:
- `limit`: integer (default `25`, max `100`; `GET /api/audit-trail` supports default `50`, max `200`; `GET /api/auditor/comments` supports default `50`, max `100`)
- `page`: 1-indexed page number (`>= 1`)
- `offset`: 0-indexed row offset (`>= 0`)

---

## Health, Probes, Telemetry & Runtime Config

| Method | Path | Auth | Role | Description |
|--------|------|------|------|-------------|
| GET | `/live` | No | — | Process liveness probe (`200`) |
| GET | `/ready` | No | — | Readiness probe (`200` when DB, storage, and migrations are ready and not shutting down; `503` otherwise) |
| GET | `/health` | No | — | Detailed system health summary (`200` healthy/degraded, `503` unhealthy) |
| GET | `/metrics` | Yes / Key | — | Prometheus text exposition metrics by default (`?format=json` or `Accept: application/json` for JSON). Auth via session or constant-time `METRICS_API_KEY` (`x-metrics-key` or `Authorization: Bearer`) |
| GET | `/api/config` | No | — | Non-secret runtime configuration (`deploymentMode`, `environment`, `appVersion`, `sentryDsn`, `databaseEngine`, `airGapMode`, `egressGated`, `features`, `auth`) |
| GET | `/api/csrf-token` | No | — | Issue session-bound CSRF token for `X-CSRF-Token` |
| POST | `/api/telemetry/web-vitals` | No (CSRF-exempt) | — | Rate-limited public Core Web Vitals RUM beacon (`CLS`, `FID`, `FCP`, `INP`, `LCP`, `TTFB`) (`204`) |
| POST | `/api/contact-messages` | No (CSRF-exempt) | — | Public contact form submission (`201 Created`) |
| POST | `/api/client-errors` | No (CSRF-exempt) | — | Rate-limited frontend error ingestion forwarded to server Sentry/logs |
| POST | `/api/local/shutdown` | Loopback + `LOCAL_IPC_TOKEN` | — | Local-mode-only graceful shutdown trigger (`202 Accepted`; verifies `isLocalMode()`, loopback IP, non-cross-site origin, and `X-Local-IPC-Token` when configured) |
| GET | `/api/health/database` | Yes | system admin | Database health, connection pool metrics, and latency |
| GET | `/api/health/database/stats` | Yes | system admin | Table row counts and database size |
| POST | `/api/health/database/verify` | Yes | system admin | Execute database integrity checks |
| POST | `/api/health/metrics` | Yes (CSRF-exempt) | — | Log allowlisted client telemetry metric (`eventType` must match prefix `web_vital`, `ui_perf`, `client_metric`, `page_load`, `page.`, `interaction`, or `ai:`; internal types such as `auditor_comment` and `dsar_deletion_request` are rejected with `400`) |
| GET | `/api/health/retention` | Yes | system admin | Retention scheduler status |
| POST | `/api/health/retention/run` | Yes | system admin | Trigger retention enforcement run immediately |

---

## Authentication & Identity

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/login` | No | Replit OIDC login redirect (allowlisted hostnames only) |
| GET | `/api/callback` | No | Replit OIDC callback (regenerates session) |
| GET | `/api/logout` | No | Destroy session / OIDC logout |
| GET | `/api/auth/user` | Yes | Sanitized current user profile (`passwordHash` and lockout fields stripped) |
| POST | `/api/auth/temp-login` | No | Temporary quick-access login (local desktop or non-prod `ENABLE_TEMP_AUTH=true` only; never impersonates non-temporary accounts) |
| POST | `/api/auth/temp-logout` | No | Temporary quick-access logout (CSRF-protected) |

### Enterprise Auth (Canonical: `/api/auth/enterprise/*`; Deprecated Alias: `/api/enterprise-auth/*`)

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/auth/enterprise/signup` | No | Enterprise account registration |
| POST | `/api/auth/enterprise/login` | No | Enterprise password login (regenerates session; returns `requiresMFA: true` when TOTP MFA is enabled) |
| POST | `/api/auth/enterprise/verify-mfa-login` | Pre-MFA Session | Complete login MFA challenge using a 6-digit TOTP `token` or `backupCode` |
| POST | `/api/auth/enterprise/verify-email` | No | Request email verification link |
| GET | `/api/auth/enterprise/verify-email` | No | Verify email token (SHA-256 hashed in DB) |
| POST | `/api/auth/enterprise/forgot-password` | No | Send password reset email (30-min TTL, revokes prior tokens) |
| POST | `/api/auth/enterprise/reset-password` | No | Confirm password reset and revoke all active user sessions |
| POST | `/api/auth/enterprise/setup-google-authenticator` | Yes | Set up RFC 4648 Base32 TOTP secret (requires verified MFA to overwrite existing secret) |
| POST | `/api/auth/enterprise/verify-google-authenticator` | Yes | Verify TOTP setup code and mark MFA verified |
| POST | `/api/auth/enterprise/logout` | Yes | Enterprise logout (CSRF-protected) |

### Microsoft Entra ID (OIDC / PKCE)

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/auth/microsoft/login` | No | Initiate Entra ID OIDC/PKCE authorization (tenant-allowlisted) |
| GET | `/api/auth/microsoft/callback` | No | Entra ID callback (constant-time `state`, session regeneration, `amr`-derived `mfaVerified`) |

### Multi-Factor Authentication (`/api/auth/mfa/*`)

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/auth/mfa/status` | Yes | Get MFA enrollment & verification status |
| POST | `/api/auth/mfa/setup/totp` | Yes | Begin TOTP enrollment (requires verified MFA if TOTP is already enrolled) |
| POST | `/api/auth/mfa/verify/totp` | Yes | Verify TOTP code (with time-step replay prevention) |
| POST | `/api/auth/mfa/setup/sms` | Yes | Begin SMS MFA challenge |
| POST | `/api/auth/mfa/verify/sms` | Yes | Verify pending SMS challenge (fails closed when no pending challenge exists) |
| POST | `/api/auth/mfa/challenge` | Yes | Trigger MFA challenge |
| POST | `/api/auth/mfa/backup-codes` | Yes | Rotate and persist `scrypt`-hashed backup codes |
| DELETE | `/api/auth/mfa/disable` | Yes | Persist MFA disablement |

---

## Organizations & Company Profiles

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/organizations` | Yes | List user's organizations (paginated) |
| POST | `/api/organizations` | Yes | Create organization |
| GET | `/api/company-profiles` | Yes (org) | List company profiles for active org (paginated) |
| POST | `/api/company-profiles` | Yes (org) | Create company profile (`Idempotency-Key` supported) |
| GET | `/api/company-profiles/:id` | Yes (org) | Get company profile by ID |
| PUT | `/api/company-profiles/:id` | Yes (org + MFA) | Replace company profile (mass-assignment protected) |
| PATCH | `/api/company-profiles/:id` | Yes (org + MFA) | Partially update company profile (mass-assignment protected) |
| DELETE | `/api/company-profiles/:id` | Yes (org) | Delete company profile |
| POST | `/api/company-profiles/extract` | Yes (org) | AI-extract company profile fields from document |

---

## Documents & Async Generation Jobs

> **Sync vs. Async Generation:** Synchronous deterministic single-document template generation lives at `POST /api/documents/from-template`. Asynchronous multi-document AI batch generation lives at `POST /api/documents/generate` and `POST /api/generation-jobs`.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/documents` | Yes (org) | List documents for active org (`limit`/`page`/`offset` paginated, optional `framework` SQL filter) |
| POST | `/api/documents` | Yes (org) | Create document (`201 Created`, `Idempotency-Key` supported) |
| POST | `/api/documents/from-template` | Yes (org) | Synchronous deterministic single-document generation from template (`201 Created`) |
| POST | `/api/documents/generate` | Yes (org) | Start async multi-document AI generation job (`202 Accepted`, `Idempotency-Key` supported) |
| POST | `/api/generation-jobs` | Yes (org) | Start async multi-document AI generation job (canonical alias of `/api/documents/generate`, `202 Accepted`, `Idempotency-Key` supported) |
| GET | `/api/generation-jobs` | Yes (org) | List generation jobs for active org (paginated, optional `companyProfileId`) |
| GET | `/api/generation-jobs/:id` | Yes (org) | Poll generation job status & progress |
| POST | `/api/generation-jobs/:id/cancel` | Yes (org) | Cancel an in-flight generation job (aborts active `AbortController` and sets status `cancelled`) |
| GET | `/api/documents/:id` | Yes (org) | Get document by ID |
| PUT | `/api/documents/:id` | Yes (org) | Update document (emits `oldValues`/`newValues` audit diff) |
| DELETE | `/api/documents/:id` | Yes (org: `owner`/`admin`/`editor`) | Delete document (`204 No Content`) |
| POST | `/api/documents/:id/export` | Yes (org) | Export document as PDF/DOCX |
| POST | `/api/documents/upload-and-extract` | Yes (org) | Extract company profile data from uploaded multipart file (`PDF`/`DOCX`/`TXT`, auth before Multer) or JSON `{ content }` via `companyDataExtractionService` |
| GET | `/api/documents/acknowledgments` | Yes (org) | List policy acknowledgment histories |
| POST | `/api/documents/:id/acknowledge` | Yes (org) | Cryptographically sign and seal policy acknowledgment envelope |
| POST | `/api/export-document` | Yes | Export document as native binary PDF (`pdf-lib`), native Office Open XML Word (`.docx` via `docx`), sanitized CSP-hardened HTML, Markdown, JSON, or plain text (`X-Content-Type-Options: nosniff`; unsupported formats rejected with `400`) |
| POST | `/api/generate-document` | Yes (org) | Guardrail-enforced AI document synthesis respecting caller-validated `selectedModel` |

---

## Privacy, GDPR DSAR & Data Residency (`/api/privacy/*`)

| Method | Path | Auth | Role | Description |
|--------|------|------|------|-------------|
| GET | `/api/privacy/export` | Yes (org) | — | GDPR Art. 15 & Art. 20 Right of Access & Data Portability export (`?download=true` for JSON attachment) |
| POST | `/api/privacy/erasure` | Yes (org) | — | GDPR Art. 17 Right-to-Erasure (`{ confirm: true, immediate?: boolean, reason?: string }`); `immediate: true` executes transactional erasure & destroys session, `immediate: false` schedules (`202 Accepted`) |
| GET | `/api/privacy/erasure/requests` | Yes (org) | `owner`, `admin` | List persisted DSAR erasure requests for the active organization |
| GET | `/api/privacy/residency` | Yes (org) | `owner`, `admin` | List data residency policies for the active organization |
| POST | `/api/privacy/residency` | Yes (org) | `owner`, `admin` | Create organization-scoped data residency policy (`201 Created`) |
| PATCH | `/api/privacy/residency/:policyId` | Yes (org) | `owner`, `admin` | Update residency policy status (`active`, `inactive`, `pending`) |
| DELETE | `/api/privacy/residency/:policyId` | Yes (org) | `owner`, `admin` | Deactivate data residency policy |

---

## Auditor Workspace & Comments

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/auditor/comments` | Yes (org) | List org-scoped auditor Q&A comments (`documentId`, `controlId`, `status`, `limit`, `offset`) |
| POST | `/api/auditor/comments` | Yes (org) | Create audit-logged auditor Q&A comment (`201 Created`) |
| PATCH | `/api/auditor/comments/:id` | Yes (org) | Update comment status (`open`, `resolved`, `info`) with audit diff |
| GET | `/api/auditor/*` | Yes (org) | Auditor workspace views and CSV-injection-neutralized exports (paginated `limit` 1–100) |

---

## Audit Trail (Canonical: `/api/audit-trail/*`; Deprecated Alias: `/api/audit-logs/*`)

| Method | Path | Auth | Role | Description |
|--------|------|------|------|-------------|
| GET | `/api/audit-trail` | Yes (org) | — | Paginated audit log (`page >= 1`, `limit` 1–200, filters `entityType`, `action`, `search`, `dateFrom`, `dateTo`) |
| GET | `/api/audit-trail/stats` | Yes (org) | — | SQL-aggregated audit statistics |
| GET | `/api/audit-trail/verify-chain` | Yes (org) | `owner`, `admin` | Verify cryptographic HMAC-SHA256 hash-chain integrity across org audit logs (`?limit=1..1000`) |
| GET | `/api/audit-trail/:id` | Yes (org) | — | Retrieve single audit entry by ID |

---

## AI Services & Analytics

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/ai/health` | Yes | Cached circuit-breaker and provider key availability status (60s TTL; does not trigger live LLM probes) |
| GET | `/api/ai/models` | Yes | List configured AI models (`OPENAI`, `ANTHROPIC`, `GOOGLE`) and routing strategy |
| GET | `/api/ai/hub-insights` | Yes (org) | Aggregated org-scoped AI Hub stats, actionable insights, and prioritized compliance risks |
| POST | `/api/ai/generate-compliance-docs` | Yes (org) | Generate compliance documents (guardrail & residency enforced) |
| POST | `/api/ai/chat` | Yes (org) | Compliance chatbot (PII/secret redacted) |
| POST | `/api/ai/multimodal-chat` | Yes (org) | Multimodal vision + text chat (guardrail enforced) |
| POST | `/api/ai/analyze-document` | Yes (org) | Analyze document content |
| POST | `/api/ai/analyze-quality` | Yes (org) | Score document quality with recommendations |
| POST | `/api/ai/generate-insights` | Yes (org) | Compliance insights generation (guardrail enforced) |
| POST | `/api/ai/extract-profile` | Yes (org) | Extract company profile from text (guardrail enforced) |
| POST | `/api/ai/risk-assessment` | Yes (org) | AI-powered organizational risk assessment (guardrail enforced) |
| POST | `/api/analytics/risk-assessment` | Yes (org) | Analytics-scoped AI risk assessment |
| POST | `/api/analytics/compliance-analysis` | Yes (org) | AI compliance gap analysis |
| POST | `/api/analytics/analyze-compliance-gaps` | Yes (org) | Rule-based gap analysis |
| POST | `/api/analytics/analyze-document-quality` | Yes (org) | Score document quality |
| POST | `/api/analytics/compliance-chat` | Yes (org) | Analytics-scoped compliance chat (guardrails check both `message` and `context`) |

---

## Model Context Protocol (MCP) (`/api/mcp/*`)

All `/api/mcp/*` routes require `isAuthenticated` + `extractOrganizationContext`. Execution routes apply `aiLimiter`, enforce per-tool `30s` timeouts, isolate external tools onto dedicated per-tool circuit breakers, and require `organizationId` across all internal/advanced tools.

### JSON-RPC 2.0 MCP Endpoint

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/mcp/rpc` | Yes (org) | Standard JSON-RPC 2.0 MCP endpoint (`protocolVersion: "2024-11-05"`). Supported methods: `initialize`, `ping`, `notifications/initialized`, `tools/list`, `tools/call` |

### REST Tool & Agent Management Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/mcp/tools` | Yes (org) | List all registered MCP tools and parameter documentation |
| GET | `/api/mcp/tools/:name` | Yes (org) | Get documentation for a single registered tool |
| POST | `/api/mcp/tools/:name/execute` | Yes (org) | Execute a single tool directly (`{ parameters, context? }`) |
| POST | `/api/mcp/tools/batch` | Yes (org) | Batch tool execution (`{ executions: [...] }`, max 10 items; pre-validates all items before executing item 1) |
| GET | `/api/mcp/agents` | Yes (org) | List registered MCP agents and capabilities |
| GET | `/api/mcp/agents/:id` | Yes (org) | Get agent configuration and available tools |
| POST | `/api/mcp/agents/:id/execute` | Yes (org) | Execute a multi-turn agent request (`prompt` <= 10,000 chars, max 10 attachments <= 500K chars each / 1M total) |
| POST | `/api/mcp/agents/:id/clear` | Yes (org) | Clear caller's conversation history for an agent |
| GET | `/api/mcp/health` | Yes (org) | MCP tool registry and agent client operational status |

---

## Gap Analysis, Controls, Risks, Vendors & Questionnaires

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/gap-analysis` | Yes (org) | List gap analysis reports (paginated) |
| GET | `/api/gap-analysis/reports` | Yes (org) | List reports (alias, paginated) |
| GET | `/api/gap-analysis/reports/:id` | Yes (org) | Report details + batched remediation recommendations |
| GET | `/api/gap-analysis/:framework` | Yes (org) | Reports filtered by framework (paginated) |
| POST | `/api/gap-analysis` | Yes (org) | Start async gap analysis (`202 Accepted`, `Idempotency-Key` supported) |
| POST | `/api/gap-analysis/generate` | Yes (org) | Start async gap analysis (`202 Accepted`, `Idempotency-Key` supported) |
| PATCH | `/api/gap-analysis/recommendations/:id` | Yes (org) | Update recommendation status |
| GET | `/api/controls/approvals` | Yes (org) | List org-scoped pending control approvals (paginated) |
| POST | `/api/controls/:id/approve` | Yes (org: `owner`/`admin`/`compliance_officer`) | Approve or reject a control with audit diff |
| GET / POST / PATCH / DELETE | `/api/risks/*` | Yes (org) | Org-scoped risk register & policy-sync proposals (Zod-validated, paginated) |
| GET / POST / PATCH / DELETE | `/api/vendors/*` | Yes (org) | Org-scoped vendor GRC & vendor questionnaires (Zod-validated, paginated) |
| GET / POST / DELETE | `/api/questionnaire-solver/*` | Yes (org) | AI spreadsheet questionnaire solver (`ExcelJS`/CSV, CSV-injection-neutralized downloads) |

### Framework Templates, Spreadsheets & Control Statuses (`/api/frameworks/*`)

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/frameworks/spreadsheet-templates` | Yes (org) | List framework spreadsheet templates with saved field overrides (`?framework=...&companyProfileId=...`; also available at `/:framework/spreadsheet-templates` and `/:framework/spreadsheet-templates/:companyProfileId`) |
| POST | `/api/frameworks/autofill` | Yes (org) | AI-autofill empty spreadsheet template fields from company profile (also available at `/:framework/autofill`) |
| POST / PATCH | `/api/frameworks/template-data` | Yes (org) | Persist manual spreadsheet template field updates (also available at `/:framework/template-data`) |
| GET | `/api/frameworks/:framework/control-statuses` | Yes (org) | Paginated framework control statuses (`limit` up to `500`; case-insensitive framework normalization) |
| PUT | `/api/frameworks/:framework/control-statuses/:controlId` | Yes (org) | Atomic upsert of a single control status |
| POST | `/api/frameworks/:framework/control-statuses/bulk` | Yes (org) | Atomic bulk upsert of framework control statuses |

---

## Next-Generation Compliance Engines

### OSCAL 1.1 Machine-Readable Standards
| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/oscal/ssp/generate` | Yes (org) | Generate NIST SP 800-53 or FedRAMP SSP in OSCAL 1.1 JSON/YAML |
| POST | `/api/oscal/validate` | Yes (org) | Validate an OSCAL 1.1 SSP payload via AJV JSON Schema |

### Living SSP & IaC Drift Detection
| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/drift/analyze` | Yes (org) | Detect drift between Terraform/CloudFormation code/state (with secret stripping) and active controls |

### Architecture Diagram Vision & Topology Extractor
| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/diagrams/analyze` | Yes (org) | Multimodal vision extraction of architecture subnets, boundaries & data flows (magic-byte validated, guardrail enforced) |

### Policy-as-Code (PaC) Synthesizer
| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/policy-as-code/synthesize` | Yes (org) | Synthesize validated OPA Rego rules, Terraform tests, and GitHub Actions gating workflows |

### Interactive Auditor Vault & Cryptographic Sign-Offs
| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/auditor-vault/export` | Yes (org) | Export self-contained, CSP-hardened HTML audit vault loaded from verified DB document/org records with SHA-256 evidence digests |
| POST | `/api/auditor-vault/sign` | Yes (org) | Create and cryptographically verify ECDSA / registered WebAuthn passkey signature manifest (`verified: true` only when signature verifies) |

### Gated Customer Trust Center
All Trust Center endpoints enforce `isAuthenticated` + `requireOrganization`:

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/trust-center/documents` | Yes (org) | List organization attested compliance reports, policies, and certifications |
| POST | `/api/trust-center/check-nda` | Yes (org) | Verify whether a buyer email has an active signed NDA for the organization |
| POST | `/api/trust-center/sign` | Yes (org) | Execute HMAC-signed buyer NDA agreement (`201 Created`) |
| GET | `/api/trust-center/downloads-audit` | Yes (org) | Audit ledger of gated document downloads with SHA-256 hashes |
| GET | `/api/trust-center/download/:id` | Yes (org) | Stream dynamically watermarked PDF (`?ndaId=...&type=file\|policy`, `X-Content-Type-Options: nosniff`; watermark-only, not AES-256 PDF password-encrypted) |

### AI Auditor "Digital Twin" Simulator
| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/api/digital-twin/simulate` | Yes (org) | Launch adversarial Auditor vs Admin multi-agent compliance simulation |
| GET | `/api/digital-twin/simulations` | Yes (org) | List historical simulation runs (paginated) |
| GET | `/api/digital-twin/simulations/:id` | Yes (org) | Retrieve simulation transcript, findings matrix, and mock-audit report |

---

## Repository, Evidence, Cloud Integrations & Storage

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/repository` | Yes (org) | List ingested repository snapshots (paginated) |
| POST | `/api/repository/upload` | Yes (org) | Upload repository ZIP (auth before Multer, streaming `yauzl`, blocks `.env`/`*.pem`/`*.key`, `Idempotency-Key` supported) |
| DELETE | `/api/repository/:id` | Yes (org) | Delete repository snapshot metadata and extracted files on disk |
| GET / POST / DELETE | `/api/evidence/*` | Yes (org) | Evidence upload, vision audit (path-confined + guardrail enforced), and control mappings (paginated) |
| GET / POST / DELETE | `/api/cloud/*` | Yes (org) | Google Drive / OneDrive OAuth integrations and sync |
| GET / POST / DELETE | `/api/connectors/*` | Yes (org) | SharePoint / Jira / Notion connectors (`safeFetch` SSRF-hardened, org-checked tokens) |
| GET / POST / DELETE | `/api/storage/*` | Yes (org) | File storage upload (MIME/extension/25MB allowlist blocking HTML/SVG/EXE) and `application/octet-stream` `attachment` downloads |
| POST | `/api/git-pr/*` | Yes (org) | Autonomous GitHub PR creator (encrypted PATs, `Idempotency-Key` supported) |
| POST | `/api/web-import/*` | Yes (org) | SSRF-hardened web crawler ingestion (`safeFetch`) |

---

## Administration (`/api/admin/*`)

| Method | Path | Auth | Role | Description |
|--------|------|------|------|-------------|
| GET / POST | `/api/admin/oauth-settings` | Yes | system admin | Platform OAuth configuration |
| GET / POST | `/api/admin/pdf-defaults` | Yes | system admin | Platform PDF export defaults |
| GET / PUT | `/api/admin/feature-flags` / `/:key` | Yes | admin | Inspect and update runtime feature flags (`ai.generation`, `connectors.sync`, `maintenance.readOnly`, `webCrawler`) |
| GET | `/api/admin/monitoring` | Yes | system admin | Platform monitoring telemetry |
| GET / POST / DELETE | `/api/admin/ldap/*` | Yes | system admin | LDAP / Active Directory settings (encrypted `bindPassword`, masked on GET) |
| GET / POST | `/api/admin/network-settings/*` | Yes | system admin | Network/TLS settings and org-scoped scrubbed diagnostic bundles |
| GET / POST | `/api/admin/directory-sync/*` | Yes (org) | `owner`, `admin` | Tenant Okta/Entra/HRIS directory sync config (encrypted `clientSecret`, masked on GET) |
| GET / DELETE | `/api/admin/cloud-integrations/*` | Yes (org) | `owner`, `admin` | Tenant-scoped cloud integration management |
| GET | `/api/admin/stats` | Yes (org) | `owner`, `admin` | Tenant-scoped admin statistics (`?scope=all` for system admins) |
| GET / POST / DELETE | `/api/roles/*` | Yes (org) | system admin / org `owner`, `admin` | Role seeding (system admin) and org-scoped user role assignments |

---

## Common Error Codes

| Code | HTTP Status | Meaning |
|------|------------|---------|
| `VALIDATION_ERROR` | 400 | Request body, query, or path parameters failed Zod validation |
| `UNAUTHORIZED` | 401 | Missing or expired authentication session |
| `FORBIDDEN` | 403 | Authenticated but insufficient role/permission |
| `ORG_ACCESS_DENIED` | 403 | Requested `X-Organization-Id` is not authorized for the caller |
| `MFA_VERIFICATION_EXPIRED` | 403 | High-risk action requires fresh MFA verification |
| `NOT_FOUND` | 404 | Resource does not exist or belongs to another organization |
| `CONFLICT` | 409 | Duplicate resource, state conflict, or `Idempotency-Key` payload mismatch |
| `RATE_LIMIT_EXCEEDED` | 429 | Request rate limit exceeded |
| `INTERNAL_ERROR` | 500 | Unexpected server error (sanitized in production) |
| `NOT_IMPLEMENTED` | 501 | Optional integration or capability not configured |

---

## Interactive Documentation

Swagger UI (`/api-docs`) and the raw OpenAPI 3.1 JSON document (`/api-docs.json`) are enabled automatically in development (`NODE_ENV=development`) and disabled by default in production unless `ENABLE_SWAGGER=true` is explicitly set. See [OPENAPI.md](OPENAPI.md) for details.
