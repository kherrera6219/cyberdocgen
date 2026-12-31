# CyberDocGen Outstanding TODO

**Version:** `cyberdocgen@2.4.0` (`main`, post-Phases 1–5 Enterprise Hardening)  
**Scope:** Verified local quality gates, tracked upstream-blocked waivers, and remaining external/operator release tasks.

---

## Verified Local Quality Gates

All repository-automated quality, security, parity, accessibility, and build gates are passing on `main`:

| Gate | Command | Verified Result |
|---|---|---|
| **TypeScript (Strict + Electron)** | `npm run check` | PASS (`0` errors; `strict: true`, `noImplicitAny: true` across app & `tsconfig.electron.json`) |
| **Lint & Security Rules** | `npm run lint` | PASS (`0` errors, `0` warnings; ESLint 9 + `eslint-plugin-security`) |
| **Database Schema Parity** | `npm run db:validate-parity` | PASS (`76/76` PostgreSQL/PGlite tables, `194/194` indexes, `0` column drift; legacy SQLite retired) |
| **Accessibility (WCAG 2.1 AA)** | `npm run test:a11y` | PASS (`14/14` `axe-core` / `jest-axe` tests) |
| **Unit, Integration & Coverage** | `npm run test:coverage` | PASS (`191` test files, `1,760` passing tests, `0` `.pgdata*` workspace pollution; V8 global coverage `55.83%` lines, `55.93%` functions, `45.78%` branches, `55.12%` statements; enforced thresholds in `vitest.config.ts`: `54%` lines, `54%` functions, `44%` branches, `53%` statements) |
| **Playwright E2E (Chromium)** | `npx playwright test --project=chromium` | PASS (`19/19` E2E tests across `auth.spec.ts`, `document-workflow.spec.ts`, and `upload.spec.ts`) |
| **Production Build** | `npm run build` | PASS (Vite client bundle + esbuild CJS server + Electron CJS bundle + native PDF/`pdf-lib` & `.docx` binary export) |
| **Bundle Size Budgets** | `npm run test:size` | PASS (all frontend chunk budgets enforced) |
| **Windows WACK Readiness** | `npm run windows:validate` | PASS (`scripts/validate-wack.ts`) |
| **Cloud Sweep (Local Non-Strict)** | `npm run cloud:validate` | PASS (non-strict mode; strict env validation requires live operator cloud secrets — see `CLOUD-01`) |
| **Production Audit & Waiver Gate** | `npm audit --omit=dev --audit-level=critical` | PASS (`0` Critical CVEs; `2` tracked High upstream-blocked Zod advisories under time-boxed waiver — see below) |

---

## Tracked Upstream-Blocked Dependency Waiver

| Advisory | Affected Package(s) | Severity | Status & Review Date | Notes |
|---|---|---|---|---|
| `GHSA-mrhx-c7xc-m3w5` | `zod` (`^3.25.76`) and transitive `openai` peer | High | **WAIVED** (Review by `2027-06-30`) | Upstream-blocked pending `drizzle-zod` Zod v4 compatibility. CI (`.github/workflows/ci.yml`) enforces `0` Critical CVEs and blocks all unwaived High production advisories. Remove waiver immediately once `drizzle-zod` ships stable Zod v4 support. |

---

## Remaining External / Operator Items

All in-repo application, security, multi-tenant RLS, GDPR DSAR, AI guardrails, Electron sandbox, container/K8s, and CI workflow remediation (Phases 1–5) is complete. Only external/operator release tasks remain:

| ID | Item | Status | Owner / Dependency | Exit Criteria |
|---|---|---|---|---|
| **WIN-01** | Run signed NSIS install/uninstall smoke on a clean Windows 11 VM and archive logs & screenshots | EXTERNAL | Release Operator + Clean Win11 VM | Signed `CyberDocGen-Setup-2.4.0.exe` clean install, launch, and uninstall logs/screenshots archived in release evidence bundle |
| **WIN-02** | Provision Authenticode code-signing certificate secrets in CI/release pipeline and enforce signed `.exe` release artifacts | EXTERNAL | Release Operator (Code-Signing Cert) | Tag-gated release workflow produces Authenticode-signed installer passing `scripts/verify-windows-signatures.ps1` |
| **WIN-03** | Capture SmartScreen behavior (unsigned vs. signed) and archive policy evidence | EXTERNAL | Release Operator + Clean Win11 VM | SmartScreen verification screenshots for signed release artifact archived alongside release notes |
| **WIN-04** | Execute clean Windows 11 desktop smoke checklist (Start Menu launch, `LOCAL_IPC_TOKEN` / `safeStorage` bootstrap, local API-key roundtrip) | EXTERNAL | Release Operator + Clean Win11 VM | `desktop-smoke-report.json` and launch screenshots pass `scripts/validate-windows-release-evidence.ts --strict` |
| **STORE-01** | Complete Microsoft Partner Center submission (app identity, store listing, signed package upload, certification) | EXTERNAL | Release Operator (Partner Center Account) | Partner Center submission approved and published |
| **CLOUD-01** | Run `npm run cloud:validate:strict` against a live managed PostgreSQL 16+ environment with production secrets (`DATABASE_URL`, `SESSION_SECRET`, `ENCRYPTION_KEY`, `DATA_INTEGRITY_SECRET`, `AUDIT_LOG_SECRET`, `ALLOWED_ORIGINS`, `BASE_URL`, `STORAGE_BUCKET`) | EXTERNAL | Cloud / Infrastructure Operator | `npm run cloud:validate:strict` exits `0`, advisory-locked migrations + 25-table RLS (`0001_enterprise_hardening.sql`) verified live, and `/ready` returns `200` |

---

## Completed Milestones Reference

- **Phases 1–5 Enterprise Hardening (`cyberdocgen@2.4.0`)**: See [CHANGELOG.md](CHANGELOG.md) and [SECURITY.md](SECURITY.md) for the complete record of security, database parity, multi-tenant RLS, GDPR DSAR, Electron desktop hardening, Docker/Kubernetes, CI workflow, and test-coverage ratchet improvements.
