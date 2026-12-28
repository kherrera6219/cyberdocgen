import { Request, Response, NextFunction } from 'express';
import { auditService, AuditAction, RiskLevel } from '../services/auditService';
import { isLocalMode } from '../config/runtime';
import { logger } from '../utils/logger';
import {
  UnauthorizedError,
  ForbiddenError,
  AppError,
} from '../utils/errorHandling';

interface AuthUser {
  claims?: {
    sub: string;
  };
  id?: string | number;
}

const HIGH_SECURITY_ROUTES = [
  '/api/company-profiles',
  '/api/documents/generate',
  '/api/documents/generate-single',
  '/api/generation-jobs',
  '/api/admin',
  '/api/auth/enterprise',
  '/api/storage',
  '/api/audit-trail',
  '/api/audit-logs',
  '/api/gap-analysis/generate',
  '/api/roles',
  '/api/cloud',
  '/api/connectors',
  '/api/git-pr',
  '/api/auditor-vault',
];

const MEDIUM_SECURITY_ROUTES = [
  '/api/documents',
  '/api/ai/analyze-document',
];

/**
 * Middleware to check if MFA is required for the current user (SEC-M04).
 */
export function requireMFA(req: Request, _res: Response, next: NextFunction) {
  try {
    // BE-H06: Local desktop mode disables MFA (`features.mfa: false`), so DELETE/generate routes must bypass cleanly
    if (isLocalMode()) {
      req.mfaRequired = false;
      req.mfaVerified = true;
      return next();
    }

    const user = req.user as AuthUser | undefined;
    const userId = user?.claims?.sub || req.session?.userId || (user?.id !== undefined ? String(user.id) : undefined);
    const userAgent = req.get('User-Agent') || 'unknown';
    const ipAddress = req.ip || 'unknown';

    // Bypass MFA for temporary demo sessions
    if (req.session?.isTemporary || (typeof userId === 'string' && userId.startsWith('temp-'))) {
      req.mfaRequired = false;
      req.mfaVerified = true;
      return next();
    }

    if (!userId) {
      return next(new UnauthorizedError('Authentication required'));
    }

    // BE-H06: Use full mounted path (`req.baseUrl + req.path`) so sub-router mounts match route prefixes
    const fullPath = `${req.baseUrl || ''}${req.path || ''}`;
    const isHighSecurityRoute = HIGH_SECURITY_ROUTES.some((routePrefix) => fullPath.startsWith(routePrefix));
    const isMediumSecurityRoute = MEDIUM_SECURITY_ROUTES.some((routePrefix) => fullPath.startsWith(routePrefix));

    let requiresMFA = isHighSecurityRoute;

    if (!requiresMFA) {
      if (req.session?.mfaEnabled) {
        const isVerificationRoute = fullPath.startsWith('/api/auth/mfa/');
        const isLogout = fullPath.endsWith('/logout');
        if (!isVerificationRoute && !isLogout) {
          requiresMFA = true;
        }
      }

      if (!requiresMFA) {
        if (req.method === 'DELETE') {
          requiresMFA = true;
        } else if (req.method === 'POST' && fullPath.includes('/generate')) {
          requiresMFA = true;
        } else if (isMediumSecurityRoute) {
          const mfaTimeout = 30 * 60 * 1000;
          const mfaVerifiedAt = req.session?.mfaVerifiedAt;
          if (!mfaVerifiedAt || Date.now() - new Date(mfaVerifiedAt).getTime() > mfaTimeout) {
            requiresMFA = true;
          }
        }
      }
    }

    req.mfaRequired = requiresMFA;

    if (requiresMFA && !req.session?.mfaVerified) {
      auditService.logAuditEvent({
        action: AuditAction.READ,
        resourceType: 'mfa_challenge',
        resourceId: userId,
        ipAddress,
        riskLevel: RiskLevel.HIGH,
        additionalContext: {
          path: fullPath,
          method: req.method,
          userAgent: userAgent.substring(0, 100),
          mfaRequired: true,
        },
      });

      return next(new ForbiddenError('Multi-factor authentication required for this operation', 'MFA_REQUIRED', {
        mfaRequired: true,
        challengeUrl: '/api/auth/mfa/challenge',
      }));
    }

    next();
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error('MFA middleware error', { error: errorMessage });
    next(new AppError('Internal server error', 500));
  }
}

/**
 * Middleware to verify session-backed MFA state (SEC-C09).
 * The insecure `x-mfa-token` header bypass has been completely removed:
 * MFA verification MUST be established exclusively via cryptographic TOTP/SMS verification endpoints.
 */
export function verifyMFA(req: Request, _res: Response, next: NextFunction) {
  try {
    if (isLocalMode()) {
      req.mfaRequired = false;
      req.mfaVerified = true;
      return next();
    }

    const user = req.user as AuthUser | undefined;
    const userId = user?.claims?.sub || req.session?.userId || (user?.id !== undefined ? String(user.id) : undefined);

    if (!userId) {
      return next(new UnauthorizedError('Authentication required'));
    }

    if (req.headers['x-mfa-token']) {
      logger.warn('Rejected unverified x-mfa-token header; MFA must be verified via dedicated MFA endpoints', {
        userId,
        path: req.path,
        ip: req.ip || 'unknown',
      });
    }

    if (req.mfaRequired) {
      if (!req.session?.mfaVerified) {
        return next(new ForbiddenError('MFA verification required', 'MFA_TOKEN_REQUIRED', {
          mfaRequired: true,
        }));
      }
      req.mfaVerified = true;
    } else if (req.session?.mfaVerified) {
      req.mfaVerified = true;
    }

    next();
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error('MFA verification error', { error: errorMessage });
    next(new AppError('Internal server error', 500));
  }
}

/**
 * Middleware to enforce session-based MFA verification timeout (SEC-M04).
 * Fails CLOSED on unexpected errors instead of calling `next()`.
 */
export function enforceMFATimeout(req: Request, _res: Response, next: NextFunction) {
  try {
    if (isLocalMode()) {
      return next();
    }

    const mfaTimeout = 30 * 60 * 1000; // 30 minutes
    const mfaVerifiedAt = req.session?.mfaVerifiedAt;

    if (req.mfaRequired && req.session?.mfaVerified && mfaVerifiedAt) {
      const verifiedAt = new Date(mfaVerifiedAt);
      if (Number.isNaN(verifiedAt.getTime()) || Date.now() - verifiedAt.getTime() > mfaTimeout) {
        if (req.session) {
          req.session.mfaVerified = false;
          req.session.mfaVerifiedAt = undefined;
        }

        const user = req.user as AuthUser | undefined;

        auditService.logAuditEvent({
          action: AuditAction.UPDATE,
          resourceType: 'mfa_session',
          resourceId: user?.claims?.sub || req.session?.userId || 'unknown',
          ipAddress: req.ip || 'unknown',
          riskLevel: RiskLevel.MEDIUM,
          additionalContext: {
            reason: 'mfa_timeout',
            lastVerified: Number.isNaN(verifiedAt.getTime()) ? 'invalid' : verifiedAt.toISOString(),
          },
        });

        return next(new ForbiddenError('MFA verification expired. Please re-authenticate.', 'MFA_EXPIRED', {
          mfaRequired: true,
          reason: 'timeout',
        }));
      }
    }

    next();
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    logger.error('MFA timeout enforcement error (failing closed)', { error: errorMessage });
    next(new AppError('Failed to verify MFA session state', 500, 'MFA_VERIFICATION_ERROR'));
  }
}
