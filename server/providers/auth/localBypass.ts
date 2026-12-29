/**
 * Local Auth Bypass Provider
 *
 * Local mode authentication that bypasses login.
 * Always returns a synthetic local admin user.
 *
 * Security considerations:
 * - Server MUST bind to 127.0.0.1 only (enforced in runtime config)
 * - This provider should NEVER be used in cloud mode
 */

import crypto from 'crypto';
import type { Request } from 'express';
import type { IAuthProvider, AuthContext, User, Tenant } from '../interfaces';
import { logger } from '../../utils/logger';
import { isLocalMode } from '../../config/runtime';

/**
 * Synthetic user for local mode
 */
const LOCAL_ADMIN_USER: User = {
  id: '1',
  email: 'admin@local',
  role: 'admin',
  firstName: 'Local',
  lastName: 'Admin',
  organizationId: '1',
};

/**
 * Synthetic tenant for local mode
 */
const LOCAL_TENANT: Tenant = {
  id: '1',
  name: 'Local Workspace',
};

function normalizeRemoteIp(raw: string): string {
  return raw.startsWith('::ffff:') ? raw.slice(7) : raw;
}

function isLoopbackAddress(ip: string): boolean {
  return (
    ip === '127.0.0.1'
    || ip === '::1'
    || ip === 'localhost'
    || ip.startsWith('127.')
  );
}

function resolveRequestRemoteIp(req: Request): string {
  const socketIp = typeof req.socket?.remoteAddress === 'string' ? req.socket.remoteAddress : '';
  const fallbackIp = typeof (req as any).ip === 'string' ? (req as any).ip : '';
  return normalizeRemoteIp(String(socketIp || fallbackIp).trim());
}

function safeCompareToken(candidate: unknown, expected: string): boolean {
  if (typeof candidate !== 'string' || candidate.length === 0) {
    return false;
  }
  const candidateBuf = Buffer.from(candidate, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (candidateBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(candidateBuf, expectedBuf);
}

export class LocalAuthBypassProvider implements IAuthProvider {

  async authenticate(_req: Request): Promise<AuthContext> {
    return {
      user: LOCAL_ADMIN_USER,
      tenant: LOCAL_TENANT,
    };
  }

  isAuthRequired(): boolean {
    return false; // No authentication required in local mode
  }

  async initialize(): Promise<void> {
    logger.debug('[LocalAuthBypassProvider] Auth bypass enabled for local mode');
    logger.debug('[LocalAuthBypassProvider] Using synthetic user: 1');
    try {
      const { storage } = await import('../../storage');
      const adminUser = await storage.getUser(LOCAL_ADMIN_USER.id);
      if (!adminUser) {
        await storage.upsertUser({
          id: LOCAL_ADMIN_USER.id,
          email: LOCAL_ADMIN_USER.email,
          firstName: LOCAL_ADMIN_USER.firstName,
          lastName: LOCAL_ADMIN_USER.lastName,
          profileImageUrl: null,
        });
        await storage.updateUser(LOCAL_ADMIN_USER.id, { role: 'admin' });

        // Ensure default organization exists
        const orgs = await storage.getUserOrganizations(LOCAL_ADMIN_USER.id);
        if (orgs.length === 0) {
          const org = await storage.createOrganization({
            name: LOCAL_TENANT.name,
            slug: 'local-workspace',
          });
          await storage.addUserToOrganization({
            userId: LOCAL_ADMIN_USER.id,
            organizationId: org.id,
            role: 'owner',
          });
        }

        // Seed some high-priority notifications representing the AI recommendations
        const userNotifications = await storage.getNotifications(LOCAL_ADMIN_USER.id);
        if (userNotifications.length === 0) {
          await storage.createNotification({
            userId: LOCAL_ADMIN_USER.id,
            type: "ai",
            title: "Access Control Procedures Missing",
            message: "AI recommendation: Complete documented access control policy for ISO 27001 compliance (+8% score).",
            link: "/workspace",
            isRead: false,
            metadata: {
              severity: "high",
              entityType: "framework",
              entityId: "ISO27001",
            }
          });
          await storage.createNotification({
            userId: LOCAL_ADMIN_USER.id,
            type: "security",
            title: "Incident Response Plan Review Required",
            message: "AI alert: Your incident response plan hasn't been reviewed in 6 months (+5% score).",
            link: "/workspace",
            isRead: false,
            metadata: {
              severity: "medium",
              entityType: "document",
            }
          });
          logger.info('[LocalAuthBypassProvider] Synthetic AI notifications provisioned');
        }

        logger.info('[LocalAuthBypassProvider] Synthetic local admin user, organization, and notifications provisioned');
      }
    } catch (error) {
      logger.warn('[LocalAuthBypassProvider] Failed to seed synthetic local admin user', { error });
    }
  }
}

const LOCAL_BYPASS_EXCLUDED_PATHS = ['/metrics', '/live', '/ready', '/health'];

const NON_LOOPBACK_PUBLIC_API_PATHS = ['/api/config', '/api/health'];

const STATIC_ASSET_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.css',
  '.map',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.ico',
  '.webp',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.json',
  '.txt',
  '.html',
]);

function isLocalBypassExcludedPath(pathname: string | undefined): boolean {
  if (!pathname) return false;
  return LOCAL_BYPASS_EXCLUDED_PATHS.some(
    (excluded) => pathname === excluded || pathname.startsWith(`${excluded}/`)
  );
}

/**
 * OPS-M4: Allow non-loopback LAN clients to fetch static assets, /api/config, and /api/health/*
 * without injecting the synthetic local admin user, while still blocking synthetic admin injection
 * on authenticated API routes from non-loopback peers.
 */
