import * as client from "openid-client";
import { Strategy, type VerifyFunction } from "openid-client/passport";

import passport from "passport";
import session from "express-session";
import crypto from "crypto";
import type { Express, Request, RequestHandler } from "express";
import memoize from "memoizee";
import connectPg from "connect-pg-simple";
import createMemoryStore from "memorystore";
import { storage } from "./storage";
import { pool } from "./db";
import { getActivePostgresPool } from "./providers/db/registry";
import { isLocalMode } from "./config/runtime";
import { logger } from "./utils/logger";
import {
  UnauthorizedError,
  ForbiddenError,
  AppError
} from "./utils/routeHelpers";

interface ReplitUser {
  id?: string;
  claims?: {
    sub: string;
    email?: string;
    first_name?: string;
    last_name?: string;
    profile_image_url?: string;
    exp?: number;
  };
  access_token?: string;
  refresh_token?: string;
  expires_at?: number;
}

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
const DEFAULT_ABSOLUTE_TIMEOUT_MS = 24 * 60 * 60 * 1000; // 24 hours
function isValidHostname(hostname: string): boolean {
  if (!hostname || hostname.length > 253) return false;
  const labels = hostname.split('.');
  return labels.every(
    (label) =>
      label.length >= 1 &&
      label.length <= 63 &&
      /^[a-z0-9-]+$/.test(label) &&
      !label.startsWith('-') &&
      !label.endsWith('-')
  );
}

const getOidcConfig = memoize(
  async () => {
    return await client.discovery(
      new URL(process.env.ISSUER_URL ?? "https://replit.com/oidc"),
      process.env.REPL_ID!
    );
  },
  { maxAge: 3600 * 1000, promise: true }
);

function parseTimeoutMs(envValue: string | undefined, fallbackMs: number): number {
  const parsed = Number(envValue);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMs;
}

export function getSession() {
  const sessionTtl = 7 * 24 * 60 * 60 * 1000; // 1 week (ms for cookie maxAge)
  const sessionTtlSeconds = Math.floor(sessionTtl / 1000); // seconds for connect-pg-simple
  const isProduction = process.env.NODE_ENV === 'production';
  const isTestMode = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
  const localMode = process.env.DEPLOYMENT_MODE === 'local';
  const configuredSessionSecret = process.env.SESSION_SECRET?.trim();
  const hasConfiguredSecret = Boolean(configuredSessionSecret);
  const hasStrongConfiguredSecret =
    typeof configuredSessionSecret === 'string'
    && configuredSessionSecret.length >= 32;
  const ephemeralSessionSecret = crypto.randomBytes(48).toString('hex');

  if (localMode) {
    const sessionSecret = hasConfiguredSecret ? configuredSessionSecret! : ephemeralSessionSecret;
    if (!hasConfiguredSecret) {
      logger.warn('SESSION_SECRET not configured in local mode; using ephemeral per-process secret (sessions will not survive restarts)');
    } else if (!hasStrongConfiguredSecret) {
      logger.warn('SESSION_SECRET is weak in local mode; use at least 32 characters');
    }
    const MemoryStore = createMemoryStore(session);
    return session({
      secret: sessionSecret,
      store: new MemoryStore({
        checkPeriod: 86400000 // prune expired entries every 24h
      }),
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        secure: false, // Localhost/file doesn't need secure cookies
        sameSite: 'lax',
        maxAge: sessionTtl,
      },
    });
  }

  if (!hasConfiguredSecret) {
    if (isProduction && !isTestMode) {
      throw new Error('SESSION_SECRET must be set outside local mode');
    }
    logger.warn('SESSION_SECRET missing in non-production cloud mode; using ephemeral per-process secret (sessions will not survive restarts)');
  } else if (!hasStrongConfiguredSecret && isProduction && !isTestMode) {
    throw new Error('SESSION_SECRET must be at least 32 characters in production');
  }

  const cloudSessionSecret = hasConfiguredSecret
    ? configuredSessionSecret!
    : ephemeralSessionSecret;

  const pgStore = connectPg(session);
  // Share the application pg.Pool when available rather than spawning an unmanaged pool;
  // pass ttl in seconds (connect-pg-simple expects seconds, not milliseconds).
  const activePool = pool || getActivePostgresPool()?.pool;
  const pgStoreOptions = activePool
    ? {
        pool: activePool,
        createTableIfMissing: true,
        ttl: sessionTtlSeconds,
        tableName: "sessions",
      }
    : {
        conString: process.env.DATABASE_URL,
        createTableIfMissing: true,
        ttl: sessionTtlSeconds,
        tableName: "sessions",
      };
  const sessionStore = new pgStore(pgStoreOptions);

  return session({
    secret: cloudSessionSecret,
    store: sessionStore,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      secure: isProduction,
      sameSite: 'lax',
      maxAge: sessionTtl,
    },
  });
}

