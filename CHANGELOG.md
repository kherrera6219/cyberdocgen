# Changelog

All notable changes to CyberDocGen will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Enterprise Hardening & Bug-Sweep Remediation (Phases 1–5)

#### Security
- **Dependency & CVE Remediation**: Reduced production advisories from 75 to **2** upstream-blocked Zod v3→v4 advisories (`GHSA-mrhx-c7xc-m3w5` on `zod` and transitive `openai` peer, pending `drizzle-zod` v4 support) with **0 Critical CVEs** and a time-boxed CI audit waiver gate (review by 2027-06-30) in `.github/workflows/ci.yml`.
- **PostgreSQL 25-Table RLS & Immutable Audit Chain (`0001_enterprise_hardening.sql`)**: Enabled PostgreSQL Row-Level Security (`public.current_app_organization_id()`) across 25 multi-tenant tables, added the `prevent_audit_log_mutation` trigger blocking `UPDATE`/`DELETE` on `audit_logs`, serialized per-org HMAC-SHA256 hash chaining with monotonic timestamps inside transactions, and added constant-time `GET /api/audit-trail/verify-chain`.
- **Session, OAuth & MFA Hardening**: Switched `connect.sid` to `sameSite: 'lax'` with explicit `req.session.save()` prior to OAuth redirects (preserving Entra ID, Google Drive, OneDrive, and OIDC callbacks); enforced a two-step `pendingMfaUserId` MFA login flow (never populating `req.session.userId` prior to MFA verification and issuing a fresh session-bound CSRF token on challenge); fixed `requireMFAForHighRisk` and `middleware/mfa.ts` (`req.baseUrl + req.path`, local-mode bypass, non-MFA cloud user handling).
- **SSRF, ReDoS & Prototype-Pollution Defense**: Routed outbound fetches through DNS-pinned `safeFetch()` with `ipaddr.js` IPv4/IPv6/RFC1918/link-local/CGNAT/metadata CIDR blocking; replaced O(N²) regexes in `aiGuardrailsService.ts` with bounded linear-time patterns; eliminated prototype-pollution and prototype-lookup sinks across `iacDriftService`, `diagramArchitectureService`, `gitPrCreatorService`, `complianceMaturityRepository`, `sentry.ts`, `metrics.ts`, and `storage.ts`.
- **Telemetry & CSRF Boundaries**: Enforced a strict telemetry-prefix allowlist on `POST /api/health/metrics` (blocking `auditor_comment` and `dsar_deletion_request` spoofing with `400`); added explicit CSRF exemptions for public `POST /api/contact-messages` and `POST /api/telemetry/web-vitals` beacons alongside `/api/auth/enterprise/verify-mfa-login`; removed conflicting `<meta http-equiv="Content-Security-Policy">` from `client/index.html` and added configured `SENTRY_DSN` ingest origin dynamically to HTTP CSP `connect-src`.
- **Tenant & Credential Isolation**: Stripped encrypted OAuth tokens from `GET /api/cloud/integrations` and `/files`, scoped cloud integrations and `organization_fine_tuning` lookups strictly by `organizationId`, enforced document ownership on `POST /api/cloud/adobe/sign`, and made `trustCenterService.secureAndDownloadFile` fail closed on missing org or unapproved/soft-deleted documents.
- **Electron Desktop Sandbox & Secrets**: Protected desktop backend secrets (`ENCRYPTION_KEY`, `DATA_INTEGRITY_SECRET`, `AUDIT_LOG_SECRET`, `SESSION_SECRET`) via OS-backed `safeStorage`, enforced per-launch `LOCAL_IPC_TOKEN` verification with `crypto.timingSafeEqual`, confined renderer file IPC strictly to `<userData>/exports/` (supporting safe nested directories while blocking traversal/symlinks/protected `userData` dirs), and gated external navigation via safe `http:`/`https:` `shell.openExternal`.

