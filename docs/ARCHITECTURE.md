# CyberDocGen Architecture Documentation

> **Canonical Reference:** This document is the authoritative technical architecture specification for `cyberdocgen@2.4.0` (superseding historical snapshots under `docs/archive/`). See [DIAGRAMS.md](DIAGRAMS.md) for visual diagrams and [API_ENDPOINTS.md](API_ENDPOINTS.md) for the HTTP & MCP endpoint reference.

---

## System Overview

CyberDocGen (`cyberdocgen@2.4.0`) is a dual-mode (local-first desktop and multi-tenant cloud) Governance, Risk, and Compliance (GRC) platform built as a TypeScript monorepo. It supports **ISO 27001:2022**, **SOC 2 Type II**, **FedRAMP Moderate & High**, and **NIST SP 800-53 Rev. 5** workflows including AI-assisted document generation, gap analysis, OSCAL 1.1 System Security Plan (SSP) synthesis, Infrastructure-as-Code (IaC) drift detection, Policy-as-Code synthesis, multimodal evidence review, Customer Trust Center portals, and tamper-evident audit logging.

---

## Architecture Components

### Frontend Architecture
- **Framework**: React `18.3.1` with TypeScript `5.9.x` (`^5.9.3`)
- **Build Tool**: Vite `6.4.x` (`^6.4.2`) with manual vendor chunking (all production chunks `< 250 KB`, enforced via `scripts/check-bundle-size.ts`) and optional `rollup-plugin-visualizer` (`ANALYZE=true`)
- **UI Library**: Radix UI primitives with shadcn/ui components and Tailwind CSS `3.4.x`
- **State Management & Forms**: TanStack React Query (`@tanstack/react-query`) for server state, React Hook Form + Zod for client validation, `apiRequest()` with CSRF & structured error envelope parsing (`client/src/lib/queryClient.ts`, `client/src/lib/errorFormatter.ts`)
- **Internationalization & Accessibility**: `i18next` + `react-i18next` (`client/src/i18n/`), locale-aware date/time formatting, `<MotionConfig reducedMotion="user">`, `:focus-visible` outlines, and WCAG contrast utilities
- **Routing**: Wouter with lazy-loaded route modules and route-scoped `<ErrorBoundary>` recovery
- **Framework Unification**: Shared `<ComplianceFrameworkPage />` (`client/src/components/ComplianceFrameworkPage.tsx`) powering ISO 27001, SOC 2, FedRAMP, and NIST pages with DB-persisted optimistic control updates
- **Pure-TS Shared Contracts**: Browser code imports DTO types from `shared/types/schema.ts` with zero `drizzle-orm` runtime imports in the client bundle

### Backend Architecture
- **Package & Runtime**: `cyberdocgen@2.4.0`, Node.js `>=22.12.0` (Node 22 LTS), Express `4.22.x` (`^4.22.3`), TypeScript `5.9.x` (`^5.9.3`)
- **Application Factory & Entrypoints**:
  - `server/app.ts` — canonical Express app factory (`createApp()`, `initializeApp()`), ordered middleware & provider bootstrap, fail-fast crash handlers, and centralized graceful shutdown coordinator
  - `server/index.ts` — standalone HTTP server entrypoint preloading `server/instrument.ts` before Express/HTTP/DB modules; automatically listens on standalone Node/Docker/Kubernetes/Electron runtimes (whenever not running inside Firebase Cloud Functions)
  - `server/firebase.ts` — isolated optional Firebase Cloud Functions v2 `onRequest` adapter (`createFirebaseApiHandler`)