function updateUserSession(
  user: ReplitUser,
  tokens: client.TokenEndpointResponse & client.TokenEndpointResponseHelpers
) {
  user.claims = tokens.claims() as ReplitUser['claims'];
  user.access_token = tokens.access_token;
  user.refresh_token = tokens.refresh_token;
  user.expires_at = user.claims?.exp;
}

async function upsertUser(claims: ReplitUser['claims']) {
  if (!claims?.sub) return;
  await storage.upsertUser({
    id: claims["sub"],
    email: claims["email"] || '',
    firstName: claims["first_name"] || null,
    lastName: claims["last_name"] || null,
    profileImageUrl: claims["profile_image_url"] || null,
  });
}

// Track registered strategies to avoid duplicates
const registeredStrategies = new Set<string>();

function parseAllowedOidcDomains(): Set<string> {
  const allowed = new Set<string>();
  const rawDomains = process.env.REPLIT_DOMAINS || '';
  for (const rawDomain of rawDomains.split(",")) {
    const domain = rawDomain.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
    if (domain && isValidHostname(domain)) {
      allowed.add(domain);
    }
  }
  return allowed;
}

function resolveAllowedHostname(rawHostname: string | undefined, allowedDomains: Set<string>): string | null {
  if (!rawHostname) return null;
  const normalized = rawHostname.trim().toLowerCase().split(':')[0];
  if (!normalized || !isValidHostname(normalized)) {
    return null;
  }
  if (!allowedDomains.has(normalized)) {
    return null;
  }
  return normalized;
}