function isNonLoopbackPublicPath(pathname: string | undefined): boolean {
  if (!pathname) return false;

  if (
    NON_LOOPBACK_PUBLIC_API_PATHS.some(
      (allowed) => pathname === allowed || pathname.startsWith(`${allowed}/`)
    )
  ) {
    return true;
  }

  if (pathname.startsWith('/api')) {
    return false;
  }

  if (
    pathname === '/' ||
    pathname === '/index.html' ||
    pathname === '/favicon.ico' ||
    pathname === '/manifest.json' ||
    pathname === '/robots.txt' ||
    pathname.startsWith('/assets/') ||
    pathname.startsWith('/static/') ||
    pathname.startsWith('/images/') ||
    pathname.startsWith('/fonts/') ||
    pathname.startsWith('/icons/')
  ) {
    return true;
  }

  if (
    process.env.NODE_ENV !== 'production' &&
    (pathname.startsWith('/@') || pathname.startsWith('/src/') || pathname.startsWith('/node_modules/'))
  ) {
    return true;
  }

  const lastDot = pathname.lastIndexOf('.');
  if (lastDot !== -1) {
    const ext = pathname.slice(lastDot).toLowerCase();
    if (STATIC_ASSET_EXTENSIONS.has(ext)) {
      return true;
    }
  }

  return false;
}

/**
 * Express middleware for local mode auth bypass
 * Injects user and tenant into every request
 */
export function localAuthBypassMiddleware(
  req: Request,
  res: any,
  next: () => void
): void {
  if (!isLocalMode()) {
    logger.warn('[LocalAuthBypassProvider] Blocked local bypass outside local mode');
    res.status(403).json({ message: 'Local auth bypass is only available in local mode' });
    return;
  }

  // Skip operational/telemetry probes so METRICS_API_KEY is strictly enforced on /metrics
  // and LOCAL_IPC_TOKEN does not interfere with Prometheus scraping or health checks (SEC-H1).
  if (isLocalBypassExcludedPath(req.path)) {
    next();
    return;
  }

  const normalizedIp = resolveRequestRemoteIp(req);
  const allowMissingIp = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
  if (normalizedIp.length === 0 && !allowMissingIp) {
    logger.warn('[LocalAuthBypassProvider] Blocked request with missing remote address');
    res.status(403).json({ message: 'Local auth bypass requires a loopback remote address' });
    return;
  }

  if (normalizedIp.length > 0 && !isLoopbackAddress(normalizedIp)) {
    if (isNonLoopbackPublicPath(req.path)) {
      next();
      return;
    }
    logger.warn('[LocalAuthBypassProvider] Blocked non-loopback local bypass request', {
      ip: normalizedIp,
      path: req.path,
    });
    res.status(403).json({ message: 'Local auth bypass only accepts loopback requests' });
    return;
  }

  // If a local IPC secret token is configured, enforce constant-time comparison (SEC-M02)
  const requiredIpcToken = process.env.LOCAL_IPC_TOKEN?.trim();
  if (requiredIpcToken && !allowMissingIp) {
    const providedHeader = req.headers['x-local-ipc-token'];
    const providedToken = Array.isArray(providedHeader) ? providedHeader[0] : providedHeader;
    const sessionToken = (req as any).session?.localIpcToken;
    const headerMatches = safeCompareToken(providedToken, requiredIpcToken);
    const sessionMatches = safeCompareToken(sessionToken, requiredIpcToken);
    if (!headerMatches && !sessionMatches) {
      logger.warn('[LocalAuthBypassProvider] Missing or invalid local IPC token');
      res.status(403).json({ message: 'Local auth bypass requires valid local IPC token' });
      return;
    }
  }

  const session = (req as any).session as Record<string, any> | undefined;
  const sessionUserId =
    typeof session?.userId === 'string' && session.userId.trim().length > 0
      ? session.userId.trim()
      : LOCAL_ADMIN_USER.id;
  const sessionEmail =
    typeof session?.tempUserEmail === 'string' && session.tempUserEmail.trim().length > 0
      ? session.tempUserEmail.trim().toLowerCase()
      : LOCAL_ADMIN_USER.email;
  const sessionDisplayName =
    typeof session?.tempUserName === 'string' ? session.tempUserName.trim() : '';
  const [derivedFirstName, ...derivedLastNameParts] = sessionDisplayName
    ? sessionDisplayName.split(/\s+/)
    : [LOCAL_ADMIN_USER.firstName, LOCAL_ADMIN_USER.lastName];
  const sessionOrganizationId =
    typeof session?.organizationId === 'string' && session.organizationId.trim().length > 0
      ? session.organizationId.trim()
      : LOCAL_ADMIN_USER.organizationId;

  const syntheticUser = {
    ...LOCAL_ADMIN_USER,
    id: sessionUserId,
    email: sessionEmail,
    firstName: derivedFirstName || LOCAL_ADMIN_USER.firstName,
    lastName: derivedLastNameParts.join(' ') || LOCAL_ADMIN_USER.lastName,
    organizationId: sessionOrganizationId,
    claims: {
      sub: sessionUserId,
      email: sessionEmail,
    },
  };

  // Inject synthetic user into request
  (req as any).user = syntheticUser;
  (req as any).tenant = LOCAL_TENANT;

  // Populate session for middleware/utilities that rely on session-based identity.
  if (session) {
    if (!session.userId) {
      session.userId = sessionUserId;
    }
    if (!session.organizationId) {
      session.organizationId = sessionOrganizationId;
    }
  }

  // Also set on req.isAuthenticated for Passport compatibility
  (req as any).isAuthenticated = () => true;

  next();
}
