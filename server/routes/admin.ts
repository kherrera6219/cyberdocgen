import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { adminRepository } from '../repositories/adminRepository';
import { auditService, AuditAction, RiskLevel } from '../services/auditService';
import { systemConfigService } from '../services/systemConfigService';
import { featureFlags } from '../config/featureFlags';
import {
  isAuthenticated,
  getRequiredUserId,
  requireSystemAdmin,
  requireOrganizationRole,
} from '../replitAuth';
import { logger } from '../utils/logger';
import {
  secureHandler,
  ValidationError,
  NotFoundError,
  validateInput,
  getClientIp,
} from '../utils/errorHandling';
import { requireOrganization, type MultiTenantRequest } from '../middleware/multiTenant';

const router = Router();

// Validation schemas
const oauthSettingsSchema = z.object({
  googleClientId: z.string().optional(),
  googleClientSecret: z.string().optional(),
  microsoftClientId: z.string().optional(),
  microsoftClientSecret: z.string().optional(),
});

const pdfDefaultsSchema = z.object({
  defaultEncryptionLevel: z.enum(['RC4_40', 'RC4_128', 'AES128', 'AES256']).default('AES256'),
  defaultAllowPrinting: z.boolean().default(false),
  defaultAllowCopying: z.boolean().default(false),
  defaultAllowModifying: z.boolean().default(false),
  defaultAllowAnnotations: z.boolean().default(false),
  defaultWatermarkText: z.string().default('CONFIDENTIAL'),
  defaultWatermarkOpacity: z.number().min(0).max(1).default(0.3),
});

const featureFlagKeySchema = z
  .string()
  .trim()
  .min(1, 'Feature flag key is required')
  .max(128, 'Feature flag key too long')
  .regex(/^[a-zA-Z0-9._-]+$/, 'Invalid feature flag key format');

const updateFeatureFlagSchema = z
  .object({
    enabled: z.boolean().optional(),
    clear: z.boolean().optional().default(false),
    organizationId: z.string().trim().min(1).max(128).optional(),
  })
  .refine((data) => data.clear || typeof data.enabled === 'boolean', {
    message: 'Either enabled (boolean) or clear: true must be provided',
  });

async function isPlatformSuperadmin(userId: string): Promise<boolean> {
  const userRole = await adminRepository.getUserRoleById(userId);
  const role = (userRole || '').toLowerCase();
  return role === 'superadmin' || role === 'platform_admin' || role === 'platform_superadmin';
}

/**
 * Get OAuth settings (masked for security) — platform-level system admin only
 */
router.get(
  '/oauth-settings',
  isAuthenticated,
  requireSystemAdmin(),
  secureHandler(async (_req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const settings = await systemConfigService.getOAuthSettingsForUI();

    res.json({
      success: true,
      data: settings,
    });
  })
);

/**
 * Save OAuth settings — platform-level system admin only
 */
router.post(
  '/oauth-settings',
  isAuthenticated,
  requireSystemAdmin(),
  validateInput(oauthSettingsSchema),
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const settings = req.body as z.infer<typeof oauthSettingsSchema>;
    const userId = getRequiredUserId(req);
    const ipAddress = getClientIp(req);

    const configUpdates: string[] = [];
    let hasUpdates = false;

    if (settings.googleClientId && settings.googleClientSecret) {
      const success = await systemConfigService.setOAuthCredentials(
        'google',
        {
          clientId: settings.googleClientId,
          clientSecret: settings.googleClientSecret,
        },
        userId,
        ipAddress
      );

      if (success) {
        configUpdates.push('Google OAuth credentials updated');
        hasUpdates = true;
      }
    }

    if (settings.microsoftClientId && settings.microsoftClientSecret) {
      const success = await systemConfigService.setOAuthCredentials(
        'microsoft',
        {
          clientId: settings.microsoftClientId,
          clientSecret: settings.microsoftClientSecret,
        },
        userId,
        ipAddress
      );

      if (success) {
        configUpdates.push('Microsoft OAuth credentials updated');
        hasUpdates = true;
      }
    }

    if (!hasUpdates) {
      throw new ValidationError('No valid OAuth credentials provided for update');
    }

    logger.info('OAuth settings updated by system admin', {
      userId,
      configUpdates,
    });

    res.json({
      success: true,
      message: 'OAuth settings updated successfully',
      data: { configUpdates },
    });
  })
);

