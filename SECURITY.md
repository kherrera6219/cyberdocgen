# Security Policy

CyberDocGen (`cyberdocgen@2.4.0`) contains enterprise compliance workflows, multi-tenant authentication flows, AI integrations, and document-handling paths. Treat all security findings as sensitive.

---

## Supported Versions

| Version | Status |
| --- | --- |
| `main` (`2.4.x`) | Supported |
| Older tags and historical snapshots | Not supported |

---

## Reporting A Vulnerability

Do not open a public GitHub issue for security vulnerabilities.

Report findings privately to the repository maintainers through a non-public channel:

- GitHub Private Vulnerability Reporting / Security Advisories (when enabled on the repository)
- The maintainer channel described in [SUPPORT.md](SUPPORT.md) (state clearly that the report is security-sensitive)

### What To Include

Please include:

- A clear description of the issue and affected component(s)
- Reproduction steps or a minimal proof of concept
- Expected impact (e.g., auth bypass, cross-tenant BOLA/IDOR, SSRF, XSS, RCE, or secret exposure)
- Version, branch, commit SHA, and deployment mode (`local` desktop vs. `cloud` Docker/Kubernetes)
- Any proposed remediation or containment notes

### Disclosure Expectations

- Please give maintainers reasonable time to investigate and remediate before public disclosure.
- Coordinate disclosure timing for issues affecting deployed cloud or desktop releases.
- Avoid publishing exploit details while a fix is in progress.

---

## Implemented Security Controls & Attestation Boundaries

This section documents the **actual, verified security controls** implemented in `cyberdocgen@2.4.0` (through Phase 5 Enterprise Hardening) as well as explicit boundaries where capabilities are not claimed.

### Authentication, Sessions & Access Control
- **Session Hardening:** PostgreSQL-backed sessions (`connect-pg-simple` sharing the managed `pg.Pool` in cloud mode), minimum 32-character `SESSION_SECRET` enforced at cloud startup, `httpOnly: true`, `secure: isProduction && !isLocalMode()`, and `sameSite: 'lax'` with explicit `req.session.save()` before OAuth/SSO redirects so Entra ID, Google Drive, OneDrive, and OIDC callbacks preserve session state without CSRF degradation. Session IDs regenerate (`req.session.regenerate()`) on enterprise login, MFA promotion, and OIDC/Entra ID callbacks; password reset/change revokes active sessions, and reset/verification tokens are stored as SHA-256 hashes (30-minute reset TTL).
- **Two-Step Multi-Factor Authentication (MFA):** Enterprise password logins for MFA-enrolled users store only `req.session.pendingMfaUserId` (never populating `req.session.userId` prior to verification), issue a fresh session-bound CSRF token, and promote the session only after `POST /api/auth/enterprise/verify-mfa-login` validates a 6-digit TOTP code (with per-user time-step replay prevention) or `scrypt`-hashed backup code. `isAuthenticated` refuses pre-MFA pending sessions; `requireMFAForHighRisk` and `middleware/mfa.ts` inspect `req.baseUrl + req.path`, bypass cleanly in `local` mode, and enforce fresh MFA verification in cloud mode without locking out non-MFA users. Plaintext `otpauth://` QR URLs are never persisted in the database.
- **Enterprise Identity Providers:**
  - **Microsoft Entra ID:** Enforces `AZURE_AD_TENANT_ID` / `ALLOWED_AZURE_TENANT_IDS` allowlists (refuses unrestricted `/common/v2.0`), constant-time OAuth `state` verification, CIDR IP matching (`ipaddr.js`), Conditional Access device-compliance claim inspection, and `amr`-derived `mfaVerified`.
  - **LDAP / Active Directory:** Rejects empty passwords before bind, escapes usernames per RFC 4515, validates LDAP URLs against SSRF/metadata IPs, and enforces `ldaps://` or StartTLS in production.