#### Added
- **Dual-Mode PostgreSQL & PGlite Parity**: Added `PostgresDbProvider` with advisory-locked migrations (`pg_advisory_lock(8842109)`), full **76-table / 194-index** parity across PostgreSQL 16+ and embedded PGlite WASM (`npm run db:validate-parity`), and HMAC-signed gzip PGlite backups (`.tar.gz` + `.integrity.json` sidecar + atomic restore).
- **Observability Stack**: Single-mount OpenTelemetry OTLP tracing (`server/instrument.ts` + deduplicated `tracingRequestHandler`), `prom-client` Prometheus `/metrics` endpoint protected by `METRICS_API_KEY`, Sentry 10 (`@sentry/node` + `@sentry/react`) error reporting forwarded from `secureHandler`, and public Core Web Vitals RUM (`POST /api/telemetry/web-vitals`).
- **Phase 3 & 4 API Endpoints**:
  - `POST /api/local/shutdown` — loopback-only graceful local shutdown (verifying `LOCAL_IPC_TOKEN` when set) for `stop.bat` and desktop tooling.
  - `GET /api/ai/hub-insights` — org-scoped aggregated AI Hub statistics, insights, and prioritized compliance risks.
  - `/api/frameworks/spreadsheet-templates`, `/api/frameworks/autofill`, and `/api/frameworks/template-data` (query & path-param variants) wired to `frameworkSpreadsheetService`.
  - `GET /api/admin/feature-flags` and `PUT /api/admin/feature-flags/:key` wired to runtime `featureFlags` with `maintenanceReadOnlyGuard` mounted after `/api/v1` rewrite and `extractOrganizationContext`.
  - Native binary PDF (`pdf-lib`) and Office Open XML Word (`.docx` via `docx`) generation in `POST /api/export-document` and Export Center (with strict format validation rejecting unsupported formats such as `rtf`/`exe` with HTTP `400`).
- **Frontend Accessibility, i18n & Real API Wiring**: Added `i18next` / `react-i18next` framework, achieved **14/14** passing WCAG 2.1 AA `axe-core` tests, and wired `DocumentComments`, `export-center`, `document-versions` (real version diff API), `employee-portal` (real `doc.content` rendering during e-signing), and `/mfa-setup` (mounted in `AuthenticatedRouter`) to live backend endpoints.
- **Test Strengthening**: Rewrote theater test suites against production implementations, added targeted unit tests for `PostgresDbProvider`, validation utilities, and security headers, and added regression tests for `POST /api/health/metrics` allowlisting and `digitalTwinService`.

#### Changed
- **Strict TypeScript (`noImplicitAny: true`)**: Removed `"noImplicitAny": false` from `tsconfig.json` and achieved 0 TypeScript errors across `client/`, `server/`, `shared/`, and `tsconfig.electron.json`.
- **Canonical AI Model Catalog**: Standardized documentation and orchestration on Google Gemini (`gemini-2.5-pro` / `gemini-2.5-flash`), OpenAI (`gpt-5.4` / `gpt-5-mini`), and Anthropic (`claude-sonnet-4-6` / `claude-opus-4-6`), respecting caller-selected models in `POST /api/generate-document`.
- **SQLite Retirement**: Fully retired legacy SQLite / `better-sqlite3` runtime code and migrations in favor of dual-mode PostgreSQL 16+ and embedded PGlite WASM (`pgvector`).
- **Windows Event Log Opt-In**: Gated `WindowsEventLogService` registration behind `ENABLE_WINDOWS_EVENT_LOG=true` to eliminate ~3s non-admin Windows startup stalls and PowerShell `SecurityException` CLIXML stderr noise; refined IPv4 log sanitization to avoid redacting dotted software versions (`Version="1.1.0.1"`).
- **Electron Packaging & UX**: Emitted `dist/electron/package.json` (`{"type": "commonjs"}`) for CJS isolation under root `"type": "module"`, switched main window to native OS chrome (`frame: true`), wired bundled `build/icon.ico` to system tray, standardized canonical userData directory to `%APPDATA%\cyberdocgen` (with automatic migration from legacy `rest-express`), and wired `process.parentPort` graceful shutdown (including before `autoUpdater.quitAndInstall()`).
- **Docker & Kubernetes Hardening**: Aligned containers on non-root UID/GID `10001` without duplicate `chown -R` layer bloat (`Dockerfile`), made `Dockerfile.dev` read-only-rootfs compatible (`NPM_CONFIG_CACHE=/tmp/.npm`, direct `./node_modules/.bin/tsx`), separated K8s migration Job label (`app: cyberdocgen-migration`) from app `Service` selectors, deduplicated `LOCAL_SERVER`, and added optional `SENTRY_DSN` secret wiring in `k8s/deployment.yaml` and `k8s/secret.yaml.example`.
- **Honest Coverage Ratchet, Playwright E2E & Clean Test Hygiene**: Expanded automated suite to **191 test files / 1,760 passing Vitest tests**, ratcheted V8 coverage thresholds in `vitest.config.ts` to **`54%` lines, `54%` functions, `44%` branches, `53%` statements** across all production source files (`client/src/`, `server/`, `shared/`), stabilized **19/19** Playwright Chromium E2E tests (`auth.spec.ts`, `document-workflow.spec.ts`, `upload.spec.ts`), and automated cleanup of temporary `.pgdata-test-*` directories (`pretest`/`posttest` + `tests/globalTeardown.ts`).

