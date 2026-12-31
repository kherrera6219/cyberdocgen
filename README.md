<div align="center">

<img src="public/logo.svg" alt="CyberDocGen" width="80" />

# CyberDocGen

### AI-Powered GRC & Compliance Operating System

**Local-First Desktop · Multi-Tenant Cloud Ready · Multi-Framework · Enterprise-Grade**

[![CI Security Pipeline](https://github.com/kherrera6219/cyberdocgen/actions/workflows/ci.yml/badge.svg)](https://github.com/kherrera6219/cyberdocgen/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22%20LTS-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9%20Strict-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL](https://img.shields.io/badge/Schema-76%20Tables%20%7C%20194%20Indexes%20%7C%2025--Table%20RLS-4169E1?logo=postgresql&logoColor=white)](docs/ARCHITECTURE.md)
[![AI Engine](https://img.shields.io/badge/AI-Gemini%202.5%20%7C%20GPT--5.4%20%7C%20Claude%204.6-blueviolet)](#ai--llm-integration)
[![Tests](https://img.shields.io/badge/Tests-1%2C760%20Unit%20%7C%2014%20WCAG%20AA%20%7C%2019%20E2E-brightgreen)](#validation--quality-gates)
[![Security](https://img.shields.io/badge/Critical%20CVEs-0-success)](SECURITY.md)
[![NIST OSCAL](https://img.shields.io/badge/NIST-OSCAL%201.1-orange)](#1-oscal-11-machine-readable-export-engine)
[![License: PolyForm NC 1.0.0](https://img.shields.io/badge/License-PolyForm%20Noncommercial%201.0.0-blue)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20Desktop%20%7C%20Docker%20%7C%20Kubernetes-0078D4?logo=windows&logoColor=white)](docs/WINDOWS_DESKTOP_GUIDE.md)

---

*A dual-mode compliance platform (`cyberdocgen@2.4.0`) that runs local-first on your hardware with embedded PGlite WASM (`pgvector`) or scales in multi-tenant cloud environments on PostgreSQL 16+, Docker, and Kubernetes — hardened with strict TypeScript (`noImplicitAny: true`), 25-table Row-Level Security (RLS), and an immutable SHA-256/HMAC audit chain.*

</div>

---

## Enterprise Hardening at a Glance

| Dimension | Verified Baseline (`cyberdocgen@2.4.0`) |
|---|---|
| **Runtime & Type Safety** | Node.js 22 LTS (`>=22.12.0`), TypeScript `5.9.3` (`strict: true`, `noImplicitAny: true` across app & Electron) |
| **Database & Schema Parity** | **76** PostgreSQL tables, **194** indexes — **100% parity** across embedded PGlite WASM & PostgreSQL 16+ (`npm run db:validate-parity`) |
| **Multi-Tenant Security** | **25-table** PostgreSQL Row-Level Security (RLS), fail-closed RBAC & org scoping, immutable `audit_logs` trigger + SHA-256/HMAC chain |
| **Supply Chain & AppSec** | **0 Critical CVEs**, DNS-pinned IPv4/IPv6 SSRF protection (`ipaddr.js`), linear ReDoS-safe AI guardrails, non-root UID `10001` containers |
| **Quality & Accessibility** | **1,760** Vitest unit/integration tests (**191** suites; V8 ratchet `54/54/44/53%`) + **14/14** WCAG 2.1 AA (`axe-core`) + **19/19** Playwright E2E + bundle-size budgets |
| **AI Model Catalog** | Google (`gemini-2.5-pro` / `gemini-2.5-flash`), OpenAI (`gpt-5.4` / `gpt-5-mini`), Anthropic (`claude-sonnet-4-6` / `claude-opus-4-6`) |

---

## Visual Product Showcase

<div align="center">

### Executive Compliance Command Center
*Real-time compliance maturity dials, multi-framework status tracking, active risk posture, and audit velocity metrics.*
<img src="docs/screenshots/dashboard_overview.png" alt="Compliance Dashboard" width="95%" />

<br/><br/>

### AI Auditor "Digital Twin" Simulator
*Multi-agent adversarial debate engine pitting an AI Auditor against an AI Admin defending policies with real-time gap telemetry.*
<img src="docs/screenshots/ai_digital_twin.png" alt="AI Digital Twin Simulator" width="95%" />

<br/><br/>

### Gated Customer Trust Center
*Attested security portal featuring HMAC-signed NDA enforcement and dynamically watermarked PDF downloads.*
<img src="docs/screenshots/trust_center_portal.png" alt="Customer Trust Center Portal" width="95%" />

<br/><br/>

### Real-Time Document Workspace & Multi-Framework Authoring
*Audit-ready policy authoring, version control, native binary PDF (`pdf-lib`) & Word (`.docx`) export, and multi-model AI synthesis across SOC 2, ISO 27001, FedRAMP, and NIST.*
<img src="docs/screenshots/documents_workspace.png" alt="Document Workspace" width="95%" />

<br/><br/>

### Dynamic Gap Analysis & Control Coverage Matrix
*Automated control scoring, evidence-to-requirement tracing, and prioritized remediation roadmaps.*
<img src="docs/screenshots/gap_analysis.png" alt="Gap Analysis Matrix" width="95%" />

<br/><br/>

### Multi-Model AI Orchestrator
*Policy-driven model routing across Google Gemini (`gemini-2.5-pro` / `gemini-2.5-flash`), OpenAI (`gpt-5.4` / `gpt-5-mini`), and Anthropic (`claude-sonnet-4-6` / `claude-opus-4-6`).*
<img src="docs/screenshots/ai_orchestrator.png" alt="AI Orchestrator" width="95%" />

</div>

---

## Table of Contents

1. [What is CyberDocGen?](#what-is-cyberdocgen)
2. [Next-Generation Platform Capabilities](#next-generation-platform-capabilities)
3. [Key Features](#key-features)
4. [Architecture](#architecture)
5. [Technology Stack](#technology-stack)
6. [Deployment Modes & Quick Start](#deployment-modes--quick-start)
7. [Key Environment Variables](#key-environment-variables)
8. [AI & LLM Integration](#ai--llm-integration)
9. [API v1, OpenAPI & MCP Integration](#api-v1-openapi--mcp-integration)
10. [Observability & Health Probes](#observability--health-probes)
11. [Security & GDPR Privacy](#security--gdpr-privacy)
12. [Validation & Quality Gates](#validation--quality-gates)
13. [Documentation Map](#documentation-map)
14. [Contributing & Licensing](#contributing--licensing)

---

## What is CyberDocGen?

CyberDocGen (`cyberdocgen@2.4.0`) is a **Governance, Risk & Compliance (GRC) platform** combining multi-model AI orchestration with full-lifecycle compliance tooling. Built for security teams, compliance officers, DevSecOps engineers, and auditors, it generates, scores, reviews, and tracks compliance documentation across **ISO 27001:2022**, **SOC 2 Type II**, **FedRAMP Moderate & High**, and **NIST SP 800-53 Rev. 5**.

Run it **local-first** as a self-contained Windows Electron desktop application backed by embedded PGlite WASM (`pgvector` included), or deploy it in **multi-tenant cloud mode** on Docker / Kubernetes with managed PostgreSQL 16+, 25-table Row-Level Security (RLS), OpenTelemetry tracing, Prometheus metrics, and Sentry error reporting.

### Who is it for?

| Persona | Primary Use |
|---|---|
| **CISO / Security Executive** | Program-level compliance oversight, cryptographic sign-offs, risk register, policy lifecycle |
| **Compliance Officer** | Living SSP drift management, OSCAL 1.1 exports, gap analysis, GDPR DSAR & data residency controls |
| **Auditor** | Standalone CSP-hardened HTML auditor vault review, persisted Q&A comments, HMAC audit chain verification |
| **DevSecOps / Platform Engineer** | Policy-as-Code (OPA/Rego) synthesis, Terraform compliance tests, CI/CD gating |
| **Enterprise IT** | Active Directory / LDAP (LDAPS/StartTLS) authentication, Microsoft Entra ID SSO, directory sync, air-gapped desktop mode |

---

## Next-Generation Platform Capabilities

### 1. OSCAL 1.1 Machine-Readable Export Engine
- Generates **NIST SP 800-53 Rev. 5** and **FedRAMP Moderate/High** System Security Plans (SSPs) in **OSCAL 1.1 JSON and YAML** with AJV structural JSON Schema validation.
- **API Endpoints**: `POST /api/oscal/ssp/generate`, `POST /api/oscal/validate`.

### 2. Living SSP & IaC Drift Detection Engine
- Parses Terraform source code (`.tf`) and state files (`.tfstate`, stripping sensitive secret keys upon ingestion) with prototype-pollution-safe indexing to detect divergence from documented compliance baselines.
- **API Endpoints**: `POST /api/drift/analyze`.

### 3. Architecture Diagram-to-Graph & Boundary Extractor
- Uses **Google Gemini Vision** (`gemini-2.5-pro` / `gemini-2.5-flash`) to parse uploaded architecture diagrams (PNG, JPEG, WebP, SVG) with magic-byte validation and AI guardrail enforcement, extracting subnets, boundaries, Mermaid flowcharts, and NIST Section 9/10 narratives.
- **API Endpoints**: `POST /api/diagrams/analyze`.

### 4. Policy-as-Code (PaC) Synthesizer
- Translates natural-language cybersecurity policies into validated **Open Policy Agent (OPA) Rego** rules, `terraform test` assertions, and GitHub Actions gating workflows.
- **API Endpoints**: `POST /api/policy-as-code/synthesize`.

### 5. Interactive Auditor Vault & Cryptographic Sign-Offs
- **Cryptographic Approval Manifests**: Computes canonical SHA-256 document digests and verifies ECDSA / registered WebAuthn passkey signatures (`verified: true` only when cryptographically verified against a registered public key or passkey credential).
- **Self-Contained Auditor Package (`.html`)**: Exports a zero-dependency, XSS-escaped, CSP-hardened HTML package loaded from verified database records with SHA-256 evidence digests and interactive control review (note: the exported HTML file is self-contained and integrity-hashed, not an encrypted archive).
- **API Endpoints**: `POST /api/auditor-vault/export`, `POST /api/auditor-vault/sign`.

---

## Key Features

### Multi-Framework Documentation Engine
- Synchronous deterministic template generation (`POST /api/documents/from-template`), cancellable asynchronous multi-document AI batch generation (`POST /api/documents/generate` / `POST /api/generation-jobs` with shared `AbortController` cancellation), and framework spreadsheet autofill (`/api/frameworks/spreadsheet-templates`, `/api/frameworks/autofill`, `/api/frameworks/template-data`).
- Framework-aligned policy templates across **ISO 27001:2022**, **SOC 2 Type II**, **FedRAMP Moderate & High**, and **NIST SP 800-53 Rev. 5** with atomic version numbering, diff comparison, approvals, native binary PDF (`pdf-lib`) & Word (`.docx`) export, and policy acknowledgments.

### Gated Customer Trust Center Portal
- Organization-scoped compliance portal serving approved, non-deleted policies with HMAC-signed buyer NDAs, continuous download audit ledger, and dynamic per-buyer **PDF watermarking** (`pdfSecurityService` watermark overlays; native AES-256 PDF password encryption is not applied by `pdf-lib`).

### AI Auditor "Digital Twin" Simulator
- Multi-agent adversarial GRC simulation (`digitalTwinService`) pitting an AI Auditor against an AI Admin defending active organization policies, complete with readiness scoring and downloadable mock-audit findings reports.

### Enterprise Identity, RBAC & Privacy Controls
- **Authentication**: Enterprise email/password with two-step TOTP MFA (`pendingMfaUserId` -> `POST /api/auth/enterprise/verify-mfa-login`) and `scrypt`-hashed backup codes, OAuth-safe `sameSite: 'lax'` session cookies, tenant-allowlisted **Microsoft Entra ID** OIDC/PKCE, **LDAP / Active Directory** (RFC 4515 filter escaping + LDAPS/StartTLS), and multi-provider Directory Sync (Okta, Entra ID, Rippling, Gusto) with encrypted secrets.
- **Privacy & Compliance**: PostgreSQL-persisted **GDPR Art. 15/20 DSAR Export** (`GET /api/privacy/export`), transactional **GDPR Art. 17 Right-to-Erasure** (`POST /api/privacy/erasure`), organization-scoped **Data Residency Policies** (`/api/privacy/residency`), and serialized per-org **Tamper-Evident Audit Chain Verification** (`GET /api/audit-trail/verify-chain`).

### Local pgvector Semantic RAG, Accessibility & i18n
- Spreadsheet security questionnaire solver (`ExcelJS` / RFC-4180 CSV) backed by `pgvector` embeddings with model/version vector-space tagging.
- WCAG 2.1 AA accessibility verified by **14/14** `axe-core` tests, `i18next` / `react-i18next` internationalization framework, and runtime feature flags (`GET/PUT /api/admin/feature-flags`).

---

## Architecture

```mermaid
flowchart TD
    subgraph Client ["Client Layer (React 18.3 + Vite 6.4 + i18next + WCAG 2.1 AA)"]
        UI["Executive Dashboard · Trust Center · Document Workspace<br/>Digital Twin · Gap Analysis · Living SSP Drift · Auditor Vault"]
    end

    subgraph DesktopShell ["Optional Desktop Shell"]
        Electron["Electron 45 (OS safeStorage · LOCAL_IPC_TOKEN · parentPort Shutdown · exports/ Sandbox)"]
    end

    subgraph Backend ["Server & Services (Express 4.22 + TypeScript 5.9 Strict)"]
        App["server/app.ts (Security Headers · CSP Nonce · CSRF · RBAC · SSRF safeFetch)"]
        Routes["60+ Route Modules (/api/v1/*) + JSON-RPC 2.0 /api/mcp/rpc"]
        Orchestrator["AI Orchestrator (Linear PII/Secret Guardrails · Residency/BAA Gate · Circuit Breakers)"]
        Engines["OSCAL 1.1 · IaC Drift · Vision · PaC · Auditor Vault · Trust Center · GDPR DSAR"]
        Repos["23 Domain Repositories (server/storage.ts · 76 Tables / 194 Indexes)"]
    end

    subgraph Persistence ["Dual-Mode Database & Storage"]
        PGCloud["Cloud: Managed PostgreSQL 16+ (pg.Pool · 25-Table RLS · Audit Immutability Trigger)"]
        PGliteLocal["Local: Embedded PGlite WASM + pgvector (HMAC-Signed gzip Backups)"]
        Storage["GCS Cloud Storage or Confined Local Filesystem"]
    end

    subgraph Observability ["Observability"]
        Obs["OpenTelemetry OTLP · Prometheus /metrics · Sentry 10 · W3C traceparent"]
    end

    subgraph AIProviders ["AI Providers (Gated by Egress & Guardrails)"]
        Gemini["Google Gemini 2.5 Pro / Flash"]
        OpenAI["OpenAI GPT-5.4 / GPT-5-mini"]
        Claude["Anthropic Claude Sonnet 4.6 / Opus 4.6"]
    end

    Electron --> UI
    UI --> App
    App --> Routes
    Routes --> Orchestrator
    Routes --> Engines
    Routes --> Repos
    Orchestrator --> AIProviders
    Repos --> PGCloud
    Repos --> PGliteLocal
    Engines --> Storage
    App --> Obs
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the complete technical architecture reference.

---

## Technology Stack

| Layer | Technology | Purpose |
|---|---|---|
| **Runtime** | Node.js `>=22.12.0` (Node 22 LTS) | Server runtime |
| **Language** | TypeScript `5.9.3` (`strict: true`, `noImplicitAny: true`) | Strict type safety across client, server, shared, and Electron |
| **Frontend** | React `18.3.1` + Vite `6.4.x` + `i18next` | SPA with chunk size budgets & WCAG 2.1 AA compliance |
| **UI Primitives** | Radix UI + Tailwind CSS `3.4.x` | Accessible enterprise design system |
| **API Server** | Express `4.22.x` | Versioned REST (`/api/v1/*`) + OpenAPI 3.1 + MCP JSON-RPC 2.0 |
| **ORM & Schema** | Drizzle ORM `0.45.2` | **76** canonical tables, **194** indexes, pure-TS DTOs (`shared/types/schema.ts`) |
| **Database (Cloud)** | PostgreSQL 16+ (`pg.Pool`) | Multi-tenant cloud with 25-table RLS, advisory-locked migrations & immutable audit trigger |
| **Database (Local)** | PGlite WASM (`@electric-sql/pglite`) + `pgvector` | Zero-dependency embedded PostgreSQL engine for desktop/dev (legacy SQLite retired) |
| **Desktop Packaging** | Electron `45.8.x` + `electron-builder` | Native Windows desktop installer (`dist/release/CyberDocGen-Setup-2.4.0.exe`) |
| **AI Providers** | `@google/genai`, `openai`, `@anthropic-ai/sdk` | Multi-model orchestration with linear fail-closed PII/secret guardrails |
| **Observability** | OpenTelemetry OTLP + `prom-client` + Sentry `10.54.0` | Distributed tracing, `/metrics` Prometheus scrape, error tracking & Web Vitals RUM |
| **Testing** | Vitest `4.1.x` + Playwright `1.57.x` + `axe-core` | 1,760 unit/integration (191 suites), 14 a11y, 19 Playwright E2E, bundle-size & schema parity gates |

---

## Deployment Modes & Quick Start

| Mode | Infrastructure | Auth | Database | Best For |
|---|---|---|---|---|
| **Local Development** | `npm run dev` (Node.js 22 LTS) | Loopback local bypass / temp login | Embedded PGlite WASM + `pgvector` | Rapid local development with zero external DB setup |
| **Docker Compose** | `Dockerfile` / `Dockerfile.dev` + `docker-compose*.yml` (`node:22.14.0-alpine`, `postgres:16.8-alpine`) | Enterprise Email/MFA, LDAP/AD, or Entra ID | PostgreSQL 16+ | Containerized local testing & on-premises self-hosting |
| **Kubernetes (`k8s/`)** | HPA (3–12), PDB, `readOnlyRootFilesystem`, UID `10001`, dedicated `cyberdocgen-db-migrate` Job | Enterprise SSO (Entra ID / OIDC) + MFA | Managed PostgreSQL 16+ + GCS | Horizontally scalable multi-tenant cloud production |
| **Windows Electron Desktop** | `npm run build:win` / `npm run build:win:release` (Electron 45 + NSIS) | Loopback local bypass (`LOCAL_IPC_TOKEN`) | Embedded PGlite WASM + `pgvector` | Single-user, local-first, or air-gapped Windows workstations |

### Prerequisites
- Node.js `>=22.12.0` (Node 22 LTS) and npm `>=10.0.0`
- Git (and Docker / `kubectl` for container or Kubernetes deployments)

### 1. Local Development (`npm run dev`)
```bash
git clone https://github.com/kherrera6219/cyberdocgen.git
cd cyberdocgen
npm install
cp .env.example .env
npx tsx scripts/generate-encryption-key.ts   # Copy 64-char hex output into ENCRYPTION_KEY in .env
npm run dev
```
Open `http://localhost:5000` (Swagger UI is automatically available at `http://localhost:5000/api-docs` in development).

### 2. Docker Compose (`docker compose up`)
```bash
# Development stack (Dockerfile.dev with read-only rootfs + PostgreSQL 16.8)
docker compose up --build

# Hardened production stack (requires .env / shell secrets for DATABASE_URL, SESSION_SECRET,
# ENCRYPTION_KEY, DATA_INTEGRITY_SECRET, AUDIT_LOG_SECRET, ALLOWED_ORIGINS, BASE_URL)
docker compose -f docker-compose.prod.yml up --build -d
```

### 3. Kubernetes (`k8s/`)
```bash
kubectl apply -f k8s/namespace.yaml
# Provision cyberdocgen-secrets via External Secrets Operator (see k8s/external-secret.yaml.example)
kubectl apply -f k8s/configmap.yaml
kubectl apply -f k8s/migration-job.yaml   # Runs advisory-locked PG migrations before app rollout
kubectl wait --for=condition=complete job/cyberdocgen-db-migrate -n cyberdocgen --timeout=300s
kubectl apply -f k8s/deployment.yaml -f k8s/service.yaml -f k8s/pdb.yaml -f k8s/hpa.yaml -f k8s/network-policy.yaml -f k8s/ingress.yaml
```

### 4. Windows Electron Desktop (`npm run build:win`)
```powershell
npm install
npm run build:win            # Builds Vite client, CJS server + Electron bundle, and NSIS installer
# Release-signed build (CI / Authenticode):
npm run build:win:release
```
Packaged installer output: `dist/release/CyberDocGen-Setup-2.4.0.exe` (and portable `dist/release/win-unpacked/`). See [docs/WINDOWS_DESKTOP_GUIDE.md](docs/WINDOWS_DESKTOP_GUIDE.md).

---

## Key Environment Variables

Copy [.env.example](.env.example) for local dev or [.env.production.example](.env.production.example) for cloud production:

| Variable | Required In | Purpose |
|---|---|---|
| `DEPLOYMENT_MODE` | All | `local` (embedded PGlite WASM) or `cloud` (managed PostgreSQL 16+) |
| `LOCAL_SERVER` | Standalone HTTP | Set `true` for standalone Node/Docker/K8s/Electron HTTP server binding |
| `DATABASE_URL` | Cloud | PostgreSQL 16+ connection URI (`sslmode=require` recommended in production) |
| `SESSION_SECRET` | Cloud Prod | `>= 32`-char secret for Express sessions & CSRF HMAC |
| `ENCRYPTION_KEY` | Cloud Prod | 64-character hex AES-256-GCM master key (`npx tsx scripts/generate-encryption-key.ts`) |
| `DATA_INTEGRITY_SECRET` | Cloud Prod | `>= 32`-char HMAC secret for evidence manifests & backup integrity sidecars |
| `AUDIT_LOG_SECRET` | Cloud Prod | `>= 32`-char dedicated HMAC-SHA256 secret for the tamper-evident audit chain |
| `ALLOWED_ORIGINS` / `BASE_URL` | Cloud Prod | Explicit comma-separated CORS allowlist (no wildcards) & canonical public origin |
| `STORAGE_BUCKET` | Cloud Prod | GCS object storage bucket name for cloud document/evidence persistence |
| `GOOGLE_GENERATIVE_AI_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | Optional | AI provider credentials (omit all for offline / air-gapped operation) |
| `ENABLE_WINDOWS_EVENT_LOG` | Optional (Windows) | Opt-in (`true`) Windows Event Viewer log piping (disabled by default to avoid non-admin PowerShell stalls) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Optional | OpenTelemetry OTLP/HTTP trace exporter URL (preloaded via `server/instrument.ts`) |
| `SENTRY_DSN` | Optional | Backend Sentry error tracking DSN (also added dynamically to CSP `connect-src`) |
| `METRICS_API_KEY` | Recommended | Constant-time bearer / `x-metrics-key` token protecting `GET /metrics` |
| `ENABLE_SWAGGER` | Optional | Set `true` to expose `/api-docs` & `/api-docs.json` in production (auto-enabled in dev) |

See [docs/ENVIRONMENT_SETUP.md](docs/ENVIRONMENT_SETUP.md) for the complete reference.

---

## AI & LLM Integration

### Multi-Provider Orchestration Matrix

| Provider | Primary Model | Fallback Model | Configuration Env Vars |
|---|---|---|---|
| **Google** | `gemini-2.5-pro` | `gemini-2.5-flash` | `GEMINI_PRO_MODEL`, `GEMINI_FLASH_MODEL` |
| **OpenAI** | `gpt-5.4` | `gpt-5-mini` | `OPENAI_PRIMARY_MODEL`, `OPENAI_FALLBACK_MODEL` |
| **Anthropic** | `claude-sonnet-4-6` | `claude-opus-4-6` | `ANTHROPIC_PRIMARY_MODEL`, `ANTHROPIC_FALLBACK_MODEL` |

All external AI calls pass through **linear-time, ReDoS-safe** fail-closed PII/PHI & secret redaction (`aiGuardrailsService`), organization residency/BAA/air-gap egress enforcement (`enforceAIEgressPolicy`), per-provider circuit breakers, and token/cost budget accounting.

---

## API v1, OpenAPI & MCP Integration

- **Versioned REST API (`/api/v1/*`)**: All endpoints are addressable at `/api/v1/*` (cleanly rewritten to `/api/*`) and emit `API-Version: 1`. Legacy aliases (`/api/enterprise-auth/*`, `/api/audit-logs/*`) emit RFC 8594 `Deprecation` / `Link` headers.
- **Interactive OpenAPI 3.1 Docs**: Available at `GET /api-docs` (Swagger UI) and `GET /api-docs.json` automatically in `NODE_ENV=development` or when `ENABLE_SWAGGER=true` in production. See [docs/OPENAPI.md](docs/OPENAPI.md).
- **Model Context Protocol (MCP)**: Authenticated JSON-RPC 2.0 endpoint at `POST /api/mcp/rpc` (`initialize`, `ping`, `notifications/initialized`, `tools/list`, `tools/call`) plus REST tool & agent endpoints under `/api/mcp/*`, all enforcing multi-tenant `organizationId` isolation and per-tool circuit breakers.
- **Complete Reference**: See [docs/API_ENDPOINTS.md](docs/API_ENDPOINTS.md).

---

## Observability & Health Probes

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /live` | Public | Lightweight Kubernetes / Docker liveness probe (`200`) with `uptimeSeconds` |
| `GET /ready` | Public | Readiness probe (`200` when DB, storage, and migrations are ready and not shutting down; `503` during graceful shutdown or failure) |
| `GET /health` | Public | Detailed subsystem health summary (`200` healthy/degraded, `503` unhealthy) |
| `GET /metrics` | Session or `METRICS_API_KEY` | Prometheus exposition text by default (`?format=json` or `Accept: application/json` for JSON) |
| `GET /api/health/database` | System Admin | Database pool health, stats (`/stats`), and integrity checks (`/verify`) |
| `POST /api/health/metrics` | Authenticated | Allowlisted client telemetry logging (strict prefix allowlist rejecting internal event spoofing with `400`) |
| `POST /api/telemetry/web-vitals` | Public (rate-limited) | Core Web Vitals RUM beacon (`CLS`, `FID`, `FCP`, `INP`, `LCP`, `TTFB`) |

Single-mount OpenTelemetry tracing (`server/instrument.ts` + deduplicated `tracingRequestHandler`), W3C `traceparent` / `X-Request-ID` propagation, and Sentry 10 (`@sentry/node` + `@sentry/react`) provide full end-to-end observability.

---

## Security & GDPR Privacy

- **Encryption & Honest Attestations**: AES-256-GCM field encryption with AAD binding (`ENCRYPTION_KEY`), dedicated `DATA_INTEGRITY_SECRET` and `AUDIT_LOG_SECRET`, OS-backed Electron `safeStorage` secrets, software HMAC seals (`SoftwareHMAC:`) with `HSM_PROVIDER` / `IKmsKeyStore` extension hooks, and dynamic per-buyer PDF watermarking (`NONE_WATERMARK_ONLY`).
- **Tamper-Evident Audit Chain**: Per-organization serialized HMAC-SHA256 hash chain over all 13 forensic columns, PostgreSQL `prevent_audit_log_mutation` trigger (`0001_enterprise_hardening.sql`), and constant-time verification via `GET /api/audit-trail/verify-chain`.
- **GDPR & Data Residency**: Full Art. 15/20 DSAR portability export (`GET /api/privacy/export`), transactional Art. 17 Right-to-Erasure (`POST /api/privacy/erasure` cleaning user-scoped tables and marking requests `completed`), and org-scoped residency enforcement (`/api/privacy/residency`).
- **Defense-in-Depth**: DNS-pinned `safeFetch()` IPv4/IPv6 CIDR SSRF protection (`ipaddr.js`), strict per-request nonce CSP, session-bound CSRF (with explicit exemptions for public contact/Web Vitals telemetry and pre-MFA verification), OAuth-safe `sameSite: 'lax'` session cookies, two-step MFA (`pendingMfaUserId`), 25-table PostgreSQL RLS, and non-root UID `10001` read-only containers.

See [SECURITY.md](SECURITY.md) for vulnerability reporting, CI audit waiver policy (`GHSA-mrhx-c7xc-m3w5`), and full security control boundaries.

---

## Validation & Quality Gates

All quality gates run locally and in GitHub Actions (`.github/workflows/ci.yml`):

```bash
npm run check               # Strict TypeScript check (noImplicitAny: true across app + tsconfig.electron.json)
npm run lint                # ESLint 9 + eslint-plugin-security
npm run db:validate-parity  # Strict Drizzle <-> Postgres/PGlite migration parity gate (76 tables, 194 indexes)
npm run test:coverage       # Vitest 1,760 unit/integration tests (191 files) with V8 54/54/44/53% ratchet (0 .pgdata pollution)
npm run test:a11y           # WCAG 2.1 AA accessibility suite (14/14 axe-core tests)
npm run test:ui-semantics   # Static semantic link & route integrity check
npm run test:size           # Production build + frontend bundle size budget enforcement
npm run test:e2e            # Playwright end-to-end suite (19/19 Chromium E2E tests)
npm run build               # Production Vite client + esbuild server & CJS Electron bundles
npm run build:win           # Windows NSIS installer build via electron-builder
```

---

## Documentation Map

### Architecture, API & AI Governance
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Canonical technical architecture specification
- [docs/API_ENDPOINTS.md](docs/API_ENDPOINTS.md) — REST (`/api/v1/*`) & MCP JSON-RPC 2.0 endpoint reference
- [docs/OPENAPI.md](docs/OPENAPI.md) — OpenAPI 3.1 / Swagger UI usage and client codegen
- [docs/MODEL_CARDS.md](docs/MODEL_CARDS.md) — AI model specifications (`gemini-2.5-*`, `gpt-5.4`, `claude-sonnet-4-6`)
- [docs/AI_GOVERNANCE.md](docs/AI_GOVERNANCE.md) — NIST AI RMF governance and guardrails
- [docs/EU_AI_ACT_COMPLIANCE.md](docs/EU_AI_ACT_COMPLIANCE.md) — EU AI Act compliance tracking

### Deployment, Operations & Desktop
- [docs/QUICK_START.md](docs/QUICK_START.md) — 5-minute local and Docker quick start
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) — Docker Compose, Kubernetes (`k8s/`), Cloud & Windows Desktop deployment guide
- [docs/WINDOWS_DESKTOP_GUIDE.md](docs/WINDOWS_DESKTOP_GUIDE.md) — Windows Electron desktop installation, build & troubleshooting guide
- [docs/ENVIRONMENT_SETUP.md](docs/ENVIRONMENT_SETUP.md) — Complete environment configuration reference
- [docs/TESTING.md](docs/TESTING.md) — Testing strategy, coverage ratchet & QA framework
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) — Diagnostics & common issue resolution

### Security, Compliance & Licensing
- [SECURITY.md](SECURITY.md) — Vulnerability disclosure policy & verified security control boundaries
- [docs/SECURITY.md](docs/SECURITY.md) — Detailed security controls, auth, encryption & compliance mapping
- [docs/LOCAL_FIRST_SECURITY_ARCHITECTURE.md](docs/LOCAL_FIRST_SECURITY_ARCHITECTURE.md) — Local-first desktop cryptographic architecture
- [CHANGELOG.md](CHANGELOG.md) — Release history & enterprise hardening changelog
- [LICENSES_ALLOWED.md](LICENSES_ALLOWED.md) — Third-party dependency license policy

---

## Contributing & Licensing

We welcome contributions from the cybersecurity, GRC, and developer communities. Please review [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) before submitting Pull Requests.

### Dual-License Model (Source-Available)
CyberDocGen is **source-available** software distributed under a dual-license model:
- **Noncommercial Use (Free):** Licensed under the **[PolyForm Noncommercial License 1.0.0](LICENSE)** (`PolyForm-Noncommercial-1.0.0`) for personal, educational, charitable, public research, government, and other noncommercial purposes.
- **Commercial Use (Paid):** Commercial, for-profit, and enterprise business deployments require a commercial license under a separate Commercial License Agreement. See **[COMMERCIAL_LICENSE.md](COMMERCIAL_LICENSE.md)** for commercial licensing tiers and contact details.

<div align="center">

Built for the global cybersecurity and compliance community.

</div>
