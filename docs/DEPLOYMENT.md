# Deployment Guide

**CyberDocGen `2.4.0`** supports four verified deployment topologies sharing the same strict TypeScript (`noImplicitAny: true`) codebase and 76-table / 194-index Drizzle PostgreSQL schema:

1. **Docker & Docker Compose** (`Dockerfile`, `Dockerfile.dev`, `docker-compose.yml`, `docker-compose.prod.yml`)
2. **Kubernetes Cloud (`k8s/`)** — Horizontally scalable multi-tenant cloud mode on PostgreSQL 16+ & GCS
3. **Windows Electron Desktop (`npm run build:win`)** — Local-first offline desktop app with embedded PGlite WASM (`pgvector`)
4. **Firebase Cloud Functions (Optional)** — Isolated HTTP adapter via `server/firebase.ts`

---

## 1. Docker & Docker Compose Deployment

### Hardened Container Architecture
- **Base Images**: `node:22.14.0-alpine` (app) and `postgres:16.8-alpine` (database)
- **Non-Root Security**: Both `Dockerfile` and `Dockerfile.dev` run as explicit non-root UID/GID `10001:10001` (`appuser:appgroup`), drop all Linux capabilities (`cap_drop: [ALL]`), enforce `no-new-privileges:true`, and run with `read_only: true` + `tmpfs: /tmp:noexec,nosuid,size=128m`.
- **Production Layer Efficiency (`Dockerfile`)**: Copies `dist/` (including `dist/index.cjs`, `dist/public`, `dist/migrations/postgres`, and `dist/migrations/pglite`) with `--chown=10001:10001` and switches to `USER 10001:10001` before `npm ci --omit=dev` (avoiding duplicate recursive `chown -R` layer bloat).
- **Development Read-Only Rootfs (`Dockerfile.dev`)**: Sets `ENV NPM_CONFIG_CACHE=/tmp/.npm` and runs `CMD ["./node_modules/.bin/tsx", "server/index.ts"]` so dev containers start cleanly under `docker-compose.yml`'s `read_only: true` root filesystem.
- **Health Checks & Graceful Shutdown**: Container `HEALTHCHECK` probes `http://127.0.0.1:5000/live`, and Node runs directly as PID 1 (`stop_grace_period: 30s`) so `SIGTERM`/`SIGINT` trigger clean connection draining.

### Development Compose
```bash
docker compose up --build
```
Starts PostgreSQL 16.8 and the hot-reloading Express + Vite dev server on `http://127.0.0.1:5000`.

### Hardened Production Compose
Export or populate `.env` with all required cloud secrets (see `.env.production.example`):

```bash
export DATABASE_URL="postgresql://cyberdocgen_user:STRONG_PASS@postgres:5432/cyberdocgen"
export POSTGRES_USER="cyberdocgen_user"
export POSTGRES_PASSWORD="STRONG_PASS"
export SESSION_SECRET="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
export ENCRYPTION_KEY="$(npx tsx scripts/generate-encryption-key.ts)"
export DATA_INTEGRITY_SECRET="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
export AUDIT_LOG_SECRET="$(node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
export ALLOWED_ORIGINS="https://app.your-domain.com"
export BASE_URL="https://app.your-domain.com"
export STORAGE_BUCKET="cyberdocgen-prod-documents"
export METRICS_API_KEY="$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")"

docker compose -f docker-compose.prod.yml up --build -d
```

---

## 2. Kubernetes Cloud Deployment (`k8s/`)

