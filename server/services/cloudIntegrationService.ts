import { drive_v3, drive } from '@googleapis/drive';
import { OAuth2Client } from 'google-auth-library';
import { Client, AuthenticationProvider } from '@microsoft/microsoft-graph-client';
import axios from 'axios';

// Custom authentication provider for Microsoft Graph
class CustomAuthProvider implements AuthenticationProvider {
  constructor(private accessToken: string) {}

  async getAccessToken(): Promise<string> {
    return this.accessToken;
  }
}
import { eq, and } from 'drizzle-orm';

const CLOUD_HTTP_TIMEOUT_MS = 15_000;
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 502, 503, 504]);
const MAX_RETRY_ATTEMPTS = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableAxiosError(error: any): boolean {
  const status = error?.response?.status;
  if (typeof status === 'number') {
    return RETRYABLE_HTTP_STATUSES.has(status);
  }
  return true;
}

function getRetryDelayMs(attempt: number): number {
  const baseMs = process.env.NODE_ENV === 'test' ? 10 : 250;
  const exponential = Math.min(5_000, baseMs * Math.pow(2, attempt));
  const jitter = 0.5 + Math.random() * 0.5;
  return Math.round(exponential * jitter);
}

async function axiosWithRetry<T>(
  operationName: string,
  fn: () => Promise<T>,
  maxRetries: number = MAX_RETRY_ATTEMPTS
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error: any) {
      lastError = error;
      if (!isRetryableAxiosError(error) || attempt === maxRetries) {
        throw error;
      }

      const delayMs = getRetryDelayMs(attempt);
      logger.warn?.(`Cloud integration HTTP call (${operationName}) failed transiently; retrying`, {
        attempt: attempt + 1,
        delayMs,
        status: error?.response?.status,
        error: error?.message,
      });
      await sleep(delayMs);
    }
  }

  throw lastError;
}
import { db } from '../db';
import { cloudIntegrations, cloudFiles } from '@shared/schema';
import { encryptionService, DataClassification } from './encryption';
import { auditService, AuditAction, RiskLevel } from './auditService';
import { systemConfigService } from './systemConfigService';
import { logger } from '../utils/logger';
import { circuitBreakers } from '../utils/circuitBreaker';
import { 
  AppError, 
  NotFoundError, 
  ForbiddenError,
  BadGatewayError,
  ServiceUnavailableError 
} from '../utils/errorHandling';

export interface CloudIntegrationConfig {
  userId: string;
  organizationId: string;
  provider: 'google_drive' | 'onedrive';
  accessToken: string;
  refreshToken?: string;
  expiresAt?: Date;
  userProfile: {
    id: string;
    email: string;
    displayName: string;
  };
}

export interface FileMetadata {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  modifiedTime: Date;
  webViewLink?: string;
  downloadLink?: string;
  thumbnailLink?: string;
  parents?: string[];
}

export interface FileSecurityOptions {
  securityLevel: 'standard' | 'restricted' | 'confidential';
  permissions: {
    canView: boolean;
    canEdit: boolean;
    canDownload: boolean;
    canShare: boolean;
  };
  passwordProtected?: boolean;
  watermark?: {
    enabled: boolean;
    text: string;
    opacity: number;
  };
}


export class CloudIntegrationService {
  
  /**
   * Get Google Auth URL
   */
  async getGoogleAuthUrl(redirectUri: string, state?: string): Promise<string> {
    const credentials = await systemConfigService.getOAuthCredentials('google');
    if (!credentials) {
      throw new ServiceUnavailableError('Google OAuth credentials not configured');
    }

    const oauth2Client = new OAuth2Client(
      credentials.clientId,
      credentials.clientSecret,
      redirectUri
    );

    return oauth2Client.generateAuthUrl({
      access_type: 'offline',
      ...(state ? { state } : {}),
      scope: [
        'https://www.googleapis.com/auth/drive.readonly',
        'https://www.googleapis.com/auth/userinfo.profile',
        'https://www.googleapis.com/auth/userinfo.email',
      ],
      prompt: 'consent',
    });
  }