export async function setupAuth(app: Express) {
  // Note: Session middleware is initialized in server/index.ts BEFORE CSRF protection
  app.use(passport.initialize());
  app.use(passport.session());

  // Skip OIDC configuration in test environment or when REPL_ID is not set
  if (process.env.NODE_ENV === 'test' || !process.env.REPL_ID) {
    passport.serializeUser((user: Express.User, cb) => cb(null, user));
    passport.deserializeUser((user: Express.User, cb) => cb(null, user));
    app.get("/api/login", (_req, res) => res.json({ message: "Login endpoint (auth disabled)" }));
    app.get("/api/callback", (_req, res) => res.redirect("/"));
    app.get("/api/logout", (_req, res) => res.json({ message: "Logout endpoint (auth disabled)" }));
    return;
  }

  const config = await getOidcConfig();
  const allowedDomains = parseAllowedOidcDomains();

  const verify: VerifyFunction = async (
    tokens: client.TokenEndpointResponse & client.TokenEndpointResponseHelpers,
    verified: passport.AuthenticateCallback
  ) => {
    const user: ReplitUser = {};
    updateUserSession(user, tokens);
    await upsertUser(tokens.claims() as ReplitUser['claims']);
    verified(null, user as any);
  };

  function registerStrategyForAllowedDomain(domain: string): string {
    const strategyName = `replitauth:${domain}`;

    if (!registeredStrategies.has(strategyName)) {
      logger.info(`[Auth] Registering OIDC strategy for allowlisted domain: ${domain}`);
      const strategy = new Strategy(
        {
          name: strategyName,
          config,
          scope: "openid email profile offline_access",
          callbackURL: `https://${domain}/api/callback`,
        },
        verify,
      );
      passport.use(strategy);
      registeredStrategies.add(strategyName);
    }

    return strategyName;
  }

  // Pre-register strategies strictly for domains in REPLIT_DOMAINS
  for (const domain of Array.from(allowedDomains)) {
    registerStrategyForAllowedDomain(domain);
  }

  passport.serializeUser((user: Express.User, cb) => cb(null, user));
  passport.deserializeUser((user: Express.User, cb) => cb(null, user));

  // Login route — strictly validates hostname against REPLIT_DOMAINS allowlist (SEC-H13)
  app.get("/api/login", (req, res, next) => {
    const hostname = resolveAllowedHostname(req.hostname, allowedDomains);
    if (!hostname) {
      logger.warn(`[Auth Login] Rejected disallowed OIDC hostname`, { hostname: req.hostname });
      return next(new ForbiddenError("Host is not authorized for OIDC authentication", "INVALID_OIDC_HOST"));
    }

    const strategyName = `replitauth:${hostname}`;
    logger.info(`[Auth Login] Using strategy: ${strategyName}`);

    passport.authenticate(strategyName, {
      prompt: "login consent",
      scope: ["openid", "email", "profile", "offline_access"],
    })(req, res, next);
  });

  // Callback route — validates hostname against allowlist and regenerates session (SEC-H03, SEC-H13)
  app.get("/api/callback", (req, res, next) => {
    const hostname = resolveAllowedHostname(req.hostname, allowedDomains);
    if (!hostname) {
      logger.warn(`[Auth Callback] Rejected disallowed OIDC hostname`, { hostname: req.hostname });
      return next(new ForbiddenError("Host is not authorized for OIDC authentication", "INVALID_OIDC_HOST"));
    }

    const strategyName = `replitauth:${hostname}`;
    logger.info(`[Auth Callback] Authenticating with strategy: ${strategyName}`);

    passport.authenticate(strategyName, (err: Error | null, user: ReplitUser | false, info: any) => {
      if (err) {
        logger.error(`[Auth Callback] Authentication error:`, { error: err });
        return res.redirect(`/login?error=${encodeURIComponent(err.message || 'Authentication failed')}`);
      }

      if (!user) {
        logger.error(`[Auth Callback] No user returned. Info:`, { info });
        return res.redirect('/login?error=Authentication%20failed');
      }

      const completeLogin = () => {
        req.logIn(user as any, (loginErr) => {
          if (loginErr) {
            logger.error(`[Auth Callback] Login error:`, { error: loginErr });
            return res.redirect(`/login?error=${encodeURIComponent(loginErr.message || 'Login failed')}`);
          }

          const sess = req.session as any;
          if (sess) {
            const nowMs = Date.now();
            sess.createdAt = nowMs;
            sess.lastActivityAt = nowMs;
            if (user.claims?.sub) {
              sess.userId = user.claims.sub;
            }
          }

          logger.info(`[Auth Callback] Successfully authenticated user`);
          return res.redirect('/dashboard');
        });
      };

      // Regenerate Express session before binding authenticated identity to prevent session fixation
      if (req.session && typeof req.session.regenerate === 'function') {
        req.session.regenerate((regenErr) => {
          if (regenErr) {
            logger.error(`[Auth Callback] Session regeneration failed:`, { error: regenErr });
            return res.redirect('/login?error=Session%20initialization%20failed');
          }
          completeLogin();
        });
      } else {
        completeLogin();
      }
    })(req, res, next);
  });

  app.get("/api/logout", (req, res, next) => {
    const hostname = resolveAllowedHostname(req.hostname, allowedDomains);
    if (!hostname) {
      logger.warn(`[Auth Logout] Rejected disallowed OIDC hostname`, { hostname: req.hostname });
      return next(new ForbiddenError("Host is not authorized for OIDC logout", "INVALID_OIDC_HOST"));
    }

    req.logout(() => {
      const finishRedirect = () => {
        res.redirect(
          client.buildEndSessionUrl(config, {
            client_id: process.env.REPL_ID!,
            post_logout_redirect_uri: `https://${hostname}`,
          }).href
        );
      };

      if (req.session && typeof req.session.destroy === 'function') {
        req.session.destroy(() => finishRedirect());
      } else {
        finishRedirect();
      }
    });
  });

  logger.info(`[Auth Setup] Registered ${registeredStrategies.size} allowlisted OIDC strategies`);
}

// Helper function to get user ID from either OAuth or session-based auth
export function getUserId(req: Request): string | undefined {
  const session = (req as any).session;
  if (session?.userId) {
    return session.userId;
  }
  const user = req.user as ReplitUser | undefined;
  if (user?.claims?.sub) {
    return user.claims.sub;
  }
  return undefined;
}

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
  const fallbackIp = typeof req.ip === 'string' ? req.ip : '';
  return normalizeRemoteIp(String(socketIp || fallbackIp).trim());
}