- **ORM & Schema**: Drizzle ORM `0.45.2` (`^0.45.2`) managing **76 canonical tables** across `shared/schema.ts`, `shared/schema/vectors.ts`, and `shared/schema-migrations.ts` with **194 indexes** (verified via `npm run db:validate-parity` / `scripts/validate-schema-parity.ts`)
- **Storage & Repository Layer**: Composition facade (`server/storage.ts`) orchestrating **23 domain repositories** (`server/repositories/*Repository.ts`) with shared pagination normalization, transaction helpers, and constant-time comparisons (`server/repositories/utils.ts`)
- **API Route Layer**: **60 route modules** (58+ core and domain routers under `server/routes/`, including `server/routes/ai/`, `server/routes/privacy.ts`, and `server/routes/auditorComments.ts`) mounted by `server/routes.ts` with `/api/v1/*` prefix support and `API-Version: 1` response headers
- **Provider Abstractions (`server/providers/`)**:
  - Database: `PostgresDbProvider` (cloud) / `PgliteDbProvider` (local desktop) via shared handle registry (`server/providers/db/registry.ts`)
  - Object Storage: `CloudStorageProvider` (GCS via `objectStorageService` with circuit breaker and HEAD metadata) / `LocalFsStorageProvider` (async `fs.promises` with `path.relative` + `realpath` symlink confinement)
  - Secrets: `EnvironmentSecretsProvider` (cloud, with KMS backend hook `IKmsSecretsBackend`) / `WindowsCredManSecretsProvider` (local desktop, with Electron `safeStorage` delegate hook `ILocalSecretsDelegate`)
  - Authentication: Enterprise email/password + TOTP MFA, Microsoft Entra ID OIDC/PKCE (`EntraIdAuthProvider`), Replit OIDC, LDAP/Active Directory, and loopback-only `LocalAuthBypassProvider` (desktop)

---

## Dual-Mode Database Architecture

CyberDocGen runs two PostgreSQL-compatible engines from the same Drizzle schema and byte-identical migrations (`server/migrations/postgres/` and `server/migrations/pglite/`). Legacy SQLite (`SqliteDbProvider` and `server/migrations/sqlite/`) has been retired.

| Aspect | Cloud Mode (`DEPLOYMENT_MODE=cloud`) | Local / Desktop Mode (`DEPLOYMENT_MODE=local`) |
|---|---|---|
| **Provider** | `PostgresDbProvider` (`server/providers/db/postgres.ts`) | `PgliteDbProvider` (`server/providers/db/pglite.ts`) |
| **Engine & Driver** | Managed PostgreSQL 16+ via `pg.Pool` + `drizzle-orm/node-postgres` | Embedded WASM PGlite (`@electric-sql/pglite`) + `drizzle-orm/pglite` |
| **Connection Pooling** | Configurable `PG_POOL_MAX` (default `20`), `idleTimeoutMillis: 30000`, `connectionTimeoutMillis: 5000`, `statement_timeout: 30000`, `idle_in_transaction_session_timeout: 30000`, TLS (`sslmode=require`) | Direct in-process WASM boundary (`pgdata/` under user data directory) |
| **Migrations** | Drizzle migrations guarded by `pg_advisory_lock(8842109)` / `pg_advisory_unlock` (also runnable via K8s pre-deploy migration Job) | Official `drizzle-orm/pglite/migrator` (`drizzle.__drizzle_migrations`) with automatic bridge from legacy `public._migrations` |
| **Vector Search** | `pgvector` extension (`embedding_model` and `embedding_version` metadata tagged per vector) | Bundled PGlite `pgvector` (`dist/vector.tar.gz`) with dimension/space compatibility checks |
| **Multi-Tenant Defense** | Application-layer `organizationId` scoping + PostgreSQL Row-Level Security (RLS) via `public.current_app_organization_id()` across 25 multi-tenant tables | Single-user local workstation isolation with org-scoped queries |
| **Audit Immutability** | `BEFORE UPDATE OR DELETE` trigger (`prevent_audit_log_mutation`) on `audit_logs` (with `app.audit_archive_bypass` escape hatch for sealed archival) | Same trigger applied by `0001_enterprise_hardening.sql` |
| **Backup & Restore** | Managed PostgreSQL snapshots / WAL archiving | `CHECKPOINT` + `pg.dumpDataDir('gzip')` (`.tar.gz`) + SHA-256/HMAC `.integrity.json` sidecar verification + atomic staged swap with rollback |
| **Retry Policy** | `executeWithRetry()` retries transient SQLSTATE/network errors only with capped exponential backoff + full jitter (never retries `22xxx`/`23xxx`/`42xxx`/`28xxx`/`0Axxx`) | Same transient retry classification |

