# Windows Desktop Deployment Guide

**Version 2.4.0** | Enterprise Hardened Desktop Runtime

CyberDocGen includes a native Windows 10/11 Desktop application powered by **Electron 45**. This build is designed for **offline-first, local-only usage** or air-gapped environments where a cloud PostgreSQL instance is not available.

---

## Architecture

The Windows Desktop build (`npm run build:win`) operates in `DEPLOYMENT_MODE=local` with the following architecture and security controls:

### 1. Embedded Persistence (PGlite WASM + `pgvector`)
Instead of connecting to an external PostgreSQL database (legacy SQLite / `better-sqlite3` has been retired):
- The application automatically initializes an in-process **PGlite WASM** PostgreSQL engine (`@electric-sql/pglite`) with `pgvector` support, running the exact same **76-table / 194-index** Drizzle schema as cloud PostgreSQL 16+.
- **Canonical User Data Directory**: `%APPDATA%\cyberdocgen\` (`C:\Users\%USERNAME%\AppData\Roaming\cyberdocgen\`). On first launch after upgrading from older builds, Electron automatically performs a safe one-time migration from legacy `%APPDATA%\rest-express\`.
- **Database Directory**: `%APPDATA%\cyberdocgen\pgdata\` (or `./local-data/` in CLI dev mode).
- **Backup Format**: HMAC-signed gzip PGlite archives (`.tar.gz` / `.pgbackup` + `.integrity.json` integrity sidecar) created via `POST /api/local/backup` and restored atomically via `POST /api/local/restore`.
- **Zero-Configuration Startup**: Local mode runs Drizzle PGlite migrations from `app.asar.unpacked\dist\migrations\pglite\` automatically on boot.

### 2. OS-Protected Secrets, IPC Isolation & Loopback Security
- **OS `safeStorage` Secrets**: On first launch, `ENCRYPTION_KEY`, `DATA_INTEGRITY_SECRET`, `AUDIT_LOG_SECRET`, and `SESSION_SECRET` are auto-generated and encrypted using Electron's OS-backed `safeStorage` (Windows DPAPI) at `%APPDATA%\cyberdocgen\security\backend-secrets.json`.
- **Per-Launch `LOCAL_IPC_TOKEN`**: Electron generates a random 32-byte `LOCAL_IPC_TOKEN` per launch, injects `x-local-ipc-token` strictly on requests to `http://127.0.0.1:<port>`, and the local backend verifies it with `crypto.timingSafeEqual`.
- **Sandboxed File IPC**: Renderer file read/write IPC is strictly confined to `%APPDATA%\cyberdocgen\exports\` (supporting safe nested subdirectories inside `exports/`, while blocking `..` traversal, symbolic links, disallowed extensions, and top-level protected `userData` directories `security/`, `pgdata/`, `settings/`, and `logs/`).
- **External Links & Window Chrome**: Native OS window chrome (`frame: true`) provides standard Windows minimize/maximize/close controls; the system tray loads the bundled `build/icon.ico`; external `http:`/`https:` links safely open in the system browser via `shell.openExternal` while blocking unsafe schemes (`file:`, `javascript:`). DevTools are stripped in packaged builds.
- **Seamless Local Entry**: Loopback-only local auth bypass authenticates the desktop user cleanly without requiring cloud SSO (remote LAN requests cannot receive synthetic admin bypass).

### 3. Process Management & Graceful Shutdown
- **CJS Module Isolation**: `scripts/build-server.js` emits `dist/electron/package.json` (`{"type": "commonjs"}`) alongside `dist/electron/main.js` and `dist/electron/preload.js`, preventing ESM/CJS conflicts with root `"type": "module"`.
- **Orphan Cleanup & Dynamic Porting**: Stale backend PIDs from prior crashes are cleaned up on startup; the backend binds to `127.0.0.1` starting at port `5231` (auto-advancing if busy).
- **Graceful PGlite Drain**: Electron sends `{ type: 'shutdown' }` over `utilityProcess` (`process.parentPort`), and the backend drains HTTP connections and closes PGlite cleanly before exit (including prior to `autoUpdater.quitAndInstall()`). Standalone CLI tooling (`stop.bat`) can also trigger clean shutdown via loopback-only `POST /api/local/shutdown`.
- **Bounded Auto-Restart**: Unexpected backend exits trigger up to 3 exponential-backoff restarts with crash logs written locally (`crashReporter` with `uploadToServer: false`).
- **Windows Event Log (Opt-In)**: Windows Event Viewer piping is disabled by default (avoiding ~3s non-admin PowerShell startup stalls) and can be explicitly enabled with `ENABLE_WINDOWS_EVENT_LOG=true`.

---

## Building Windows Packages

### Prerequisites
- Node.js `>=22.12.0` (Node 22 LTS)
- Git
- Windows 10 or 11 (x64)

### Build Commands

```powershell
# Standard Windows NSIS installer build
npm run build:win