// Helper that throws if user is not authenticated - use after isAuthenticated middleware
export function getRequiredUserId(req: Request): string {
  const userId = getUserId(req);
  if (!userId) {
    throw new UnauthorizedError('User not authenticated');
  }
  return userId;
}

// Canonical flat <-> nested permission alias map to bridge legacy flat keys & seeded nested DEFAULT_ROLES
const PERMISSION_ALIASES = new Map<string, string[]>([
  ['manage_users', ['users.manage', 'users:manage', 'admin.full', 'org:admin']],
  ['users.manage', ['manage_users', 'users:manage', 'admin.full', 'org:admin']],
  ['users:manage', ['manage_users', 'users.manage', 'admin.full', 'org:admin']],
  ['view_audit_logs', ['audit.read', 'audit:read', 'audit.view', 'audit_logs.view', 'admin.full']],
  ['audit.read', ['view_audit_logs', 'audit:read', 'audit.view', 'audit_logs.view', 'admin.full']],
  ['audit:read', ['view_audit_logs', 'audit.read', 'audit.view', 'audit_logs.view', 'admin.full']],
  ['documents:delete', ['documents.delete', 'delete_documents', 'admin.full']],
  ['documents.delete', ['documents:delete', 'delete_documents', 'admin.full']],
  ['org:admin', ['admin.full', 'manage_users', 'users.manage']],
]);

const AUDITOR_READ_PERMISSIONS = new Set([
  'view_audit_logs',
  'audit.read',
  'audit:read',
  'audit.view',
  'audit_logs.view',
  'documents.read',
  'documents:read',
  'reports.read',
  'reports:read',
]);

function getOwnProperty(obj: Record<string, unknown>, key: string): unknown {
  const entry = Object.entries(obj).find(([k]) => k === key);
  return entry ? entry[1] : undefined;
}

function readNestedFlag(obj: Record<string, unknown>, dottedOrColonKey: string): boolean {
  if (getOwnProperty(obj, dottedOrColonKey) === true) {
    return true;
  }
  const segments = dottedOrColonKey.split(/[.:]/).filter(Boolean);
  if (segments.length < 2) {
    return false;
  }
  let current: unknown = obj;
  for (const segment of segments) {
    if (!current || typeof current !== 'object') {
      return false;
    }
    current = getOwnProperty(current as Record<string, unknown>, segment);
  }
  return current === true;
}

function permissionsObjectGrants(rawPermissions: unknown, requiredPermission: string): boolean {
  let permissions: Record<string, unknown> = {};
  try {
    if (typeof rawPermissions === 'string') {
      permissions = JSON.parse(rawPermissions);
    } else if (rawPermissions && typeof rawPermissions === 'object') {
      permissions = rawPermissions as Record<string, unknown>;
    } else {
      return false;
    }
  } catch {
    return false;
  }

  if (!permissions || typeof permissions !== 'object') {
    return false;
  }

  // Full admin wildcard inside this org's role grants all org permissions
  if (
    readNestedFlag(permissions, 'admin.full') ||
    getOwnProperty(permissions, '*') === true
  ) {
    return true;
  }

  const candidates = [requiredPermission, ...(PERMISSION_ALIASES.get(requiredPermission) ?? [])];
  for (const candidate of candidates) {
    if (readNestedFlag(permissions, candidate)) {
      return true;
    }
  }

  return false;
}

function resolveRequestOrganizationId(req: Request): string | undefined {
  const fromReq = (req as any).organizationId;
  if (typeof fromReq === 'string' && fromReq.trim().length > 0) {
    return fromReq.trim();
  }
  const fromSession = (req.session as any)?.organizationId;
  if (typeof fromSession === 'string' && fromSession.trim().length > 0) {
    return fromSession.trim();
  }
  return undefined;
}

function isPlatformAdminRole(role: string | undefined | null): boolean {
  if (!role) return false;
  const normalized = role.toLowerCase();
  return normalized === 'superadmin' || normalized === 'platform_admin' || normalized === 'platform_superadmin';
}

