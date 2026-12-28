import crypto from 'crypto';
import { logger } from './logger';
import { isLocalMode } from '../config/runtime';
import { safeCompareHex } from './cryptoCompare';

let generatedAuditSecret: string | null = null;

/**
 * Resolve the HMAC secret used to sign tamper-evident audit logs and agent ledgers.
 * - Cloud production: strictly fails closed if AUDIT_LOG_SECRET is missing or < 32 chars.
 * - Local desktop mode: reads the durable secret injected by Electron (with ephemeral fallback only if unset).
 * - Development / test: allows ephemeral per-process fallback with warning.
 */
export function resolveAuditLogSecret(): string {
  const configuredSecret = process.env.AUDIT_LOG_SECRET?.trim();
  if (configuredSecret && configuredSecret.length >= 32) {
    return configuredSecret;
  }

  const isProduction = process.env.NODE_ENV === 'production';
  const isLocal = isLocalMode();

  if (isProduction && !isLocal) {
    throw new Error('AUDIT_LOG_SECRET must be configured with at least 32 characters in production');
  }

  if (!generatedAuditSecret) {
    generatedAuditSecret = crypto.randomBytes(48).toString('hex');
    logger.warn(
      'AUDIT_LOG_SECRET is not configured; using ephemeral per-process secret for audit signatures (configure a durable secret for cross-restart verification)'
    );
  }

  return generatedAuditSecret;
}

export function computeAuditSignature(signableData: string, previousSignature: string | null): string {
  const secret = resolveAuditLogSecret();
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(signableData);
  if (previousSignature) {
    hmac.update(previousSignature);
  }
  return hmac.digest('hex');
}

export function verifyAuditSignature(
  signableData: string,
  previousSignature: string | null,
  providedSignature: string
): boolean {
  const expected = computeAuditSignature(signableData, previousSignature);
  return safeCompareHex(expected, providedSignature);
}
