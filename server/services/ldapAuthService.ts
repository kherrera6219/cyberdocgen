/**
 * LDAP / Active Directory Authentication Service
 * Hardened against LDAP injection (RFC 4515), empty-password anonymous bind bypass,
 * cleartext credential transport in production, and cloud metadata SSRF targets.
 */
import ipaddr from "ipaddr.js";
import { logger } from "../utils/logger";
import { systemConfigService } from "./systemConfigService";

export interface LDAPConfig {
  enabled: boolean;
  url: string;
  baseDn: string;
  bindDn: string;
  bindPassword: string;
  userSearchFilter: string;
  groupSearchBase?: string | null;
  groupSearchFilter?: string | null;
  tlsEnabled: boolean;
  tlsCaCert?: string | null;
  syncInterval: number;
}

export interface LDAPAuthResult {
  success: boolean;
  user?: {
    dn: string;
    username: string;
    email: string;
    displayName: string;
    groups: string[];
  };
  message?: string;
}

export interface LDAPTestResult {
  success: boolean;
  message: string;
  details?: Record<string, unknown>;
}

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "169.254.169.254",
  "169.254.170.2",
  "100.100.100.200",
]);

/**
 * Escapes an untrusted value for safe insertion into an LDAP search filter
 * per RFC 4515 Section 3 (\, *, (, ), and NUL byte).
 */
export function escapeLdapFilterValue(input: string): string {
  let escaped = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input.charAt(i);
    switch (ch) {
      case "\\":
        escaped += "\\5c";
        break;
      case "*":
        escaped += "\\2a";
        break;
      case "(":
        escaped += "\\28";
        break;
      case ")":
        escaped += "\\29";
        break;
      case "\0":
        escaped += "\\00";
        break;
      default:
        escaped += ch;
    }
  }
  return escaped;
}

/**
 * Validates the configured LDAP URL for scheme, TLS policy, and SSRF safety.
 * In production, enforces `ldaps://` or `ldap://` with explicit StartTLS (`tlsEnabled: true`).
 */
export function validateLdapUrl(rawUrl: string, tlsEnabled: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid LDAP URL format");
  }

  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "ldaps:" && protocol !== "ldap:") {
    throw new Error("LDAP URL must use ldaps:// or ldap:// scheme");
  }

  const isProduction = process.env.NODE_ENV === "production";
  const allowInsecureLdap = process.env.ALLOW_INSECURE_LDAP === "true";
  if (isProduction && !allowInsecureLdap && protocol === "ldap:" && !tlsEnabled) {
    throw new Error(
      "Plaintext ldap:// without StartTLS is forbidden in production. Use ldaps:// or enable TLS (StartTLS)."
    );
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname || BLOCKED_METADATA_HOSTS.has(hostname)) {
    throw new Error("LDAP URL points to a blocked host");
  }

  if (ipaddr.isValid(hostname)) {
    let addr = ipaddr.parse(hostname);
    if (addr.kind() === "ipv6" && (addr as ipaddr.IPv6).isIPv4MappedAddress()) {
      addr = (addr as ipaddr.IPv6).toIPv4Address();
    }
    const range = addr.range();
    // Block cloud metadata / link-local / unspecified / multicast addresses (corporate RFC1918 AD hosts remain allowed)
    if (
      range === "linkLocal" ||
      range === "unspecified" ||
      range === "multicast" ||
      range === "broadcast" ||
      range === "reserved"
    ) {
      throw new Error(`LDAP URL IP range '${range}' is not permitted`);
    }
  }

  return parsed;
}

class LDAPAuthService {
  private async getConfig(): Promise<LDAPConfig | null> {
    try {
      const config = await systemConfigService.get("ldap");
      if (!config || !config.enabled) return null;
      return config as LDAPConfig;
    } catch {
      return null;
    }
  }

  private buildTlsOptions(config: LDAPConfig): Record<string, unknown> {
    const rejectUnauthorized = process.env.LDAP_TLS_REJECT_UNAUTHORIZED !== "false";
    return {
      rejectUnauthorized,
      ...(config.tlsCaCert ? { ca: [config.tlsCaCert] } : {}),
    };
  }