#### Fixed
- **Backend Reliability & Runtime Bugs**: Fixed missing Drizzle `cloudFilesRelations` in `shared/schema.ts` resolving `GET /api/cloud/files` HTTP `500` (`Cannot read properties of undefined (reading 'referencedTable')`), fixed `digitalTwinService` SQL bug (`mockAudits.organizationId` → `companyProfiles.organizationId`), fixed `retentionSchedulerService` pooled advisory lock leak by using a dedicated checked-out client, fixed `server/index.ts` listener boot under `NODE_ENV=test` + `LOCAL_SERVER=true` (unblocking Playwright E2E in CI), fixed cloud `migrationsPath` resolution in Docker (`dist/migrations/postgres`), fixed GDPR erasure completeness (`cloudIntegrations`, `userOrganizations`, `roleAssignments`, marking immediate requests `completed`), added `.offset()` pagination to notifications, and added `NotFoundError` handling in `dataResidencyService`.
- **Frontend & API Contract Fixes**: Scoped `client/src/hooks/useAuth.ts` test short-circuit strictly to Vitest runtime (`__vitest_worker__` / `import.meta.env.VITEST`) instead of `NODE_ENV === "test"`, wired Word (`.docx`) export in `ExportCenter`, fixed `document-workspace` template generation target (`/api/documents/from-template`), fixed shared `AbortController` generation-job cancellation across routers and `includeContent=true` previews in `ai-doc-generator`, fixed `RiskHeatmap` (`useQueries` + `/control-statuses`), removed double-unwraps across `ControlPrioritizer`, `risk-register`, and `ObjectStorageManager`, fixed `ComplianceFrameworkPage` evidence mapping (`/api/evidence/mappings`) and >100-control pagination, fixed `user-profile` (`PATCH /api/profile/me`), fixed `admin-settings` (`GET /api/roles`), fixed `cloud-integrations` query-string filtering, fixed Service Worker (`sw.js`) cache isolation and `manifest.json` icons, and broke circular type imports in `profile-settings`.
- **ESLint Warning Burn-Down**: Eliminated hundreds of unused imports, unsafe regexes, restricted route-to-DB leaks, and dead files across `client/`, `server/`, `shared/`, `electron/`, `scripts/`, and `tests/`.

---

## [2.4.0] - 2026-05-24

### Added
- **NIST / FedRAMP OSCAL 1.1 Export & Validation Engine**: Bidirectional JSON & YAML System Security Plan (SSP) generation adhering strictly to NIST SP 800-53 Rev 5 and FedRAMP Moderate/High standards (`/api/oscal/*`).
- **Living SSP & IaC Drift Detection**: Real-time discrepancy detector analyzing Terraform source code and `.tfstate` files against documented compliance claims (`/api/drift/*`).
- **Multimodal Architecture Diagram-to-Graph Extractor**: Google Gemini Vision (`gemini-2.5-pro` / `gemini-2.5-flash`) engine extracting network topologies, boundaries, subnets, and generating NIST Section 9/10 narratives and Mermaid flowcharts (`/api/diagrams/*`).
- **Policy-as-Code (PaC) Synthesizer**: Automated compiler translating natural-language compliance prose into executable OPA Rego rules, `terraform test` assertions, and GitHub Actions gating workflows (`/api/policy-as-code/*`).
- **Interactive Auditor Vault & WebAuthn Sign-Offs**: Cryptographic SHA-256 evidence sealing, ECDSA / registered WebAuthn Passkey sign-offs, and self-contained zero-dependency CSP-hardened HTML audit vault exports (`/api/auditor-vault/*`).
- **Zero-Trust Multimodal Evidence Vision Auditor**: Direct image evidence ingestion with Gemini Vision audits, automated compliance verification verdicts, confidence meters, and visual insights.
- **Gated Customer Trust Center**: Attested compliance status portal featuring cryptographically sealed NDA attestation forms (HMAC-SHA256) and dynamically watermarked PDF downloads (`/api/trust-center/*`).
- **AI Auditor Digital Twin Debate Simulator**: Multi-turn interactive compliance simulation challenging and defending GRC posture, with visual readiness scoring progress charts and downloadable mock-audit reports (`/api/digital-twin/*`).
- **Real-Time Telemetry Violation Engine**: Real-time screening for compliance policy breaches auto-drafting comprehensive incident reports.
- **Multi-Provider AI Model Catalog**: Standardized on Google Gemini (`gemini-2.5-pro` / `gemini-2.5-flash`), OpenAI (`gpt-5.4` / `gpt-5-mini`), and Anthropic (`claude-sonnet-4-6` / `claude-opus-4-6`).

