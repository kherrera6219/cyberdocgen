import { Router, Response } from 'express';
import { z } from 'zod';
import { isAuthenticated, getRequiredUserId } from '../replitAuth';
import {
  secureHandler,
  validateInput,
  validateQuery,
  AppError,
  NotFoundError,
} from '../utils/errorHandling';
import {
  requireOrganization,
  getDocumentWithOrgCheck,
  type MultiTenantRequest,
} from '../middleware/multiTenant';
import { cloudIntegrationService } from '../services/cloudIntegrationService';
import { microsoftGraphService } from '../services/microsoftGraphService';
import { adobeIntegrationService } from '../services/adobeIntegrationService';
import { encryptionService, DataClassification } from '../services/encryption';
import { getRuntimeConfig, isLocalMode } from '../config/runtime';
import crypto from 'crypto';

const router = Router();

const listCloudFilesQuerySchema = z.object({
  provider: z.string().trim().min(1).max(64).optional(),
  fileType: z.string().trim().min(1).max(64).optional(),
  category: z.string().trim().min(1).max(64).optional(),
  search: z.string().trim().max(255).optional(),
});

const adobeSignRequestSchema = z.object({
  documentId: z.string().trim().min(1, 'documentId is required'),
  recipientEmail: z.string().trim().email('Valid recipientEmail is required'),
  recipientName: z.string().trim().max(200).optional(),
  message: z.string().trim().max(2000).optional(),
});