/**
 * Get PDF security defaults — platform-level system admin only
 */
router.get(
  '/pdf-defaults',
  isAuthenticated,
  requireSystemAdmin(),
  secureHandler(async (_req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const defaults = await systemConfigService.getPDFDefaults();

    res.json({
      success: true,
      data: defaults,
    });
  })
);

/**
 * Save PDF security defaults — platform-level system admin only
 */
router.post(
  '/pdf-defaults',
  isAuthenticated,
  requireSystemAdmin(),
  validateInput(pdfDefaultsSchema),
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const defaults = req.body as z.infer<typeof pdfDefaultsSchema>;
    const userId = getRequiredUserId(req);
    const ipAddress = getClientIp(req);

    const success = await systemConfigService.setPDFDefaults(defaults, userId, ipAddress);

    if (!success) {
      throw new ValidationError('Failed to save PDF defaults');
    }

    logger.info('PDF defaults updated by system admin', {
      userId,
      defaults,
    });

    res.json({
      success: true,
      message: 'PDF defaults updated successfully',
      data: { note: 'New defaults will apply to future PDF security operations' },
    });
  })
);

/**
 * Get cloud integrations scoped to the active organization (or all for platform superadmin with ?scope=all)
 */
router.get(
  '/cloud-integrations',
  isAuthenticated,
  requireOrganization,
  requireOrganizationRole('owner', 'admin'),
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const userId = getRequiredUserId(req);
    const organizationId = req.organizationId!;
    const includeAllTenants =
      req.query.scope === 'all' && (await isPlatformSuperadmin(userId));

    const data = await adminRepository.listCloudIntegrations(organizationId, includeAllTenants);

    res.json({
      success: true,
      data,
    });
  })
);

/**
 * Delete cloud integration (strictly scoped by req.organizationId unless platform superadmin)
 */
router.delete(
  '/cloud-integrations/:integrationId',
  isAuthenticated,
  requireOrganization,
  requireOrganizationRole('owner', 'admin'),
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const { integrationId } = req.params;
    const userId = getRequiredUserId(req);
    const organizationId = req.organizationId!;
    const superadmin = await isPlatformSuperadmin(userId);

    const integration = await adminRepository.findCloudIntegration(
      integrationId,
      organizationId,
      superadmin
    );

    if (!integration) {
      throw new NotFoundError('Integration not found');
    }

    await adminRepository.deleteCloudIntegration(integrationId, organizationId, superadmin);

    await auditService.logAuditEvent({
      userId,
      organizationId: integration.organizationId,
      action: AuditAction.DELETE,
      resourceType: 'cloud_integration',
      resourceId: integrationId,
      ipAddress: getClientIp(req),
      riskLevel: RiskLevel.HIGH,
      additionalContext: {
        provider: integration.provider,
        targetUser: integration.userId,
        adminAction: true,
      },
    });

    logger.info('Cloud integration deleted by admin', {
      integrationId,
      organizationId: integration.organizationId,
      provider: integration.provider,
      adminUserId: userId,
      targetUser: integration.userId,
    });

    res.json({
      success: true,
      message: 'Integration deleted successfully',
    });
  })
);

/**
 * Get comprehensive system monitoring dashboard — platform-level system admin only
 */
router.get(
  '/monitoring',
  isAuthenticated,
  requireSystemAdmin(),
  secureHandler(async (_req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const { performanceService } = await import('../services/performanceService');
    const { alertingService } = await import('../services/alertingService');
    const { threatDetectionService } = await import('../services/threatDetectionService');

    const [performance, alerts, security] = await Promise.all([
      performanceService.getMetrics(),
      alertingService.getAlertMetrics(),
      threatDetectionService.getSecurityMetrics(),
    ]);

    res.json({
      success: true,
      data: {
        performance,
        alerts,
        security,
        health: {
          status: 'healthy',
          uptime: process.uptime(),
          timestamp: new Date().toISOString(),
        },
      },
    });
  })
);