### Security & Hardening
- **PowerShell CLI Shell-Escape Protection**: Hardened message parameter parsing to escape double quotes (`\"`), eliminating shell execution syntax crashes during Windows Event Viewer piping.
- **Proxy-Aware Real Client IP Logging**: Implemented real client IP extraction via standard `x-forwarded-for` and `x-real-ip` headers, providing authentic audit trails for load-balancer VM/cloud deployments.
- **Upgraded Node.js 22 LTS Runtime**: Migrated all Dockerfiles, CI workflows, and package engines to Node.js v22 to satisfy strict native ABI package compatibility rules.
- **Embedded PGlite WASM with pgvector**: Replaced legacy SQLite with in-process PostgreSQL WASM and `pgvector` extension for 100% PostgreSQL compatibility and zero-dependency local desktop execution.

### Fixed
- **100% Page Reachability (42/42 Routes)**: Resolved ModeGate locks on `/organizations`, `/admin`, and `/cloud-integrations`; added informational and legal routes to `AuthenticatedRouter`; fixed audit trail and employee portal API route shadowing; verified 42/42 routes with 0 errors via automated Playwright sweeps.
- **Full Test Suite Baseline**: Expanded automated suite to 187 test files / 1,715 passing unit and integration tests plus 14 WCAG 2.1 AA accessibility tests.
- **Zero Linter and Compiler Errors**: Clean `tsc` strict and `eslint .` validation across all client, server, shared, and Electron packages.

---

## [2.3.0] - 2026-03-15 (Pre-2.4.0 Platform & Governance Milestone)

### Added
- **Personnel Sign-Off Portal & E-Signatures**: Offline-first policy acknowledgments logged with SHA-256/HMAC signature envelopes (`SoftwareHMAC:`) and type-in name verifications.
- **Winston Log Capping & Disk Telemetry**: Integrated `winston` and `winston-daily-rotate-file` logs (10MB / max 5 archives in local mode) and disk space monitoring via native Node 22 `fs.promises.statfs()`.
- **Identity Provider & HRIS Sync Configurations**: Self-contained directory-syncing configurators for Okta, Entra ID, Gusto, and Rippling with encrypted credentials.
- **Zero-Knowledge Embeddings & Agent Memory**: 1536-dimension vector embeddings and episodic agent memory queries in `pgvector`, plus SQL-based task queue (`agent_message_inbox`).
- **Evidence Pipeline & Control Mapping**: Real text extraction (PDF, DOCX, XLSX, TXT) via `pdf-parse`/`mammoth`, AI profile merge with Zod validation, and `evidence_control_mappings` API routes.
- **AI Governance & Retention Subsystems**: Versioned prompt template registry, model routing policy engine, output classification, token/cost budget enforcement, retention scheduler operations (`/api/health/retention`), evidence snapshot manifests, and signed backup sidecars (`.integrity.json`).
- **Validation & Release Tooling**: Added `npm run db:validate-parity`, `npm run sweep:phase`, `scripts/cloud-validation-sweep.ts`, `scripts/verify-windows-signatures.ps1`, `scripts/validate-windows-release-evidence.ts`, and `electron/local-backend-secrets.ts`.

### Changed
- Migrated Vitest environment routing to `test.projects` and hardened `prepare` script for production-only installs.
- Standardized NSIS installer customization (`installer.nsh`, `uninstaller.nsh`) and tag-gated Windows Authenticode release verification in CI.
- Updated Evidence Ingestion UI to read real server-side processing state from `/api/evidence`.

### Fixed
- Fixed local desktop startup in production builds, local secret bootstrapping, accessibility heading hierarchy, performance telemetry counter accuracy, and Docker build context (`scripts/`).

---

