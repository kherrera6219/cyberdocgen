/**
 * LDAP / Active Directory Authentication Settings Routes (SEC-C03, SEC-C12, CFG-12)
 * Allows system administrators to configure LDAP server connection details
 * with AES-256-GCM encryption at rest and full audit trail logging.
 */
import { Router, Request, Response } from "express";
import { isAuthenticated, requireSystemAdmin, getRequiredUserId } from "../replitAuth";
import { systemConfigService } from "../services/systemConfigService";
import { ldapAuthService } from "../services/ldapAuthService";
import { auditService, AuditAction, RiskLevel } from "../services/auditService";
import { secureHandler, validateInput, getClientIp } from "../utils/errorHandling";
import { logger } from "../utils/logger";
import { z } from "zod";

const router = Router();

const REDACTED_PASSWORD_SENTINEL = "***REDACTED***";

const ldapConfigSchema = z.object({
  enabled: z.boolean(),
  url: z.string().trim().min(1).max(500),          // e.g. ldaps://corp.example.com:636
  baseDn: z.string().trim().min(1).max(500),       // e.g. DC=corp,DC=example,DC=com
  bindDn: z.string().trim().min(1).max(500),       // e.g. CN=svc-grc,OU=Services,DC=corp,DC=example,DC=com
  bindPassword: z.string().max(500),
  userSearchFilter: z.string().max(500).optional().default("(sAMAccountName={{username}})"),
  groupSearchBase: z.string().max(500).optional().nullable(),
  groupSearchFilter: z.string().max(500).optional().nullable(),
  tlsEnabled: z.boolean().optional().default(false),
  tlsCaCert: z.string().max(10000).optional().nullable(),
  syncInterval: z.number().int().min(60).max(86400).optional().default(3600),
});

// Enforce authentication + system administrator privileges on ALL LDAP admin routes (SEC-C03)
router.use(isAuthenticated, requireSystemAdmin());

// ─── GET /api/admin/ldap ──────────────────────────────────────────────────────
router.get("/", secureHandler(async (_req: Request, res: Response): Promise<void> => {
  const config = await systemConfigService.get("ldap");
  if (!config) {
    res.json({ configured: false });
    return;
  }

  // Always redact bindPassword in GET responses
  const hasBindPassword = Boolean(config.bindPassword);
  const { bindPassword: _omitted, ...safeFields } = config;
  res.json({
    configured: true,
    ...safeFields,
    bindPassword: hasBindPassword ? REDACTED_PASSWORD_SENTINEL : "",
    hasBindPassword,
  });
}));

// ─── POST /api/admin/ldap ─────────────────────────────────────────────────────
router.post("/", validateInput(ldapConfigSchema), secureHandler(async (req: Request, res: Response): Promise<void> => {
  const userId = getRequiredUserId(req);
  const ipAddress = getClientIp(req);
  const validated = req.body as z.infer<typeof ldapConfigSchema>;

  // Preserve existing bindPassword when client echoes back the redacted placeholder
  let bindPasswordToStore = validated.bindPassword;
  if (bindPasswordToStore === REDACTED_PASSWORD_SENTINEL) {
    const existing = await systemConfigService.get("ldap");
    bindPasswordToStore = typeof existing?.bindPassword === "string" ? existing.bindPassword : "";
  }

  await systemConfigService.set(
    "ldap",
    { ...validated, bindPassword: bindPasswordToStore },
    { userId, ipAddress }
  );

  logger.info("[LDAPRoutes] LDAP configuration saved by system admin", { userId });
  res.json({ success: true, message: "LDAP configuration saved" });
}));

// ─── POST /api/admin/ldap/test ────────────────────────────────────────────────
router.post("/test", secureHandler(async (req: Request, res: Response): Promise<void> => {
  const userId = getRequiredUserId(req);
  const ipAddress = getClientIp(req);

  const result = await ldapAuthService.testConnection();

  await auditService.logAuditEvent({
    userId,
    action: AuditAction.READ,
    resourceType: "ldap_connection_test",
    resourceId: "ldap",
    ipAddress,
    userAgent: req.get("User-Agent"),
    riskLevel: RiskLevel.MEDIUM,
    additionalContext: { success: result.success },
  });

  res.json(result);
}));

// ─── DELETE /api/admin/ldap ───────────────────────────────────────────────────
router.delete("/", secureHandler(async (req: Request, res: Response): Promise<void> => {
  const userId = getRequiredUserId(req);
  const ipAddress = getClientIp(req);

  await systemConfigService.delete("ldap", { userId, ipAddress });

  logger.info("[LDAPRoutes] LDAP configuration removed by system admin", { userId });
  res.json({ success: true, message: "LDAP configuration removed" });
}));

export default router;
