import express, { Express, Router, Request, Response, NextFunction } from "express";
import "express-session";
import { createServer, type Server } from "http";
import crypto from "crypto";
import { z } from "zod";
import cookieParser from "cookie-parser";
import compression from "compression";
import cors from "cors";
import { storage } from "./storage";
import { setupAuth, isAuthenticated, getSession } from "./replitAuth";
import { auditService, AuditAction } from "./services/auditService";
import { logger } from "./utils/logger";
import {
  metricsCollector,
  getPrometheusMetrics,
  getPrometheusContentType,
} from "./monitoring/metrics";
import { aiOrchestrator } from "./services/aiOrchestrator";
import swaggerUi from "swagger-ui-express";
import { swaggerSpec } from "./config/swagger";
import { extractOrganizationContext } from "./middleware/multiTenant";
import {
  securityHeaders,
  csrfProtection,
  threatDetection,
  requireMFAForHighRisk,
  validateRequest,
  generalLimiter,
  authLimiter,
  aiLimiter,
} from "./middleware/security";
import { tracingMiddleware } from "./middleware/tracing";
import { validateRouteAccess, logRoutePerformance } from "./middleware/routeValidation";
import { egressControlMiddleware } from "./middleware/egressControl";
import { isLocalMode, getRuntimeConfig } from "./config/runtime";
import { localAuthBypassMiddleware } from "./providers/auth/localBypass";
import { maintenanceReadOnlyGuard } from "./config/featureFlags";
import { safeCompareStrings } from "./utils/cryptoCompare";
import { sanitizeUser } from "./repositories/utils";

import { insertContactMessageSchema } from "@shared/schema";
import { registerOrganizationsRoutes } from "./routes/organizations";
import { registerCompanyProfilesRoutes } from "./routes/companyProfiles";
import { registerDocumentsRoutes } from "./routes/documents";
import { registerAIRoutes } from "./routes/ai";
import { registerStorageRoutes } from "./routes/storage";
import { registerGapAnalysisRoutes } from "./routes/gapAnalysis";
import { registerTemplatesRoutes, registerFrameworksRoutes } from "./routes/templates";
import { registerExportRoutes } from "./routes/export";
import { registerAnalyticsRoutes } from "./routes/analytics";
import { registerAuditTrailRoutes } from "./routes/auditTrail";
import {
  registerGenerationJobsRoutes,
  registerGenerateDocumentsRoutes,
} from "./routes/generationJobs";
import { registerApprovalsRoutes } from "./routes/approvals";
import { registerEvidenceRoutes } from "./routes/evidence";
import { registerControlsRoutes } from "./routes/controls";
import { registerAuditorRoutes } from "./routes/auditor";
import userProfileRoutes from "./routes/userProfile";
import rolesRoutes from "./routes/roles";
import projectsRoutes from "./routes/projects";
import aiSessionsRoutes from "./routes/aiSessions";
import { registerNotificationRoutes } from "./routes/notifications";
import { registerDashboardRoutes } from "./routes/dashboard";
import { registerFrameworkControlStatusesRoutes } from "./routes/frameworkControlStatuses";
import { registerClientErrorRoutes } from "./routes/clientErrors";
import { registerDirectorySyncRoutes } from "./routes/directorySync";
import { registerRisksRoutes } from "./routes/risks";
import { registerNetworkSettingsRoutes } from "./routes/networkSettings";
import privacyRouter from "./routes/privacy";
import auditorCommentsRouter from "./routes/auditorComments";
import { handleLocalShutdown } from "./routes/localMode";

const webVitalsSchema = z.object({
  name: z.enum(["CLS", "FID", "FCP", "INP", "LCP", "TTFB"]),
  value: z.number().finite().min(0).max(600_000),
  rating: z.enum(["good", "needs-improvement", "poor"]).optional(),
  delta: z.number().finite().optional(),
  id: z.string().trim().max(128).optional(),
  navigationType: z.string().trim().max(64).optional(),
  path: z.string().trim().max(512).optional(),
});

function hasMiddlewareMounted(app: Express, fnName: string): boolean {
  const routerStack = (app as unknown as { _router?: { stack?: Array<{ name?: string }> } })._router?.stack;
  if (!Array.isArray(routerStack)) {
    return false;
  }
  return routerStack.some((layer) => layer?.name === fnName);
}

function addLegacyAliasDeprecationHeaders(successorPath: string) {
  return (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Deprecation", "true");
    res.setHeader("Link", `<${successorPath}>; rel="successor-version"`);
    next();
  };
}