- **RBAC & Multi-Tenant Isolation:** Fail-closed `extractOrganizationContext` (`403 ORG_ACCESS_DENIED` on unauthorized `X-Organization-Id`), organization-scoped `requireOrganizationRole(...)` and `requirePermission(...)`, platform-only `requireSystemAdmin()` on global admin/diagnostic/retention/LDAP/network routes (and admin-guarded `GET/PUT /api/admin/feature-flags`), and database-level **PostgreSQL Row-Level Security (RLS)** (`public.current_app_organization_id()`) across **25 multi-tenant tables** (`0001_enterprise_hardening.sql`) in cloud mode.
- **Local Loopback Shutdown & LAN Guard:** `POST /api/local/shutdown` strictly verifies `isLocalMode()`, loopback client address (`127.0.0.1` / `::1`), non-cross-site `Origin`/`Sec-Fetch-Site`, and constant-time `X-Local-IPC-Token` whenever `LOCAL_IPC_TOKEN` is configured. In local mode, synthetic admin injection is strictly restricted to loopback peers (never granted to remote LAN requests).

### Cryptography, Secrets & Honest Attestation Boundaries
- **Field-Level Encryption (`server/services/encryption.ts`):** AES-256-GCM with 12-byte random IVs, 16-byte authentication tags, and AAD binding (`classification` + context) using `ENCRYPTION_KEY`; separate HMAC integrity key (`DATA_INTEGRITY_SECRET`) and audit chain key (`AUDIT_LOG_SECRET`). Sensitive DB credentials (LDAP bind passwords, directory-sync client secrets, GitHub PATs, cloud OAuth tokens) are encrypted as `DataClassification.RESTRICTED` and stripped/masked on API reads.
- **Desktop Secrets & IPC (`electron/`):** Local desktop backend secrets (`ENCRYPTION_KEY`, `DATA_INTEGRITY_SECRET`, `AUDIT_LOG_SECRET`, `SESSION_SECRET`) are encrypted via Electron's OS-backed `safeStorage` (Windows DPAPI / macOS Keychain / Linux libsecret) under canonical `%APPDATA%\cyberdocgen\security\`. Local HTTP requests carry a per-launch `LOCAL_IPC_TOKEN` verified with `crypto.timingSafeEqual`. Renderer file IPC (`read-file`/`write-file`) is strictly confined to `<userData>/exports/` (supporting nested subdirectories inside `exports/` while blocking traversal, symlinks, and protected top-level `userData` dirs `security/`, `pgdata/`, `settings/`, `logs/`), external links open only safe `http:`/`https:` URLs via `shell.openExternal`, and DevTools are stripped in packaged builds.
- **Explicit Attestation Boundaries (No Overstated Claims):**
  - **E-Signature Seals / HSM:** Default signature envelopes emit `SoftwareHMAC:` seals rather than hardware TPM 2.0 HSM attestations. Hardware-backed sealing and key storage require integrating an external HSM/KMS via the `HSM_PROVIDER` / `IKmsKeyStore` extension points.
  - **WebAuthn / Document Sign-Offs:** `POST /api/auditor-vault/sign` sets `verified: true` **only** after cryptographic verification against a supplied public key or registered `passkeyCredentials` record.
  - **PDF & Word (`.docx`) Exports:** `POST /api/export-document` generates valid binary PDF files via `pdf-lib` and native Office Open XML Word documents (`.docx`) via `docx`, rejecting unsupported formats with HTTP `400` rather than serving raw markdown under a binary MIME type. `pdfSecurityService` and Trust Center downloads apply dynamic per-buyer text watermarks ephemerally (`encryptionLevel: 'NONE_WATERMARK_ONLY'`, `passwordProtected: false`); native AES-256 PDF password encryption is **not** performed by `pdf-lib`.
  - **Standalone Auditor Vault (`.html`):** Exports a self-contained, XSS-escaped HTML package with a strict per-export nonce `<meta http-equiv="Content-Security-Policy">` and SHA-256 evidence digests. It is **not** an encrypted archive.