/**
 * Get organization statistics (strictly tenant-scoped by req.organizationId unless superadmin requests ?scope=all)
 */
router.get(
  '/stats',
  isAuthenticated,
  requireOrganization,
  requireOrganizationRole('owner', 'admin'),
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const userId = getRequiredUserId(req);
    const organizationId = req.organizationId!;
    const includeAllTenants =
      req.query.scope === 'all' && (await isPlatformSuperadmin(userId));

    const [orgUsers, activeIntegrations, orgCloudFiles, recentAudits] =
      await adminRepository.getStatsData(organizationId, includeAllTenants);

    const stats = {
      scope: includeAllTenants ? 'platform' : 'organization',
      organizationId: includeAllTenants ? undefined : organizationId,
      users: {
        total: orgUsers.length,
        admins: orgUsers.filter((u) => u.role === 'admin' || u.role === 'owner').length,
        active: orgUsers.filter((u) => u.isActive).length,
      },
      integrations: {
        total: activeIntegrations.length,
        google: activeIntegrations.filter((i) => i.provider === 'google_drive').length,
        microsoft: activeIntegrations.filter((i) => i.provider === 'onedrive').length,
      },
      files: {
        total: orgCloudFiles.length,
        secured: orgCloudFiles.filter((f) => f.isSecurityLocked).length,
        byType: {
          pdf: orgCloudFiles.filter((f) => f.fileType === 'pdf').length,
          docx: orgCloudFiles.filter((f) => f.fileType === 'docx').length,
          xlsx: orgCloudFiles.filter((f) => f.fileType === 'xlsx').length,
        },
      },
      security: {
        mfaEnabled: orgUsers.filter((u) => u.twoFactorEnabled).length,
        recentAudits: recentAudits.length,
      },
    };

    res.json({
      success: true,
      data: stats,
    });
  })
);

/**
 * GET /api/admin/feature-flags (BE-M01)
 * List evaluated feature flags (global or for an optional ?organizationId=...).
 */
router.get(
  '/feature-flags',
  isAuthenticated,
  requireSystemAdmin(),
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const rawOrgId =
      typeof req.query.organizationId === 'string' && req.query.organizationId.trim().length > 0
        ? req.query.organizationId.trim()
        : undefined;
    const flags = featureFlags.getAllFlags(rawOrgId);

    res.json({
      success: true,
      data: flags,
    });
  })
);

/**
 * PUT /api/admin/feature-flags/:key (BE-M01)
 * Update or clear a global or organization-scoped runtime feature flag override.
 */
router.put(
  '/feature-flags/:key',
  isAuthenticated,
  requireSystemAdmin(),
  validateInput(updateFeatureFlagSchema),
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const keyResult = featureFlagKeySchema.safeParse(req.params.key);
    if (!keyResult.success) {
      throw new ValidationError(
        keyResult.error.issues[0]?.message || 'Invalid feature flag key'
      );
    }

    const flagKey = keyResult.data;
    const { enabled, clear, organizationId } = req.body as z.infer<typeof updateFeatureFlagSchema>;
    const userId = getRequiredUserId(req);

    if (clear) {
      if (organizationId) {
        featureFlags.clearOrgOverride(organizationId, flagKey);
      } else {
        featureFlags.clearFlag(flagKey, userId);
      }
    } else if (organizationId) {
      featureFlags.setOrgOverride(organizationId, flagKey, Boolean(enabled), userId);
    } else {
      featureFlags.setFlag(flagKey, Boolean(enabled), userId);
    }

    const evaluated = featureFlags.evaluate(flagKey, organizationId);

    await auditService.logAuditEvent({
      userId,
      organizationId: organizationId || req.organizationId,
      action: AuditAction.UPDATE,
      resourceType: 'feature_flag',
      resourceId: flagKey,
      ipAddress: getClientIp(req),
      riskLevel: RiskLevel.HIGH,
      additionalContext: {
        flagKey,
        scope: organizationId ? 'organization' : 'global',
        organizationId,
        clear,
        enabled: evaluated.enabled,
        source: evaluated.source,
      },
    });

    res.json({
      success: true,
      data: evaluated,
    });
  })
);

export default router;