export async function registerRoutes(app: Express): Promise<Server> {
  const isProduction = process.env.NODE_ENV === "production";
  // Local desktop mode requires quick-access login (name/email) in packaged production builds.
  // In cloud mode, temp auth remains strictly opt-in and non-production only.
  const enableTempAuth =
    isLocalMode() || (process.env.ENABLE_TEMP_AUTH === "true" && !isProduction);

  // 1. Fundamental defensive and observability stack
  // Note: server/app.ts already mounts securityHeaders, tracingMiddleware, and /health|/ready|/live ONCE.
  // Only mount securityHeaders/tracingMiddleware here if invoked standalone (e.g., unit tests).
  if (!hasMiddlewareMounted(app, "securityHeaders")) {
    app.use(securityHeaders);
  }
  app.use(metricsCollector.requestMetrics());
  if (
    !hasMiddlewareMounted(app, "tracingMiddleware") &&
    !hasMiddlewareMounted(app, "tracingHandler") &&
    !hasMiddlewareMounted(app, "tracingRequestHandler")
  ) {
    app.use(tracingMiddleware());
  }
  app.use(cookieParser());
  app.use(generalLimiter);

  // 2. Base request processing (body parsers MUST run BEFORE threatDetection — SEC-H08, EHR-11)
  app.use(express.json({ limit: "10mb" }));
  app.use(express.urlencoded({ extended: false, limit: "10mb" }));
  app.use(threatDetection);
  app.use(validateRequest);

  // 3. API Versioning support (API-08): cleanly rewrite /api/v1/* -> /api/* and expose API-Version header
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.url === "/api/v1" || req.url.startsWith("/api/v1/") || req.url.startsWith("/api/v1?")) {
      req.url = req.url.replace(/^\/api\/v1(?=\/|$|\?)/, "/api");
    }
    if (req.url.startsWith("/api")) {
      res.setHeader("API-Version", "1");
    }
    next();
  });

  // 4. Performance and strict CORS (CFG-03, SEC-H06)
  if (isProduction) {
    app.use(compression());
  }

  const devOrigins = [
    "http://localhost:5000",
    "http://localhost:5001",
    "http://localhost:5173",
    "http://127.0.0.1:5000",
    "http://127.0.0.1:5173",
    ...(process.env.VITE_PORT ? [`http://localhost:${process.env.VITE_PORT}`] : []),
  ];

  const configuredProdOrigins = (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);

  // Never fall back to wildcard *.replit.{dev,co,app} in production (CFG-03, SEC-H06).
  // When ALLOWED_ORIGINS is unset in production cloud mode, deny cross-origin requests (`origin: false`).
  const productionOrigin: string[] | false = isLocalMode()
    ? (configuredProdOrigins.length > 0 ? configuredProdOrigins : devOrigins)
    : (configuredProdOrigins.length > 0 ? configuredProdOrigins : false);

  const corsOptions = {
    origin: isProduction ? productionOrigin : devOrigins,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-CSRF-Token",
      "X-Request-ID",
      "X-Organization-Id",
      "Idempotency-Key",
      ...(isLocalMode() ? ["X-Local-IPC-Token"] : []),
    ],
  };
  app.use(cors(corsOptions));

  // Public rate-limited Web Vitals telemetry endpoint (UX-M4) — mounted before CSRF so sendBeacon works on public pages
  // Note: generalLimiter is already mounted globally above; do not double-count web-vitals beacons (BE-L03).
  app.post("/api/telemetry/web-vitals", (req: Request, res: Response) => {
    const parsed = webVitalsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid web vitals telemetry payload",
        },
      });
      return;
    }

    const { name, value, rating, navigationType, path: metricPath } = parsed.data;
    metricsCollector.incrementCounter("web_vitals", name);
    logger.debug("Web vitals telemetry received", {
      metric: name,
      value,
      rating,
      navigationType,
      path: metricPath,
    });

    res.status(204).end();
  });

  // OPS-H7: Loopback-only local graceful shutdown endpoint mounted before CSRF so stop.bat can cleanly stop PGlite.
  // Strictly enforces isLocalMode(), loopback remoteAddress, non-cross-site Origin/Sec-Fetch-Site, and optional LOCAL_IPC_TOKEN.
  app.post("/api/local/shutdown", handleLocalShutdown);

  // 5. Session management (Must be before CSRF)
  app.use(getSession());

  // 6. CSRF, Egress control and route validation (API-16: removed phantom /api/webhooks bypass; BE-C04: strictMode false globally)
  app.use(csrfProtection);
  app.use(
    egressControlMiddleware({
      strictMode: false,
      logBlocked: true,
      bypassPaths: [
        "/api/client-errors",
        "/api/telemetry/web-vitals",
        "/api/admin/ldap",
        "/api/admin/network-settings",
      ],
    })
  );
  app.use(validateRouteAccess);
  app.use(logRoutePerformance);

  // FE-H05: Unified /api/logout handler supporting Enterprise, Temp, Local, and Replit OIDC sessions cleanly
  const handleUnifiedLogout = (req: Request, res: Response, next: NextFunction) => {
    const isReplitOidcSession = Boolean(
      process.env.REPL_ID &&
      req.isAuthenticated?.() &&
      req.user?.claims?.sub &&
      !req.session?.isTemporary &&
      !req.session?.email
    );
    if (req.method === "GET" && isReplitOidcSession) {
      next();
      return;
    }

    const finalizeLogout = () => {
      const clearCookieOptions = {
        path: "/",
        httpOnly: true,
        secure: isProduction && !isLocalMode(),
        sameSite: "lax" as const,
      };
      res.clearCookie("connect.sid", clearCookieOptions);
      res.clearCookie("csrf-token", {
        path: "/",
        httpOnly: false,
        secure: isProduction && !isLocalMode(),
        sameSite: "strict" as const,
      });

      const acceptHeader = (req.headers.accept || "").toLowerCase();
      if (req.method === "GET" && acceptHeader.includes("text/html")) {
        res.redirect("/");
        return;
      }
      res.json({ success: true });
    };

    const destroySession = () => {
      if (req.session && typeof req.session.destroy === "function") {
        req.session.destroy((err) => {
          if (err) {
            logger.error("Failed to destroy session on /api/logout", { error: err });
            res.status(500).json({ success: false, message: "Logout failed" });
            return;
          }
          finalizeLogout();
        });
        return;
      }
      finalizeLogout();
    };

    if (typeof req.logout === "function") {
      req.logout(() => {
        destroySession();
      });
    } else {
      destroySession();
    }
  };
  app.get("/api/logout", handleUnifiedLogout);
  app.post("/api/logout", handleUnifiedLogout);

  // 7. Authentication setup (Uses sessions)
  await setupAuth(app);

  // Metrics endpoint (OBS-04, SEC-M02, SEC-H1): mounted BEFORE localAuthBypassMiddleware so
  // METRICS_API_KEY is strictly enforced whenever configured and LOCAL_IPC_TOKEN does not block Prometheus scraping.
  // Returns Prometheus exposition text by default and JSON when ?format=json or Accept: application/json.
  app.get("/metrics", async (req: Request, res: Response, next: NextFunction) => {
    const allowPublicMetrics = process.env.ENABLE_PUBLIC_METRICS === "true";

    if (!allowPublicMetrics) {
      const configuredKey = process.env.METRICS_API_KEY?.trim();
      const headerApiKey =
        typeof req.headers["x-metrics-key"] === "string"
          ? req.headers["x-metrics-key"].trim()
          : undefined;
      const authHeader =
        typeof req.headers.authorization === "string" ? req.headers.authorization : "";
      const bearerKey = authHeader.toLowerCase().startsWith("bearer ")
        ? authHeader.slice(7).trim()
        : undefined;

      const candidateKey = headerApiKey || bearerKey;
      const hasValidApiKey = Boolean(
        configuredKey && candidateKey && safeCompareStrings(configuredKey, candidateKey)
      );

      if (configuredKey) {
        if (!hasValidApiKey) {
          res.status(401).json({ error: "Unauthorized - valid metrics API key required" });
          return;
        }
      } else {
        const isAuthed = Boolean(req.isAuthenticated?.() || req.user || req.session?.userId);
        if (!isAuthed) {
          res.status(401).json({ error: "Unauthorized - metrics access requires authentication" });
          return;
        }
      }
    }

    try {
      const acceptHeader = (req.headers.accept || "").toLowerCase();
      const wantsJson =
        req.query.format === "json" ||
        (acceptHeader.includes("application/json") &&
          !acceptHeader.includes("text/plain") &&
          !acceptHeader.includes("openmetrics"));

      if (wantsJson) {
        res.json(metricsCollector.getMetrics());
        return;
      }

      const promText = await getPrometheusMetrics();
      res.setHeader("Content-Type", getPrometheusContentType());
      res.send(promText);
    } catch (error) {
      next(error);
    }
  });

  // Force local auth bypass if in local mode (overrides passport)
  const localAuthBypassEnabled =
    isLocalMode() && process.env.LOCAL_AUTH_BYPASS?.toLowerCase() !== "false";

  if (localAuthBypassEnabled) {
    logger.info("Enabling Local Auth Bypass Middleware");
    app.use(localAuthBypassMiddleware);
  } else if (isLocalMode()) {
    logger.info("Local Auth Bypass Middleware disabled (LOCAL_AUTH_BYPASS=false)");
  }

  // 8. High-risk operation protection
  app.use("/api", requireMFAForHighRisk);

  // Authenticated AI health check returning cached circuit-breaker health (ARCH-03: no unauthenticated 3-LLM probe!)
  app.get("/api/ai/health", isAuthenticated, async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const health = await aiOrchestrator.healthCheck();
      res.json(health);
    } catch (error: unknown) {
      metricsCollector.trackAIOperation("analysis", false);
      logger.error("AI Health check failed", {
        error: error instanceof Error ? error.message : "Unknown error",
      });
      next(error);
    }
  });

  // Public non-secret runtime configuration endpoint (CFG-11, UX-H7, FE-H04)
  app.get("/api/config", (_req: Request, res: Response) => {
    const runtime = getRuntimeConfig();
    const localModeActive = isLocalMode();
    const airGapMode = localModeActive || process.env.AIR_GAP_MODE === "true";
    res.json({
      deploymentMode: runtime.mode,
      isProduction: process.env.NODE_ENV === "production",
      environment: process.env.NODE_ENV || "development",
      appVersion: process.env.APP_VERSION || process.env.npm_package_version || "2.4.0",
      sentryDsn: process.env.SENTRY_DSN_PUBLIC || process.env.VITE_SENTRY_DSN || null,
      databaseEngine: runtime.database.type,
      airGapMode,
      egressGated: localModeActive || process.env.STRICT_EGRESS_GATING === "true",
      features: runtime.features,
      auth: {
        enabled: runtime.auth.enabled,
        provider: runtime.auth.provider,
      },
    });
  });

  const isDevEnvironment = process.env.NODE_ENV === "development";
  const enableSwagger = process.env.ENABLE_SWAGGER === "true";
  if (isDevEnvironment || enableSwagger) {
    app.use("/api-docs", swaggerUi.serve);
    app.get(
      "/api-docs",
      swaggerUi.setup(swaggerSpec, {
        customCss: ".swagger-ui .topbar { display: none }",
        customSiteTitle: "CyberDocGen API Documentation",
        customfavIcon: "/favicon.ico",
      })
    );

    app.get("/api-docs.json", (_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.send(swaggerSpec);
    });

    logger.info("API documentation available at /api-docs");
  } else {
    logger.info("API documentation disabled in production (set ENABLE_SWAGGER=true to enable)");
  }

  // Multi-tenant context extraction - extracts organization context for authenticated users
  app.use("/api", extractOrganizationContext);

  // BE-M01: Mount maintenanceReadOnlyGuard AFTER /api/v1 rewrite and extractOrganizationContext
  // so /api/v1/logout is exempted and org-level feature flag overrides evaluate with req.organizationId.
  app.use(maintenanceReadOnlyGuard);

  const fallbackCsrfSecret =
    isLocalMode() || !isProduction ? crypto.randomBytes(32).toString("hex") : undefined;

  // CSRF token endpoint - session-bound and user-bound for enhanced security
  app.get("/api/csrf-token", (req: Request, res: Response) => {
    const session = req.session;
    if (!session) {
      res.status(500).json({ message: "Session not available" });
      return;
    }

    const userId = session.userId || req.user?.claims?.sub || req.user?.id || "anonymous";

    const shouldRegenerate =
      !session.csrfToken || !session.csrfUserId || session.csrfUserId !== userId;

    if (shouldRegenerate) {
      const sessionSecret = process.env.SESSION_SECRET || fallbackCsrfSecret;
      if (!sessionSecret) {
        logger.error("CSRF token generation failed: SESSION_SECRET is not configured");
        res.status(500).json({ message: "CSRF secret not configured" });
        return;
      }

      const tokenData = `${userId}:${Date.now()}:${crypto.randomBytes(16).toString("hex")}`;
      session.csrfToken = crypto
        .createHmac("sha256", sessionSecret)
        .update(tokenData)
        .digest("hex");
      session.csrfUserId = String(userId);
      session.csrfCreatedAt = Date.now();

      logger.info("CSRF token generated", { userId, sessionId: session.id?.slice(0, 8) });
    }

    res.cookie("csrf-token", session.csrfToken, {
      httpOnly: false,
      sameSite: "strict",
      secure: isProduction && !isLocalMode(),
      path: "/",
      maxAge: 24 * 60 * 60 * 1000,
    });

    res.json({ csrfToken: session.csrfToken });
  });

  if (enableTempAuth) {
    logger.warn("Temporary authentication endpoints are enabled for local/non-production use");

    const sanitizeSlugSegment = (value: string): string => {
      return value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 60);
    };

    const ensureOrganizationMembership = async (
      userId: string,
      displayName: string,
      email: string
    ): Promise<string> => {
      const memberships = await storage.getUserOrganizations(userId);
      if (memberships.length > 0) {
        return memberships[0].organizationId;
      }

      const orgNameBase = displayName.trim() || email.split("@")[0] || "User";
      const orgName = `${orgNameBase}'s Workspace`.slice(0, 120);
      const slugSeed = sanitizeSlugSegment(email.split("@")[0] || orgNameBase) || "workspace";
      let lastError: unknown;

      for (let attempt = 0; attempt < 3; attempt++) {
        const slugSuffix = crypto.randomBytes(3).toString("hex");
        const slug = `demo-${slugSeed}-${slugSuffix}`.slice(0, 100);

        try {
          const organization = await storage.createOrganization({
            name: orgName,
            slug,
          });

          await storage.addUserToOrganization({
            userId,
            organizationId: organization.id,
            role: "owner",
          });

          return organization.id;
        } catch (error: unknown) {
          lastError = error;

          const refreshedMemberships = await storage.getUserOrganizations(userId);
          if (refreshedMemberships.length > 0) {
            return refreshedMemberships[0].organizationId;
          }
        }
      }

      throw lastError ?? new Error("Failed to provision organization for temporary user");
    };

    /**
     * SEC-H01: Temporary login NEVER impersonates pre-existing non-temporary accounts
     * and NEVER auto-approves `req.session.mfaVerified = true`.
     */
    app.post("/api/auth/temp-login", authLimiter, async (req: Request, res: Response, next: NextFunction) => {
      try {
        const { name, email } = req.body;

        if (!name || !email) {
          res.status(400).json({ message: "Name and email are required" });
          return;
        }

        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(email)) {
          res.status(400).json({ message: "Invalid email format" });
          return;
        }

        const sanitizedName = String(name).trim().slice(0, 100);
        const sanitizedEmail = String(email).trim().toLowerCase().slice(0, 255);

        const existingUser = await storage.getUserByEmail(sanitizedEmail);
        let sessionUserId: string;

        if (existingUser) {
          // SEC-H01: NEVER allow passwordless impersonation of existing non-temporary users!
          if (!existingUser.id.startsWith("temp-")) {
            logger.warn("Blocked temp-login impersonation attempt against existing non-temporary account", {
              targetUserId: existingUser.id,
              ip: req.ip,
            });
            res.status(409).json({
              message: "An account with this email already exists. Please sign in with your credentials.",
            });
            return;
          }
          sessionUserId = existingUser.id;
          logger.info("Temp login reusing existing temporary user", { userId: sessionUserId });
        } else {
          const tempUserId = `temp-${crypto.createHash("sha256").update(sanitizedEmail).digest("hex").slice(0, 16)}`;
          try {
            const createdUser = await storage.upsertUser({
              id: tempUserId,
              email: sanitizedEmail,
              firstName: sanitizedName.split(" ")[0] || sanitizedName,
              lastName: sanitizedName.split(" ").slice(1).join(" ") || "",
              profileImageUrl: null,
              lastLoginAt: new Date(),
            });
            sessionUserId = createdUser.id;
            logger.info("Temp login created persisted temp user", { userId: sessionUserId });
          } catch (createError) {
            const racedUser = await storage.getUserByEmail(sanitizedEmail);
            if (racedUser && racedUser.id.startsWith("temp-")) {
              sessionUserId = racedUser.id;
            } else {
              throw createError;
            }
          }
        }

        const organizationId = await ensureOrganizationMembership(
          sessionUserId,
          sanitizedName,
          sanitizedEmail
        );

        await new Promise<void>((resolve, reject) => {
          req.session.regenerate((regenerateErr) => {
            if (regenerateErr) {
              reject(regenerateErr);
              return;
            }
            resolve();
          });
        });

        req.session.userId = sessionUserId;
        req.session.organizationId = organizationId;
        req.session.email = sanitizedEmail;
        req.session.isTemporary = true;
        req.session.tempUserName = sanitizedName;
        req.session.tempUserEmail = sanitizedEmail;
        req.session.loginTime = new Date().toISOString();
        // SEC-H01: Never elevate temporary sessions to mfaVerified = true
        req.session.mfaVerified = false;
        delete req.session.mfaVerifiedAt;

        await new Promise<void>((resolve, reject) => {
          req.session.save((saveErr) => {
            if (saveErr) {
              reject(saveErr);
              return;
            }
            resolve();
          });
        });

        logger.info("Temporary login successful with session regeneration", {
          userId: sessionUserId,
          organizationId,
        });

        res.json({
          success: true,
          user: {
            id: sessionUserId,
            email: sanitizedEmail,
            displayName: sanitizedName,
            firstName: sanitizedName.split(" ")[0] || sanitizedName,
            lastName: sanitizedName.split(" ").slice(1).join(" ") || "",
            isTemporary: true,
          },
        });
      } catch (error: unknown) {
        logger.error("Temporary login failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        next(error);
      }
    });

    app.post("/api/auth/temp-logout", (req: Request, res: Response) => {
      req.session.destroy((err) => {
        if (err) {
          logger.error("Failed to destroy temp session", { error: err });
          res.status(500).json({ message: "Logout failed" });
          return;
        }
        res.clearCookie("connect.sid", {
          path: "/",
          httpOnly: true,
          secure: isProduction && !isLocalMode(),
          sameSite: "lax",
        });
        res.json({ success: true });
      });
    });
  }

  /**
   * @openapi
   * /api/contact-messages:
   *   post:
   *     tags: [Public]
   *     summary: Submit a contact form message
   */
  app.post("/api/contact-messages", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const validated = insertContactMessageSchema.parse(req.body);
      const message = await storage.createContactMessage(validated);
      logger.info("Contact message received", { subject: validated.subject });
      res.status(201).json({ success: true, id: message.id });
    } catch (error: unknown) {
      if (error instanceof z.ZodError) {
        next(error);
        return;
      }
      logger.error("Contact form submission failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      next(error);
    }
  });

  /**
   * @openapi
   * /api/auth/user:
   *   get:
   *     tags: [Authentication]
   *     summary: Get current authenticated user (SEC-H04: strips passwordHash & lockout fields)
   *     security:
   *       - cookieAuth: []
   */
  app.get("/api/auth/user", isAuthenticated, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const userId = req.user?.claims?.sub || req.user?.id || req.session?.userId;

      if (!userId) {
        res.status(401).json({ message: "User ID not found in session" });
        return;
      }

      const isTemporary =
        req.session?.isTemporary === true || String(userId).startsWith("temp-");

      const user = await storage.getUser(String(userId));

      if (!user) {
        if (isTemporary) {
          const tempDisplayName = req.session?.tempUserName || "Temporary User";
          const [firstName, ...lastNameParts] = tempDisplayName.trim().split(/\s+/);
          const syntheticUser = {
            id: String(userId),
            email: req.session?.tempUserEmail || "",
            firstName: firstName || tempDisplayName,
            lastName: lastNameParts.join(" ") || "",
            profileImageUrl: null,
            role: "user",
            isActive: true,
            createdAt: req.session?.loginTime || new Date().toISOString(),
            updatedAt: req.session?.loginTime || new Date().toISOString(),
          };

          res.json({
            ...syntheticUser,
            isTemporary: true,
            displayName: tempDisplayName,
          });
          return;
        }

        res.status(404).json({ message: "User not found" });
        return;
      }

      await auditService.auditFromRequest(req, AuditAction.READ, "user", String(userId));

      const safeUser = sanitizeUser(user);
      res.json({
        ...safeUser,
        isTemporary,
        displayName: isTemporary
          ? req.session?.tempUserName || safeUser.firstName
          : safeUser.firstName
            ? `${safeUser.firstName} ${safeUser.lastName || ""}`.trim()
            : safeUser.email,
      });
    } catch (error: unknown) {
      logger.error(
        "Error fetching user",
        {
          error: error instanceof Error ? error.message : String(error),
          userId: req.user?.claims?.sub || req.user?.id || req.session?.userId,
        },
        req
      );
      next(error);
    }
  });

  // Mount modular routers
  const organizationsRouter = Router();
  registerOrganizationsRoutes(organizationsRouter);
  app.use("/api/organizations", organizationsRouter);

  const risksRouter = Router();
  registerRisksRoutes(risksRouter);
  app.use("/api/risks", risksRouter);

  const companyProfilesRouter = Router();
  await registerCompanyProfilesRoutes(companyProfilesRouter);
  app.use("/api/company-profiles", companyProfilesRouter);

  // API-02: Mount async generateDocumentsRouter BEFORE documentsRouter so POST /api/documents/generate is never shadowed,
  // and also expose it on /api/generation-jobs alongside GET generation jobs routes.
  const generateDocumentsRouter = Router();
  registerGenerateDocumentsRoutes(generateDocumentsRouter);
  app.use("/api/documents/generate", generateDocumentsRouter);

  const generationJobsRouter = Router();
  registerGenerationJobsRoutes(generationJobsRouter);
  app.use("/api/generation-jobs", generateDocumentsRouter);
  app.use("/api/generation-jobs", generationJobsRouter);

  const documentsRouter = Router();
  await registerDocumentsRoutes(documentsRouter);
  app.use("/api/documents", documentsRouter);

  const directorySyncRouter = Router();
  await registerDirectorySyncRoutes(directorySyncRouter);
  app.use("/api/admin/directory-sync", directorySyncRouter);

  const networkSettingsRouter = Router();
  registerNetworkSettingsRoutes(networkSettingsRouter);
  app.use("/api/admin/network-settings", networkSettingsRouter);

  const aiRouter = Router();
  await registerAIRoutes(aiRouter);
  app.use("/api/ai", aiLimiter, aiRouter);

  const storageRouter = Router();
  registerStorageRoutes(storageRouter);
  app.use("/api/storage", storageRouter);

  const gapAnalysisRouter = Router();
  await registerGapAnalysisRoutes(gapAnalysisRouter);
  app.use("/api/gap-analysis", gapAnalysisRouter);

  const templatesRouter = Router();
  registerTemplatesRoutes(templatesRouter);
  app.use("/api/document-templates", templatesRouter);

  const frameworksRouter = Router();
  await registerFrameworksRoutes(frameworksRouter);
  app.use("/api/frameworks", frameworksRouter);

  const exportRouter = Router();
  await registerExportRoutes(exportRouter);
  app.use("/api", exportRouter);

  const analyticsRouter = Router();
  await registerAnalyticsRoutes(analyticsRouter);
  app.use("/api", analyticsRouter);

  const auditTrailRouter = Router();
  registerAuditTrailRoutes(auditTrailRouter);
  app.use("/api/audit-trail", auditTrailRouter);
  // Legacy alias with RFC 8594 Deprecation headers (API-08)
  app.use(
    "/api/audit-logs",
    addLegacyAliasDeprecationHeaders("/api/v1/audit-trail"),
    auditTrailRouter
  );

  const approvalsRouter = Router();
  registerApprovalsRoutes(approvalsRouter);
  app.use("/api/approvals", approvalsRouter);

  const clientErrorsRouter = Router();
  registerClientErrorRoutes(clientErrorsRouter);
  app.use("/api/client-errors", clientErrorsRouter);

  // Privacy, GDPR DSAR & Data Residency Routes (CMP-C02, CMP-H01, CMP-M05)
  app.use("/api/privacy", privacyRouter);

  // Auditor Q&A Comments (UX-H6) — mounted BEFORE registerAuditorRoutes or under /api/auditor/comments
  app.use("/api/auditor/comments", auditorCommentsRouter);

  // Evidence routes
  registerEvidenceRoutes(app);

  // Controls routes
  registerControlsRoutes(app);

  // Auditor routes
  registerAuditorRoutes(app);

  // Phase 2 Implementation - MFA Routes Integration - with auth rate limiting
  const { default: mfaRoutes } = await import("./routes/mfa");
  app.use("/api/auth/mfa", authLimiter, mfaRoutes);

  // Enterprise Authentication Routes
  const { default: enterpriseAuthRoutes } = await import("./routes/enterpriseAuth");
  app.use("/api/auth/enterprise", enterpriseAuthRoutes);
  // Legacy alias with RFC 8594 Deprecation headers (API-08)
  app.use(
    "/api/enterprise-auth",
    addLegacyAliasDeprecationHeaders("/api/v1/auth/enterprise"),
    enterpriseAuthRoutes
  );

  // Microsoft Entra ID (OIDC/PKCE) Routes
  const { default: microsoftAuthRoutes } = await import("./routes/microsoftAuth");
  app.use("/api/auth/microsoft", microsoftAuthRoutes);

  // MCP (Model Context Protocol) Routes - secured with authentication and organization context
  const { default: mcpRoutes } = await import("./mcp/server");
  app.use("/api/mcp", isAuthenticated, extractOrganizationContext, mcpRoutes);

  // Cloud Integration Routes
  const { default: cloudIntegrationRoutes } = await import("./routes/cloudIntegration");
  app.use("/api/cloud", cloudIntegrationRoutes);

  // Connectors Hub Routes
  const { connectorRouter } = await import("./routes/connectors");
  app.use("/api/connectors", connectorRouter);

  // Web Import Routes
  const { webImportRouter } = await import("./routes/web-import");
  app.use("/api/web-import", webImportRouter);

  // Admin Routes
  const { default: adminRoutes } = await import("./routes/admin");
  app.use("/api/admin", adminRoutes);

  // User Profile Routes
  app.use("/api/profile", userProfileRoutes);

  // Roles and Permissions Routes
  app.use("/api/roles", rolesRoutes);

  // Projects Routes
  app.use("/api/projects", projectsRoutes);

  // AI Sessions Routes
  app.use("/api/ai-sessions", aiSessionsRoutes);

  // Notification Routes
  const notificationsRouter = Router();
  registerNotificationRoutes(notificationsRouter);
  app.use("/api/notifications", notificationsRouter);

  // Dashboard Routes
  registerDashboardRoutes(app);

  // Framework Control Statuses Routes
  registerFrameworkControlStatusesRoutes(app);

  // Repository Analysis Routes
  const { default: repositoryRoutes } = await import("./routes/repository");
  app.use("/api/repository", repositoryRoutes);

  // Database Health Routes - Diagnostics & Monitoring
  const { default: healthRoutes } = await import("./routes/health");
  app.use("/api/health", healthRoutes);

  // Local Mode Routes - Desktop Integration
  const { default: localModeRoutes } = await import("./routes/localMode");
  app.use("/api/local", localModeRoutes);

  // Phase 3: Vendor GRC Routes
  const { default: vendorRoutes } = await import("./routes/vendors");
  app.use("/api/vendors", vendorRoutes);

  // Phase 3: AI Questionnaire Solver Routes
  const { default: questionnaireRoutes } = await import("./routes/questionnaires");
  app.use("/api/questionnaire-solver", questionnaireRoutes);

  // Phase 3: LDAP / Active Directory Settings Routes
  const { default: ldapSettingsRoutes } = await import("./routes/ldapSettings");
  app.use("/api/admin/ldap", ldapSettingsRoutes);

  // Phase 3: Autonomous Git PR Creator
  const { default: gitPrRoutes } = await import("./routes/gitPr");
  app.use("/api/git-pr", gitPrRoutes);

  // Phase 4: Gated Customer Trust Center Portal
  const { registerTrustCenterRoutes } = await import("./routes/trustCenter");
  registerTrustCenterRoutes(app);

  // Phase 4: AI Auditor Digital Twin Mock Simulator
  const { registerDigitalTwinRoutes } = await import("./routes/digitalTwin");
  registerDigitalTwinRoutes(app);

  // Next-Gen Platform Features: OSCAL, Drift, Diagrams, Policy-as-Code, Auditor Vault
  const { registerOscalRoutes } = await import("./routes/oscal");
  registerOscalRoutes(app);

  const { registerDriftRoutes } = await import("./routes/drift");
  registerDriftRoutes(app);

  const { registerDiagramRoutes } = await import("./routes/diagrams");
  registerDiagramRoutes(app);

  const { registerPolicyAsCodeRoutes } = await import("./routes/policyAsCode");
  registerPolicyAsCodeRoutes(app);

  const { registerAuditorVaultRoutes } = await import("./routes/auditorVault");
  registerAuditorVaultRoutes(app);

  // Note (EHR-01, API-04, SEC-H07):
  // The canonical production-sanitizing `globalErrorHandler` is mounted LAST in `server/app.ts`
  // (after static/Vite middleware and Sentry/GCP error handlers). No raw inline error handler here!

  const httpServer = createServer(app);
  return httpServer;
}