# Release-signed build (enforces Authenticode signing policy in CI)
npm run build:win:release

# Validate packaging config & assets (WACK / release policy checks)
npm run windows:validate

# Verify compiled dist/ artifacts
npm run verify:build
```

The build pipeline (`npm run build:win`) runs:
1. **Vite Frontend Build**: Compiles the React SPA to `dist/public/`.
2. **Server & Electron Bundle (`scripts/build-server.js`)**: Bundles the Express backend (`dist/index.cjs`), copies PGlite WASM/data/vector assets and `dist/migrations/pglite/`, compiles Electron main/preload (`dist/electron/`), and emits `dist/electron/package.json`.
3. **Electron Builder Packaging (`electron-builder.yml`)**: Packages `app.asar` + `app.asar.unpacked` (unpacked `dist/index.cjs`, PGlite WASM/data/migrations, `build/icon.ico`, `public/favicon.ico`, and native `keytar` via `npmRebuild: true`) and builds the NSIS installer using `installer.nsh` and `uninstaller.nsh`.

**Output Location (`dist/release/`):**
- `dist/release/CyberDocGen-Setup-2.4.0.exe` — Assisted NSIS installer
- `dist/release/win-unpacked/` — Portable unpacked executable for local testing

Silent install/uninstall switches:
- Silent install: `CyberDocGen-Setup-2.4.0.exe /S`
- Silent uninstall (keep data): `"Uninstall CyberDocGen.exe" /S`
- Silent uninstall (remove data): `"Uninstall CyberDocGen.exe" /S /REMOVEALLDATA`

---

## Installation & First Run

1. Open `dist/release/` and run `CyberDocGen-Setup-2.4.0.exe`.
2. Choose an installation directory in the assisted wizard (default: `%LOCALAPPDATA%\Programs\CyberDocGen`).
3. Launch **CyberDocGen** from the Desktop or Start Menu shortcut.
4. On first launch, OS-protected backend secrets are automatically created under `%APPDATA%\cyberdocgen\security\backend-secrets.json` and the embedded PGlite database initializes under `%APPDATA%\cyberdocgen\pgdata\`.
5. Optionally configure AI provider API keys (OpenAI, Anthropic, or Google Gemini) under **Settings → AI API Keys** (stored in Windows Credential Manager via `keytar` / local secrets provider). Leave blank for fully offline air-gapped operation.

---

## Desktop Smoke Testing & Release Signing

Run the scripted desktop smoke verifier:
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\windows-desktop-smoke.ps1
```

Verify Authenticode signatures on generated release artifacts (defaults to `.\dist\release`):
```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\verify-windows-signatures.ps1 -RequireTimestamp
```

Related guides:
- [docs/WINDOWS_DESKTOP_SMOKE_CHECKLIST.md](WINDOWS_DESKTOP_SMOKE_CHECKLIST.md)
- [docs/WINDOWS_RELEASE_EVIDENCE_GUIDE.md](WINDOWS_RELEASE_EVIDENCE_GUIDE.md)

---

## Troubleshooting

### Application shows a blank screen or backend fails to start
- Inspect the Electron startup log at `%APPDATA%\cyberdocgen\logs\startup.log`.
- Verify `%APPDATA%\cyberdocgen\security\backend-secrets.json` is readable by your Windows user account (DPAPI-protected per-user).
- Ensure no stale `CyberDocGen.exe` process is holding a lock on `%APPDATA%\cyberdocgen\pgdata\`.

### Port conflict on startup
- Electron automatically searches for an available loopback port starting at `5231`. Ensure local firewall software allows `127.0.0.1` loopback connections.

### Resetting a corrupted local database
1. Quit CyberDocGen cleanly (or invoke `stop.bat`, which calls `POST /api/local/shutdown`).
2. Back up and move/delete `%APPDATA%\cyberdocgen\pgdata\`.
3. Relaunch CyberDocGen — embedded PGlite will automatically recreate and migrate a clean 76-table schema.
