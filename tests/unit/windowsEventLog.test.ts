import { describe, it, expect, vi, beforeEach } from "vitest";
import { WindowsEventLogService } from "../../server/services/windowsEventLogService";
import { execFile } from "child_process";
import { logger } from "../../server/utils/logger";

vi.mock("child_process", () => ({
  execFile: vi.fn((_file, _args, _opts, cb) => {
    const callback = typeof _opts === "function" ? _opts : cb;
    callback(null, "success", "");
  })
}));

vi.mock("../../server/utils/logger", () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn()
  }
}));

function decodeEncodedCommand(args: string[]): string {
  const idx = args.indexOf("-EncodedCommand");
  if (idx === -1 || !args[idx + 1]) return "";
  return Buffer.from(args[idx + 1], "base64").toString("utf16le");
}

describe("WindowsEventLogService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (execFile as any).mockImplementation((_file: string, _args: string[], _opts: any, cb?: any) => {
      const callback = typeof _opts === "function" ? _opts : cb;
      callback(null, "success", "");
    });
  });

  it("gracefully runs logger on non-Windows platform without executing powershell", async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'linux' });

    const service = new WindowsEventLogService();
    const result = await service.logEvent(1001, "Information", "Test Log", { foo: "bar" });

    expect(result).toBe(false);
    expect(logger.info).toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();

    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it("calls powershell event logging via execFile with -EncodedCommand on Windows platform", async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });

    const service = new WindowsEventLogService();
    (service as any).isWindows = true;

    const result = await service.logEvent(2001, "Warning", "Compliance Warning Test", { rule: "SOC2" });

    expect(result).toBe(true);
    expect(execFile).toHaveBeenCalledWith(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", expect.any(String)],
      expect.objectContaining({ windowsHide: true }),
      expect.any(Function)
    );
    expect(logger.warn).toHaveBeenCalled();

    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it("base64-encodes message and metadata safely without PowerShell interpolation", async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });

    let capturedPsScript = "";
    (execFile as any).mockImplementation((_file: string, args: string[], _opts: any, cb?: any) => {
      const callback = typeof _opts === "function" ? _opts : cb;
      const decoded = decodeEncodedCommand(args);
      if (decoded.includes("Write-EventLog")) {
        capturedPsScript = decoded;
      }
      callback(null, "success", "");
    });

    const service = new WindowsEventLogService();
    (service as any).isWindows = true;

    const result = await service.logEvent(2002, "Information", 'Testing "double" quotes; $(whoami)', { key: "value" });

    expect(result).toBe(true);
    expect(execFile).toHaveBeenCalled();
    expect(capturedPsScript).toContain("Write-EventLog");
    expect(capturedPsScript).not.toContain("$(whoami)");

    const match = capturedPsScript.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/);
    expect(match).not.toBeNull();
    const decodedMessage = Buffer.from(match![1], "base64").toString("utf8");
    expect(decodedMessage).toContain('Testing "double" quotes; $(whoami)');
    expect(decodedMessage).toContain('"key":"value"');

    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });

  it("handles powershell log failure gracefully with fallback", async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });

    (execFile as any).mockImplementation((_file: string, args: string[], _opts: any, cb?: any) => {
      const callback = typeof _opts === "function" ? _opts : cb;
      const decoded = decodeEncodedCommand(args);
      if (decoded.includes("Write-EventLog")) {
        callback(new Error("Access Denied"), "", "error details");
      } else {
        callback(null, "success", "");
      }
    });

    const service = new WindowsEventLogService();
    (service as any).isWindows = true;

    const result = await service.logEvent(3001, "Error", "System Crash simulation", { system: "auth" });

    expect(result).toBe(false);
    expect(logger.error).toHaveBeenCalled();

    Object.defineProperty(process, 'platform', { value: originalPlatform });
  });
});
