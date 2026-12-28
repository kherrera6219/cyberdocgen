import { Request, Response as ExpressResponse, NextFunction } from 'express';
import { URL } from 'url';
import dns from 'dns';
import http from 'http';
import https from 'https';
import ipaddr from 'ipaddr.js';
import { logger } from '../utils/logger';
import { getOutboundTraceHeaders } from '../utils/requestContext';

/**
 * Hardened SSRF Egress Control Middleware & Pinned safeFetch (SEC-C08, API-16)
 *
 * Protections:
 * 1. Strips IPv6 brackets (`[::1]`), normalizes IPv4-mapped IPv6 (`::ffff:127.0.0.1`),
 *    and uses `ipaddr.js` CIDR range classification to allow ONLY public `unicast` IPs
 *    (blocking RFC1918, loopback, link-local, CGNAT 100.64.0.0/10, ULA fc00::/7,
 *    unspecified, multicast, cloud metadata endpoints).
 * 2. Inspects expanded URL field names (`url`, `targetUrl`, `callbackUrl`, `webhookUrl`,
 *    `redirectUrl`, `baseUrl`, `siteUrl`, `tenantUrl`, `endpoint`, `host`, `uri`)
 *    across BOTH `req.body` and `req.query`.
 * 3. Pins the validated resolved IP inside `safeFetch()` via a custom HTTP/HTTPS `lookup`
 *    to eliminate DNS-rebinding TOCTOU attacks, and enforces `redirect: 'manual'`
 *    (or re-validates every redirect hop when `maxRedirects > 0`).
 * 4. Removes phantom `/api/webhooks` bypass path (API-16).
 */

const BLOCKED_HOSTS = [
  'localhost',
  'localhost.localdomain',
  '0.0.0.0',
  'metadata.google.internal',
  'metadata.google.com',
  'metadata',
  'instance-data',
  'kubernetes.default',
  'kubernetes.default.svc',
  'kubernetes.default.svc.cluster.local',
];

// Additional explicit cloud metadata IPs outside standard non-unicast classifications
const BLOCKED_EXACT_IPS = new Set([
  '169.254.169.254',
  '100.100.100.200',
  '192.0.0.192',
  'fd00:ec2::254',
]);

const ALLOWED_DOMAINS = [
  // AI providers
  'api.openai.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  'aiplatform.googleapis.com',

  // Cloud storage
  'storage.googleapis.com',
  'storage.cloud.google.com',
  's3.amazonaws.com',
  'blob.core.windows.net',

  // OAuth / Identity / GRC Integrations
  'accounts.google.com',
  'oauth2.googleapis.com',
  'login.microsoftonline.com',
  'graph.microsoft.com',
  'api.github.com',
  'api.resend.com',
  'api.notion.com',
  'ims-na1.adobelogin.com',
  'pdf-services.adobe.io',
];

const ALLOWED_SCHEMES = ['http:', 'https:'];

const INSPECTED_URL_FIELDS = new Set([
  'url',
  'targeturl',
  'callbackurl',
  'webhookurl',
  'redirecturl',
  'baseurl',
  'siteurl',
  'tenanturl',
  'endpoint',
  'host',
  'uri',
]);

export interface EgressControlOptions {
  /** Enable strict mode (block all non-allowlisted domains) */
  strictMode?: boolean;
  /** Custom allowed domains to add to default list */
  additionalAllowedDomains?: string[];
  /** Log blocked requests */
  logBlocked?: boolean;
  /** Bypass for specific paths (phantom `/api/webhooks` is never honored) */
  bypassPaths?: string[];
  /** Maximum redirect hops to follow with full hop re-validation (default: 0 -> redirect: 'manual') */
  maxRedirects?: number;
  /** Request timeout in ms for safeFetch (default: 15_000) */
  timeoutMs?: number;
}

/**
 * Strip IPv6 square brackets (e.g. `[::1]` -> `::1`) and trailing zone index (`%eth0`).
 */
function stripIpBrackets(host: string): string {
  let clean = host.trim();
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1);
  }
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx !== -1) {
    clean = clean.slice(0, zoneIdx);
  }
  return clean;
}

/**
 * Parse and classify an IP literal using `ipaddr.js`.
 * Blocks all non-unicast ranges (loopback, RFC1918 private, link-local, CGNAT 100.64.0.0/10,
 * ULA fc00::/7, unspecified, multicast, broadcast, reserved, benchmarking, etc.)
 * as well as IPv4-mapped IPv6 (`::ffff:127.0.0.1`) and cloud metadata IPs.
 */
