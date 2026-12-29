# CyberDocGen Quick-Start Guide

Get CyberDocGen (`cyberdocgen@2.4.0`) running locally in under 5 minutes.

---

## Prerequisites

| Tool | Minimum Version |
|------|----------------|
| Node.js | 22.12+ LTS |
| npm | 10.x |
| Docker | 24.x (optional, for containerized PostgreSQL 16+) |

---

## 1. Clone and Install

```bash
git clone https://github.com/kherrera6219/cyberdocgen.git
cd cyberdocgen
npm install
```

---

## 2. Configure Environment

Copy the example environment file and fill in required values:

```bash
cp .env.example .env
```

Minimum variables for local development (embedded PGlite WASM + `pgvector` runs automatically with zero external database setup):

```dotenv
# Runtime mode: "local" uses embedded PGlite WASM automatically; "cloud" uses PostgreSQL 16+
DEPLOYMENT_MODE=local
LOCAL_SERVER=true
DATABASE_URL=           # Optional in local mode; required when DEPLOYMENT_MODE=cloud

# Cryptographic secrets (minimum 32 chars; 64-char hex for ENCRYPTION_KEY)
SESSION_SECRET=your-random-32-char-secret-here
ENCRYPTION_KEY=your-64-char-hex-key-here
DATA_INTEGRITY_SECRET=your-random-32-char-secret-here
AUDIT_LOG_SECRET=your-random-32-char-audit-hmac-secret-here

# AI Providers (configure at least one, or omit all for offline/air-gapped operation)
OPENAI_API_KEY=sk-...
ANTHROPIC_API_KEY=sk-ant-...
GOOGLE_GENERATIVE_AI_KEY=AIza...
```

Generate a 64-character hex `ENCRYPTION_KEY`:
```bash
npx tsx scripts/generate-encryption-key.ts
```

---

## 3. Start Development Server

Embedded PGlite migrations run automatically on startup in `DEPLOYMENT_MODE=local` (for external PostgreSQL in cloud mode, run `npm run db:push` or apply `server/migrations/postgres/`).

```bash
npm run dev
```

The application starts at **http://localhost:5000**:
- Frontend: `http://localhost:5000`
- API v1: `http://localhost:5000/api/v1` (and `/api`)
- API Docs (Swagger UI): `http://localhost:5000/api-docs` (enabled automatically in development; set `ENABLE_SWAGGER=true` in production)
- Health / Readiness / Liveness: `http://localhost:5000/health`, `/ready`, `/live`

---

## 4. Create Your First Account & Generate a Document

1. Open `http://localhost:5000` (in local mode you can enter directly or register via `/enterprise-signup`).
2. Complete your **Company Profile** at `/profile`.
3. Choose a compliance framework (**ISO 27001**, **SOC 2**, **FedRAMP**, or **NIST SP 800-53**).
4. Generate a policy from template or via the AI Document Generator, and export as real binary **PDF** (`pdf-lib`), **HTML**, **Markdown**, or **JSON**.

---

## Running with Docker Compose (Alternative)

```bash
# Development stack (Dockerfile.dev with read-only rootfs + PostgreSQL 16.8)
docker compose up --build

# Hardened production stack (requires production secrets in .env or environment)
docker compose -f docker-compose.prod.yml up --build -d
```

---

## Running Tests & Quality Gates

```bash
npm run check               # Strict TypeScript (noImplicitAny: true)
npm run lint                # ESLint 9 + eslint-plugin-security
npm run db:validate-parity  # 76-table / 194-index schema parity gate
npm run test:run            # Vitest unit & integration suite (1,676+ tests)
npm run test:coverage       # Coverage run with V8 threshold enforcement
npm run test:a11y           # WCAG 2.1 AA accessibility suite (14/14 tests)
npm run test:e2e            # Playwright E2E suite
```

---

## Troubleshooting

| Problem | Solution |
|---------|----------|
| Port 5000 already in use | `PORT=5001 npm run dev` |
| Database errors in local mode | Check permissions on `./local-data/` (dev) or `%APPDATA%\cyberdocgen\pgdata\` (desktop) |
| AI calls return 401 | Verify `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `GOOGLE_GENERATIVE_AI_KEY` in `.env` |
| CSRF errors on login | Clear browser cookies and retry (`GET /api/csrf-token` refreshes session token) |
| Build fails with TS errors | Run `npm run check` to inspect exact strict TypeScript diagnostics |

For more detail, see [TROUBLESHOOTING.md](./TROUBLESHOOTING.md), [ENVIRONMENT_SETUP.md](./ENVIRONMENT_SETUP.md), and [DEPLOYMENT.md](./DEPLOYMENT.md).