### Manifest Overview
| Manifest | Purpose |
|---|---|
| `k8s/namespace.yaml` | Dedicated `cyberdocgen` namespace |
| `k8s/configmap.yaml` | Non-secret runtime config (`NODE_ENV`, `DEPLOYMENT_MODE=cloud`, `LOCAL_SERVER=true`, `ALLOWED_ORIGINS`, `BASE_URL`, `STORAGE_BUCKET`, `OTEL_EXPORTER_OTLP_ENDPOINT`) |
| `k8s/external-secret.yaml.example` / `k8s/secret.yaml.example` | Secret provisioning for `DATABASE_URL`, `SESSION_SECRET`, `ENCRYPTION_KEY`, `DATA_INTEGRITY_SECRET`, `AUDIT_LOG_SECRET`, `METRICS_API_KEY`, AI provider keys, and optional `SENTRY_DSN` |
| `k8s/migration-job.yaml` | Pre-deployment PostgreSQL migration Job running idempotent Drizzle SQL migrations under `pg_advisory_lock(8842109)` |
| `k8s/deployment.yaml` | 3+ replicas, UID/GID `10001`, `RuntimeDefault` seccomp, `readOnlyRootFilesystem: true`, `automountServiceAccountToken: false`, `startupProbe`/`livenessProbe` (`/live`), `readinessProbe` (`/ready`), `preStop` sleep 5, optional `SENTRY_DSN` `secretKeyRef` |
| `k8s/service.yaml` | ClusterIP Service targeting `app: cyberdocgen` |
| `k8s/pdb.yaml` & `k8s/hpa.yaml` | PodDisruptionBudget (`minAvailable: 2`) and HorizontalPodAutoscaler (`3`–`12` replicas) |
| `k8s/network-policy.yaml` | Default-deny ingress/egress with explicit allow rules for `ingress-nginx`, `monitoring`, PostgreSQL `5432`, CoreDNS `53`, OTel `4317/4318`, and external HTTPS `443` (blocking `169.254.169.254/32` and RFC1918) |
| `k8s/ingress.yaml` | TLS-terminated HTTPS ingress |

### Important Kubernetes Hardening Guarantees
- **Migration Job Label Separation**: `k8s/migration-job.yaml` uses `app: cyberdocgen-migration` (NOT `app: cyberdocgen`), preventing the Kubernetes `Service` and `PodDisruptionBudget` from routing live HTTP traffic to ephemeral migration pods during rollouts.
- **Single Source of Truth for `LOCAL_SERVER`**: Configured once without duplicate env overrides across `configmap.yaml` and `deployment.yaml`.
- **Optional `SENTRY_DSN` Secret Injection**: `k8s/deployment.yaml` mounts `SENTRY_DSN` from `cyberdocgen-secrets` (`key: sentry-dsn`, `optional: true`) so error tracking can be enabled without baking DSNs into images or ConfigMaps.
- **Cloud Migration Path Resolution**: In container builds, `server/config/runtime.ts` resolves migrations from `dist/migrations/postgres` (or `MIGRATIONS_PATH` override) and `PostgresDbProvider.migrate()` fails loudly if the migrations folder is missing.

### Rollout Sequence
```bash
kubectl apply -f k8s/namespace.yaml
# Provision cyberdocgen-secrets via External Secrets Operator or CSI driver
kubectl apply -f k8s/configmap.yaml
kubectl apply -f k8s/migration-job.yaml
kubectl wait --for=condition=complete job/cyberdocgen-db-migrate -n cyberdocgen --timeout=300s
kubectl apply -f k8s/deployment.yaml -f k8s/service.yaml -f k8s/pdb.yaml -f k8s/hpa.yaml -f k8s/network-policy.yaml -f k8s/ingress.yaml
```

---

## 3. Windows Desktop Deployment (Electron 45)

CyberDocGen ships a standalone Windows 10/11 (x64) desktop application powered by **Electron 45** and **embedded PGlite WASM (`pgvector`)** — no external PostgreSQL server or legacy SQLite native modules required.

### Build Commands
```powershell
# Standard NSIS installer build (Vite client + CJS server/Electron bundle + electron-builder)
npm run build:win

# Release build (with Authenticode code-signing policy in CI)
npm run build:win:release

# Validate packaging config & assets
npm run windows:validate

# Verify compiled dist artifacts
npm run verify:build
```

### Build Output (`dist/release/`)
```text
dist/release/
├── CyberDocGen-Setup-2.4.0.exe  # Assisted NSIS installer
└── win-unpacked/                # Portable executable folder for testing
```