  private createHardenedClient(ldap: any, config: LDAPConfig): { client: any; parsedUrl: URL } {
    const parsedUrl = validateLdapUrl(config.url, config.tlsEnabled);
    const tlsOptions = this.buildTlsOptions(config);
    const client = ldap.createClient({
      url: parsedUrl.toString(),
      tlsOptions: parsedUrl.protocol === "ldaps:" || config.tlsEnabled ? tlsOptions : undefined,
      timeout: 8000,
      connectTimeout: 8000,
    });
    return { client, parsedUrl };
  }

  private upgradeStartTlsIfNeeded(
    client: any,
    parsedUrl: URL,
    config: LDAPConfig
  ): Promise<void> {
    if (parsedUrl.protocol === "ldap:" && config.tlsEnabled) {
      return new Promise((resolve, reject) => {
        if (typeof client.starttls !== "function") {
          reject(new Error("LDAP client does not support StartTLS"));
          return;
        }
        client.starttls(this.buildTlsOptions(config), [], (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
    return Promise.resolve();
  }

  /**
   * Authenticate a user against the configured LDAP/AD server.
   */
  async authenticate(username: string, password: string): Promise<LDAPAuthResult> {
    // SEC-C04: Strictly reject empty or whitespace-only credentials before any LDAP bind
    if (
      typeof username !== "string" ||
      typeof password !== "string" ||
      username.trim().length === 0 ||
      password.trim().length === 0
    ) {
      return {
        success: false,
        message: "Invalid username or password",
      };
    }

    const config = await this.getConfig();

    if (!config) {
      logger.warn("[LDAPAuthService] LDAP not configured – authentication not available");
      return {
        success: false,
        message: "LDAP authentication is not configured on this server",
      };
    }

    try {
      validateLdapUrl(config.url, config.tlsEnabled);
      const ldap = await this.getLdapClient();
      return await this.performBind(ldap, config, username.trim(), password);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      logger.error("[LDAPAuthService] Authentication failed:", { error: msg });
      return { success: false, message: "LDAP authentication error" };
    }
  }

  /**
   * Attempt a service-account bind to verify connectivity.
   */
  async testConnection(): Promise<LDAPTestResult> {
    const config = await this.getConfig();

    if (!config) {
      return {
        success: false,
        message: "LDAP is not configured. Please save an LDAP configuration first.",
      };
    }

    try {
      validateLdapUrl(config.url, config.tlsEnabled);
      const ldap = await this.getLdapClient();
      const startTime = Date.now();
      const result = await this.serviceAccountBind(ldap, config);
      const elapsed = Date.now() - startTime;

      if (result) {
        return {
          success: true,
          message: `Successfully connected to ${config.url} in ${elapsed}ms`,
          details: { url: config.url, baseDn: config.baseDn, elapsed },
        };
      } else {
        return {
          success: false,
          message: `Service account bind failed for ${config.bindDn}`,
        };
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        message: `Connection test failed: ${msg}`,
        details: { url: config.url, error: msg },
      };
    }
  }

  // ─── Private Helpers ─────────────────────────────────────────────────────────

  private async getLdapClient(): Promise<any> {
    try {
      // ldapjs is an optional peer dependency – install with: npm install ldapjs
      // @ts-expect-error - optional runtime dep, not in devDependencies
      return await import("ldapjs");
    } catch {
      return {
        createClient: () => {
          throw new Error(
            "ldapjs is not installed. Run: npm install ldapjs @types/ldapjs to enable LDAP authentication."
          );
        },
      };
    }
  }

  private async serviceAccountBind(ldap: any, config: LDAPConfig): Promise<boolean> {
    if (!config.bindDn?.trim() || !config.bindPassword?.trim()) {
      throw new Error("LDAP service account bindDn and bindPassword are required");
    }

    const { client, parsedUrl } = this.createHardenedClient(ldap, config);

    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        try {
          client.destroy();
        } catch {
          // ignore destroy errors
        }
        fn();
      };

      client.on("error", (err: Error) => finish(() => reject(err)));

      this.upgradeStartTlsIfNeeded(client, parsedUrl, config)
        .then(() => {
          client.bind(config.bindDn, config.bindPassword, (err: Error | null) => {
            if (err) {
              finish(() => reject(err));
            } else {
              finish(() => resolve(true));
            }
          });
        })
        .catch((tlsErr: Error) => finish(() => reject(tlsErr)));
    });
  }

  private async performBind(
    ldap: any,
    config: LDAPConfig,
    username: string,
    password: string
  ): Promise<LDAPAuthResult> {
    // Defense-in-depth check against empty/whitespace credentials (prevents RFC 4513 §5.1.2 anonymous bind)
    const trimmedUsername = username.trim();
    if (!trimmedUsername || !password || password.trim().length === 0) {
      return { success: false, message: "Invalid username or password" };
    }

    if (!config.bindDn?.trim() || !config.bindPassword?.trim()) {
      return { success: false, message: "LDAP service account credentials are not configured" };
    }

    const { client, parsedUrl } = this.createHardenedClient(ldap, config);

    return new Promise((resolve) => {
      let settled = false;
      const finish = (result: LDAPAuthResult) => {
        if (settled) return;
        settled = true;
        try {
          client.destroy();
        } catch {
          // ignore destroy errors
        }
        resolve(result);
      };

      client.on("error", (err: Error) => {
        logger.error("[LDAPAuthService] LDAP client error", { error: err.message });
        finish({ success: false, message: "LDAP connection error" });
      });

      this.upgradeStartTlsIfNeeded(client, parsedUrl, config)
        .then(() => {
          // Step 1: Service account bind to search for user DN
          client.bind(config.bindDn, config.bindPassword, (bindErr: Error | null) => {
            if (bindErr) {
              logger.error("[LDAPAuthService] Service account bind failed", { error: bindErr.message });
              finish({ success: false, message: "Directory service bind failed" });
              return;
            }

            // Step 2: Search for the user with RFC 4515 escaped username
            const safeUsername = escapeLdapFilterValue(trimmedUsername);
            const filter = config.userSearchFilter.replaceAll("{{username}}", safeUsername);
            const searchOpts = {
              filter,
              scope: "sub",
              sizeLimit: 2,
              attributes: ["dn", "sAMAccountName", "mail", "displayName", "memberOf"],
            };

            client.search(config.baseDn, searchOpts, (searchErr: Error | null, res: any) => {
              if (searchErr) {
                logger.error("[LDAPAuthService] User search failed", { error: searchErr.message });
                finish({ success: false, message: "Directory user lookup failed" });
                return;
              }

              let matchCount = 0;
              let userDn = "";
              let userEntry: Record<string, string> = {};
              const groups: string[] = [];

              res.on("searchEntry", (entry: any) => {
                matchCount += 1;
                if (matchCount > 1) return;
                userDn = entry.dn.toString();
                const obj = entry.object;
                userEntry = {
                  username: obj.sAMAccountName || trimmedUsername,
                  email: obj.mail || "",
                  displayName: obj.displayName || trimmedUsername,
                };
                if (obj.memberOf) {
                  const memberOf = Array.isArray(obj.memberOf) ? obj.memberOf : [obj.memberOf];
                  groups.push(...memberOf);
                }
              });

              res.on("end", () => {
                // Require an unambiguous single user match
                if (!userDn || matchCount !== 1) {
                  finish({ success: false, message: "Invalid username or password" });
                  return;
                }

                // Step 3: Bind as the user to verify non-empty password
                client.bind(userDn, password, (userBindErr: Error | null) => {
                  if (userBindErr) {
                    finish({ success: false, message: "Invalid username or password" });
                  } else {
                    finish({
                      success: true,
                      user: { dn: userDn, ...userEntry, groups } as any,
                    });
                  }
                });
              });

              res.on("error", (err: Error) => {
                logger.error("[LDAPAuthService] Search stream error", { error: err.message });
                finish({ success: false, message: "Directory user lookup failed" });
              });
            });
          });
        })
        .catch((tlsErr: Error) => {
          logger.error("[LDAPAuthService] StartTLS negotiation failed", { error: tlsErr.message });
          finish({ success: false, message: "LDAP TLS negotiation failed" });
        });
    });
  }
}

export const ldapAuthService = new LDAPAuthService();
