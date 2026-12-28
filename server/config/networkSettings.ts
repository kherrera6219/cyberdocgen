import fs from "fs";
import os from "os";
import path from "path";
import { logger } from "../utils/logger";

export interface NetworkSettings {
  host: string;
  port: number;
  sslEnabled: boolean;
  sslCertPath?: string;
  sslKeyPath?: string;
}

export class NetworkSettingsManager {
  private _settingsFilePath: string | null = null;
  private _certsDir: string | null = null;

  private resolveDataPath(): string {
    const configuredDataPath = process.env.LOCAL_DATA_PATH?.trim();
    if (configuredDataPath) {
      return path.resolve(configuredDataPath);
    }

    const localAppData = process.env.LOCALAPPDATA?.trim();
    if (localAppData) {
      return path.resolve(localAppData, 'CyberDocGen');
    }

    return path.resolve(os.homedir(), '.cyberdocgen');
  }

  private get settingsFilePath(): string {
    if (!this._settingsFilePath) {
      this._settingsFilePath = path.join(this.resolveDataPath(), "settings", "network.json");
    }
    return this._settingsFilePath;
  }

  private get certsDir(): string {
    if (!this._certsDir) {
      this._certsDir = path.join(this.resolveDataPath(), "security");
    }
    return this._certsDir;
  }

  private ensureDirsExist(): void {
    fs.mkdirSync(path.dirname(this.settingsFilePath), { recursive: true });
    fs.mkdirSync(this.certsDir, { recursive: true, mode: 0o700 });
  }

  /**
   * Reads persistent network settings from disk lazily (no import-time FS writes).
   */
  getSettings(): NetworkSettings {
    try {
      if (fs.existsSync(this.settingsFilePath)) {
        const raw = fs.readFileSync(this.settingsFilePath, "utf8");
        const parsed = JSON.parse(raw) as Partial<NetworkSettings>;
        const parsedPort = typeof parsed.port === 'number' && parsed.port >= 1 && parsed.port <= 65535
          ? parsed.port
          : 5231;
        return {
          host: parsed.host || "127.0.0.1",
          port: parsedPort,
          sslEnabled: Boolean(parsed.sslEnabled),
          sslCertPath: parsed.sslCertPath,
          sslKeyPath: parsed.sslKeyPath,
        };
      }
    } catch (e) {
      logger.warn("Failed to load local network settings, using defaults", { error: e });
    }

    const envPort = parseInt(process.env.PORT || process.env.LOCAL_PORT || "5231", 10);
    return {
      host: process.env.HOST || "127.0.0.1",
      port: Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535 ? envPort : 5231,
      sslEnabled: false,
    };
  }

  /**
   * Persists network settings to disk (creates directories lazily on write).
   */
  saveSettings(updates: Partial<NetworkSettings>): NetworkSettings {
    const current = this.getSettings();
    const updated: NetworkSettings = {
      host: updates.host ?? current.host,
      port: updates.port ?? current.port,
      sslEnabled: updates.sslEnabled ?? current.sslEnabled,
      sslCertPath: updates.sslCertPath ?? current.sslCertPath,
      sslKeyPath: updates.sslKeyPath ?? current.sslKeyPath,
    };

    try {
      this.ensureDirsExist();
      fs.writeFileSync(this.settingsFilePath, JSON.stringify(updated, null, 2), { encoding: "utf8", mode: 0o600 });
      logger.info("Local network settings updated persistently", {
        host: updated.host,
        port: updated.port,
        sslEnabled: updated.sslEnabled,
      });
    } catch (e) {
      logger.error("Failed to persist local network settings", { error: e });
      throw e;
    }

    return updated;
  }

  /**
   * Upload and save CA SSL Certificate & Private Key with restricted 0o600 permissions on private key.
   */
  saveSSLCertificate(certPem: string, keyPem: string): { success: boolean; certPath: string; keyPath: string } {
    this.ensureDirsExist();
    const certPath = path.join(this.certsDir, "cert.pem");
    const keyPath = path.join(this.certsDir, "key.pem");

    try {
      fs.writeFileSync(certPath, certPem, { encoding: "utf8", mode: 0o644 });
      fs.writeFileSync(keyPath, keyPem, { encoding: "utf8", mode: 0o600 });

      this.saveSettings({
        sslEnabled: true,
        sslCertPath: certPath,
        sslKeyPath: keyPath,
      });

      logger.info("SSL Certificate uploaded and stored securely", { certPath });

      return {
        success: true,
        certPath,
        keyPath,
      };
    } catch (e) {
      logger.error("Failed to store SSL Certificates", { error: e });
      throw e;
    }
  }
}

let _networkSettingsManager: NetworkSettingsManager | null = null;

export function getNetworkSettingsManager(): NetworkSettingsManager {
  if (!_networkSettingsManager) {
    _networkSettingsManager = new NetworkSettingsManager();
  }
  return _networkSettingsManager;
}

// Lazy singleton proxy so importing this module never touches the filesystem in cloud containers
export const networkSettingsManager: NetworkSettingsManager = new Proxy({} as NetworkSettingsManager, {
  get(_target, prop, receiver) {
    const instance = getNetworkSettingsManager();
    const value = Reflect.get(instance, prop, receiver);
    return typeof value === 'function' ? value.bind(instance) : value;
  },
});