// Role-based access control middleware scoped strictly to (userId, req.organizationId)
export function requirePermission(permission: string): RequestHandler {
  return async (req, _res, next) => {
    const userId = getUserId(req);
    if (!userId) {
      return next(new UnauthorizedError("Authentication required"));
    }

    const organizationId = resolveRequestOrganizationId(req);

    try {
      // 1. Platform-level superadmins always have access
      if (typeof storage.getUser === 'function') {
        const userRecord = await storage.getUser(userId);
        if (isPlatformAdminRole(userRecord?.role)) {
          return next();
        }
      }

      // 2. Check canonical organization membership role in user_organizations (scoped strictly to organizationId)
      if (organizationId && typeof storage.getUserOrganizations === 'function') {
        const memberships = await storage.getUserOrganizations(userId);
        const orgMembership = memberships.find((m) => m.organizationId === organizationId);
        if (orgMembership) {
          const orgRole = (orgMembership.role || '').toLowerCase();
          if (orgRole === 'owner' || orgRole === 'admin' || orgRole === 'org_admin') {
            return next();
          }
          if (orgRole === 'auditor' && AUDITOR_READ_PERMISSIONS.has(permission)) {
            return next();
          }
        }
      }

      // 3. Check custom role_assignments strictly scoped to (userId, organizationId)
      const userRoles = await storage.getUserRoleAssignments(userId);
      const scopedRoles = userRoles.filter((assignment) => {
        if (organizationId) {
          // Never allow permissions from another organization
          return assignment.organizationId === organizationId;
        }
        // When no organization context exists on the request, only unscoped assignments
        // (never another tenant's org-scoped assignment) can be evaluated.
        return !assignment.organizationId;
      });

      const hasPermission = scopedRoles.some((assignment) => {
        if (!assignment.role) return false;
        return permissionsObjectGrants(assignment.role.permissions, permission);
      });

      if (!hasPermission) {
        logger.warn('Permission denied', { userId, organizationId, permission });
        return next(new ForbiddenError("Insufficient permissions", "PERMISSION_DENIED"));
      }

      return next();
    } catch (error) {
      logger.error('Permission check failed', {
        message: error instanceof Error ? error.message : 'Unknown error',
        userId,
        organizationId,
        permission
      });
      return next(new AppError("Permission check failed", 500));
    }
  };
}

// Check if user has admin permission in the active organization
export function requireAdmin(): RequestHandler {
  return requirePermission('manage_users');
}

// Check if user has auditor/audit-log read permission in the active organization
export function requireAuditor(): RequestHandler {
  return requirePermission('view_audit_logs');
}

/**
 * Platform / System Administrator middleware (for global server settings such as
 * LDAP, network settings, global diagnostics, retention triggers, and system admin routes).
 */
export function requireSystemAdmin(): RequestHandler {
  return async (req, _res, next) => {
    const userId = getUserId(req);
    if (!userId) {
      return next(new UnauthorizedError("Authentication required"));
    }

    try {
      const userRecord = typeof storage.getUser === 'function'
        ? await storage.getUser(userId)
        : undefined;
      const role = (userRecord?.role || (req.user as any)?.role || '').toLowerCase();

      if (role === 'admin' || role === 'superadmin' || role === 'platform_admin' || role === 'platform_superadmin') {
        return next();
      }

      logger.warn('System admin access denied', { userId, role });
      return next(new ForbiddenError("System administrator privileges required", "SYSTEM_ADMIN_REQUIRED"));
    } catch (error) {
      logger.error('System admin check failed', {
        message: error instanceof Error ? error.message : 'Unknown error',
        userId,
      });
      return next(new AppError("Permission check failed", 500));
    }
  };
}

/**
 * Organization-scoped role enforcement middleware.
 * Verifies the user holds one of the allowed roles in `user_organizations`
 * for the active `req.organizationId` (or is a platform superadmin).
 */
