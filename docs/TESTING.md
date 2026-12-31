# Testing Guide

Comprehensive testing guide for CyberDocGen (`cyberdocgen@2.4.0`), covering Vitest unit, integration, component, and WCAG 2.1 AA accessibility suites, schema parity gates, bundle-size enforcement, and Playwright end-to-end tests.

---

## Testing Stack & Architecture

- **Unit, Integration & Component Runner**: **Vitest `4.1.x`** (`vitest.config.ts`) using `test.projects`:
  - **`node` project**: `tests/unit/**/*.test.ts`, `tests/integration/**/*.test.ts`, `tests/ai/**/*.test.ts`, `tests/migrations/**/*.test.ts`, `server/**/*.test.ts`
  - **`jsdom` project**: `tests/components/**/*.test.tsx`, `tests/accessibility/**/*.test.tsx`, `tests/pages/**/*.test.tsx`
- **Accessibility Testing**: `jest-axe` + `axe-core` (`tests/accessibility/`) verifying WCAG 2.1 AA compliance (`14/14` tests)
- **End-to-End Testing**: **Playwright `1.57.x`** (`playwright.config.ts`, `tests/e2e/`)
- **HTTP & React Utilities**: `supertest`, `@testing-library/react`, `@testing-library/jest-dom`, `@testing-library/user-event`
- **Workspace Hygiene**: `pretest` / `posttest` hooks in `package.json` plus `tests/globalTeardown.ts` automatically remove temporary `.pgdata-test-*` directories so test runs leave **zero** workspace pollution.

---

## Test & Quality Gate Commands

All commands below match `package.json` and run in CI (`.github/workflows/ci.yml`):

```bash
# Strict TypeScript checking (noImplicitAny: true across app + tsconfig.electron.json)
npm run check

# ESLint 9 + eslint-plugin-security
npm run lint

# Strict Drizzle <-> PostgreSQL/PGlite migration parity gate (76 tables, 194 indexes)
npm run db:validate-parity

# Run all unit, integration, component & accessibility tests (non-watch)
npm run test:run

# Run full Vitest suite with V8 coverage threshold enforcement
npm run test:coverage

# Rank uncovered lines by file/folder from coverage-final.json
npm run test:coverage:hotspots

# Run WCAG 2.1 AA accessibility test suite (14/14 tests)
npm run test:a11y

# Static semantic link & route verification
npm run test:ui-semantics

# Production build + frontend bundle size budget check
npm run test:size

# Playwright end-to-end test suite (LOCAL_SERVER=true supported cleanly under NODE_ENV=test)
npm run test:e2e

# Interactive watch mode / targeted file run
npm test -- --watch
npx vitest run tests/unit/postgresProvider.test.ts
```

---

## Current Verified Baseline & Coverage Ratchet

### Suite Baseline
- **Unit, Integration & Component Suite**: **191 test files / 1,760 passing tests** (including Phase 2 theater-test rewrites against real production services and Phases 3–5 regression/strengthening tests for `PostgresDbProvider`, validation utilities, security headers, `POST /api/health/metrics` allowlisting, `digitalTwinService`, admin routes, native PDF/`.docx` export routes, local loopback auth bypass, GDPR privacy/retention, and frontend API contract alignment).
- **Accessibility Suite (`npm run test:a11y`)**: **14/14 WCAG 2.1 AA tests passing** (with clean `aria-label` coverage and zero rule-suppression hacks).
- **Playwright End-to-End Suite (`npx playwright test --project=chromium`)**: **19/19 Chromium E2E tests passing** across `auth.spec.ts` (11), `document-workflow.spec.ts` (5), and `upload.spec.ts` (3).
- **Schema Parity (`npm run db:validate-parity`)**: **76/76 tables** and **194/194 indexes** verified with **0 column drift** across PostgreSQL and PGlite migrations.

### Enforced V8 Coverage Thresholds (`vitest.config.ts`)
Coverage is measured honestly across all application source files (`client/src/**/*.{ts,tsx}`, `server/**/*.{ts,tsx}`, `shared/**/*.{ts,tsx}`, excluding UI primitive wrappers, stories, and declarations) with an enforced ratchet:

| Metric | Verified Actual | Enforced Minimum (`vitest.config.ts`) |
|---|---|---|
| **Lines** | `55.83%` | `54%` |
| **Functions** | `55.93%` | `54%` |
| **Branches** | `45.78%` | `44%` |
| **Statements** | `55.12%` | `53%` |

Use `npm run test:coverage:hotspots` to inspect the highest-impact uncovered files when raising the ratchet incrementally.

---

## Test Directory Structure