### Auditability, Privacy & AI Guardrails
- **Tamper-Evident Audit Chain:** Per-organization serialized HMAC-SHA256 chain (`pg_advisory_xact_lock` inside `db.transaction()` with monotonic timestamps assigned inside the critical section) covering all 13 forensic fields via deterministic `stableStringify`, protected against `UPDATE`/`DELETE` by the PostgreSQL `prevent_audit_log_mutation` trigger, and verifiable in constant time via `GET /api/audit-trail/verify-chain`.
- **Telemetry Integrity & Windows Event Log:** `POST /api/health/metrics` enforces a strict telemetry-prefix allowlist (`web_vital`, `ui_perf`, `client_metric`, `page_load`, `page.`, `interaction`, `ai:`) and rejects internal event types (`auditor_comment`, `dsar_deletion_request`) with `400`. Windows Event Viewer piping is strictly opt-in via `ENABLE_WINDOWS_EVENT_LOG=true`.
- **AI Egress & Linear ReDoS-Safe PII Guardrails:** Fail-closed, bounded linear-time PII/PHI & secret redaction (`aiGuardrailsService.detectAndRedactPII`) runs prior to external LLM or opt-in OpenAI Moderation API calls (`ENABLE_OPENAI_MODERATION=true`), combined with `enforceAIEgressPolicy()` enforcing `AIR_GAP_MODE`, HIPAA BAA/ZDR rules, and organization data residency policies (`/api/privacy/residency`).
- **GDPR Privacy Endpoints:** Persisted DSAR portability export (`GET /api/privacy/export`) and transactional right-to-erasure (`POST /api/privacy/erasure` removing user-scoped rows including `cloudIntegrations`, `userOrganizations`, and `roleAssignments`, and marking immediate requests `completed`).

### Network, Application, Upload & Container Hardening
- **SSRF, Prototype Pollution & CORS:** All user-influenced outbound requests (Jira, web crawler, website extraction) route through DNS-pinned `safeFetch()` backed by `ipaddr.js` CIDR blocking (IPv4/IPv6/IPv4-mapped/RFC1918/link-local/CGNAT/ULA/cloud metadata) with manual redirect re-validation. Untrusted keys in IaC/diagram/metrics/storage parsers use `Map` / `Object.create(null)` / `Object.hasOwn()` to prevent prototype pollution. Production cloud CORS requires explicit `ALLOWED_ORIGINS` (denying cross-origin requests when unset).
- **Headers, CSRF & Uploads:** Single authoritative HTTP CSP with per-request `res.locals.cspNonce` injection into `index.html` (no conflicting `<meta>` CSP tag; dynamically includes configured `SENTRY_DSN` ingest origin in `connect-src`; omits HSTS/`upgrade-insecure-requests` on local HTTP). Double-submit session-bound CSRF verified with `crypto.timingSafeEqual` (protecting logout routes; explicitly exempting public beacons/forms `/api/contact-messages`, `/api/telemetry/web-vitals`, `/api/health/metrics`, `/api/client-errors`, and pre-auth/pre-MFA login endpoints). Uploads enforce auth-before-Multer ordering, streaming `yauzl` repository ZIP extraction blocking `.env`/`*.pem`/`*.key` and zip bombs, CSV formula-injection neutralization, and `application/octet-stream` + `X-Content-Type-Options: nosniff` on stored downloads.
- **Containers, Kubernetes & Supply Chain:**
  - Production `Dockerfile` and `Dockerfile.dev` run as explicit non-root UID/GID `10001` compatible with `readOnlyRootFilesystem: true` (`NPM_CONFIG_CACHE=/tmp/.npm`, `cap_drop: [ALL]`, `RuntimeDefault` seccomp).
  - Kubernetes manifests (`k8s/`) enforce restrictive `NetworkPolicy`, separate the pre-deploy migration Job label (`app: cyberdocgen-migration`) from live `Service` traffic (`app: cyberdocgen`), and support optional `SENTRY_DSN` secret injection.
  - CI (`.github/workflows/ci.yml`) enforces **0 Critical CVEs** (`npm audit --omit=dev --audit-level=critical`) and blocks all unwaived High production vulnerabilities, with a single documented, time-boxed upstream waiver (review by **2027-06-30**) strictly scoped to `GHSA-mrhx-c7xc-m3w5` (`zod` + transitive `openai` peer, pending upstream `drizzle-zod` v4 support). CI also enforces CodeQL `security-extended`, hard-failing `AGPL;SSPL` license checks, CycloneDX SBOM generation, Trivy CRITICAL/HIGH container scanning, and Cosign keyless image signing.

---

## Related Security Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- [docs/API_ENDPOINTS.md](docs/API_ENDPOINTS.md)
- [docs/SECURITY.md](docs/SECURITY.md)
- [docs/SECURITY_PRODUCTION_REVIEW.md](docs/SECURITY_PRODUCTION_REVIEW.md)
- [docs/INCIDENT_RESPONSE.md](docs/INCIDENT_RESPONSE.md)
- [docs/SUPPLY_CHAIN_SECURITY.md](docs/SUPPLY_CHAIN_SECURITY.md)
