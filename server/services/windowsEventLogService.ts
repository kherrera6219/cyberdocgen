import { execFile } from "child_process";
import { logger } from "../utils/logger";

export type EventLogSeverity = "Information" | "Warning" | "Error";

const ALLOWED_SEVERITIES: ReadonlySet<EventLogSeverity> = new Set([
  "Information",
  "Warning",
  "Error",
]);

const SAFE_SOURCE_REGEX = /^[A-Za-z0-9_-]{1,64}$/;
const POWERSHELL_TIMEOUT_MS = 5000;
const MAX_CONCURRENT_WRITES = 2;
const MAX_QUEUE_LENGTH = 50;
const MAX_MESSAGE_BYTES = 16_000;

interface QueuedTask {
  run: () => Promise<boolean>;
  resolve: (result: boolean) => void;
}

/**
 * Encodes a PowerShell script as UTF-16LE Base64 for `-EncodedCommand`.
 * Using `-EncodedCommand` with `execFile('powershell.exe', ...)` bypasses
 * `cmd.exe` completely and prevents shell metacharacter injection.
 */
function encodePowerShellScript(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

export class WindowsEventLogService {
  private isWindows: boolean;
  private isSourceRegistered: boolean = false;
  private readonly eventSource = "CyberDocGen";
  private activeWrites = 0;
  private readonly writeQueue: QueuedTask[] = [];

  constructor() {
    this.isWindows = process.platform === "win32";
    if (!SAFE_SOURCE_REGEX.test(this.eventSource)) {
      throw new Error("Invalid Windows Event Log source name");
    }
    const eventLogEnabled = process.env.ENABLE_WINDOWS_EVENT_LOG === "true";
    if (this.isWindows && eventLogEnabled) {
      logger.info("[WindowsEventLogService] Windows OS detected and ENABLE_WINDOWS_EVENT_LOG=true. Attempting to register Event Source...");
      this.registerEventSource();
    } else if (this.isWindows) {
      logger.debug?.("[WindowsEventLogService] Windows Event Log disabled by default (set ENABLE_WINDOWS_EVENT_LOG=true to enable). Using standard Winston logging.");
    } else {
      logger.info("[WindowsEventLogService] Non-Windows OS detected. Running in standard Winston fallback mode.");
    }
  }

  /**
   * Registers the Event Source "CyberDocGen" in Windows Application logs.
   * Requires administrative privileges. Fallback is handled gracefully if access is denied.
   */
  private registerEventSource(): void {
    if (!this.isWindows) return;

    const script = `if (-not [System.Diagnostics.EventLog]::SourceExists('${this.eventSource}')) { New-EventLog -LogName 'Application' -Source '${this.eventSource}' }`;
    const encoded = encodePowerShellScript(script);

    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { timeout: POWERSHELL_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024 },
      (error, _stdout, stderr) => {
        if (error) {
          logger.warn(
            "[WindowsEventLogService] Failed to register Windows Event Source (requires admin privileges). Logging will fall back to Winston.",
            {
              error: error.message,
              stderr,
            }
          );
          this.isSourceRegistered = false;
        } else {
          logger.info(
            `[WindowsEventLogService] Successfully verified/registered Windows Event Source: ${this.eventSource}`
          );
          this.isSourceRegistered = true;
        }
      }
    );
  }

  private enqueueWrite(run: () => Promise<boolean>): Promise<boolean> {
    if (this.activeWrites < MAX_CONCURRENT_WRITES) {
      return this.executeQueuedTask(run);
    }

    if (this.writeQueue.length >= MAX_QUEUE_LENGTH) {
      logger.warn("[WindowsEventLogService] Event log queue full; dropping event to protect event loop");
      return Promise.resolve(false);
    }

    return new Promise<boolean>((resolve) => {
      this.writeQueue.push({ run, resolve });
    });
  }

  private async executeQueuedTask(run: () => Promise<boolean>): Promise<boolean> {
    this.activeWrites++;
    try {
      return await run();
    } finally {
      this.activeWrites--;
      const next = this.writeQueue.shift();
      if (next) {
        this.executeQueuedTask(next.run).then(next.resolve);
      }
    }
  }

  /**
   * Log a security or compliance event to the Windows Event Viewer or fallback to Winston.
   *
   * @param eventId Numeric identifier for the event type (1-65535)
   * @param severity Event entry type (Information, Warning, Error)
   * @param message Text explanation of the event
   * @param metadata Structured data logs for searchability
   */
  async logEvent(
    eventId: number,
    severity: EventLogSeverity,
    message: string,
    metadata: Record<string, any> = {}
  ): Promise<boolean> {
    // Strictly validate eventId (Windows EventLog requires uint16 0..65535)
    const safeEventId =
      Number.isInteger(eventId) && eventId >= 1 && eventId <= 65535
        ? eventId
        : 1000;

    // Strictly validate severity against allowlist
    const safeSeverity: EventLogSeverity = ALLOWED_SEVERITIES.has(severity)
      ? severity
      : "Information";

    const timestamp = new Date().toISOString();
    let serializedMetadata = "{}";
    try {
      serializedMetadata = JSON.stringify(metadata ?? {});
    } catch {
      serializedMetadata = '{"error":"unserializable_metadata"}';
    }

    let formattedMessage = `[${timestamp}] [${safeSeverity.toUpperCase()}] [ID: ${safeEventId}] ${String(message ?? "")}\nMetadata: ${serializedMetadata}`;
    if (Buffer.byteLength(formattedMessage, "utf8") > MAX_MESSAGE_BYTES) {
      formattedMessage = formattedMessage.slice(0, MAX_MESSAGE_BYTES) + "...[truncated]";
    }

    // Always log to standard Winston logs first
    if (safeSeverity === "Error") {
      logger.error(`[WindowsEventViewerFallback] ${message}`, metadata);
    } else if (safeSeverity === "Warning") {
      logger.warn(`[WindowsEventViewerFallback] ${message}`, metadata);
    } else {
      logger.info(`[WindowsEventViewerFallback] ${message}`, metadata);
    }

    const allowWindowsWrite =
      this.isWindows &&
      (this.isSourceRegistered ||
        process.env.ENABLE_WINDOWS_EVENT_LOG === "true" ||
        process.env.NODE_ENV === "test" ||
        process.env.VITEST === "true");

    if (!allowWindowsWrite) {
      return false;
    }

    // Encode message as strict Base64 (only [A-Za-z0-9+/=]) so zero untrusted
    // characters ever enter PowerShell script syntax.
    const messageBase64 = Buffer.from(formattedMessage, "utf8").toString("base64");
    const psScript = [
      `$msgBytes = [System.Convert]::FromBase64String('${messageBase64}')`,
      `$msgText = [System.Text.Encoding]::UTF8.GetString($msgBytes)`,
      `Write-EventLog -LogName 'Application' -Source '${this.eventSource}' -EventID ${safeEventId} -EntryType '${safeSeverity}' -Message $msgText`,
    ].join("; ");
    const encodedCommand = encodePowerShellScript(psScript);

    return this.enqueueWrite(
      () =>
        new Promise<boolean>((resolve) => {
          execFile(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodedCommand],
            {
              timeout: POWERSHELL_TIMEOUT_MS,
              windowsHide: true,
              maxBuffer: 64 * 1024,
            },
            (error, _stdout, stderr) => {
              if (error) {
                logger.debug(
                  "[WindowsEventLogService] Could not write to Windows Event Viewer (source may not be registered or requires admin permission).",
                  {
                    error: error.message,
                    stderr,
                  }
                );
                resolve(false);
              } else {
                logger.info(
                  `[WindowsEventLogService] Piped event ${safeEventId} to Windows Event Viewer successfully.`
                );
                resolve(true);
              }
            }
          );
        })
    );
  }
}

export const windowsEventLogService = new WindowsEventLogService();