## [2.2.0] - 2026-01-19

### Added
- **Model Context Protocol (MCP) Testing**: Achieved >75% coverage for MCP components (`agentClient.ts`, `initialize.ts`, `toolRegistry.ts`).
- **API Route Testing**: Reached >75% coverage for core API routes (`documents.ts`, `gapAnalysis.ts`, `enterpriseAuth.ts`).
- **Complex Agent Simulation**: Implemented unit tests for multi-step agent execution loops and tool call handling.

### Fixed
- Fixed Vitest instrumentation issues masking coverage for MCP initialization and standardized audit logging mocks.

### Security
- Verified organization isolation and authentication boundaries across MCP test cases.

---

## [2.1.0] - 2026-01-18

### Added
- **Microsoft Entra ID SSO**: Full OIDC + PKCE integration for Enterprise authentication.
- **Windows Client Wrapper**: Native Electron shell for Windows desktop users with `validate-wack.ts` readiness checks.
- **Frontend Integration**: Added "Sign in with Microsoft" to the enterprise login portal.

### Security
- Implemented PKCE and organization tenant isolation for Microsoft Entra ID authentication flows.

---

## [2.0.2] - 2026-01-17

### Added
- Enhanced test coverage (783 passing tests) with backend service tests for `sessionRiskScoringService`, `validation`, `emailService`, and `documentTemplates`.
- RFC 4648 Base32 encoding for MFA secrets and deterministic keyed SHA-256 hashing for data indexing.

### Fixed
- Fixed 10 failing tests across encryption and MFA services and expanded sensitive field detection.

---

## [2.0.1] - 2026-01-17

### Changed
- Updated `zod-validation-error` from 3.5.4 to 5.0.0.

---

## [2.0.0] - 2026-01-17

### Added
- Database connection health checks, exponential backoff retry logic, authenticated MCP endpoints with organization context isolation, GDPR/CCPA data retention deletion workflows, and centralized `useStorage` error handling.

### Security
- Authenticated all MCP endpoints, enforced multi-tenant isolation, and added complete audit trails for data deletion operations.

---

## [1.1.0] - 2025-12-10

### Added
- Three-provider AI orchestration integrating OpenAI, Anthropic, and Google AI with automatic fallback.

---

## [1.0.0] - 2024-11-25

### Added
- Initial enterprise-grade compliance management platform with multi-framework document generation (ISO 27001:2022, SOC 2, FedRAMP, NIST 800-53 Rev 5), gap analysis, document workspace, MFA, RBAC, cloud storage integrations, audit trail, risk assessment, threat detection, rate limiting, and structured logging.

---

## [0.9.0] - 2024-11-15

### Added
- Phase 2 implementation completion, code organization cleanup, and enhanced AI orchestration and error handling.

---

## [0.8.0] - 2024-11-10

### Added
- Phase 1 completion: core compliance features, database schema design, API endpoint structure, and user authentication.

---

## [0.1.0] - 2024-10-01

### Added
- Initial project setup, basic project structure, core dependencies, and development environment configuration.

---

## Legend

- **Added**: New features
- **Changed**: Changes in existing functionality
- **Deprecated**: Soon-to-be removed features
- **Removed**: Removed features
- **Fixed**: Bug fixes
- **Security**: Security improvements

[Unreleased]: https://github.com/kherrera6219/cyberdocgen/compare/v2.4.0...HEAD
[2.4.0]: https://github.com/kherrera6219/cyberdocgen/compare/v2.2.0...v2.4.0
[2.2.0]: https://github.com/kherrera6219/cyberdocgen/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/kherrera6219/cyberdocgen/compare/v2.0.2...v2.1.0
[2.0.2]: https://github.com/kherrera6219/cyberdocgen/compare/v2.0.1...v2.0.2
[2.0.1]: https://github.com/kherrera6219/cyberdocgen/compare/v2.0.0...v2.0.1
[2.0.0]: https://github.com/kherrera6219/cyberdocgen/compare/v1.1.0...v2.0.0
[1.1.0]: https://github.com/kherrera6219/cyberdocgen/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/kherrera6219/cyberdocgen/compare/v0.9.0...v1.0.0
[0.9.0]: https://github.com/kherrera6219/cyberdocgen/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/kherrera6219/cyberdocgen/compare/v0.1.0...v0.8.0
[0.1.0]: https://github.com/kherrera6219/cyberdocgen/releases/tag/v0.1.0
