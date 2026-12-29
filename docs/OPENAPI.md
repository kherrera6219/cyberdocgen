# OpenAPI Guide

CyberDocGen serves an **OpenAPI 3.1.0** specification (`server/config/swagger.ts`) covering its HTTP API.

---

## Availability & Environment Behavior

Swagger UI and the raw OpenAPI JSON document are registered conditionally in `server/routes.ts` when **either**:

- `NODE_ENV === "development"` (`isDevEnvironment`), **or**
- `ENABLE_SWAGGER === "true"`

| Environment | Default Behavior | Endpoints When Enabled |
|---|---|---|
| **Development (`NODE_ENV=development`)** | **Enabled automatically** | `GET /api-docs` (Swagger UI), `GET /api-docs.json` (OpenAPI 3.1 JSON) |
| **Production (`NODE_ENV=production`)** | **Disabled by default** (`404`) | Enabled only when `ENABLE_SWAGGER=true` is explicitly set |

### Enabling Locally or in Staging/Production

```bash
# Development (Swagger is enabled automatically)
npm run dev

# Production / Staging (explicit opt-in required)
ENABLE_SWAGGER=true npm start
```

Open:

```text
http://localhost:5000/api-docs
http://localhost:5000/api-docs.json
```

---

## Spec Resolution (Prebuilt vs. Runtime `swagger-jsdoc`)

`server/config/swagger.ts` resolves the OpenAPI document in two stages:

1. **Prebuilt Artifact (Production Bundles)**: Checks for a prebuilt `openapi.json` (`server/config/openapi.json`, `../openapi.json`, or `dist/openapi.json`) and dynamically sets `servers[0].url` from `getRuntimeConfig().server.baseUrl` / `BASE_URL`.
2. **Development Runtime Generation**: Falls back to `swagger-jsdoc` scanning `server/routes.ts` and `server/routes/**/*.ts` for `@openapi` JSDoc blocks. A scoped, non-persistent YAML compatibility shim is restored in a `finally` block so global YAML parsing (such as OSCAL 1.1 YAML) is never mutated.

---

## Authentication & Security Schemes

The OpenAPI definition (`components.securitySchemes`) declares:

- **`cookieAuth`** (`apiKey` in `cookie`, name `connect.sid`): Primary session cookie (`httpOnly: true`, `sameSite: 'lax'`, `secure: true` in cloud production) obtained via:
  - `GET /api/login` (Replit OIDC)
  - `POST /api/auth/enterprise/login` (returns `requiresMFA: true` + fresh `csrfToken` while holding `pendingMfaUserId` until `POST /api/auth/enterprise/verify-mfa-login` promotes the session)
  - `GET /api/auth/microsoft/login` (Microsoft Entra ID OIDC/PKCE)
  - `POST /api/auth/temp-login` (local desktop or non-production `ENABLE_TEMP_AUTH=true` only)
- **`csrfToken`** (`apiKey` in `header`, name `X-CSRF-Token`): Session-bound CSRF token required on state-changing requests (`POST`, `PUT`, `PATCH`, `DELETE`), fetched from `GET /api/csrf-token`. Public rate-limited beacons/forms (`/api/contact-messages`, `/api/telemetry/web-vitals`, `/api/health/metrics`, `/api/client-errors`) and pre-auth/pre-MFA login endpoints are explicitly exempt.
- **`sessionAuth`**: Backward-compatible cookie alias pointing to `connect.sid` so legacy annotations remain valid; new `@openapi` blocks should use `cookieAuth` and `csrfToken`.

### Versioning, Tenant & Idempotency Headers
- All `/api/*` endpoints are also addressable under `/api/v1/*` and return `API-Version: 1`.
- Multi-tenant requests may specify `X-Organization-Id` (unauthorized organization IDs return `403 ORG_ACCESS_DENIED`).
- Mutating and async job `POST` endpoints accept `Idempotency-Key` for safe retries.
- Key Phase 3–4 routes documented in [API_ENDPOINTS.md](API_ENDPOINTS.md) include `POST /api/local/shutdown`, `GET /api/ai/hub-insights`, `/api/frameworks/{spreadsheet-templates,autofill,template-data}`, `GET/PUT /api/admin/feature-flags`, allowlisted `POST /api/health/metrics`, and binary `pdf-lib` export on `POST /api/export-document`.

### Standard Error Schema (`#/components/schemas/Error`)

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

---

## Source Files

```text
server/config/swagger.ts   OpenAPI 3.1 definition, security schemes, prebuilt loader & swagger-jsdoc fallback
server/routes.ts           Conditional /api-docs & /api-docs.json registration (isDevEnvironment || ENABLE_SWAGGER=true)
server/routes/**/*.ts      Route-level @openapi JSDoc annotations
```

---

## Updating the Spec & Generating Typed Clients

1. Add or update `@openapi` JSDoc annotations in the relevant route module using `cookieAuth` and `csrfToken` security schemes.
2. Keep request/response schemas aligned with the route's Zod validators in `server/validation/requestSchemas.ts`.
3. Start the server (`npm run dev`, or with `ENABLE_SWAGGER=true` in production mode) and verify both `/api-docs` and `/api-docs.json`.
4. Generate TypeScript API types when needed:

```bash
npx openapi-typescript http://localhost:5000/api-docs.json -o client/src/types/api.ts
```

---

## Troubleshooting

- **`404` on `/api-docs` in production**: Set `ENABLE_SWAGGER=true` before starting the server.
- **Empty `paths: {}` in bundled production builds**: Ensure a prebuilt `dist/openapi.json` artifact is packaged alongside `dist/index.cjs` (bundled CJS deployments do not ship raw `.ts` route source files).
- **Missing route in Swagger UI**: Confirm the route file resides under `server/routes/**/*.ts` and uses a valid `@openapi` JSDoc block referencing `cookieAuth` / `csrfToken`.
