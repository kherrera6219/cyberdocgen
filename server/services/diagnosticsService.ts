import os from "os";
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import crypto from "crypto";
import * as archiverModule from "archiver";
import type { Archiver, ArchiverOptions } from "archiver";
import { logger } from "../utils/logger";

type ArchiverFactory = (format: "zip" | "tar", options?: ArchiverOptions) => Archiver;

function createZipArchive(options: ArchiverOptions): Archiver {
  const mod = archiverModule as unknown as {
    create?: ArchiverFactory;
    default?: unknown;
  };
  if (typeof mod.default === "function") {
    return (mod.default as ArchiverFactory)("zip", options);
  }
  if (typeof mod.create === "function") {
    return mod.create("zip", options);
  }
  const defaultObj = mod.default as { create?: ArchiverFactory } | undefined;
  if (defaultObj && typeof defaultObj.create === "function") {
    return defaultObj.create("zip", options);
  }
  throw new Error("archiver module does not expose a callable zip factory");
}
import { sanitizeObject, sanitizeString } from "../utils/logSanitizer";
import { databaseHealthService } from "./databaseHealthService";

const SECRETS_PATTERNS = [
  /(?:password|passwd|pwd|secret|token|apikey|api_key|bearer|authorization)\s*[:=]\s*["']?([a-zA-Z0-9_\-./=+]{4,})["']?/gi,
  /(?:ENCRYPTION_KEY|DATA_INTEGRITY_SECRET|AUDIT_LOG_SECRET|SESSION_SECRET|OPENAI_API_KEY|ANTHROPIC_API_KEY|GOOGLE_GENERATIVE_AI_KEY|DATABASE_URL)\s*[:=]\s*["']?([^\s"']{4,})["']?/gi,
];

const DIAGNOSTIC_BUNDLE_TTL_MS = 60 * 60 * 1000; // 1 hour TTL cleanup (CRM-12)
const MAX_LOG_FILE_BYTES = 5 * 1024 * 1024; // 5 MB safety cap per included log file

function sanitizePathSegment(raw: string): string {
  return String(raw || "unknown").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

export interface DiagnosticBundleResult {
  success: boolean;
  bundleId?: string;
  filename?: string;
  /** Intentionally omitted in responses to avoid leaking absolute server paths (SEC-H18) */
  filePath?: undefined;
  error?: string;
}

export class DiagnosticsService {
  getDiagnosticsDir(): string {
    return process.env.LOCAL_DATA_PATH
      ? path.resolve(process.env.LOCAL_DATA_PATH, "diagnostics")
      : path.resolve(process.cwd(), "data/diagnostics");
  }

  /**
   * Resolves a validated diagnostic bundle filename safely inside the diagnostics directory.
   */
  resolveDiagnosticBundlePath(filename: string): string {
    if (
      !filename ||
      filename.includes("..") ||
      filename.includes("/") ||
      filename.includes("\\") ||
      !/^diagnostic-bundle-[a-zA-Z0-9._-]+\.zip$/.test(filename)
    ) {
      throw new Error("Invalid diagnostic bundle filename");
    }
    const baseDir = this.getDiagnosticsDir();
    const resolved = path.resolve(baseDir, filename);
    const relative = path.relative(baseDir, resolved);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error("Diagnostic bundle path traversal blocked");
    }
    return resolved;
  }

  /**
   * Removes expired diagnostic bundles older than 1 hour from disk (CRM-12).
   */
  async cleanupExpiredBundles(ttlMs: number = DIAGNOSTIC_BUNDLE_TTL_MS): Promise<number> {
    const baseDir = this.getDiagnosticsDir();
    let removed = 0;
    try {
      const entries = await fsp.readdir(baseDir, { withFileTypes: true });
      const cutoff = Date.now() - ttlMs;
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith(".zip")) continue;
        const fullPath = path.join(baseDir, entry.name);
        try {
          const stats = await fsp.stat(fullPath);
          if (stats.mtimeMs < cutoff) {
            await fsp.unlink(fullPath);
            removed++;
          }
        } catch {
          // Ignore races with concurrent cleanup
        }
      }
    } catch (err: any) {
      if (err?.code !== "ENOENT") {
        logger.warn("Failed to clean up expired diagnostic bundles", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return removed;
  }

  /**
   * Generates a redacted diagnostic bundle asynchronously via streaming `archiver`
   * (zero blocking sync filesystem I/O). Omits absolute server paths from return payload.
   */
  async generateDiagnosticBundle(organizationId: string): Promise<DiagnosticBundleResult> {
    try {
      const safeOrgId = sanitizePathSegment(organizationId);
      const bundleId = crypto.randomUUID();
      const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
      const filename = `diagnostic-bundle-${safeOrgId}-${timestamp}-${bundleId.slice(0, 8)}.zip`;

      const baseDir = this.getDiagnosticsDir();
      await fsp.mkdir(baseDir, { recursive: true });

      // Enforce 1-hour TTL cleanup before writing new bundle
      await this.cleanupExpiredBundles();

      const targetPath = path.join(baseDir, filename);

      // 1. Gather Host OS Specifications (sanitized)
      const osInfo = sanitizeObject(this.collectSystemSpecs());

      // 2. Gather Database Telemetries (sanitized)
      const dbStats = sanitizeObject(await databaseHealthService.getDatabaseStats());

      // 3. Collect recent log files asynchronously and scrub PII + secrets via unified logSanitizer
      const logDir = process.env.LOCAL_DATA_PATH
        ? path.resolve(process.env.LOCAL_DATA_PATH, "logs")
        : path.resolve(process.cwd(), "logs");

      const scrubbedLogs: Array<{ name: string; content: string }> = [];
      try {
        const files = await fsp.readdir(logDir);
        const logFiles = files
          .filter((f) => f.startsWith("cyberdocgen-") && f.endsWith(".log"))
          .sort();
        const recentLogs = logFiles.slice(-3);

        for (const logFile of recentLogs) {
          const logPath = path.join(logDir, logFile);
          try {
            const st = await fsp.stat(logPath);
            let rawContent: string;
            if (st.size > MAX_LOG_FILE_BYTES) {
              const handle = await fsp.open(logPath, "r");
              try {
                const buf = Buffer.alloc(MAX_LOG_FILE_BYTES);
                const { bytesRead } = await handle.read(
                  buf,
                  0,
                  MAX_LOG_FILE_BYTES,
                  st.size - MAX_LOG_FILE_BYTES
                );
                rawContent = `[TRUNCATED TO LAST ${bytesRead} BYTES]\n` + buf.subarray(0, bytesRead).toString("utf8");
              } finally {
                await handle.close();
              }
            } else {
              rawContent = await fsp.readFile(logPath, "utf8");
            }
            const scrubbedContent = this.redactSecretsAndPii(rawContent);
            scrubbedLogs.push({ name: `logs/${logFile}`, content: scrubbedContent });
          } catch (e) {
            logger.warn(`Failed to include log file ${logFile} in diagnostics`, {
              error: e instanceof Error ? e.message : String(e),
            });
          }
        }
      } catch (err: any) {
        if (err?.code !== "ENOENT") {
          logger.warn("Unable to read log directory for diagnostic bundle", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // 4. Stream archive asynchronously to disk using archiver
      await this.writeArchiveStream(targetPath, [
        { name: "system_specs.json", content: JSON.stringify(osInfo, null, 2) },
        { name: "database_stats.json", content: JSON.stringify(dbStats, null, 2) },
        ...scrubbedLogs,
      ]);

      logger.info("Diagnostic bundle generated successfully", {
        organizationId: safeOrgId,
        bundleId,
        filename,
      });

      // Omit absolute server filePath from returned payload (SEC-H18)
      return {
        success: true,
        bundleId,
        filename,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      logger.error("Failed to generate diagnostic bundle", { error: msg, organizationId });
      return {
        success: false,
        error: msg,
      };
    }
  }

  private writeArchiveStream(
    targetPath: string,
    entries: Array<{ name: string; content: string }>
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const output = fs.createWriteStream(targetPath, { mode: 0o600 });
      const archive = createZipArchive({ zlib: { level: 6 } });

      output.on("close", () => resolve());
      output.on("error", (err) => reject(err));
      archive.on("error", (err) => reject(err));
      archive.on("warning", (err) => {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          logger.warn("Archiver warning while building diagnostic bundle", { error: err.message });
        }
      });

      archive.pipe(output);
      for (const entry of entries) {
        archive.append(entry.content, { name: entry.name });
      }
      void archive.finalize();
    });
  }

  private collectSystemSpecs() {
    return {
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
      uptimeSeconds: os.uptime(),
      totalMemoryBytes: os.totalmem(),
      freeMemoryBytes: os.freemem(),
      cpuCount: os.cpus().length,
      cpuModel: os.cpus()[0]?.model || "unknown",
      nodeVersion: process.version,
      platformEnv: process.env.NODE_ENV,
      timestamp: new Date().toISOString(),
    };
  }

  private redactSecretsAndPii(content: string): string {
    // First apply unified PII & token sanitizer from logSanitizer.ts (OBS-08, CMP-M02)
    let scrubbed = sanitizeString(content);
    // Then scrub key=value credential & env secret assignments
    for (const pattern of SECRETS_PATTERNS) {
      scrubbed = scrubbed.replace(pattern, (match, secretVal) => {
        return match.replace(secretVal, "[REDACTED_CREDENTIAL]");
      });
    }
    return scrubbed;
  }
}

export const diagnosticsService = new DiagnosticsService();
