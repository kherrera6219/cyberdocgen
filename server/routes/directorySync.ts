import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { isAuthenticated, requireOrganizationRole } from '../replitAuth';
import { MultiTenantRequest, requireOrganization } from '../middleware/multiTenant';
import { secureHandler, validateInput, ValidationError } from '../utils/errorHandling';
import { directorySyncService, type DirectoryProvider, type SyncConfig } from '../services/directorySyncService';
import { encryptionService, DataClassification } from '../services/encryption';
import { logger } from '../utils/logger';

const VALID_PROVIDERS = ['okta', 'entra-id', 'gusto', 'rippling'] as const;

const saveDirectorySyncConfigSchema = z.object({
  provider: z.enum(VALID_PROVIDERS),
  tenantUrl: z.string().trim().url('Valid Tenant URL is required').max(500),
  clientId: z.string().trim().max(255).optional(),
  clientSecret: z.string().max(1000).optional(),
  mfaEnforcementPolicy: z.boolean().optional().default(true),
  autoProvision: z.boolean().optional().default(false),
  enabled: z.boolean().optional().default(false),
});

function sanitizeDirectorySyncConfig(config: SyncConfig) {
  const { clientSecretEncrypted, ...safeFields } = config;
  return {
    ...safeFields,
    configured: Boolean(clientSecretEncrypted),
    clientSecretConfigured: Boolean(clientSecretEncrypted),
  };
}

export async function registerDirectorySyncRoutes(router: Router) {
  // Enforce authentication, tenant context, and org owner/admin role on ALL directory sync routes (SEC-C03)
  router.use(isAuthenticated, requireOrganization, requireOrganizationRole('owner', 'admin'));

  /**
   * @swagger
   * /api/admin/directory-sync/config/{provider}:
   *   get:
   *     summary: Get directory synchronization configuration (secrets masked)
   *     tags: [DirectorySync]
   *     security:
   *       - cookieAuth: []
   */
  router.get('/config/:provider', secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const organizationId = req.organizationId!;
    const provider = req.params.provider as DirectoryProvider;

    if (!VALID_PROVIDERS.includes(provider)) {
      throw new ValidationError('Invalid directory sync provider');
    }

    const config = await directorySyncService.getConfig(organizationId, provider);

    // Return a default config representation if none exists to simplify UI state
    if (!config) {
      res.json({
        success: true,
        data: {
          organizationId,
          provider,
          tenantUrl: '',
          mfaEnforcementPolicy: true,
          autoProvision: false,
          enabled: false,
          configured: false,
          clientSecretConfigured: false,
        },
      });
      return;
    }

    res.json({ success: true, data: sanitizeDirectorySyncConfig(config) });
  }));

  /**
   * @swagger
   * /api/admin/directory-sync/config:
   *   post:
   *     summary: Create or update directory sync configuration
   *     tags: [DirectorySync]
   *     security:
   *       - cookieAuth: []
   */
  router.post('/config', validateInput(saveDirectorySyncConfigSchema), secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const organizationId = req.organizationId!;
    const {
      provider,
      tenantUrl,
      clientId,
      clientSecret,
      mfaEnforcementPolicy,
      autoProvision,
      enabled,
    } = req.body as z.infer<typeof saveDirectorySyncConfigSchema>;

    // Encrypt clientSecret using AES-256-GCM before persisting (SEC-C12)
    let clientSecretEncrypted: string | undefined;
    if (clientSecret && clientSecret.trim().length > 0) {
      const encryptedEnvelope = await encryptionService.encryptSensitiveField(
        clientSecret.trim(),
        DataClassification.RESTRICTED
      );
      clientSecretEncrypted = JSON.stringify(encryptedEnvelope);
    } else {
      const existing = await directorySyncService.getConfig(organizationId, provider);
      clientSecretEncrypted = existing?.clientSecretEncrypted;
    }

    const config = await directorySyncService.saveConfig({
      id: `${organizationId}:${provider}`,
      organizationId,
      provider,
      tenantUrl,
      clientId,
      clientSecretEncrypted,
      mfaEnforcementPolicy: Boolean(mfaEnforcementPolicy),
      autoProvision: Boolean(autoProvision),
      enabled: Boolean(enabled),
    });

    // NEVER echo raw or encrypted clientSecret back to caller (SEC-C12)
    res.json({ success: true, data: sanitizeDirectorySyncConfig(config) });
  }, { audit: { action: 'update', entityType: 'directory_sync_config' } }));

  /**
   * @swagger
   * /api/admin/directory-sync/sync/{provider}:
   *   post:
   *     summary: Trigger manual audit sync reconciliation run
   *     tags: [DirectorySync]
   *     security:
   *       - cookieAuth: []
   */
  router.post('/sync/:provider', secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const organizationId = req.organizationId!;
    const provider = req.params.provider as DirectoryProvider;

    if (!VALID_PROVIDERS.includes(provider)) {
      throw new ValidationError('Invalid directory sync provider');
    }

    logger.info(`Manually triggering directory sync audit for provider: ${provider}`, {
      organizationId,
    });
    const results = await directorySyncService.runSync(organizationId, provider);

    res.json({ success: true, data: results });
  }, { audit: { action: 'update', entityType: 'directory_sync_run' } }));
}
