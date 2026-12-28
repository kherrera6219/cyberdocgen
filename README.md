<div align="center">

<img src="public/logo.svg" alt="CyberDocGen" width="80" />

# CyberDocGen

### AI-Powered GRC & Compliance Operating System

**Local-First Desktop · Multi-Tenant Cloud Ready · Multi-Framework · Enterprise-Grade**

[![CI Security Pipeline](https://github.com/kherrera6219/cyberdocgen/actions/workflows/ci.yml/badge.svg)](https://github.com/kherrera6219/cyberdocgen/actions/workflows/ci.yml)
[![Node.js](https://img.shields.io/badge/Node.js-22%20LTS-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![AI Engine](https://img.shields.io/badge/AI-Gemini%202.5%20%7C%20GPT--5.4%20%7C%20Claude%204.6-blueviolet)](#ai--llm-integration)
[![NIST OSCAL](https://img.shields.io/badge/NIST-OSCAL%201.1-orange)](#1-oscal-11-machine-readable-export-engine)
[![License: PolyForm NC 1.0.0](https://img.shields.io/badge/License-PolyForm%20Noncommercial%201.0.0-blue)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20Desktop%20%7C%20Docker%20%7C%20Kubernetes-0078D4?logo=windows&logoColor=white)](docs/WINDOWS_DESKTOP_GUIDE.md)

---

*A dual-mode compliance platform (`cyberdocgen@2.4.0`) that runs locally on your hardware with embedded PGlite WASM or scales in multi-tenant cloud environments on PostgreSQL & Kubernetes.*

</div>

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
*Audit-ready policy authoring, version control, and multi-model AI synthesis across SOC 2, ISO 27001, FedRAMP, and NIST.*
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
6. [Deployment Modes](#deployment-modes)
7. [Quick Start](#quick-start)
8. [AI & LLM Integration](#ai--llm-integration)
9. [Security & Compliance Highlights](#security--compliance-highlights)
10. [Validation & Quality Gates](#validation--quality-gates)
11. [Documentation Map](#documentation-map)
12. [Contributing & Licensing](#contributing--licensing)

---

## What is CyberDocGen?

CyberDocGen (`cyberdocgen@2.4.0`) is a **Governance, Risk & Compliance (GRC) platform** combining multi-model AI orchestration with full-lifecycle compliance tooling. Built for security teams, compliance officers, DevSecOps engineers, and auditors, it generates, scores, reviews, and tracks compliance documentation across **ISO 27001:2022**, **SOC 2 Type II**, **FedRAMP Moderate & High**, and **NIST SP 800-53 Rev. 5**.

Run it **local-first** as a self-contained Windows Electron desktop application backed by embedded PGlite WASM (`pgvector` included), or deploy it in **multi-tenant cloud mode** on Docker / Kubernetes with managed PostgreSQL 16+, Row-Level Security (RLS), OpenTelemetry, and Prometheus metrics.

### Who is it for?

| Persona | Primary Use |
|---|---|
| **CISO / Security Executive** | Program-level compliance oversight, cryptographic sign-offs, risk register, policy lifecycle |
| **Compliance Officer** | Living SSP drift management, OSCAL 1.1 exports, gap analysis, GDPR DSAR & residency controls |
| **Auditor** | Standalone CSP-hardened HTML auditor vault review, persisted Q&A comments, HMAC audit chain verification |
| **DevSecOps / Platform Engineer** | Policy-as-Code (OPA/Rego) synthesis, Terraform compliance tests, CI/CD gating |
| **Enterprise IT** | Active Directory / LDAP (LDAPS/StartTLS) authentication, Microsoft Entra ID SSO, directory sync, air-gapped desktop mode |

---

## Next-Generation Platform Capabilities

### 1. OSCAL 1.1 Machine-Readable Export Engine
- Generates **NIST SP 800-53 Rev. 5** and **FedRAMP Moderate/High** System Security Plans (SSPs) in **OSCAL 1.1 JSON and YAML** with AJV structural JSON Schema validation.
- **API Endpoints**: `POST /api/oscal/ssp/generate`, `POST /api/oscal/validate`.

### 2. Living SSP & IaC Drift Detection Engine
- Parses Terraform source code (`.tf`) and state files (`.tfstate`, stripping sensitive secret keys upon ingestion) to detect divergence from documented compliance baselines.
- **API Endpoints**: `POST /api/drift/analyze`.

### 3. Architecture Diagram-to-Graph & Boundary Extractor
- Uses **Google Gemini Vision** to parse uploaded architecture diagrams (PNG, JPEG, WebP, SVG) with magic-byte validation and AI guardrail enforcement, extracting subnets, boundaries, Mermaid flowcharts, and NIST Section 9/10 narratives.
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
- Synchronous deterministic template generation (`POST /api/documents/from-template`) and cancellable asynchronous multi-document AI batch generation (`POST /api/documents/generate` / `POST /api/generation-jobs`).
- Framework-aligned policy templates across **ISO 27001:2022**, **SOC 2 Type II**, **FedRAMP Moderate & High**, and **NIST SP 800-53 Rev. 5** with atomic version numbering, approvals, and policy acknowledgments.

### Gated Customer Trust Center Portal
- Organization-scoped compliance portal with HMAC-signed buyer NDAs, continuous download audit ledger, and dynamic per-buyer **PDF watermarking** (`pdfSecurityService` watermark overlays; password/AES-256 PDF encryption is not applied by `pdf-lib`).

### AI Auditor "Digital Twin" Simulator
- Multi-agent adversarial GRC simulation (`digitalTwinService`) pitting an AI Auditor against an AI Admin defending active organization policies, complete with readiness scoring and findings reports.

### Enterprise Identity, RBAC & Privacy Controls
- **Authentication**: Enterprise email/password with TOTP MFA (`POST /api/auth/enterprise/verify-mfa-login`) and `scrypt`-hashed backup codes, tenant-allowlisted **Microsoft Entra ID** OIDC/PKCE, **LDAP / Active Directory** (RFC 4515 filter escaping + LDAPS/StartTLS), and multi-provider Directory Sync (Okta, Entra ID, Rippling, Gusto) with encrypted secrets.
- **Privacy & Compliance**: PostgreSQL-persisted **GDPR Art. 15/20 DSAR Export** (`GET /api/privacy/export`), **GDPR Art. 17 Right-to-Erasure** (`POST /api/privacy/erasure`), organization-scoped **Data Residency Policies** (`/api/privacy/residency`), and serialized per-org **Tamper-Evident Audit Chain Verification** (`GET /api/audit-trail/verify-chain`).

### Local pgvector Semantic RAG & MCP Integration
- Spreadsheet security questionnaire solver (`ExcelJS` / RFC-4180 CSV) backed by `pgvector` embeddings with model/version vector-space tagging.
- **Model Context Protocol (MCP)**: Authenticated JSON-RPC 2.0 endpoint (`POST /api/mcp/rpc`: `initialize`, `ping`, `tools/list`, `tools/call`) alongside REST tool/agent endpoints (`/api/mcp/tools`, `/api/mcp/tools/:name/execute`, `/api/mcp/tools/batch`, `/api/mcp/agents/:id/execute`).

---

## Architecture

```mermaid
flowchart TD
    subgraph Client ["Client Layer (React 18.3 + Vite 6.4 + i18next)"]
        UI["Executive Dashboard · Trust Center · Document Workspace<br/>Digital Twin · Gap Analysis · Living SSP Drift · Auditor Vault"]
    end

    subgraph DesktopShell ["Optional Desktop Shell"]
        Electron["Electron 45 (OS safeStorage · LOCAL_IPC_TOKEN · exports/ IPC confinement)"]
    end

    subgraph Backend ["Server & Services (Express 4.22 + TypeScript 5.9)"]
        App["server/app.ts (Security Headers · CSP Nonce · CSRF · RBAC · SSRF safeFetch)"]
        Routes["60 Route Modules (/api/v1/*) + JSON-RPC 2.0 /api/mcp/rpc"]
        Orchestrator["AI Orchestrator (PII/Secret Guardrails · Residency/BAA Gate · Circuit Breakers)"]
        Engines["OSCAL 1.1 · IaC Drift · Vision · PaC · Auditor Vault · Trust Center · GDPR DSAR"]
        Repos["23 Domain Repositories (server/storage.ts · 76 Tables / 194 Indexes)"]
    end

    subgraph Persistence ["Dual-Mode Database & Storage"]
        PGCloud["Cloud: Managed PostgreSQL 16+ (pg.Pool · RLS · Audit Immutability Trigger)"]
        PGliteLocal["Local: Embedded PGlite WASM + pgvector (gzip + HMAC Backups)"]
        Storage["GCS Cloud Storage or Confined Local Filesystem"]
    end

    subgraph Observability ["Observability"]
        Obs["OpenTelemetry OTLP · Prometheus /metrics · Sentry · W3C traceparent"]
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
| **Language** | TypeScript `5.9.x` | Strict type safety across client, server, shared, and Electron |
| **Frontend** | React `18.3.1` + Vite `6.4.x` | SPA with chunk size budgets (`< 250 KB`) & `i18next` |
| **UI Primitives** | Radix UI + Tailwind CSS `3.4.x` | Accessible enterprise design system |
| **API Server** | Express `4.22.x` | Versioned REST (`/api/v1/*`) + MCP JSON-RPC 2.0 (`/api/mcp/rpc`) |
| **ORM & Schema** | Drizzle ORM `0.45.2` | **76** canonical tables, **194** indexes, pure-TS DTOs (`shared/types/schema.ts`) |
| **Database (Cloud)** | PostgreSQL 16+ (`pg.Pool`) | Multi-tenant cloud with RLS, advisory-locked migrations & audit trigger |
| **Database (Local)** | PGlite WASM (`@electric-sql/pglite`) + `pgvector` | Zero-dependency embedded PostgreSQL engine for desktop/dev |
| **Desktop Packaging** | Electron `45.8.x` + `electron-builder` | Native Windows desktop installer (`.exe`) |
| **AI Providers** | `@google/genai`, `openai`, `@anthropic-ai/sdk` | Multi-model orchestration with fail-closed PII/secret guardrails |
| **Observability** | OpenTelemetry OTLP + `prom-client` + Sentry 10 | Distributed tracing, `/metrics` Prometheus scrape, error tracking & RUM |
| **Testing** | Vitest `4.1.x` + Playwright `1.57.x` + `axe-core` | Unit, integration, accessibility, bundle-size, parity & E2E verification |

---

## Deployment Modes

| Mode | Infrastructure | Auth | Database | Best For |
|---|---|---|---|---|
| **Desktop (`DEPLOYMENT_MODE=local`)** | Windows 10/11 Electron app | Loopback local bypass (`LOCAL_IPC_TOKEN`) | Embedded PGlite WASM + `pgvector` | Single-user, local-first, or air-gapped workstations |
| **Docker / On-Premises VM** | `Dockerfile` / `docker-compose.prod.yml` (`node:22.14.0-alpine`, `postgres:16.8-alpine`) | Enterprise Email/MFA, LDAP/AD, or Entra ID | PostgreSQL 16+ | Self-hosted enterprise network deployments |
| **Kubernetes Cloud (`DEPLOYMENT_MODE=cloud`)** | `k8s/` (HPA 3–12, PDB, `readOnlyRootFilesystem`, UID `10001`, migration Job) | Enterprise SSO (Entra ID / OIDC) + MFA | Managed PostgreSQL 16+ + GCS | Horizontally scalable multi-tenant cloud deployments |
| **Firebase Cloud Functions (Optional)** | `server/firebase.ts` + `firebase.json` | Enterprise SSO / OIDC | Managed PostgreSQL 16+ + GCS | Serverless HTTP adapter deployment |

---

## Quick Start

### Prerequisites
- Node.js `>=22.12.0` (Node 22 LTS)
- npm `>=10.0.0`
- Git

### 1. Clone & Install
```bash
git clone https://github.com/kherrera6219/cyberdocgen.git
cd cyberdocgen
npm install
```

### 2. Configure Environment
Copy `.env.example` (for local development) or `.env.production.example` (for cloud production) to `.env`:

```bash
cp .env.example .env
```

Generate a strong 64-character hex `ENCRYPTION_KEY`:
```bash
npx tsx scripts/generate-encryption-key.ts
```

Key environment variables (see `.env.example` and `.env.production.example` for the full list):
```dotenv
# Core runtime mode: "local" (embedded PGlite) or "cloud" (managed PostgreSQL)
NODE_ENV=development
DEPLOYMENT_MODE=local
LOCAL_SERVER=true
HOST=127.0.0.1
PORT=5000

# Required in DEPLOYMENT_MODE=cloud (ignored in local PGlite mode)
DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/cyberdocgen

# Cryptographic secrets (ALL required in cloud production; >= 32 chars, 64-char hex for ENCRYPTION_KEY)
SESSION_SECRET=replace-with-random-secret-minimum-32-characters
ENCRYPTION_KEY=replace-with-64-char-hex-key-from-generate-encryption-key-script
DATA_INTEGRITY_SECRET=replace-with-random-integrity-secret-minimum-32-chars
AUDIT_LOG_SECRET=replace-with-random-audit-hmac-secret-minimum-32-chars

# Explicit CORS allowlist & canonical public URL (required in cloud production)
ALLOWED_ORIGINS=http://localhost:5000,http://127.0.0.1:5000
BASE_URL=http://localhost:5000

# AI Providers (configure at least one; omit for offline/air-gap mode)
GOOGLE_GENERATIVE_AI_KEY=
OPENAI_API_KEY=
ANTHROPIC_API_KEY=

# Optional Observability
METRICS_API_KEY=
SENTRY_DSN=
OTEL_EXPORTER_OTLP_ENDPOINT=
```

### 3. Build & Run
```bash
# Start local development server (embedded PGlite + Vite HMR)
npm run dev

# Or build and run standalone production server
npm run build
npm start

# Build Windows desktop installer
npm run build:win:release
```

Access the running server:
- Web Application: `http://localhost:5000`
- Health / Readiness / Liveness Probes: `http://localhost:5000/health`, `/ready`, `/live`
- Prometheus Metrics: `http://localhost:5000/metrics` (authenticated or via `METRICS_API_KEY`)
- Swagger OpenAPI 3.1 UI: `http://localhost:5000/api-docs` (enabled automatically in `NODE_ENV=development`, or in production when `ENABLE_SWAGGER=true`)

---

## AI & LLM Integration

### Multi-Provider Orchestration Matrix

| Provider | Primary Model | Fallback Model | Configuration Env Vars |
|---|---|---|---|
| **Google** | `gemini-2.5-pro` | `gemini-2.5-flash` | `GEMINI_PRO_MODEL`, `GEMINI_FLASH_MODEL` |
| **OpenAI** | `gpt-5.4` | `gpt-5-mini` | `OPENAI_PRIMARY_MODEL`, `OPENAI_FALLBACK_MODEL` |
| **Anthropic** | `claude-sonnet-4-6` | `claude-opus-4-6` | `ANTHROPIC_PRIMARY_MODEL`, `ANTHROPIC_FALLBACK_MODEL` |

All external AI calls pass through fail-closed PII/PHI & secret redaction (`aiGuardrailsService`), organization residency/BAA/air-gap egress enforcement (`enforceAIEgressPolicy`), per-provider circuit breakers, and token budget accounting.

---

## Security & Compliance Highlights

- **Encryption & Honest Attestations**: AES-256-GCM field encryption with AAD binding (`ENCRYPTION_KEY`), separate `DATA_INTEGRITY_SECRET` and `AUDIT_LOG_SECRET`, OS `safeStorage` in Electron desktop, software HMAC seals (`SoftwareHMAC:`) with optional `HSM_PROVIDER`/`IKmsKeyStore` hooks, and dynamic PDF watermarking (`NONE_WATERMARK_ONLY`).
- **Tamper-Evident Audit Chain**: Per-organization serialized HMAC-SHA256 hash chain over all 13 forensic columns, PostgreSQL `prevent_audit_log_mutation` trigger, and `GET /api/audit-trail/verify-chain`.
- **Defense-in-Depth**: DNS-pinned `safeFetch()` SSRF protection, strict CSP with per-request nonce injection, session-bound CSRF, RBAC (`requireSystemAdmin` / `requireOrganizationRole`), and PostgreSQL RLS across 25 multi-tenant tables.

See [SECURITY.md](SECURITY.md) for vulnerability reporting and full security control boundaries.

---

## Validation & Quality Gates

### Local Verification Commands
```bash
npm run check               # Strict TypeScript check (server, client, shared + tsconfig.electron.json)
npm run lint                # ESLint 9 + eslint-plugin-security
npm run test:run            # Vitest unit & integration test suite
npm run test:a11y           # Accessibility test suite (axe-core)
npm run db:validate-parity  # Strict Drizzle <-> Postgres/PGlite migration parity gate (76 tables, 194 indexes)
npm run test:size           # Production build + client bundle size budget enforcement
npm run test:e2e            # Playwright end-to-end suite
npm run build               # Production Vite client + esbuild server & Electron bundles
npm run build:desktop       # Full desktop build
npm run build:win:release   # Windows NSIS installer build via electron-builder
```

---

## Documentation Map

### Architecture & API
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Canonical technical architecture specification
- [docs/API_ENDPOINTS.md](docs/API_ENDPOINTS.md) — REST (`/api/v1/*`) & MCP JSON-RPC 2.0 endpoint reference
- [docs/OPENAPI.md](docs/OPENAPI.md) — OpenAPI 3.1 / Swagger UI usage and client codegen
- [docs/MODEL_CARDS.md](docs/MODEL_CARDS.md) — AI model specifications and governance

### Security, Compliance & Operations
- [SECURITY.md](SECURITY.md) — Vulnerability disclosure policy & implemented security control boundaries
- [docs/LOCAL_FIRST_SECURITY_ARCHITECTURE.md](docs/LOCAL_FIRST_SECURITY_ARCHITECTURE.md) — Desktop cryptographic and storage architecture
- [docs/WINDOWS_DESKTOP_GUIDE.md](docs/WINDOWS_DESKTOP_GUIDE.md) — Windows desktop installation guide
- [docs/ENVIRONMENT_SETUP.md](docs/ENVIRONMENT_SETUP.md) — Environment configuration reference
- [docs/TESTING.md](docs/TESTING.md) — Testing strategy and QA framework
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