export function isBlockedIP(rawIp: string): boolean {
  const ip = stripIpBrackets(rawIp);
  if (!ip) return true;

  const lower = ip.toLowerCase();
  if (BLOCKED_EXACT_IPS.has(lower)) {
    return true;
  }

  // Handle legacy octal/decimal/short IPv4 encodings (e.g. 0x7f000001, 2130706433, 127.1)
  if (/^\d+$/.test(ip) || /^0x[0-9a-f]+$/i.test(ip)) {
    return true;
  }

  if (!ipaddr.isValid(ip)) {
    return false;
  }

  try {
    let parsed = ipaddr.parse(ip);
    // Normalize IPv4-mapped IPv6 addresses (e.g., ::ffff:127.0.0.1 -> 127.0.0.1)
    if (parsed.kind() === 'ipv6' && (parsed as ipaddr.IPv6).isIPv4MappedAddress()) {
      parsed = (parsed as ipaddr.IPv6).toIPv4Address();
    }

    const normalizedStr = parsed.toString().toLowerCase();
    if (BLOCKED_EXACT_IPS.has(normalizedStr)) {
      return true;
    }

    // Only allow strictly public unicast addresses
    const range = parsed.range();
    return range !== 'unicast';
  } catch {
    return true;
  }
}

function isBlockedHost(hostname: string): boolean {
  const normalizedHost = stripIpBrackets(hostname).toLowerCase().replace(/\.$/, '');
  if (!normalizedHost) return true;

  if (
    BLOCKED_HOSTS.some((blocked) =>
      normalizedHost === blocked || normalizedHost.endsWith(`.${blocked}`)
    )
  ) {
    return true;
  }

  // Block internal Kubernetes/Docker/mDNS TLDs
  if (
    normalizedHost.endsWith('.internal') ||
    normalizedHost.endsWith('.local') ||
    normalizedHost.endsWith('.localhost') ||
    normalizedHost.endsWith('.cluster.local')
  ) {
    return true;
  }

  return false;
}

function isAllowedDomain(hostname: string, additionalDomains: string[] = []): boolean {
  const normalizedHost = stripIpBrackets(hostname).toLowerCase().replace(/\.$/, '');
  const allAllowed = [...ALLOWED_DOMAINS, ...additionalDomains];

  return allAllowed.some((allowed) => {
    const cleanAllowed = allowed.trim().toLowerCase();
    return normalizedHost === cleanAllowed || normalizedHost.endsWith(`.${cleanAllowed}`);
  });
}

function collectUrlCandidates(
  value: unknown,
  urlFields: Set<string>,
  prefix = '',
  depth = 0
): Array<{ field: string; value: string }> {
  if (depth > 5 || value == null) {
    return [];
  }

  if (typeof value === 'string') {
    const fieldName = prefix.split('.').at(-1)?.replace(/\[\d+\]$/, '').toLowerCase() || '';
    if (urlFields.has(fieldName)) {
      // For generic `host` fields, only validate if it looks like a URL or host/IP
      if (fieldName === 'host' && !value.includes('://')) {
        return [{ field: prefix, value: `https://${value}` }];
      }
      return [{ field: prefix, value }];
    }
    return [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item, index) =>
      collectUrlCandidates(item, urlFields, `${prefix}[${index}]`, depth + 1)
    );
  }

  if (typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => {
      const childPrefix = prefix ? `${prefix}.${key}` : key;
      return collectUrlCandidates(child, urlFields, childPrefix, depth + 1);
    });
  }

  return [];
}

/**
 * Validate a URL for SSRF protection (scheme, host, IP range, optional allowlist).
 */
export function validateUrl(
  urlString: string,
  options: EgressControlOptions = {}
): { valid: boolean; reason?: string } {
  try {
    const url = new URL(urlString);

    if (!ALLOWED_SCHEMES.includes(url.protocol)) {
      return {
        valid: false,
        reason: `Invalid URL scheme: ${url.protocol}. Only http/https allowed.`,
      };
    }

    if (url.username || url.password) {
      return {
        valid: false,
        reason: 'Embedded credentials in URL are not allowed.',
      };
    }

    const host = stripIpBrackets(url.hostname);

    if (isBlockedHost(host)) {
      return {
        valid: false,
        reason: `Blocked hostname: ${host}`,
      };
    }

    if (isBlockedIP(host)) {
      return {
        valid: false,
        reason: `Blocked IP range: ${host}`,
      };
    }

    if (options.strictMode) {
      if (!isAllowedDomain(host, options.additionalAllowedDomains)) {
        return {
          valid: false,
          reason: `Domain not in allowlist: ${host}`,
        };
      }
    }

    return { valid: true };
  } catch {
    return {
      valid: false,
      reason: `Invalid URL format`,
    };
  }
}

export interface ResolvedHostResult {
  valid: boolean;
  reason?: string;
  pinnedAddress?: string;
  family?: 4 | 6;
}