export function requireOrganizationRole(...allowedRoles: string[]): RequestHandler {
  const normalizedAllowed = new Set(allowedRoles.map((r) => r.trim().toLowerCase()).filter(Boolean));

  return async (req, _res, next) => {
    const userId = getUserId(req);
    if (!userId) {
      return next(new UnauthorizedError("Authentication required"));
    }

    const organizationId = resolveRequestOrganizationId(req);
    if (!organizationId) {
      return next(new ForbiddenError("Organization context required", "ORGANIZATION_REQUIRED"));
    }

    try {
      if (typeof storage.getUser === 'function') {
        const userRecord = await storage.getUser(userId);
        if (isPlatformAdminRole(userRecord?.role)) {
          return next();
        }
      }

      const memberships = typeof storage.getUserOrganizations === 'function'
        ? await storage.getUserOrganizations(userId)
        : [];
      const membership = memberships.find((m) => m.organizationId === organizationId);
      const memberRole = (membership?.role || '').toLowerCase();

      if (!membership || !normalizedAllowed.has(memberRole)) {
        logger.warn('Organization role denied', {
          userId,
          organizationId,
          memberRole: memberRole || 'none',
          requiredRoles: Array.from(normalizedAllowed),
        });
        return next(new ForbiddenError("Insufficient organization role", "INSUFFICIENT_ORG_ROLE"));
      }

      return next();
    } catch (error) {
      logger.error('Organization role check failed', {
        message: error instanceof Error ? error.message : 'Unknown error',
        userId,
        organizationId,
      });
      return next(new AppError("Permission check failed", 500));
    }
  };
}

// Single-flight promises to deduplicate concurrent local/dev bootstrap user+org creation (CRM-16)
let devBootstrapPromise: Promise<{ userId: string; organizationId: string }> | null = null;
let localBootstrapPromise: Promise<{ userId: string; organizationId: string }> | null = null;

async function ensureBootstrapIdentity(
  adminId: string,
  email: string,
  firstName: string,
  lastName: string,
  orgName: string,
  orgSlug: string
): Promise<{ userId: string; organizationId: string }> {
  const existingAdmin = await storage.getUser(adminId);
  if (!existingAdmin) {
    await storage.upsertUser({
      id: adminId,
      email,
      firstName,
      lastName,
      profileImageUrl: null,
    });
    await storage.updateUser(adminId, { role: 'admin' });
  }

  const userOrgs = await storage.getUserOrganizations(adminId);
  let activeOrgId: string;
  if (userOrgs.length === 0) {
    const org = await storage.createOrganization({
      name: orgName,
      slug: orgSlug,
    });
    activeOrgId = org.id;
    await storage.addUserToOrganization({
      userId: adminId,
      organizationId: activeOrgId,
      role: 'owner',
    });
  } else {
    activeOrgId = userOrgs[0].organizationId;
  }

  return { userId: adminId, organizationId: activeOrgId };
}

function getOrRunDevBootstrap(): Promise<{ userId: string; organizationId: string }> {
  if (!devBootstrapPromise) {
    devBootstrapPromise = ensureBootstrapIdentity(
      'dev-admin-001',
      'admin@cyberdocgen.dev',
      'Admin',
      'User',
      'Development Organization',
      'dev-org'
    ).finally(() => {
      devBootstrapPromise = null;
    });
  }
  return devBootstrapPromise;
}

function getOrRunLocalBootstrap(): Promise<{ userId: string; organizationId: string }> {
  if (!localBootstrapPromise) {
    localBootstrapPromise = ensureBootstrapIdentity(
      'local-admin-001',
      'admin@local.cyberdocgen',
      'Local',
      'Admin',
      'Local Organization',
      'local-org'
    ).finally(() => {
      localBootstrapPromise = null;
    });
  }
  return localBootstrapPromise;
}

function enforceSessionTimeouts(sess: Record<string, any> | undefined): string | null {
  if (!sess || !sess.userId) {
    return null;
  }

  const now = Date.now();
  const idleTimeoutMs = parseTimeoutMs(process.env.SESSION_IDLE_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS);
  const absoluteTimeoutMs = parseTimeoutMs(process.env.SESSION_ABSOLUTE_TIMEOUT_MS, DEFAULT_ABSOLUTE_TIMEOUT_MS);

  const createdAt = typeof sess.createdAt === 'number'
    ? sess.createdAt
    : typeof sess.loginTime === 'string'
      ? Date.parse(sess.loginTime)
      : undefined;
  const lastActivityAt = typeof sess.lastActivityAt === 'number' ? sess.lastActivityAt : undefined;

  if (createdAt && Number.isFinite(createdAt) && now - createdAt > absoluteTimeoutMs) {
    return 'Session absolute lifetime exceeded, please login again';
  }

  if (lastActivityAt && Number.isFinite(lastActivityAt) && now - lastActivityAt > idleTimeoutMs) {
    return 'Session expired due to inactivity, please login again';
  }

  if (!createdAt) {
    sess.createdAt = now;
  }
  sess.lastActivityAt = now;
  return null;
}