```text
tests/
├── setup.ts                  # Shared test setup & environment defaults
├── globalTeardown.ts         # Automatic cleanup of temporary PGlite test directories
├── accessibility/            # WCAG 2.1 AA jest-axe component & page tests (14 tests)
├── ai/                       # AI orchestration, guardrails & model routing tests
├── components/               # React component, hook & page interaction tests (jsdom)
│   └── utils/renderWithProviders.tsx
├── e2e/                      # Playwright end-to-end browser suites
├── integration/              # Express + PGlite HTTP/API integration suites
├── migrations/               # Database migration & parity verification tests
├── pages/                    # Full page smoke & routing tests
└── unit/                     # Service, repository, middleware, Electron & provider unit tests
```

---

## Writing High-Signal Tests

### Principles
1. **Test Production Code Directly**: Never write theater tests that assert against local stub copies or tautologies (`expect(true).toBe(true)`). Import and exercise the actual service, route, repository, or React component.
2. **Isolate Tenant & Security Boundaries**: Include negative assertions for unauthorized `X-Organization-Id` headers (`403 ORG_ACCESS_DENIED`), missing CSRF tokens, invalid telemetry event types (`POST /api/health/metrics` rejecting `auditor_comment`/`dsar_deletion_request` with `400`), and pre-MFA session isolation.
3. **Avoid Hardcoded Secrets & Workspace Pollution**: Use ephemeral temp paths (`os.tmpdir()`) for filesystem or PGlite tests and clean them up in `afterAll`/`afterEach`.

### Example: Unit Test (Node Project)
```typescript
import { describe, it, expect } from 'vitest';
import { normalizeDbFrameworkParam } from '../../server/routes/templates';

describe('normalizeDbFrameworkParam', () => {
  it('normalizes uppercase framework aliases cleanly', () => {
    expect(normalizeDbFrameworkParam('ISO27001')).toBe('iso27001');
    expect(normalizeDbFrameworkParam('SOC-2')).toBe('soc2');
  });

  it('rejects unsupported frameworks', () => {
    expect(() => normalizeDbFrameworkParam('UNKNOWN')).toThrow();
  });
});
```

### Example: Component & Accessibility Test (jsdom Project)
```typescript
import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { axe, toHaveNoViolations } from 'jest-axe';
import { ErrorBoundary } from '../../client/src/components/ErrorBoundary';

expect.extend(toHaveNoViolations);

describe('ErrorBoundary', () => {
  it('renders children accessibly with zero axe violations', async () => {
    const { container, getByText } = render(
      <ErrorBoundary>
        <main><h1>Compliance Workspace</h1></main>
      </ErrorBoundary>
    );
    expect(getByText('Compliance Workspace')).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });
});
```

---

## Continuous Integration (`.github/workflows/ci.yml`)

GitHub Actions executes on every push to `main`, release tag `v*`, and pull request on Node.js `22.14.0`:
1. **`lint`**: `npm run check`, `npm run lint`, `npm run test:ui-semantics`, `npm run db:validate-parity`
2. **`test`**: `npm run test:coverage -- --run` and `npm run test:a11y`
3. **`security` & `dependency-scan`**: `npm audit --omit=dev` (0 Critical CVEs; blocks all unwaived High advisories, with a time-boxed waiver strictly scoped to upstream-blocked `GHSA-mrhx-c7xc-m3w5` on `zod`/`openai` pending `drizzle-zod` v4 support) + CodeQL `security-extended`
4. **`license-scan` & `sbom`**: Hard fail on `AGPL;SSPL` + CycloneDX SBOM upload
5. **`build`**: Full production build + `npm run test:size` bundle budget gate
6. **`e2e`**: Chromium Playwright E2E suite (`NODE_ENV=test`, `DEPLOYMENT_MODE=local`, `LOCAL_SERVER=true`)
7. **`release-policy`** (tags `v*`): Windows Authenticode signing validation (`npm run windows:validate`), `npm run build:win:release`, and `scripts/verify-windows-signatures.ps1`

---

## Troubleshooting

- **Playwright E2E server won't bind under `NODE_ENV=test`**: Ensure `LOCAL_SERVER=true` is set (configured automatically in `playwright.config.ts` and `.github/workflows/ci.yml`).
- **Leftover `.pgdata-test-*` directories**: Run `npm run pretest` or let `tests/globalTeardown.ts` clean up after a full Vitest run.
- **Individual test timeouts**: Default Vitest `testTimeout` and `hookTimeout` are `60000ms` (`vitest.config.ts`) to accommodate PGlite WASM cold starts on shared CI runners.

See [TROUBLESHOOTING.md](TROUBLESHOOTING.md) for additional diagnostics.
