import axios from 'axios';
import { logger } from '../utils/logger';
import { AppError } from '../utils/errorHandling';

export interface AdobeSignRequest {
  documentId: string;
  recipientEmail: string;
  recipientName: string;
  message?: string;
}

const ADOBE_HTTP_TIMEOUT_MS = 15_000;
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
  // Network/timeout errors have no HTTP response
  return true;
}

function getRetryDelayMs(attempt: number): number {
  const baseMs = process.env.NODE_ENV === 'test' ? 10 : 250;
  const exponential = Math.min(5_000, baseMs * Math.pow(2, attempt));
  const jitter = 0.5 + Math.random() * 0.5;
  return Math.round(exponential * jitter);
}

async function executeWithRetry<T>(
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
      logger.warn?.(`Adobe API ${operationName} failed transiently; retrying`, {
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

export class AdobeIntegrationService {
  private readonly baseUrl = 'https://api.adobe.io';
  private accessToken?: string;
  private tokenExpiresAt?: Date;
  private tokenRefreshPromise: Promise<string> | null = null;

  private ensureEnabled(): void {
    if (process.env.ADOBE_INTEGRATION_ENABLED !== 'true') {
      throw new AppError('Adobe integration is not enabled', 503);
    }
  }

  /**
   * Get technical account token (Server-to-Server OAuth v3)
   * Coalesces concurrent refresh calls onto a single in-flight promise.
   */
  private async getAccessToken(): Promise<string> {
    this.ensureEnabled();

    if (this.accessToken && this.tokenExpiresAt && this.tokenExpiresAt > new Date()) {
      return this.accessToken;
    }

    if (this.tokenRefreshPromise) {
      return this.tokenRefreshPromise;
    }

    this.tokenRefreshPromise = this.fetchAccessToken().finally(() => {
      this.tokenRefreshPromise = null;
    });

    return this.tokenRefreshPromise;
  }

  private async fetchAccessToken(): Promise<string> {
    try {
      const clientId = process.env.ADOBE_CLIENT_ID;
      const clientSecret = process.env.ADOBE_CLIENT_SECRET;

      if (!clientId || !clientSecret) {
        throw new AppError('Adobe client ID and secret must be configured in environment', 503);
      }

      logger.info('Exchanging Adobe Server-to-Server OAuth credentials for token...');
      const response = await executeWithRetry('token_exchange', () =>
        axios.post(
          'https://ims-na1.adobelogin.com/ims/token/v3',
          new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: clientId,
            client_secret: clientSecret,
            scope: 'openid,AdobeID,documentcloud_read,documentcloud_write'
          }).toString(),
          {
            timeout: ADOBE_HTTP_TIMEOUT_MS,
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded'
            }
          }
        )
      );

      const accessToken = response.data?.access_token;
      if (typeof accessToken !== 'string' || accessToken.trim().length === 0) {
        throw new AppError('Adobe OAuth response missing access_token', 503);
      }

      const expiresInSeconds =
        typeof response.data?.expires_in === 'number' && Number.isFinite(response.data.expires_in)
          ? response.data.expires_in
          : 3600;

      this.accessToken = accessToken;
      // Subtract 60 seconds from expiry for buffer
      this.tokenExpiresAt = new Date(Date.now() + Math.max(60, expiresInSeconds - 60) * 1000);

      logger.info('Adobe IO token exchange successful');
      return accessToken;
    } catch (error: any) {
      if (error instanceof AppError) throw error;
      logger.error('Failed to exchange Adobe token', { error: error.message, data: error.response?.data });
      throw new AppError('Adobe access token exchange failed', 503);
    }
  }

  /**
   * Request an electronic signature via Adobe Sign
   */
  async requestSignature(request: AdobeSignRequest): Promise<string> {
    try {
      const token = await this.getAccessToken();

      logger.info('Adobe Sign request initiated', {
        documentId: request.documentId,
        recipient: request.recipientEmail
      });

      const response = await executeWithRetry('request_signature', () =>
        axios.post(
          `${this.baseUrl}/api/rest/v6/agreements`,
          {
            fileInfos: [{ documentId: request.documentId }],
            name: `Signature Request: ${request.documentId}`,
            participantSetsInfo: [{
              memberInfos: [{ email: request.recipientEmail }],
              order: 1,
              role: 'SIGNER'
            }],
            signatureType: 'ESIGN',
            state: 'IN_PROCESS'
          },
          {
            timeout: ADOBE_HTTP_TIMEOUT_MS,
            headers: {
              'Authorization': `Bearer ${token}`,
              'Content-Type': 'application/json'
            }
          }
        )
      );

      const agreementId = response.data?.id;
      if (typeof agreementId !== 'string' || agreementId.trim().length === 0) {
        throw new AppError('Adobe Sign response missing agreement id', 502);
      }
      return agreementId;
    } catch (error: any) {
      if (error instanceof AppError) {
        throw error;
      }
      logger.error('Adobe Sign request failed', { error: error.message });
      throw new AppError('Adobe Sign request failed', 500);
    }
  }

  /**
   * Export document to PDF using Adobe PDF Services
   */
  async exportToHighFidelityPDF(documentContent: string, title: string): Promise<Buffer> {
    try {
      logger.info('Adobe PDF Export initiated', { title });

      await this.getAccessToken();
      // Placeholder for generating a real PDF via Adobe Document Services
      // For now, return a mock PDF buffer that proves authentication succeeded
      return Buffer.from(`%PDF-1.4\n%Adobe Generated PDF Mock for ${title}\n`);
    } catch (error: any) {
      if (error instanceof AppError) {
        throw error;
      }
      logger.error('Adobe PDF export failed', { error: error.message });
      throw new AppError('Adobe PDF export failed', 500);
    }
  }
}

export const adobeIntegrationService = new AdobeIntegrationService();