### Desktop Runtime Characteristics
- **Canonical Data Directory**: `%APPDATA%\cyberdocgen\` (automatically performs a safe, one-time migration from legacy `%APPDATA%\rest-express\` if present).
- **Database**: Embedded PGlite WASM at `%APPDATA%\cyberdocgen\pgdata\` (76 tables, 194 indexes, `pgvector` bundled in `app.asar.unpacked/dist/`).
- **Secrets**: `ENCRYPTION_KEY`, `DATA_INTEGRITY_SECRET`, `AUDIT_LOG_SECRET`, and `SESSION_SECRET` are encrypted via OS `safeStorage` (Windows DPAPI) in `%APPDATA%\cyberdocgen\security\backend-secrets.json`.
- **IPC & Shutdown**: Per-launch `LOCAL_IPC_TOKEN` header injected by the main process, `process.parentPort` graceful shutdown (also invoked before `autoUpdater.quitAndInstall()`), and loopback-only `POST /api/local/shutdown` for `stop.bat`.
- **Windows Event Log**: Strictly opt-in via `ENABLE_WINDOWS_EVENT_LOG=true` (disabled by default to avoid non-admin PowerShell startup stalls).

See [WINDOWS_DESKTOP_GUIDE.md](WINDOWS_DESKTOP_GUIDE.md) for the complete desktop installation, signing, smoke testing, and troubleshooting guide.

---

## 4. Production Environment Variables & Security Configuration

### Required Cloud Production Variables
| Variable | Requirement |
|---|---|
| `NODE_ENV=production` & `DEPLOYMENT_MODE=cloud` | Enables cloud multi-tenant security posture |
| `LOCAL_SERVER=true` | Enables standalone HTTP server binding (ignored in Firebase Cloud Functions) |
| `DATABASE_URL` | PostgreSQL 16+ URI (`sslmode=require`) |
| `SESSION_SECRET` | `>= 32` chars (session cookies use `httpOnly: true`, `secure: true`, `sameSite: 'lax'`) |
| `ENCRYPTION_KEY` | 64-character hex AES-256-GCM key (`npx tsx scripts/generate-encryption-key.ts`) |
| `DATA_INTEGRITY_SECRET` | `>= 32` chars HMAC key for manifests & backups |
| `AUDIT_LOG_SECRET` | `>= 32` chars HMAC key for tamper-evident audit chain |
| `ALLOWED_ORIGINS` & `BASE_URL` | Explicit CORS origin allowlist (no wildcards) & public canonical URL |
| `STORAGE_BUCKET` | Cloud Storage bucket name |

### Optional Observability & Feature Flags
- `METRICS_API_KEY`: Protects `GET /metrics` (`x-metrics-key` or `Authorization: Bearer`)
- `OTEL_EXPORTER_OTLP_ENDPOINT`: Enables preloaded OpenTelemetry tracing (`server/instrument.ts`)
- `SENTRY_DSN`: Enables backend Sentry error tracking and dynamically adds its ingest origin to CSP `connect-src`
- `ENABLE_SWAGGER=true`: Exposes `/api-docs` and `/api-docs.json` in production (disabled by default in production)
- `ENABLE_WINDOWS_EVENT_LOG=true`: Opt-in Windows Event Viewer logging on Windows servers
- `FF_AI_GENERATION`, `FF_CONNECTORS_SYNC`, `FF_MAINTENANCE_READONLY`, `FF_WEB_CRAWLER`: Runtime feature flag overrides (also manageable via `GET/PUT /api/admin/feature-flags`)

### Security Middleware & Probes
- **Health Probes**: `GET /live` (liveness), `GET /ready` (readiness, returns `503` during graceful shutdown or DB/migration failure), `GET /health` (detailed summary), `GET /metrics` (Prometheus text exposition).
- **Sessions & MFA**: `connect-pg-simple` sessions with `sameSite: 'lax'` and explicit `session.save()` before OAuth redirects; two-step `pendingMfaUserId` MFA login verification.
- **CSRF**: Session-bound double-submit CSRF verified with `crypto.timingSafeEqual` (explicitly exempting public `/api/contact-messages`, `/api/telemetry/web-vitals`, `/api/health/metrics`, `/api/client-errors`, and pre-auth/pre-MFA endpoints).
- **Database Hardening**: 25-table PostgreSQL Row-Level Security (RLS) + immutable `audit_logs` trigger applied by `0001_enterprise_hardening.sql`.

---

## 5. Verification & Rollback

### Post-Deployment Smoke Checks
```bash
curl -sf https://app.your-domain.com/live
curl -sf https://app.your-domain.com/ready
curl -sf https://app.your-domain.com/api/v1/config
curl -sf -H "Authorization: Bearer $METRICS_API_KEY" https://app.your-domain.com/metrics | head -n 20
```

### CI/CD Security Gates
Every release is validated in `.github/workflows/ci.yml` across TypeScript (`noImplicitAny: true`), ESLint, schema parity (`npm run db:validate-parity`), Vitest coverage + WCAG 2.1 AA accessibility, Playwright E2E, bundle budgets, CycloneDX SBOM, `AGPL;SSPL` license scan, Trivy container scanning, Cosign keyless signing, and production `npm audit --omit=dev` (0 Critical CVEs; time-boxed waiver strictly scoped to upstream-blocked `GHSA-mrhx-c7xc-m3w5` on `zod`/`openai`).