---

## AI Services & MCP Architecture

### Multi-Model Orchestration
`server/services/aiOrchestrator.ts` coordinates model routing (`modelRoutingPolicyService`), token budget enforcement (`tokenBudgetService`, fail-closed in production via `TOKEN_BUDGET_FAIL_CLOSED`), prompt template versioning (`promptTemplateRegistry`), and shared SDK clients (`server/services/aiClients.ts`, 60s timeout via `AI_CLIENT_TIMEOUT_MS`, `maxRetries: 2`):

| Provider | Primary Model (Default) | Fallback Model (Default) | Env Overrides |
|---|---|---|---|
| **Google Gemini** (`@google/genai`) | `gemini-2.5-pro` | `gemini-2.5-flash` | `GEMINI_PRO_MODEL`, `GEMINI_FLASH_MODEL` |
| **OpenAI** (`openai`) | `gpt-5.4` | `gpt-5-mini` | `OPENAI_PRIMARY_MODEL`, `OPENAI_FALLBACK_MODEL` |
| **Anthropic** (`@anthropic-ai/sdk`) | `claude-sonnet-4-6` | `claude-opus-4-6` | `ANTHROPIC_PRIMARY_MODEL`, `ANTHROPIC_FALLBACK_MODEL` |

### Fail-Closed AI Guardrails & Egress Controls
- **Pre- and Post-Generation PII/Secret Redaction (`server/services/aiGuardrailsService.ts`)**: `detectAndRedactPII()` detects and redacts HIPAA Safe Harbor identifiers (SSNs, DOBs, MRNs, ICD-10 codes, street addresses, emails, phones, IBANs, IPv4/IPv6) and credentials/secrets (`sk-ant-*`, `sk-*`, `AIza*`, `AKIA/ASIA*`, `ghp_*`/`github_pat_*`, JWTs, PEM private keys) **before** any text leaves the server.
- **Opt-In Moderation**: External OpenAI Moderation API calls are disabled by default (`ENABLE_OPENAI_MODERATION=true` or explicit `allowOpenAIModeration` opt-in), receive **only** redacted text (`piiResult.sanitized` / `sanitizedResponse`), and are protected by a 3s `AbortSignal.timeout` and `circuitBreakers.openai`.
- **Residency, BAA/ZDR & Air-Gap Egress Gate (`enforceAIEgressPolicy`)**: Enforces `AIR_GAP_MODE=true`, HIPAA BAA/ZDR requirements, FedRAMP boundary constraints, and organization data residency policies (`dataResidencyService.validateRegion()`) prior to external LLM invocation.
- **Health Checks**: `GET /api/ai/health` requires authentication and returns TTL-cached (`60s`) circuit-breaker and API-key availability state rather than firing live LLM completions on every request.
- **Circuit Breakers & Bulkheads (`server/utils/circuitBreaker.ts`)**: Provider circuit breakers (`openai`, `anthropic`, `gemini`, `cloudStorage`) pass `AbortSignal` timeouts, clear timers in `finally`, enforce `maxHalfOpenRequests = 1`, ignore non-transient 4xx client errors (except `408`/`429`), and isolate external MCP tools onto dedicated per-tool breakers via `getOrCreateBreaker('mcp:' + name)` so failing external tools never trip `circuitBreakers.openai`.

### Model Context Protocol (MCP) Integration
CyberDocGen exposes both a **JSON-RPC 2.0 MCP compatibility endpoint** and **REST agent/tool management endpoints** under `/api/mcp` (`server/mcp/server.ts`), all guarded by `isAuthenticated`, `extractOrganizationContext`, and `aiLimiter` on execution routes:

- **JSON-RPC 2.0 Endpoint**: `POST /api/mcp/rpc` implementing `initialize`, `ping`, `notifications/initialized`, `tools/list`, and `tools/call` (protocol version `2024-11-05`).
- **REST Endpoints**: `GET /api/mcp/tools`, `GET /api/mcp/tools/:name`, `POST /api/mcp/tools/:name/execute`, `POST /api/mcp/tools/batch` (up-front two-phase validation of all items before executing item 1, max 10 items), `GET /api/mcp/agents`, `GET /api/mcp/agents/:id`, `POST /api/mcp/agents/:id/execute`, `POST /api/mcp/agents/:id/clear`, and `GET /api/mcp/health`.
- **Multi-Tenant & Memory Isolation**: Every internal and advanced MCP tool requires `context.organizationId` and executes org-scoped queries; `AgentClient` shares `aiClients.ts` + `circuitBreakers`, serializes concurrent turns per `conversationId`, and bounds `activeConversations` (`LRUCache`, max 500, 30m TTL) and `rateLimitTracking` (`LRUCache`, max 5000).

---

## Security Architecture & Honest Cryptographic Attestations

### Defense-in-Depth Middleware Stack
1. **Security Headers (`server/middleware/security.ts` + `server/static.ts`)**: Strict CSP with per-request `res.locals.cspNonce` injected into `index.html`, HSTS, `X-Frame-Options`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy` applied uniformly across HTML and API routes (no dot-path bypass).
2. **Correlation Tracing (`server/middleware/tracing.ts` + `server/utils/requestContext.ts`)**: Populates `AsyncLocalStorage<RequestContext>` with `requestId`, `traceId`, `spanId`, `userId`, and `organizationId`; propagates W3C `traceparent` and `X-Request-ID`.
3. **Rate Limiting**: Tiered `generalLimiter`, IP + account `authLimiter`, `aiLimiter`, and `generationLimiter` (configured via `RATE_LIMIT_WINDOW_MS` / `RATE_LIMIT_MAX`).
4. **Body Parsing & Threat Detection**: `express.json`/`express.urlencoded` execute **before** `threatDetection` (with bounded 16 KB inspection and stateless non-`/g` regexes) and `validateRequest`.
5. **API Versioning & Strict CORS**: `/api/v1/*` rewrite with `API-Version: 1`; in production cloud mode, `ALLOWED_ORIGINS` is required (defaults to `origin: false` when unset; no wildcard third-party origins).
6. **Sessions & CSRF**: PostgreSQL-backed sessions (`connect-pg-simple` sharing `pg.Pool` with seconds-based TTL, idle & absolute timeouts, and `req.session.regenerate()` on login/SSO callbacks) + double-submit session-bound CSRF verified with `crypto.timingSafeEqual` (including on logout routes).
7. **SSRF & Egress Control (`server/middleware/egressControl.ts`)**: `ipaddr.js`-backed CIDR filtering (IPv6 bracket stripping, IPv4-mapped IPv6 normalization, blocking RFC 1918, loopback, link-local, CGNAT, ULA, and cloud metadata endpoints) + DNS-pinned `safeFetch()` with manual redirect re-validation used across Jira, web crawler, and website extraction services.
8. **RBAC & Multi-Tenancy (`server/replitAuth.ts`, `server/middleware/multiTenant.ts`)**: Fail-closed `extractOrganizationContext` (`403 ORG_ACCESS_DENIED` on unauthorized `X-Organization-Id`), bounded 30s LRU membership cache, `requireSystemAdmin()` for platform endpoints, and `requireOrganizationRole(...)` / `requirePermission(...)` scoped strictly to `(userId, organizationId)`.
9. **MFA Enforcement (`server/middleware/mfa.ts`, `server/services/mfaService.ts`)**: Fail-closed `enforceMFATimeout`, expanded `HIGH_SECURITY_ROUTES`, TOTP time-step replay prevention, `scrypt`-hashed backup codes, and mandatory verified MFA prior to overwriting enrolled TOTP secrets.
10. **Canonical Error Handling (`server/utils/errorHandling.ts`)**: Single `globalErrorHandler` mounted last in `server/app.ts` emitting `{ success: false, error: { code, message, requestId, details? } }` and sanitizing internal 5xx details in production.

### Cryptographic Controls & Accurate Attestation Boundaries
CyberDocGen documents its cryptographic guarantees strictly as implemented:
- **Field-Level Encryption (`server/services/encryption.ts`)**: AES-256-GCM with 12-byte random IVs, 16-byte authentication tags, and AAD binding (`classification` + context) keyed by `ENCRYPTION_KEY`; separate HMAC signing key (`DATA_INTEGRITY_SECRET`) and audit chain key (`AUDIT_LOG_SECRET`); keyed HMAC-SHA256 `hashForIndexing()`. Sensitive DB credentials (LDAP bind passwords, directory-sync client secrets, GitHub PATs, cloud OAuth tokens) are encrypted via `DataClassification.RESTRICTED`; plaintext TOTP `qrCodeUrl` values are never persisted in the database.
- **E-Signature Seals & Hardware Key Hooks**: By default, document signature envelopes emit `SoftwareHMAC:` seals (not hardware TPM 2.0 HSM attestations). Organizations requiring hardware-backed sealing can integrate an external HSM/KMS via the `HSM_PROVIDER` / `IKmsKeyStore` extension points (`server/services/encryption.ts`, `server/services/keyRotationService.ts`).
- **WebAuthn / Cryptographic Sign-Offs (`server/services/webauthnSignoffService.ts`)**: Signature manifests are marked `verified: true` **only** when cryptographically verified against a supplied public key or registered `passkeyCredentials` record; unverified payloads are explicitly marked `verified: false`.
- **PDF Document Security (`server/services/pdfSecurityService.ts`, `server/services/trustCenterService.ts`)**: Trust Center and secured PDF downloads apply dynamic per-buyer text watermarks ephemerally in memory / per-request UUID temp files and report `encryptionLevel: 'NONE_WATERMARK_ONLY'` and `passwordProtected: false`. Native AES-256 PDF password encryption is **not** performed by `pdf-lib`.
- **Standalone Auditor Vault (`.html`) (`server/services/auditorVaultService.ts`)**: Exports a self-contained, XSS-escaped HTML package with a strict per-export nonce `<meta http-equiv="Content-Security-Policy">`, authoritative DB-loaded document/organization metadata, SHA-256 evidence digests, and verifiable signature metadata. The exported HTML file is **not** an encrypted archive.
- **Tamper-Evident Audit Chain (`server/services/auditService.ts`, `server/repositories/auditRepository.ts`)**: Serialized per-organization HMAC-SHA256 hash chain (`pg_advisory_xact_lock` + in-process mutex inside `db.transaction()`) signing all 13 forensic columns via deterministic `stableStringify`, verified in constant time via `GET /api/audit-trail/verify-chain`, and protected from mutation/deletion by the `prevent_audit_log_mutation` DB trigger.

---

## Observability, Resilience & Graceful Shutdown

- **OpenTelemetry Preload**: `server/instrument.ts` initializes `@opentelemetry/sdk-node` with `OTLPTraceExporter` (`@opentelemetry/exporter-trace-otlp-http`) before Express/HTTP/DB modules load whenever `OTEL_EXPORTER_OTLP_ENDPOINT` is configured (no-op in production when unset or `SKIP_TELEMETRY=true`).
- **Prometheus Metrics & Alerting**: `server/monitoring/metrics.ts` integrates `prom-client` (`collectDefaultMetrics`, `http_request_duration_seconds`, `http_requests_total`, `ai_request_duration_seconds`, `db_query_duration_seconds`, `storage_operations_total`) with bounded normalized route cardinality. `GET /metrics` serves Prometheus text exposition by default (`?format=json` or `Accept: application/json` for JSON), protected via session auth or constant-time `METRICS_API_KEY` (`x-metrics-key` / `Authorization: Bearer`). Scraped by `monitoring/prometheus.yml` with alert rules in `monitoring/alerts.yml` (`HighErrorRate`, `HighLatencyP95`, `DbPoolSaturation`, `AuditChainFailure`, `MemoryPressure`, `PodRestartLoop`, `AiCircuitBreakerOpen`).
- **Error Tracking & RUM**:
  - Backend Sentry (`@sentry/node@10.54.0`) wired via `setupSentryExpressErrorHandler(app)` with header/cookie/body scrubbing; optional Google Cloud Error Reporting (`server/monitoring/googleCloud.ts`) mounted after routes.
  - Frontend Sentry (`@sentry/react@10.54.0`) initialized from runtime `GET /api/config` (`sentryDsn`, `appVersion`, `environment`) with PII scrubbing; Web Vitals RUM reported via `POST /api/telemetry/web-vitals`.
- **Structured Logging**: `server/utils/logger.ts` integrates `server/utils/logSanitizer.ts` for uniform PII/secret redaction, auto-injects `AsyncLocalStorage` (`requestId`/`traceId`/`organizationId`), emits pure JSON to stdout/stderr in containers, and keeps `DailyRotateFile` enabled only in local desktop mode or opt-in. Disk monitoring runs separately in `server/monitoring/diskMonitor.ts` via native Node 22 `fs.promises.statfs()`.
- **Health Probes**:
  - `GET /live` — lightweight process liveness probe (`200`)
  - `GET /ready` — readiness probe checking `shuttingDown`, DB connectivity, storage availability, and completed migrations (`200` ready / `503` not ready)
  - `GET /health` — detailed health summary (`200` for `healthy`/`degraded`, `503` for `unhealthy`)
- **Centralized Graceful Shutdown (`server/app.ts`)**: Handles `SIGTERM`, `SIGINT`, and Electron IPC `{ type: 'shutdown' }` by immediately setting `/ready` to `503`, stopping schedulers (`retentionSchedulerService`) and monitors (`diskMonitor`, `alertingService`), draining HTTP connections (25s timeout + `closeIdleConnections()`), closing database connections, shutting down OpenTelemetry and Sentry, and flushing logs.
- **Feature Flags & Kill Switches (`server/config/featureFlags.ts`)**: Runtime flags (`ai.generation`, `connectors.sync`, `maintenance.readOnly`, `webCrawler`) with `FF_*` env overrides and `maintenanceReadOnlyGuard`.

---

## Hosting & Deployment Topologies

| Topology | Entrypoint / Packaging | Database & Storage | Key Hardening Controls |
|---|---|---|---|
| **Docker & Docker Compose** | `Dockerfile` (`node:22.14.0-alpine`), `docker-compose.yml` / `docker-compose.prod.yml` (`postgres:16.8-alpine`) | Managed/Container PostgreSQL + GCS (`STORAGE_BUCKET`) | Non-root UID/GID `10001`, `read_only`, `tmpfs: [/tmp]`, `cap_drop: [ALL]`, `no-new-privileges`, `HEALTHCHECK` -> `/live`, `stop_grace_period: 30s`, `json-file` log rotation |
| **Kubernetes (`k8s/`)** | `k8s/deployment.yaml`, `hpa.yaml`, `pdb.yaml`, `migration-job.yaml`, `ingress.yaml`, `network-policy.yaml`, `external-secret.yaml.example` | Managed PostgreSQL + GCS | UID/GID `10001`, `RuntimeDefault` seccomp, `readOnlyRootFilesystem: true`, `automountServiceAccountToken: false`, HPA (3–12 replicas), PDB (`minAvailable: 2`), `startupProbe` + `preStop` sleep 5 + `terminationGracePeriodSeconds: 45`, pre-deploy migration Job (`pg_advisory_lock(8842109)`), restrictive egress `NetworkPolicy` |
| **Firebase Cloud Functions (Optional)** | `server/firebase.ts` (`export const api`) + `firebase.json` | Managed PostgreSQL + GCS | Thin `onRequest` adapter isolating `firebase-functions` from standalone Node/Docker/Electron builds |
| **Windows Electron Desktop** | `electron/main.ts`, `electron/preload.ts`, `electron-builder.yml` (Electron `45.8.x`) | Embedded PGlite WASM (`dist/*.wasm`, `dist/*.data`, `dist/vector.tar.gz`, `dist/migrations/pglite/`) + local FS | `contextIsolation: true`, `sandbox: true`, `nodeIntegration: false`, OS `safeStorage` encryption for `backend-secrets.json`, per-launch `LOCAL_IPC_TOKEN`, `read-file`/`write-file` IPC confined strictly to `<userData>/exports/` (with symlink checks), strict `new URL()` origin check on `will-navigate`, DevTools stripped in packaged builds |

### CI/CD Pipelines
- **GitHub Actions (`.github/workflows/ci.yml`, `docker-build.yml`, `cloud-validation.yml`)**: TypeScript checking (server, client, and `tsconfig.electron.json`), ESLint + `eslint-plugin-security`, Vitest unit/integration/accessibility suites, Playwright E2E, schema parity gate (`npm run db:validate-parity`), bundle-size budget check (`npm run test:size`), UI semantic link check, `npm audit --omit=dev --audit-level=high`, hard-failing `AGPL;SSPL` license gate, CycloneDX SBOM generation, Trivy CRITICAL/HIGH container scanning, and Cosign keyless image signing.
- **Cloud Build Pipelines**: `gcp/cloudbuild.yaml` (Artifact Registry + canary `--no-traffic` smoke check + promotion), `aws/buildspec.yml`, and `azure/pipeline.yaml`.

---

## Core Domain Services

- **Next-Gen Compliance Engines**: `oscalService` (AJV-validated NIST OSCAL 1.1 SSP JSON/YAML), `iacDriftService` (Terraform/HCL & `.tfstate` drift detection with secret stripping), `diagramArchitectureService` (Gemini Vision topology & NIST Section 9/10 extraction), `policyAsCodeService` (validated OPA Rego, Terraform tests, CI workflows), `auditorVaultService` (CSP-hardened HTML package + SHA-256 manifests), `trustCenterService` (gated NDA workflow + ephemeral watermarked PDF downloads), `digitalTwinService` (multi-agent Auditor vs Admin simulations).
- **Compliance & GRC Services**: `complianceGapAnalysis`, `documentAnalysis`, `qualityScoring`, `riskAssessment`, `questionnaireSolverService` (`ExcelJS`/CSV + pgvector RAG index), `repoParserService` (streaming `yauzl` zip extraction blocking `.env`/`*.pem`/`*.key`), `repoAnalysisService` (atomic `indexed` -> `analyzing` transition), `policySyncService` (org-scoped proposals), `gitPrCreatorService` (encrypted PATs + compensating branch rollback).
- **Privacy, Retention & Governance**: `dataRetentionService` (blocks `audit_logs` hard deletion, real `archiveBeforeDelete` JSONL + SHA-256 export), `dataRetentionAutomation` (PostgreSQL-persisted GDPR Art. 15/17/20 DSAR export & erasure), `dataResidencyService` (org-scoped geographic enforcement), `retentionSchedulerService` (in-process re-entrancy + PostgreSQL advisory lock deduplication).
- **Queue & Reliability**: `agentQueueService` (atomic `FOR UPDATE SKIP LOCKED` dequeue + stale-lock recovery + exponential backoff), `agentToolLoggerService` (tamper-evident HMAC ledger via `resolveAuditLogSecret()`), `alertingService` (deduplicated alerts + bounded `LRUCache`), `performanceService` (bounded `LRUCache` metrics), `resilientFetch` (shared keep-alive agents + `AbortSignal.timeout` + W3C trace propagation).

---

## Licensing

CyberDocGen is source-available software distributed under the **PolyForm Noncommercial License 1.0.0** (`PolyForm-Noncommercial-1.0.0`, see [LICENSE](../LICENSE)) for noncommercial use, with commercial licensing available under a separate Commercial License Agreement (see [COMMERCIAL_LICENSE.md](../COMMERCIAL_LICENSE.md)). Dependency license compliance is governed by [LICENSES_ALLOWED.md](../LICENSES_ALLOWED.md) and enforced in CI.