export const isAuthenticated: RequestHandler = async (req, _res, next) => {
  try {
    // Never authenticate a session that only holds pendingMfaUserId (before MFA completes) (BE-C03)
    const rawSess = req.session as unknown as Record<string, unknown> | undefined;
    if (rawSess?.pendingMfaUserId && !rawSess?.userId) {
      return next(new UnauthorizedError("MFA verification required"));
    }

    // Development Mode auto-authentication (opt-out via ENABLE_DEV_ADMIN_BYPASS=false)
    const devBypassEnabled =
      process.env.NODE_ENV === 'development'
      && process.env.ENABLE_DEV_ADMIN_BYPASS !== 'false';
    if (devBypassEnabled) {
      const normalizedIp = resolveRequestRemoteIp(req);
      if (normalizedIp.length > 0 && !isLoopbackAddress(normalizedIp)) {
        logger.warn('Blocked non-loopback request in development admin bypass', { ip: normalizedIp });
        return next(new UnauthorizedError("Development admin bypass only accepts loopback requests"));
      }
      const sess = req.session as any;

      if (!sess?.userId) {
        try {
          const identity = await getOrRunDevBootstrap();
          sess.userId = identity.userId;
          sess.organizationId = identity.organizationId;
          sess.isTemporary = false;
        } catch (error) {
          logger.warn('Dev admin setup failed, continuing with session check', { error });
        }
      }

      if (sess?.userId) {
        return next();
      }
    }

    // Check for Enterprise / SSO session first
    const sess = req.session as any;
    if (sess?.userId) {
      const timeoutError = enforceSessionTimeouts(sess);
      if (timeoutError) {
        if (typeof req.session?.destroy === 'function') {
          req.session.destroy(() => {
            next(new UnauthorizedError(timeoutError));
          });
          return;
        }
        return next(new UnauthorizedError(timeoutError));
      }
      return next();
    }

    // Check for Replit OAuth
    const user = req.user as any;
    const isAuthenticatedMethod = typeof req.isAuthenticated === 'function'
      ? req.isAuthenticated()
      : false;

    // Local mode synthetic bypass — strictly honors LOCAL_AUTH_BYPASS !== 'false' (SEC-H01)
    const localBypassEnabled = process.env.LOCAL_AUTH_BYPASS?.toLowerCase() !== 'false';
    if (isLocalMode() && localBypassEnabled) {
      const normalizedIp = resolveRequestRemoteIp(req);
      const allowMissingIp = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';

      if (normalizedIp.length === 0 && !allowMissingIp) {
        logger.warn('Blocked request with missing remote address in local-mode auth bypass');
        return next(new UnauthorizedError("Local mode endpoints require a loopback remote address"));
      }

      if (normalizedIp.length > 0 && !isLoopbackAddress(normalizedIp)) {
        logger.warn('Blocked non-loopback request in local-mode auth bypass', { ip: normalizedIp });
        return next(new UnauthorizedError("Local mode endpoints are restricted to loopback access"));
      }

      if (sess && !sess.userId) {
        try {
          const identity = await getOrRunLocalBootstrap();
          sess.userId = identity.userId;
          sess.organizationId = identity.organizationId;
        } catch (err) {
          logger.warn('Local admin provisioning failed, session userId may be missing', { err });
        }
      }

      return next();
    }

    if (!isAuthenticatedMethod || !user?.expires_at) {
      return next(new UnauthorizedError("Authentication required"));
    }

    const now = Math.floor(Date.now() / 1000);
    if (now <= user.expires_at) {
      return next();
    }

    const refreshToken = user.refresh_token;
    if (!refreshToken) {
      return next(new UnauthorizedError("Session expired, please login again"));
    }

    try {
      const config = await getOidcConfig();
      const tokenResponse = await client.refreshTokenGrant(config, refreshToken);
      updateUserSession(user, tokenResponse);
      return next();
    } catch {
      return next(new UnauthorizedError("Failed to refresh session"));
    }
  } catch (error) {
    logger.error('Authentication middleware error', { error });
    return next(new UnauthorizedError("Authentication check failed"));
  }
};