/**
 * Resolve DNS and verify ALL returned A/AAAA records are public unicast IPs.
 * Returns the pinned IP + family to prevent DNS-rebinding TOCTOU attacks.
 */
export async function resolveAndValidateHost(hostname: string): Promise<ResolvedHostResult> {
  const cleanHost = stripIpBrackets(hostname);

  if (isBlockedHost(cleanHost)) {
    return { valid: false, reason: `Blocked hostname: ${cleanHost}` };
  }

  if (isBlockedIP(cleanHost)) {
    return { valid: false, reason: `Blocked IP range: ${cleanHost}` };
  }

  // If hostname is already a valid public IP literal, pin it directly.
  if (ipaddr.isValid(cleanHost)) {
    const parsed = ipaddr.parse(cleanHost);
    return {
      valid: true,
      pinnedAddress: cleanHost,
      family: parsed.kind() === 'ipv6' ? 6 : 4,
    };
  }

  try {
    const results = await dns.promises.lookup(cleanHost, { all: true, verbatim: true });
    if (results.length === 0) {
      return { valid: false, reason: `Hostname did not resolve: ${cleanHost}` };
    }

    const blockedResolution = results.find((result) => isBlockedIP(result.address));
    if (blockedResolution) {
      return {
        valid: false,
        reason: `Blocked resolved IP range: ${blockedResolution.address}`,
      };
    }

    const primary = results[0];
    if (!primary) {
      return { valid: false, reason: `Hostname did not resolve: ${cleanHost}` };
    }
    return {
      valid: true,
      pinnedAddress: primary.address,
      family: primary.family === 6 ? 6 : 4,
    };
  } catch {
    return {
      valid: false,
      reason: `Failed to resolve hostname: ${cleanHost}`,
    };
  }
}

/**
 * Express middleware for egress control.
 * Inspects both `req.body` and `req.query` for URL fields.
 * Removes phantom `/api/webhooks` bypass (API-16).
 */
export function egressControlMiddleware(options: EgressControlOptions = {}) {
  // BE-C04: Default strictMode to false on the Express middleware so valid external customer
  // domains proceed to route-level `safeFetch()` while still blocking all private/loopback/
  // link-local/metadata/CGNAT IPs and non-HTTP schemes globally.
  const resolvedOptions: EgressControlOptions = {
    ...options,
    strictMode: options.strictMode ?? false,
  };
  const sanitizedBypassPaths = (resolvedOptions.bypassPaths || []).filter(
    (p) => p !== '/api/webhooks' && !p.startsWith('/api/webhooks/')
  );

  return (req: Request, res: ExpressResponse, next: NextFunction) => {
    if (sanitizedBypassPaths.some((p) => req.path.startsWith(p))) {
      return next();
    }

    const bodyCandidates = collectUrlCandidates(req.body || {}, INSPECTED_URL_FIELDS);
    const queryCandidates = collectUrlCandidates(req.query || {}, INSPECTED_URL_FIELDS, 'query');
    const candidates = [...bodyCandidates, ...queryCandidates];

    for (const candidate of candidates) {
      const validation = validateUrl(candidate.value, resolvedOptions);
      if (!validation.valid) {
        if (resolvedOptions.logBlocked) {
          logger.warn('SSRF egress request blocked', {
            type: 'ssrf_blocked',
            field: candidate.field,
            reason: validation.reason,
            ip: req.ip,
            path: req.path,
          });
        }

        return res.status(400).json({
          success: false,
          error: {
            code: 'INVALID_URL',
            message: validation.reason || 'URL blocked by egress control policy',
          },
        });
      }
    }

    next();
  };
}

/**
 * Perform a single HTTP/HTTPS request pinned strictly to the validated resolved IP address
 * (eliminating DNS-rebinding TOCTOU between validation and TCP connect).
 */
