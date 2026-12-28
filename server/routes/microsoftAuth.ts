import { Router, Request, Response } from 'express';
import { microsoftAuthService } from '../services/microsoftAuthService';
import { storage } from '../storage';
import { logger } from '../utils/logger';
import { safeCompareStrings } from '../utils/cryptoCompare';
import {
  secureHandler,
  UnauthorizedError,
  ValidationError,
} from '../utils/errorHandling';
import { authLimiter } from '../middleware/rateLimiter';

const router = Router();

/**
 * Initiates Microsoft Entra ID login flow
 */
router.get('/login', authLimiter, secureHandler(async (req: Request, res: Response) => {
  const { url, state, codeVerifier, nonce } = await microsoftAuthService.getAuthorizationParams();

  // Store PKCE and state in session and flush before redirecting (BE-C01)
  if (req.session) {
    req.session.microsoftAuthState = {
      state,
      codeVerifier,
      nonce,
      timestamp: Date.now(),
    };

    if (typeof req.session.save === 'function') {
      await new Promise<void>((resolve, reject) => {
        req.session.save((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
  }

  logger.info('Microsoft login initiated');
  res.redirect(url.toString());
}));

/**
 * Microsoft Entra ID callback handler (SEC-C10, SEC-H03)
 * - Verifies state in constant time
 * - Regenerates Express session ID before binding authenticated user (prevents session fixation)
 * - Maps Entra ID tenantId via `storage.getOrganizationByEntraTenantId()` (not UUID mismatch)
 * - Sets `mfaVerified` + `mfaVerifiedAt` ONLY when Entra `amr` claim genuinely confirms MFA
 */
router.get('/callback', authLimiter, secureHandler(async (req: Request, res: Response) => {
  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  const error = typeof req.query.error === 'string' ? req.query.error : '';

  if (error) {
    logger.error('Microsoft callback error', { error, description: req.query.error_description });
    throw new UnauthorizedError('Microsoft authentication failed');
  }

  if (!code || !state) {
    throw new ValidationError('Missing authorization code or state parameter');
  }

  const storedState = req.session?.microsoftAuthState;
  if (!storedState || !safeCompareStrings(storedState.state, state)) {
    logger.warn('Microsoft callback state mismatch or missing');
    throw new ValidationError('Invalid or expired authentication state');
  }

  // Check state age (10 minute timeout)
  if (Date.now() - storedState.timestamp > 10 * 60 * 1000) {
    throw new ValidationError('Authentication request expired');
  }

  let microsoftUser;
  try {
    const tokens = await microsoftAuthService.exchangeCode(
      code,
      state,
      storedState.state,
      storedState.codeVerifier,
      storedState.nonce
    );

    const claims = tokens.claims();
    if (!claims) {
      throw new UnauthorizedError('Microsoft authentication missing ID token claims');
    }

    microsoftUser = microsoftAuthService.mapClaimsToUser(claims);
  } catch (err: unknown) {
    logger.error('Microsoft token exchange failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    throw new UnauthorizedError('Failed to complete Microsoft authentication');
  }

  // 1. Map Microsoft user to local user
  const user = await storage.upsertUser({
    id: microsoftUser.id,
    email: microsoftUser.email,
    firstName: microsoftUser.firstName || null,
    lastName: microsoftUser.lastName || null,
    profileImageUrl: null,
  });

  // 2. Map Entra ID tenant to Organization via indexed `entra_tenant_id` column (SEC-C10)
  let organization = await storage.getOrganizationByEntraTenantId(microsoftUser.tenantId);
  if (!organization) {
    const domainName = microsoftUser.email.split('@')[1] || 'Enterprise Organization';
    const slugSuffix = microsoftUser.tenantId.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12);
    organization = await storage.createOrganization({
      name: domainName,
      slug: `tenant-${slugSuffix}`,
      entraTenantId: microsoftUser.tenantId,
    });

    await storage.addUserToOrganization({
      userId: user.id,
      organizationId: organization.id,
      role: 'owner',
    });
  } else {
    // Ensure subsequent users from the same authorized Entra tenant hold membership
    const memberships = await storage.getUserOrganizations(user.id);
    const hasMembership = memberships.some((m) => m.organizationId === organization!.id);
    if (!hasMembership) {
      await storage.addUserToOrganization({
        userId: user.id,
        organizationId: organization.id,
        role: 'member',
      });
    }
  }

  // 3. Regenerate Express session before binding identity to prevent session fixation (SEC-H03)
  await new Promise<void>((resolve, reject) => {
    if (!req.session) {
      resolve();
      return;
    }

    const timer = setTimeout(() => {
      reject(new Error('Session regeneration timed out'));
    }, 5000);

    const finish = (err?: Error | null) => {
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };

    const bindSessionState = () => {
      delete req.session.microsoftAuthState;
      req.session.userId = user.id;
      req.session.organizationId = organization!.id;
      req.session.email = user.email ?? undefined;
      req.session.loginTime = new Date().toISOString();

      // SEC-C10: Honor genuine Entra ID `amr` claim instead of unconditional mfaVerified=true
      const mfaConfirmed = Boolean(microsoftUser.mfaVerified);
      req.session.mfaVerified = mfaConfirmed;
      if (mfaConfirmed) {
        req.session.mfaVerifiedAt = new Date();
      } else {
        delete req.session.mfaVerifiedAt;
      }

      req.session.save((saveErr) => {
        if (saveErr) {
          logger.error('Failed to save Microsoft auth session', { error: saveErr.message });
          finish(saveErr);
          return;
        }
        finish(null);
      });
    };

    if (typeof req.session.regenerate === 'function') {
      req.session.regenerate((regenErr) => {
        if (regenErr) {
          logger.error('Microsoft callback session regeneration failed', { error: regenErr.message });
          finish(regenErr);
          return;
        }
        bindSessionState();
      });
    } else {
      bindSessionState();
    }
  });

  logger.info('Microsoft auth successful', {
    userId: user.id,
    organizationId: organization.id,
    mfaVerified: Boolean(microsoftUser.mfaVerified),
  });

  res.redirect('/dashboard');
}));

export default router;