async function saveSessionBeforeRedirect(req: MultiTenantRequest): Promise<void> {
  if (!req.session || typeof req.session.save !== 'function') {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    req.session.save((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function sanitizeCloudIntegration<T extends Record<string, unknown>>(integration: T): Omit<
  T,
  'accessTokenEncrypted' | 'refreshTokenEncrypted' | 'accessToken' | 'refreshToken'
> {
  const {
    accessTokenEncrypted: _accessTokenEncrypted,
    refreshTokenEncrypted: _refreshTokenEncrypted,
    accessToken: _accessToken,
    refreshToken: _refreshToken,
    ...safe
  } = integration;
  return safe;
}

function sanitizeCloudFile<T extends Record<string, unknown>>(file: T): T {
  const integration = file.integration;
  if (integration && typeof integration === 'object' && !Array.isArray(integration)) {
    return {
      ...file,
      integration: sanitizeCloudIntegration(integration as Record<string, unknown>),
    };
  }
  return file;
}

interface OAuthStateRecord {
  state: string;
  createdAt: number;
}

interface CloudOAuthSessionState {
  google?: OAuthStateRecord;
  microsoft?: OAuthStateRecord;
}

interface CloudOAuthSession {
  cloudOAuthState?: CloudOAuthSessionState;
}

/**
 * Get trusted redirect URI for a provider (SEC-H13: forbid Host header fallback in prod cloud mode)
 */
function getRedirectUri(req: MultiTenantRequest, provider: 'google' | 'microsoft'): string {
  const configuredBaseUrl = getRuntimeConfig().server.baseUrl?.trim();
  if (configuredBaseUrl) {
    const normalized = configuredBaseUrl.replace(/\/+$/, '');
    return `${normalized}/api/cloud/auth/${provider}/callback`;
  }

  if (process.env.NODE_ENV === 'production' && !isLocalMode()) {
    throw new AppError('Server BASE_URL is not configured for OAuth callbacks', 500, 'CONFIG_ERROR');
  }

  const baseUrl = `${req.protocol}://${req.get('host')}`;
  const normalized = baseUrl.replace(/\/+$/, '');
  return `${normalized}/api/cloud/auth/${provider}/callback`;
}

function getCloudOAuthState(req: MultiTenantRequest): CloudOAuthSessionState {
  if (!req.session) {
    throw new Error('Session unavailable for OAuth state management');
  }
  const session = req.session as unknown as CloudOAuthSession;
  if (!session.cloudOAuthState) {
    session.cloudOAuthState = {};
  }
  return session.cloudOAuthState;
}

function setOAuthState(
  req: MultiTenantRequest,
  provider: 'google' | 'microsoft',
  state: OAuthStateRecord
): void {
  const cloudOAuthState = getCloudOAuthState(req);
  if (provider === 'google') {
    cloudOAuthState.google = state;
    return;
  }
  cloudOAuthState.microsoft = state;
}

function getOAuthState(
  req: MultiTenantRequest,
  provider: 'google' | 'microsoft'
): OAuthStateRecord | undefined {
  const session = req.session as unknown as CloudOAuthSession | undefined;
  if (!session?.cloudOAuthState) {
    return undefined;
  }
  if (provider === 'google') {
    return session.cloudOAuthState.google;
  }
  return session.cloudOAuthState.microsoft;
}

function clearOAuthState(req: MultiTenantRequest, provider: 'google' | 'microsoft'): void {
  const session = req.session as unknown as CloudOAuthSession | undefined;
  if (!session?.cloudOAuthState) {
    return;
  }
  if (provider === 'google') {
    delete session.cloudOAuthState.google;
    return;
  }
  delete session.cloudOAuthState.microsoft;
}

function validateOAuthState(
  req: MultiTenantRequest,
  provider: 'google' | 'microsoft',
  stateFromQuery: unknown
): boolean {
  const state = typeof stateFromQuery === 'string' ? stateFromQuery.trim() : '';
  const sessionState = getOAuthState(req, provider);
  if (!state || !sessionState?.state || typeof sessionState.createdAt !== 'number') {
    return false;
  }

  const ageMs = Date.now() - sessionState.createdAt;
  if (ageMs > 10 * 60 * 1000) {
    return false;
  }

  const expected = String(sessionState.state);
  if (expected.length !== state.length) {
    return false;
  }

  return crypto.timingSafeEqual(Buffer.from(state), Buffer.from(expected));
}

/**
 * Initiate Google Drive OAuth
 */
router.get('/auth/google', isAuthenticated, requireOrganization, secureHandler(async (req: MultiTenantRequest, res: Response) => {
  const redirectUri = getRedirectUri(req, 'google');
  const state = crypto.randomBytes(24).toString('hex');
  setOAuthState(req, 'google', { state, createdAt: Date.now() });
  await saveSessionBeforeRedirect(req);
  const authUrl = await cloudIntegrationService.getGoogleAuthUrl(redirectUri, state);
  res.redirect(authUrl);
}));

/**
 * Google Drive OAuth callback
 */
router.get('/auth/google/callback', isAuthenticated, requireOrganization, secureHandler(async (req: MultiTenantRequest, res: Response) => {
  const { code, state } = req.query;
  if (!code || !state || !validateOAuthState(req, 'google', state)) {
    return res.redirect('/cloud-integrations?error=invalid_oauth_state');
  }
  clearOAuthState(req, 'google');
  await saveSessionBeforeRedirect(req);

  const redirectUri = getRedirectUri(req, 'google');
  const userId = getRequiredUserId(req);
  await cloudIntegrationService.handleGoogleCallback(
    code as string,
    redirectUri,
    userId,
    req.organizationId!
  );

  res.redirect('/cloud-integrations?success=google_connected');
}));

/**
 * Initiate Microsoft OneDrive OAuth
 */
router.get('/auth/microsoft', isAuthenticated, requireOrganization, secureHandler(async (req: MultiTenantRequest, res: Response) => {
  const redirectUri = getRedirectUri(req, 'microsoft');
  const state = crypto.randomBytes(24).toString('hex');
  setOAuthState(req, 'microsoft', { state, createdAt: Date.now() });
  await saveSessionBeforeRedirect(req);
  const authUrl = await cloudIntegrationService.getMicrosoftAuthUrl(redirectUri, state);
  res.redirect(authUrl);
}));

/**
 * Microsoft OneDrive OAuth callback
 */
router.get('/auth/microsoft/callback', isAuthenticated, requireOrganization, secureHandler(async (req: MultiTenantRequest, res: Response) => {
  const { code, state } = req.query;
  if (!code || !state || !validateOAuthState(req, 'microsoft', state)) {
    return res.redirect('/cloud-integrations?error=invalid_oauth_state');
  }
  clearOAuthState(req, 'microsoft');
  await saveSessionBeforeRedirect(req);

  const redirectUri = getRedirectUri(req, 'microsoft');
  const userId = getRequiredUserId(req);
  await cloudIntegrationService.handleMicrosoftCallback(
    code as string,
    redirectUri,
    userId,
    req.organizationId!
  );

  res.redirect('/cloud-integrations?success=microsoft_connected');
}));

/**
 * Get user's cloud integrations (BE-H07: strictly org-scoped, strips encrypted OAuth tokens)
 */
router.get('/integrations', isAuthenticated, requireOrganization, secureHandler(async (req: MultiTenantRequest, res: Response) => {
  const userId = getRequiredUserId(req);
  const organizationId = req.organizationId!;
  const allIntegrations = await cloudIntegrationService.getUserIntegrations(userId);
  const integrations = allIntegrations
    .filter((item) => item.organizationId === organizationId)
    .map((item) => sanitizeCloudIntegration(item as unknown as Record<string, unknown>));
  res.json({
    success: true,
    data: {
      integrations,
    },
  });
}));

/**
 * Sync files from cloud provider
 */
router.post('/sync/:integrationId', isAuthenticated, requireOrganization, secureHandler(async (req: MultiTenantRequest, res: Response) => {
  const { integrationId } = req.params;
  const userId = getRequiredUserId(req);
  const integrations = await cloudIntegrationService.getUserIntegrations(userId);
  const integration = integrations.find(
    (item) => item.id === integrationId && item.organizationId === req.organizationId
  );
  if (!integration) {
    res.status(404).json({ success: false, message: 'Integration not found' });
    return;
  }
  const result = await cloudIntegrationService.syncFiles(integrationId, userId, req.organizationId);
  res.json({
    success: true,
    data: result,
  });
}));

/**
 * Get organization files (BE-H07, HIGH-06: Zod-validated query, provider filtering, strips OAuth tokens)
 */
router.get(
  '/files',
  isAuthenticated,
  requireOrganization,
  validateQuery(listCloudFilesQuerySchema),
  secureHandler(async (req: MultiTenantRequest, res: Response) => {
    const query = (req.validatedQuery ?? listCloudFilesQuerySchema.parse(req.query)) as z.infer<
      typeof listCloudFilesQuerySchema
    >;

    const rawFiles = await cloudIntegrationService.getOrganizationFiles(req.organizationId!, {
      provider: query.provider,
      fileType: query.fileType,
    });

    const normalizedProvider = query.provider?.toLowerCase();
    const filteredFiles = normalizedProvider
      ? rawFiles.filter((file) => {
          const integrationProvider = (
            file as unknown as { integration?: { provider?: string } }
          ).integration?.provider?.toLowerCase();
          return integrationProvider === normalizedProvider;
        })
      : rawFiles;

    const files = filteredFiles.map((file) =>
      sanitizeCloudFile(file as unknown as Record<string, unknown>)
    );

    res.json({
      success: true,
      data: {
        files,
      },
    });
  })
);

/**
 * Apply PDF security settings
 */
router.post('/pdf/secure/:fileId', isAuthenticated, requireOrganization, secureHandler(async (req: MultiTenantRequest, res: Response) => {
  const { fileId } = req.params;
  const userId = getRequiredUserId(req);
  const result = await cloudIntegrationService.applyPDFSecurity(fileId, req.body, userId, req.organizationId!);
  res.json({
    success: true,
    data: { result },
  });
}));

/**
 * Delete cloud integration (org-scoped)
 */
router.delete('/integrations/:integrationId', isAuthenticated, requireOrganization, secureHandler(async (req: MultiTenantRequest, res: Response) => {
  const { integrationId } = req.params;
  const userId = getRequiredUserId(req);
  const integrations = await cloudIntegrationService.getUserIntegrations(userId);
  const owned = integrations.find(
    (item) => item.id === integrationId && item.organizationId === req.organizationId
  );
  if (!owned) {
    throw new NotFoundError('Integration not found');
  }
  const success = await cloudIntegrationService.deleteIntegration(integrationId, userId);
  res.json({
    success,
    message: success ? 'Integration deleted' : 'Integration not found',
  });
}));

/**
 * SharePoint Site Discovery
 */
router.get('/microsoft/sharepoint/sites', isAuthenticated, requireOrganization, secureHandler(async (req: MultiTenantRequest, res: Response) => {
  const { q = 'compliance' } = req.query;
  const userId = getRequiredUserId(req);

  const integrations = await cloudIntegrationService.getUserIntegrations(userId);
  const microsoftIntegration = integrations.find(
    (i) => i.provider === 'onedrive' && i.organizationId === req.organizationId
  );

  if (!microsoftIntegration) {
    res.status(400).json({ success: false, message: 'Microsoft integration not found' });
    return;
  }

  const encryptedData = typeof microsoftIntegration.accessTokenEncrypted === 'string'
    ? JSON.parse(microsoftIntegration.accessTokenEncrypted)
    : microsoftIntegration.accessTokenEncrypted;
  const accessToken = await encryptionService.decryptSensitiveField(encryptedData, DataClassification.RESTRICTED);

  const sites = await microsoftGraphService.searchSites(accessToken, q as string);
  res.json({ success: true, data: { sites } });
}));

/**
 * Teams Channel Discovery
 */
router.get('/microsoft/teams/channels', isAuthenticated, requireOrganization, secureHandler(async (req: MultiTenantRequest, res: Response) => {
  const userId = getRequiredUserId(req);

  const integrations = await cloudIntegrationService.getUserIntegrations(userId);
  const microsoftIntegration = integrations.find(
    (i) => i.provider === 'onedrive' && i.organizationId === req.organizationId
  );

  if (!microsoftIntegration) {
    res.status(400).json({ success: false, message: 'Microsoft integration not found' });
    return;
  }

  const encryptedData = typeof microsoftIntegration.accessTokenEncrypted === 'string'
    ? JSON.parse(microsoftIntegration.accessTokenEncrypted)
    : microsoftIntegration.accessTokenEncrypted;
  const accessToken = await encryptionService.decryptSensitiveField(encryptedData, DataClassification.RESTRICTED);

  const teams = await microsoftGraphService.getJoinedTeams(accessToken);
  res.json({ success: true, data: { teams } });
}));

/**
 * Adobe Sign Request (BE-H07: enforces tenant document ownership via getDocumentWithOrgCheck)
 */
router.post(
  '/adobe/sign',
  isAuthenticated,
  requireOrganization,
  validateInput(adobeSignRequestSchema),
  secureHandler(async (req: MultiTenantRequest, res: Response) => {
    const { documentId, recipientEmail, recipientName, message } = req.body as z.infer<
      typeof adobeSignRequestSchema
    >;

    const { document, authorized } = await getDocumentWithOrgCheck(
      documentId,
      req.organizationId!
    );
    if (!authorized || !document) {
      throw new NotFoundError('Document not found');
    }

    const agreementId = await adobeIntegrationService.requestSignature({
      documentId,
      recipientEmail,
      recipientName: recipientName || recipientEmail,
      message,
    });

    res.json({
      success: true,
      data: {
        agreementId,
        message: 'Signature request sent via Adobe Sign',
      },
    });
  })
);

export default router;