  /**
   * Handle Google OAuth Callback
   */
  async handleGoogleCallback(
    code: string,
    redirectUri: string,
    userId: string,
    organizationId: string
  ): Promise<string> {
    const credentials = await systemConfigService.getOAuthCredentials('google');
    if (!credentials) {
      throw new ServiceUnavailableError('Google OAuth credentials not configured');
    }

    const oauth2Client = new OAuth2Client(
      credentials.clientId,
      credentials.clientSecret,
      redirectUri
    );

    const { tokens } = await oauth2Client.getToken(code);
    if (!tokens.access_token || typeof tokens.access_token !== 'string') {
      throw new BadGatewayError('Google OAuth token response missing access_token');
    }
    oauth2Client.setCredentials(tokens);

    // Get user profile using the client directly
    const userInfoResponse = await oauth2Client.request({
      url: 'https://www.googleapis.com/oauth2/v2/userinfo',
      timeout: CLOUD_HTTP_TIMEOUT_MS,
    });
    const userInfo = (userInfoResponse.data ?? {}) as {
      id?: string;
      email?: string;
      name?: string;
    };

    if (!userInfo.id || !userInfo.email) {
      throw new BadGatewayError('Google OAuth profile response missing required id or email');
    }

    return this.createIntegration({
      userId,
      organizationId,
      provider: 'google_drive',
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || undefined,
      expiresAt: tokens.expiry_date ? new Date(tokens.expiry_date) : undefined,
      userProfile: {
        id: userInfo.id,
        email: userInfo.email,
        displayName: userInfo.name || userInfo.email,
      },
    });
  }

  /**
   * Get Microsoft Auth URL
   */
  async getMicrosoftAuthUrl(redirectUri: string, state?: string): Promise<string> {
    const credentials = await systemConfigService.getOAuthCredentials('microsoft');
    if (!credentials) {
      throw new ServiceUnavailableError('Microsoft OAuth credentials not configured');
    }

    const tenant = 'common'; // Use common for multi-tenant delegated access
    const scope = encodeURIComponent('offline_access Files.Read User.Read');
    const encodedState = encodeURIComponent(state || 'onedrive');
    
    return `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/authorize?client_id=${credentials.clientId}&response_type=code&redirect_uri=${encodeURIComponent(redirectUri)}&response_mode=query&scope=${scope}&state=${encodedState}`;
  }

  /**
   * Handle Microsoft OAuth Callback
   */
  async handleMicrosoftCallback(
    code: string,
    redirectUri: string,
    userId: string,
    organizationId: string
  ): Promise<string> {
    const credentials = await systemConfigService.getOAuthCredentials('microsoft');
    if (!credentials) {
      throw new ServiceUnavailableError('Microsoft OAuth credentials not configured');
    }

    // Exchange code for token with explicit timeout and jittered exponential backoff
    const tokenResponse = await axiosWithRetry('microsoft_oauth_token', () =>
      axios.post(
        `https://login.microsoftonline.com/common/oauth2/v2.0/token`,
        new URLSearchParams({
          client_id: credentials.clientId,
          client_secret: credentials.clientSecret,
          code,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
        }).toString(),
        {
          timeout: CLOUD_HTTP_TIMEOUT_MS,
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        }
      )
    );

    const tokens = tokenResponse.data;
    if (!tokens?.access_token || typeof tokens.access_token !== 'string') {
      throw new BadGatewayError('Microsoft OAuth token response missing access_token');
    }

    // Get user profile from Graph with explicit timeout and retry
    const graphResponse = await axiosWithRetry('microsoft_graph_me', () =>
      axios.get('https://graph.microsoft.com/v1.0/me', {
        timeout: CLOUD_HTTP_TIMEOUT_MS,
        headers: { Authorization: `Bearer ${tokens.access_token}` },
      })
    );

    const userInfo = graphResponse.data;
    const email = userInfo?.userPrincipalName || userInfo?.mail;
    if (!userInfo?.id || !email) {
      throw new BadGatewayError('Microsoft Graph profile response missing required id or email');
    }
    const expiresInSeconds =
      typeof tokens.expires_in === 'number' && Number.isFinite(tokens.expires_in)
        ? tokens.expires_in
        : 3600;

    return this.createIntegration({
      userId,
      organizationId,
      provider: 'onedrive',
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: new Date(Date.now() + expiresInSeconds * 1000),
      userProfile: {
        id: userInfo.id,
        email,
        displayName: userInfo.displayName || email,
      },
    });
  }
  
