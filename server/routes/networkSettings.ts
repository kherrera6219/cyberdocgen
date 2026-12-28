import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import fs from 'fs';
import { networkSettingsManager } from '../config/networkSettings';
import { diagnosticsService } from '../services/diagnosticsService';
import { isAuthenticated, getRequiredUserId, requireSystemAdmin } from '../replitAuth';
import {
  secureHandler,
  validateInput,
  AppError,
  NotFoundError,
  ForbiddenError,
  ValidationError,
  getClientIp,
} from '../utils/errorHandling';
import { auditService, AuditAction, RiskLevel } from '../services/auditService';
import { requireOrganization, type MultiTenantRequest } from '../middleware/multiTenant';

const DIAGNOSTIC_FILENAME_REGEX = /^diagnostic-bundle-[a-zA-Z0-9._-]+\.zip$/;

const updateNetworkSettingsSchema = z.object({
  host: z.string().trim().min(1).max(255).optional(),
  port: z.coerce.number().int().min(1).max(65535).optional(),
  sslEnabled: z.boolean().optional(),
  certPem: z.string().max(65536).optional(),
  keyPem: z.string().max(65536).optional(),
});

function sanitizeOrgSegment(raw: string): string {
  return String(raw || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

export function registerNetworkSettingsRoutes(router: Router) {
  // Enforce authentication and system admin authorization on ALL network & diagnostics routes (SEC-C03)
  router.use(isAuthenticated, requireSystemAdmin());

  /**
   * Get current host network and SSL configurations
   */
  router.get("/", secureHandler(async (_req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const settings = networkSettingsManager.getSettings();

    res.json({
      success: true,
      data: {
        host: settings.host,
        port: settings.port,
        sslEnabled: settings.sslEnabled,
        hasCert: !!settings.sslCertPath && fs.existsSync(settings.sslCertPath),
        hasKey: !!settings.sslKeyPath && fs.existsSync(settings.sslKeyPath),
      },
    });
  }));

  /**
   * Update host network configurations or upload certificates
   */
  router.post(
    "/",
    validateInput(updateNetworkSettingsSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId;
      const ipAddress = getClientIp(req);
      const { host, port, sslEnabled, certPem, keyPem } = req.body as z.infer<
        typeof updateNetworkSettingsSchema
      >;

      let updated = networkSettingsManager.getSettings();

      // Handle SSL Certificate upload if provided
      if (certPem || keyPem) {
        if (!certPem || !keyPem) {
          throw new ValidationError("Both certPem and keyPem must be provided together");
        }
        const sslResult = networkSettingsManager.saveSSLCertificate(certPem, keyPem);
        if (!sslResult.success) {
          throw new AppError("Failed to save SSL credentials", 500, "SSL_SAVE_FAILED");
        }
      }

      // Save host bindings or ports
      updated = networkSettingsManager.saveSettings({
        host,
        port,
        sslEnabled,
      });

      // Log GRC operational audit event with actor & IP
      await auditService.logAuditEvent({
        action: AuditAction.UPDATE,
        resourceType: 'network_settings',
        resourceId: 'host_bindings',
        userId,
        organizationId,
        ipAddress,
        userAgent: req.get('User-Agent'),
        riskLevel: RiskLevel.HIGH,
        additionalContext: {
          action: 'network_settings_update',
          host: updated.host,
          port: updated.port,
          sslEnabled: updated.sslEnabled,
          updatedCertificates: Boolean(certPem && keyPem),
        },
      });

      res.json({
        success: true,
        message: "Network configurations saved successfully. A server reboot may be required to bind new ports.",
        data: {
          host: updated.host,
          port: updated.port,
          sslEnabled: updated.sslEnabled,
          hasCert: !!updated.sslCertPath && fs.existsSync(updated.sslCertPath),
        },
      });
    })
  );

  /**
   * 1-Click diagnostic bundler package generation (never exposes absolute server filePath - SEC-H18)
   */
  router.post(
    "/diagnostics/bundle",
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const ipAddress = getClientIp(req);

      const result = await diagnosticsService.generateDiagnosticBundle(organizationId);

      if (!result.success || !result.filename) {
        throw new AppError("Failed to generate diagnostic bundle", 500, "DIAGNOSTICS_BUNDLE_FAILED");
      }

      await auditService.logAuditEvent({
        action: AuditAction.READ,
        resourceType: 'diagnostics',
        resourceId: result.bundleId || result.filename,
        userId,
        organizationId,
        ipAddress,
        userAgent: req.get('User-Agent'),
        riskLevel: RiskLevel.MEDIUM,
        additionalContext: {
          action: 'diagnostics_bundle_generation',
          bundleId: result.bundleId,
          filename: result.filename,
        },
      });

      res.json({
        success: true,
        message: "Diagnostics compiled successfully.",
        bundleId: result.bundleId,
        filename: result.filename,
        data: {
          bundleId: result.bundleId,
          filename: result.filename,
        },
      });
    })
  );

  /**
   * Dynamic file download for generated diagnostic packages (strict allowlist + org ownership check)
   */
  router.get(
    "/diagnostics/download/:filename",
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const filename = req.params.filename;

      if (!filename || !DIAGNOSTIC_FILENAME_REGEX.test(filename)) {
        throw new ValidationError("Invalid diagnostic bundle filename");
      }

      const safeOrgSegment = sanitizeOrgSegment(organizationId);
      if (!filename.startsWith(`diagnostic-bundle-${safeOrgSegment}-`)) {
        throw new ForbiddenError("Unauthorized access to requested diagnostic bundle");
      }

      let resolvedPath: string;
      try {
        resolvedPath = diagnosticsService.resolveDiagnosticBundlePath(filename);
      } catch {
        throw new ValidationError("Invalid diagnostic bundle filename");
      }

      if (!fs.existsSync(resolvedPath)) {
        throw new NotFoundError("Diagnostic file not found");
      }

      await auditService.logAuditEvent({
        action: AuditAction.DATA_EXPORT,
        resourceType: 'diagnostics',
        resourceId: filename,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        riskLevel: RiskLevel.MEDIUM,
        additionalContext: { action: 'diagnostics_bundle_download', filename },
      });

      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.download(resolvedPath, filename);
    })
  );
}
