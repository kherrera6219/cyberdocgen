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

This section documents the **actual, verified security controls** implemented in `cyberdocgen@2.4.0` as well as explicit boundaries where capabilities are not claimed.

### Authentication, Sessions & Access Control
- **Session Hardening:** PostgreSQL-backed sessions (`connect-pg-simple` in cloud mode), minimum 32-character `SESSION_SECRET` enforced at cloud startup, session ID regeneration (`req.session.regenerate()`) on enterprise login and OIDC/Entra ID callbacks, idle and absolute session timeouts, and full session revocation on password reset/change. Password reset and email verification tokens are stored as SHA-256 hashes (30-minute reset TTL).
- **Multi-Factor Authentication (MFA):** TOTP MFA (`POST /api/auth/enterprise/verify-mfa-login`, `/api/auth/mfa/*`) with per-user time-step replay prevention, `scrypt`-hashed backup codes, fail-closed `enforceMFATimeout`, and verified MFA required before overwriting an existing TOTP secret. Plaintext `otpauth://` QR URLs are never persisted in the database.
- **Enterprise Identity Providers:**
  - **Microsoft Entra ID:** Enforces `AZURE_AD_TENANT_ID` / `ALLOWED_AZURE_TENANT_IDS` allowlists (refuses unrestricted `/common/v2.0`), constant-time OAuth `state` verification, CIDR IP matching (`ipaddr.js`), Conditional Access device-compliance claim inspection, and `amr`-derived `mfaVerified`.
  - **LDAP / Active Directory:** Rejects empty passwords before bind, escapes usernames per RFC 4515, validates LDAP URLs against SSRF/metadata IPs, and enforces `ldaps://` or StartTLS in production.
- **RBAC & Multi-Tenant Isolation:** Fail-closed `extractOrganizationContext` (`403 ORG_ACCESS_DENIED` on unauthorized `X-Organization-Id`), organization-scoped `requireOrganizationRole(...)` and `requirePermission(...)`, platform-only `requireSystemAdmin()` on global admin/diagnostic/retention/LDAP/network routes, and database-level **PostgreSQL Row-Level Security (RLS)** (`public.current_app_organization_id()`) across 25 multi-tenant tables in cloud mode.

### Cryptography, Secrets & Honest Attestation Boundaries
- **Field-Level Encryption (`server/services/encryption.ts`):** AES-256-GCM with 12-byte random IVs, 16-byte authentication tags, and AAD binding (`classification` + context) using `ENCRYPTION_KEY`; separate HMAC integrity key (`DATA_INTEGRITY_SECRET`) and audit chain key (`AUDIT_LOG_SECRET`). Sensitive DB credentials (LDAP bind passwords, directory-sync client secrets, GitHub PATs, cloud OAuth tokens) are encrypted as `DataClassification.RESTRICTED` and masked on read.
- **Desktop Secrets & IPC (`electron/`):** Local desktop backend secrets are encrypted via Electron's OS-backed `safeStorage` (Windows DPAPI / macOS Keychain / Linux libsecret). Local HTTP requests are protected by a per-launch `LOCAL_IPC_TOKEN` verified with `crypto.timingSafeEqual`. Renderer file IPC (`read-file`/`write-file`) is strictly confined to `<userData>/exports/` with symlink checks, `will-navigate` enforces exact origin parsing, and DevTools are stripped in packaged builds.
- **Explicit Attestation Boundaries (No Overstated Claims):**
  - **E-Signature Seals / HSM:** Default signature envelopes emit `SoftwareHMAC:` seals rather than hardware TPM 2.0 HSM attestations. Hardware-backed sealing and key storage require integrating an external HSM/KMS via the `HSM_PROVIDER` / `IKmsKeyStore` extension points.
  - **WebAuthn / Document Sign-Offs:** `POST /api/auditor-vault/sign` sets `verified: true` **only** after cryptographic verification against a supplied public key or registered `passkeyCredentials` record.
  - **PDF Downloads:** `pdfSecurityService` and Trust Center downloads apply dynamic per-buyer text watermarks ephemerally (`encryptionLevel: 'NONE_WATERMARK_ONLY'`, `passwordProtected: false`). Native AES-256 PDF password encryption is **not** performed by `pdf-lib`.
  - **Standalone Auditor Vault (`.html`):** Exports a self-contained, XSS-escaped HTML package with a strict per-export nonce `<meta http-equiv="Content-Security-Policy">` and SHA-256 evidence digests. It is **not** an encrypted archive.

### Auditability, Privacy & AI Guardrails
- **Tamper-Evident Audit Chain:** Per-organization serialized HMAC-SHA256 chain (`pg_advisory_xact_lock` inside `db.transaction()`) covering all 13 forensic fields via deterministic `stableStringify`, protected against `UPDATE`/`DELETE` by the PostgreSQL `prevent_audit_log_mutation` trigger, and verifiable in constant time via `GET /api/audit-trail/verify-chain`.
- **AI Egress & PII Guardrails:** Fail-closed PII/PHI & secret redaction (`aiGuardrailsService.detectAndRedactPII`) runs prior to external LLM or opt-in OpenAI Moderation API calls (`ENABLE_OPENAI_MODERATION=true`), combined with `enforceAIEgressPolicy()` enforcing `AIR_GAP_MODE`, HIPAA BAA/ZDR rules, and organization data residency policies (`/api/privacy/residency`).
- **GDPR Privacy Endpoints:** Persisted DSAR portability export (`GET /api/privacy/export`) and transactional right-to-erasure (`POST /api/privacy/erasure`).

### Network, Application, Upload & Container Hardening
- **SSRF & CORS:** All user-influenced outbound requests (Jira, web crawler, website extraction) route through DNS-pinned `safeFetch()` backed by `ipaddr.js` CIDR blocking (IPv4/IPv6/IPv4-mapped/RFC1918/link-local/CGNAT/ULA/cloud metadata) with manual redirect re-validation. Production cloud CORS requires explicit `ALLOWED_ORIGINS` (denying cross-origin requests when unset).
- **Headers, CSRF & Uploads:** Strict CSP with per-request `res.locals.cspNonce` injection into `index.html`, double-submit session-bound CSRF verified with `crypto.timingSafeEqual` (including logout routes), auth-before-Multer upload ordering, streaming `yauzl` repository ZIP extraction blocking `.env`/`*.pem`/`*.key` and zip bombs, CSV formula-injection neutralization on exports, and `application/octet-stream` + `X-Content-Type-Options: nosniff` on stored file downloads.
- **Containers & Supply Chain:** Non-root UID/GID `10001`, `readOnlyRootFilesystem: true`, `cap_drop: [ALL]`, `RuntimeDefault` seccomp, restrictive K8s `NetworkPolicy`, CI `npm audit --omit=dev --audit-level=high`, hard-failing `AGPL;SSPL` license check, CycloneDX SBOM generation, Trivy CRITICAL/HIGH scanning, and Cosign keyless image signing.

---

## Related Security Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)
- [docs/API_ENDPOINTS.md](docs/API_ENDPOINTS.md)
- [docs/SECURITY.md](docs/SECURITY.md)
- [docs/SECURITY_PRODUCTION_REVIEW.md](docs/SECURITY_PRODUCTION_REVIEW.md)
- [docs/INCIDENT_RESPONSE.md](docs/INCIDENT_RESPONSE.md)
- [docs/SUPPLY_CHAIN_SECURITY.md](docs/SUPPLY_CHAIN_SECURITY.md)