  /**
   * Create or update cloud integration
   */
  async createIntegration(config: CloudIntegrationConfig): Promise<string> {
    try {
      // Encrypt tokens
      const accessTokenEncrypted = JSON.stringify(await encryptionService.encryptSensitiveField(
        config.accessToken,
        DataClassification.RESTRICTED
      ));

      const refreshTokenEncrypted = config.refreshToken
        ? JSON.stringify(await encryptionService.encryptSensitiveField(config.refreshToken, DataClassification.RESTRICTED))
        : null;

      const [integration] = await db.insert(cloudIntegrations).values({
        userId: config.userId,
        organizationId: config.organizationId,
        provider: config.provider,
        providerUserId: config.userProfile.id,
        displayName: config.userProfile.displayName,
        email: config.userProfile.email,
        accessTokenEncrypted,
        refreshTokenEncrypted,
        tokenExpiresAt: config.expiresAt,
        scopes: this.getProviderScopes(config.provider),
        isActive: true,
        lastSyncAt: new Date(),
        syncStatus: 'pending',
      }).onConflictDoUpdate({
        target: [cloudIntegrations.userId, cloudIntegrations.provider],
        set: {
          displayName: config.userProfile.displayName,
          email: config.userProfile.email,
          accessTokenEncrypted,
          refreshTokenEncrypted,
          tokenExpiresAt: config.expiresAt,
          isActive: true,
          updatedAt: new Date(),
        },
      }).returning();

      // Audit log
      await auditService.logAuditEvent({
        userId: config.userId,
        action: AuditAction.CREATE,
        resourceType: 'cloud_integration',
        resourceId: integration.id,
        ipAddress: '127.0.0.1',
        riskLevel: RiskLevel.MEDIUM,
        additionalContext: {
          provider: config.provider,
          email: config.userProfile.email,
          scopes: this.getProviderScopes(config.provider),
        },
      });

      logger.info('Cloud integration created', {
        integrationId: integration.id,
        provider: config.provider,
        userId: config.userId,
      });

      return integration.id;
    } catch (error: unknown) {
      if (error instanceof AppError) throw error;
      const errMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Failed to create cloud integration', { 
        error: errMessage,
        provider: config.provider,
        userId: config.userId,
      });
      throw new AppError(`Failed to create ${config.provider} integration`, 500);
    }
  }

  /**
   * Sync files from cloud provider
   */
  async syncFiles(
    integrationId: string,
    expectedUserId?: string,
    expectedOrganizationId?: string
  ): Promise<{ synced: number; errors: number }> {
    try {
      const integration = await db.query.cloudIntegrations.findFirst({
        where: eq(cloudIntegrations.id, integrationId),
      });

      if (!integration || !integration.isActive) {
        throw new NotFoundError('Cloud integration not found or inactive');
      }

      if (expectedUserId && integration.userId !== expectedUserId) {
        throw new ForbiddenError('Cloud integration does not belong to the authenticated user');
      }
      if (expectedOrganizationId && integration.organizationId !== expectedOrganizationId) {
        throw new ForbiddenError('Cloud integration is outside the active organization scope');
      }

      // Decrypt access token
      const encryptedData = typeof integration.accessTokenEncrypted === 'string' 
        ? JSON.parse(integration.accessTokenEncrypted)
        : integration.accessTokenEncrypted;
      const accessToken = await encryptionService.decryptSensitiveField(encryptedData, DataClassification.RESTRICTED);

      let files: FileMetadata[] = [];

      if (integration.provider === 'google_drive') {
        files = await this.syncGoogleDriveFiles(accessToken);
      } else if (integration.provider === 'onedrive') {
        files = await this.syncOneDriveFiles(accessToken);
      }

      let synced = 0;
      let errors = 0;

      // Update sync status
      await db.update(cloudIntegrations)
        .set({ syncStatus: 'syncing', lastSyncAt: new Date() })
        .where(eq(cloudIntegrations.id, integrationId));

      for (const file of files) {
        try {
          await this.upsertCloudFile(integrationId, integration.organizationId, file);
          synced++;
        } catch (error) {
          logger.error('Failed to sync file', { 
            fileId: file.id, 
            fileName: file.name, 
            error 
          });
          errors++;
        }
      }

      // Update sync completion
      await db.update(cloudIntegrations)
        .set({ 
          syncStatus: errors > 0 ? 'error' : 'completed',
          lastSyncAt: new Date(),
        })
        .where(eq(cloudIntegrations.id, integrationId));

      // Audit log
      await auditService.logAuditEvent({
        userId: integration.userId,
        action: AuditAction.READ,
        resourceType: 'cloud_sync',
        resourceId: integrationId,
        ipAddress: '127.0.0.1',
        riskLevel: RiskLevel.LOW,
        additionalContext: {
          provider: integration.provider,
          filesSynced: synced,
          errors: errors,
        },
      });

      logger.info('Cloud sync completed', {
        integrationId,
        provider: integration.provider,
        synced,
        errors,
      });

      return { synced, errors };
    } catch (error: unknown) {
      const errMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Cloud sync failed', { integrationId, error: errMessage });
      
      // Update sync status to error
      await db.update(cloudIntegrations)
        .set({ syncStatus: 'error' })
        .where(eq(cloudIntegrations.id, integrationId));

      throw error;
    }
  }

  /**
   * Get files from Google Drive
   */
  private async syncGoogleDriveFiles(accessToken: string): Promise<FileMetadata[]> {
    try {
      // Get OAuth credentials from system configuration
      const credentials = await systemConfigService.getOAuthCredentials('google');
      if (!credentials) {
        throw new ServiceUnavailableError('Google OAuth credentials not configured');
      }

      const auth = new OAuth2Client(
        credentials.clientId,
        credentials.clientSecret
      );
      auth.setCredentials({ access_token: accessToken });

      const driveClient = drive({ version: 'v3', auth });

      const response = await circuitBreakers.cloudStorage.execute(() => 
        driveClient.files.list({
          pageSize: 100,
          fields: 'files(id,name,mimeType,size,modifiedTime,webViewLink,webContentLink,thumbnailLink,parents)',
          q: "trashed=false and (mimeType='application/pdf' or mimeType='application/vnd.openxmlformats-officedocument.wordprocessingml.document' or mimeType='application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')",
        })
      );

      return (response.data.files ?? [])
        .filter(
          (file: drive_v3.Schema$File): file is drive_v3.Schema$File & { id: string; name: string } =>
            typeof file.id === 'string' &&
            file.id.length > 0 &&
            typeof file.name === 'string' &&
            file.name.length > 0
        )
        .map((file) => {
          const parsedModifiedTime = file.modifiedTime ? new Date(file.modifiedTime) : new Date();
          const modifiedTime = Number.isNaN(parsedModifiedTime.getTime())
            ? new Date()
            : parsedModifiedTime;
          return {
            id: file.id,
            name: file.name,
            mimeType: file.mimeType || 'application/octet-stream',
            size: Number.parseInt(file.size || '0', 10) || 0,
            modifiedTime,
            webViewLink: file.webViewLink || undefined,
            downloadLink: file.webContentLink || undefined,
            thumbnailLink: file.thumbnailLink || undefined,
            parents: file.parents || undefined,
          };
        });
    } catch (error: unknown) {
      if (error instanceof AppError) throw error;
      const errMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Failed to sync Google Drive files', { error: errMessage });
      throw new BadGatewayError('Failed to sync Google Drive files', { originalError: errMessage });
    }
  }

  /**
   * Get files from OneDrive
   */
  private async syncOneDriveFiles(accessToken: string): Promise<FileMetadata[]> {
    try {
      // Check if Microsoft OAuth credentials are configured
      const credentials = await systemConfigService.getOAuthCredentials('microsoft');
      if (!credentials) {
        throw new ServiceUnavailableError('Microsoft OAuth credentials not configured');
      }

      const authProvider = new CustomAuthProvider(accessToken);
      const graphClient = Client.initWithMiddleware({ authProvider });

      const response = await circuitBreakers.cloudStorage.execute(() => 
        graphClient
          .api('/me/drive/root/children')
          .filter("(file/mimeType eq 'application/pdf') or (file/mimeType eq 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') or (file/mimeType eq 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')")
          .select('id,name,file,size,lastModifiedDateTime,webUrl,@microsoft.graph.downloadUrl')
          .top(100)
          .get()
      );

      return response.value?.map((file: any) => ({
        id: file.id,
        name: file.name,
        mimeType: file.file?.mimeType || 'application/octet-stream',
        size: file.size || 0,
        modifiedTime: new Date(file.lastModifiedDateTime),
        webViewLink: file.webUrl,
        downloadLink: file['@microsoft.graph.downloadUrl'],
        thumbnailLink: file.thumbnails?.[0]?.medium?.url,
      })) || [];
    } catch (error: unknown) {
      if (error instanceof AppError) throw error;
      const errMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Failed to sync OneDrive files', { error: errMessage });
      throw new BadGatewayError('Failed to sync OneDrive files', { originalError: errMessage });
    }
  }

  /**
   * Store/update cloud file metadata
   */
  private async upsertCloudFile(
    integrationId: string,
    organizationId: string,
    file: FileMetadata
  ): Promise<void> {
    const fileType = this.getFileTypeFromMime(file.mimeType);
    const securityLevel = fileType === 'pdf' ? 'restricted' : 'standard';

    await db.insert(cloudFiles).values({
      integrationId,
      organizationId,
      providerFileId: file.id,
      fileName: file.name,
      filePath: file.parents?.[0] || '/',
      fileType,
      fileSize: file.size,
      mimeType: file.mimeType,
      isSecurityLocked: fileType === 'pdf',
      securityLevel,
      permissions: {
        canView: true,
        canEdit: false,
        canDownload: fileType !== 'pdf',
        canShare: false,
      },
      thumbnailUrl: file.thumbnailLink,
      downloadUrl: file.downloadLink,
      webViewUrl: file.webViewLink,
      lastModified: file.modifiedTime,
      syncedAt: new Date(),
    }).onConflictDoUpdate({
      target: [cloudFiles.integrationId, cloudFiles.providerFileId],
      set: {
        fileName: file.name,
        fileSize: file.size,
        lastModified: file.modifiedTime,
        downloadUrl: file.downloadLink,
        webViewUrl: file.webViewLink,
        thumbnailUrl: file.thumbnailLink,
        syncedAt: new Date(),
        updatedAt: new Date(),
      },
    });
  }

  /**
   * Apply security settings to PDF
   */
  async applyPDFSecurity(
    fileId: string,
    securityOptions: FileSecurityOptions,
    userId: string,
    organizationId: string
  ): Promise<boolean> {
    try {
      const file = await db.query.cloudFiles.findFirst({
        where: eq(cloudFiles.id, fileId),
      });

      if (!file || file.fileType !== 'pdf') {
        throw new NotFoundError('File not found or not a PDF');
      }

      if (file.organizationId !== organizationId) {
        throw new ForbiddenError('File is outside the active organization scope');
      }

      // Update file security settings
      await db.update(cloudFiles)
        .set({
          securityLevel: securityOptions.securityLevel,
          permissions: securityOptions.permissions,
          isSecurityLocked: true,
          updatedAt: new Date(),
        })
        .where(eq(cloudFiles.id, fileId));

      // Audit log
      await auditService.logAuditEvent({
        userId,
        action: AuditAction.UPDATE,
        resourceType: 'pdf_security',
        resourceId: fileId,
        ipAddress: '127.0.0.1',
        riskLevel: RiskLevel.HIGH,
        additionalContext: {
          fileName: file.fileName,
          securityLevel: securityOptions.securityLevel,
          permissions: securityOptions.permissions,
          passwordProtected: securityOptions.passwordProtected,
          watermarkEnabled: securityOptions.watermark?.enabled,
        },
      });

      logger.info('PDF security applied', {
        fileId,
        fileName: file.fileName,
        securityLevel: securityOptions.securityLevel,
      });

      return true;
    } catch (error: unknown) {
      const errMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Failed to apply PDF security', { fileId, error: errMessage });
      throw error;
    }
  }

  /**
   * Get user's cloud integrations
   */
  async getUserIntegrations(userId: string) {
    return db.query.cloudIntegrations.findMany({
      where: eq(cloudIntegrations.userId, userId),
      orderBy: [cloudIntegrations.createdAt],
    });
  }

  /**
   * Get cloud files for organization
   */
  async getOrganizationFiles(organizationId: string, filters?: {
    provider?: string;
    fileType?: string;
    securityLevel?: string;
  }) {
    const conditions = [eq(cloudFiles.organizationId, organizationId)];

    if (filters?.fileType) {
      conditions.push(eq(cloudFiles.fileType, filters.fileType));
    }

    if (filters?.securityLevel) {
      conditions.push(eq(cloudFiles.securityLevel, filters.securityLevel));
    }

    const rows = await db.query.cloudFiles.findMany({
      where: and(...conditions),
      with: {
        integration: true,
      },
      orderBy: [cloudFiles.lastModified],
    });

    if (filters?.provider) {
      return rows.filter((row) => {
        const integration = (row as { integration?: { provider?: string } | null }).integration;
        return integration?.provider === filters.provider;
      });
    }

    return rows;
  }

  /**
   * Delete cloud integration
   */
  async deleteIntegration(integrationId: string, userId: string): Promise<boolean> {
    try {
      const query = db.delete(cloudIntegrations)
        .where(and(
          eq(cloudIntegrations.id, integrationId),
          eq(cloudIntegrations.userId, userId)
        ));

      const result = typeof (query as any).returning === 'function'
        ? await (query as any).returning()
        : await query;

      if (Array.isArray(result)) {
        if (result.length === 0) return false;
      } else {
        const count = (result as any)?.rowCount ?? (result as any)?.affectedRows ?? 0;
        if (count === 0) return false;
      }

      // Audit log
      await auditService.logAuditEvent({
        userId,
        action: AuditAction.DELETE,
        resourceType: 'cloud_integration',
        resourceId: integrationId,
        ipAddress: '127.0.0.1',
        riskLevel: RiskLevel.MEDIUM,
        additionalContext: {
          action: 'integration_deleted',
        },
      });

      logger.info('Cloud integration deleted', { integrationId, userId });
      return true;
    } catch (error: unknown) {
      const errMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Failed to delete cloud integration', { 
        integrationId, 
        userId, 
        error: errMessage 
      });
      throw error;
    }
  }

  private getProviderScopes(provider: string): string[] {
    switch (provider) {
      case 'google_drive':
        return ['https://www.googleapis.com/auth/drive.readonly', 'https://www.googleapis.com/auth/userinfo.profile'];
      case 'onedrive':
        return ['Files.Read', 'User.Read'];
      default:
        return [];
    }
  }

  private getFileTypeFromMime(mimeType: string): string {
    if (mimeType.includes('pdf')) return 'pdf';
    if (mimeType.includes('word') || mimeType.includes('document')) return 'docx';
    if (mimeType.includes('sheet') || mimeType.includes('excel')) return 'xlsx';
    if (mimeType.includes('presentation') || mimeType.includes('powerpoint')) return 'pptx';
    return 'other';
  }
}

export const cloudIntegrationService = new CloudIntegrationService();