async function executePinnedRequest(
  parsedUrl: URL,
  pinnedAddress: string,
  family: 4 | 6,
  options: RequestInit,
  timeoutMs: number
): Promise<globalThis.Response> {
  const isHttps = parsedUrl.protocol === 'https:';
  const transport = isHttps ? https : http;

  const headers = new Headers(options.headers);
  const traceHeaders = getOutboundTraceHeaders();
  for (const [k, v] of Object.entries(traceHeaders)) {
    if (!headers.has(k)) {
      headers.set(k, v);
    }
  }
  if (!headers.has('host')) {
    headers.set('host', parsedUrl.host);
  }

  const headerRecord: Record<string, string> = Object.fromEntries(headers.entries());

  let bodyBuffer: Buffer | undefined;
  if (options.body !== undefined && options.body !== null) {
    if (typeof options.body === 'string') {
      bodyBuffer = Buffer.from(options.body, 'utf8');
    } else if (Buffer.isBuffer(options.body)) {
      bodyBuffer = options.body;
    } else if (options.body instanceof Uint8Array) {
      bodyBuffer = Buffer.from(options.body);
    } else if (options.body instanceof URLSearchParams) {
      bodyBuffer = Buffer.from(options.body.toString(), 'utf8');
    } else if (options.body instanceof ArrayBuffer) {
      bodyBuffer = Buffer.from(options.body);
    } else {
      bodyBuffer = Buffer.from(String(options.body), 'utf8');
    }
  }

  return new Promise<globalThis.Response>((resolve, reject) => {
    const pinnedLookup: NonNullable<http.RequestOptions['lookup']> = (
      _hostname,
      lookupOptions,
      callback
    ) => {
      if (typeof lookupOptions === 'object' && lookupOptions && 'all' in lookupOptions && lookupOptions.all) {
        (callback as (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void)(null, [
          { address: pinnedAddress, family },
        ]);
      } else {
        (callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
          null,
          pinnedAddress,
          family
        );
      }
    };

    const reqOptions: https.RequestOptions = {
      protocol: parsedUrl.protocol,
      hostname: stripIpBrackets(parsedUrl.hostname),
      port: parsedUrl.port ? Number(parsedUrl.port) : isHttps ? 443 : 80,
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: (options.method || 'GET').toUpperCase(),
      headers: headerRecord,
      lookup: pinnedLookup,
      timeout: timeoutMs,
      ...(isHttps ? { servername: stripIpBrackets(parsedUrl.hostname) } : {}),
    };

    const req = transport.request(reqOptions, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => {
        const responseHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) {
            for (const item of v) responseHeaders.append(k, item);
          } else if (v !== undefined) {
            responseHeaders.set(k, v);
          }
        }

        const statusCode = res.statusCode || 200;
        const body = statusCode === 204 || statusCode === 304 ? null : Buffer.concat(chunks);
        resolve(
          new globalThis.Response(body, {
            status: statusCode,
            statusText: res.statusMessage || '',
            headers: responseHeaders,
          })
        );
      });
    });

    req.on('timeout', () => {
      req.destroy(new Error(`safeFetch request timeout after ${timeoutMs}ms`));
    });
    req.on('error', reject);

    if (options.signal) {
      if (options.signal.aborted) {
        req.destroy(options.signal.reason instanceof Error ? options.signal.reason : new Error('Aborted'));
        return;
      }
      const onAbort = () => {
        req.destroy(options.signal?.reason instanceof Error ? options.signal.reason : new Error('Aborted'));
      };
      options.signal.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => options.signal?.removeEventListener('abort', onAbort));
    }

    if (bodyBuffer) {
      req.write(bodyBuffer);
    }
    req.end();
  });
}

/**
 * SSRF-hardened fetch wrapper with IP pinning and manual/re-validated redirects (SEC-C08).
 */
export async function safeFetch(
  url: string,
  options: RequestInit = {},
  egressOptions: EgressControlOptions = {}
): Promise<globalThis.Response> {
  const strictMode = egressOptions.strictMode ?? true;
  const maxRedirects = Math.max(0, egressOptions.maxRedirects ?? 0);
  const timeoutMs = egressOptions.timeoutMs ?? 15_000;

  let currentUrl = url;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const baseValidation = validateUrl(currentUrl, {
      ...egressOptions,
      strictMode,
    });

    if (!baseValidation.valid) {
      throw new SSRFError(baseValidation.reason || 'URL validation failed', currentUrl);
    }

    const parsed = new URL(currentUrl);
    const hostValidation = await resolveAndValidateHost(parsed.hostname);
    if (!hostValidation.valid || !hostValidation.pinnedAddress || !hostValidation.family) {
      throw new SSRFError(hostValidation.reason || 'Host validation failed', currentUrl);
    }

    const response = await executePinnedRequest(
      parsed,
      hostValidation.pinnedAddress,
      hostValidation.family,
      options,
      timeoutMs
    );

    const isRedirect = response.status >= 300 && response.status < 400;
    const location = response.headers.get('location');

    if (!isRedirect || !location || maxRedirects === 0 || hop === maxRedirects) {
      return response;
    }

    // Re-validate next redirect hop before following
    currentUrl = new URL(location, parsed).toString();
  }

  throw new SSRFError('Exceeded maximum safe redirects', currentUrl);
}

/**
 * Error thrown when SSRF protection blocks a request
 */
export class SSRFError extends Error {
  constructor(
    message: string,
    public readonly blockedUrl: string
  ) {
    super(message);
    this.name = 'SSRFError';
  }
}

/**
 * Get list of allowed domains
 */
export function getAllowedDomains(): string[] {
  return [...ALLOWED_DOMAINS];
}
