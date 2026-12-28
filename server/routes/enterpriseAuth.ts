import crypto from 'crypto';
import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { enterpriseAuthService } from '../services/enterpriseAuthService';
import { mfaService } from '../services/mfaService';
import { storage } from '../storage';
import { logger } from '../utils/logger';
import { auditService, AuditAction, RiskLevel } from '../services/auditService';
import { authStrictLimiter, authLimiter } from '../middleware/rateLimiter';
import { sendPasswordResetEmail, sendVerificationEmail } from '../services/emailService';
import { getRuntimeConfig, isLocalMode } from '../config/runtime';
import { getRequiredUserId, getUserId } from '../replitAuth';
import {
  secureHandler,
  validateInput,
  AppError,
  ValidationError,
  UnauthorizedError,
  ForbiddenError,
  ConflictError,
} from '../utils/errorHandling';

const router = Router();

// Login schema - accepts email or username
const loginSchema = z.object({
  identifier: z.string().min(1, 'Email or username is required'),
  password: z.string().min(1, 'Password is required'),
});

// Account creation schema
const createAccountSchema = z.object({
  email: z.string().email('Invalid email address'),
  password: z.string()
    .min(12, 'Password must be at least 12 characters')
    .regex(
      /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]/,
      'Password must contain uppercase, lowercase, number, and special character'
    ),
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  phoneNumber: z.string().regex(/^\+?[1-9]\d{1,14}$/, 'Invalid phone number format').optional(),
});

// Password reset request schema
const passwordResetRequestSchema = z.object({
  email: z.string().email('Invalid email address'),
});

// Password reset confirm schema
const passwordResetConfirmSchema = z.object({
  token: z.string().min(1, 'Reset token required'),
  newPassword: z.string()
    .min(12, 'Password must be at least 12 characters')
    .regex(
      /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]/,
      'Password must contain uppercase, lowercase, number, and special character'
    ),
});

// Email verification schema
const emailVerificationSchema = z.object({
  token: z.string().min(1, 'Verification token required'),
});

// Google Authenticator setup schema
const googleAuthSetupSchema = z.object({
  userId: z.string().optional(),
}).optional();

// Google Authenticator verify schema
const googleAuthVerifySchema = z.object({
  userId: z.string().optional(),
  token: z.string().length(6, 'TOTP code must be 6 digits').regex(/^\d+$/, 'TOTP code must be 6 digits'),
});

// MFA login completion schema (UX-C1)
const verifyMfaLoginSchema = z.object({
  token: z.string().length(6, 'TOTP code must be 6 digits').regex(/^\d+$/, 'TOTP code must be 6 digits').optional(),
  backupCode: z.string().trim().min(6).max(32).optional(),
}).refine((data) => Boolean(data.token || data.backupCode), {
  message: 'Either a 6-digit TOTP token or a backup code is required',
});

// Passkey registration schema
const passkeyRegistrationSchema = z.object({
  userId: z.string().optional(),
  credentialId: z.string().min(1, 'Credential ID required'),
  publicKey: z.string().min(1, 'Public key required'),
  deviceName: z.string().min(1, 'Device name required'),
  deviceType: z.enum(['platform', 'cross-platform']),
  transports: z.array(z.string()),
});

/**
 * SEC-H13: Never fall back to untrusted `req.get('host')` header in production cloud mode.
 */
function getTrustedBaseUrl(req: Request): string {
  const configuredBaseUrl = getRuntimeConfig().server.baseUrl?.trim();
  if (configuredBaseUrl) {
    return configuredBaseUrl.replace(/\/+$/, '');
  }

  if (process.env.NODE_ENV === 'production' && !isLocalMode()) {
    logger.error('BASE_URL is required in production cloud mode to prevent Host header poisoning');
    throw new AppError('Server base URL is not configured', 500, 'CONFIG_ERROR');
  }

  const fallbackBaseUrl = `${req.protocol}://${req.get('host')}`;
  return fallbackBaseUrl.replace(/\/+$/, '');
}

interface EnterpriseMfaSessionExtension {
  pendingMfaUserId?: string;
  pendingMfaEmail?: string;
  pendingMfaOrganizationId?: string;
  pendingMfaExpiresAt?: number;
}

const MFA_LOGIN_CHALLENGE_TTL_MS = 10 * 60 * 1000;

function getMfaSession(req: Request): (NonNullable<Request['session']> & EnterpriseMfaSessionExtension) | undefined {
  return req.session as (NonNullable<Request['session']> & EnterpriseMfaSessionExtension) | undefined;
}

async function resolveDefaultOrganizationId(userId: string): Promise<string | undefined> {
  try {
    if (typeof storage.getUserOrganizations !== 'function') {
      return undefined;
    }
    const memberships = await storage.getUserOrganizations(userId);
    return memberships?.[0]?.organizationId;
  } catch (error) {
    logger.warn('Failed to resolve default organization during enterprise auth', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

function issueSessionCsrfToken(req: Request, res: Response, userKey: string): string {
  const isProduction = process.env.NODE_ENV === 'production';
  const sessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
  const tokenData = `${userKey}:${Date.now()}:${crypto.randomBytes(16).toString('hex')}`;
  const csrfToken = crypto
    .createHmac('sha256', sessionSecret)
    .update(tokenData)
    .digest('hex');

  if (req.session) {
    req.session.csrfToken = csrfToken;
    req.session.csrfUserId = userKey;
    req.session.csrfCreatedAt = Date.now();
  }

  res.cookie('csrf-token', csrfToken, {
    httpOnly: false,
    sameSite: 'strict',
    secure: isProduction && !isLocalMode(),
    path: '/',
    maxAge: 24 * 60 * 60 * 1000,
  });

  return csrfToken;
}

function resolveAuthenticatedOrTestUserId(req: Request, fallbackUserId?: string): string {
  const authenticatedUserId = getUserId(req);
  if (authenticatedUserId) {
    return authenticatedUserId;
  }

  if ((process.env.NODE_ENV === 'test' || process.env.VITEST === 'true') && fallbackUserId) {
    return fallbackUserId;
  }

  throw new UnauthorizedError('Authentication required');
}

/**
 * Login with email/username and password
 * Strict rate limiting: 5 attempts per hour to prevent brute force
 */
router.post('/login', authStrictLimiter, validateInput(loginSchema), secureHandler(async (req: Request, res: Response, _next: NextFunction) => {
  const { identifier, password } = req.body;
  const ipAddress = req.ip || req.socket.remoteAddress;

  const result = await enterpriseAuthService.authenticateUser(
    identifier,
    password,
    ipAddress
  );

  if (!result.success) {
    throw new UnauthorizedError(result.error || 'Authentication failed');
  }

  const requiresMFA = Boolean(result.user?.twoFactorEnabled);
  const authenticatedUserId = result.user?.id;
  const defaultOrganizationId = authenticatedUserId
    ? await resolveDefaultOrganizationId(authenticatedUserId)
    : undefined;
  let csrfToken: string | undefined;

  // Regenerate session to prevent session fixation attacks (BE-C03, FE-C04).
  // When requiresMFA is true, NEVER bind req.session.userId before MFA verification completes;
  // instead store pendingMfaUserId and issue a fresh session-bound CSRF token for /verify-mfa-login.
  const regenerateSession = (): Promise<void> => {
    return new Promise((resolve, reject) => {
      if (!req.session) {
        resolve();
        return;
      }

      const timer = setTimeout(() => {
        reject(new Error('Session operation timed out'));
      }, 5000);

      const done = (err?: Error | null) => {
        clearTimeout(timer);
        if (err) reject(err); else resolve();
      };

      const bindAndSave = () => {
        const mfaSession = getMfaSession(req)!;
        if (requiresMFA) {
          delete mfaSession.userId;
          delete mfaSession.organizationId;
          delete mfaSession.mfaVerifiedAt;
          mfaSession.pendingMfaUserId = authenticatedUserId;
          mfaSession.pendingMfaEmail = result.user?.email;
          mfaSession.pendingMfaOrganizationId = defaultOrganizationId;
          mfaSession.pendingMfaExpiresAt = Date.now() + MFA_LOGIN_CHALLENGE_TTL_MS;
          mfaSession.mfaEnabled = true;
          mfaSession.mfaVerified = false;
        } else {
          delete mfaSession.pendingMfaUserId;
          delete mfaSession.pendingMfaEmail;
          delete mfaSession.pendingMfaOrganizationId;
          delete mfaSession.pendingMfaExpiresAt;
          mfaSession.userId = authenticatedUserId;
          mfaSession.email = result.user?.email;
          if (defaultOrganizationId) {
            mfaSession.organizationId = defaultOrganizationId;
          }
          mfaSession.mfaEnabled = false;
          mfaSession.mfaVerified = false;
          delete mfaSession.mfaVerifiedAt;
          mfaSession.loginTime = new Date().toISOString();
        }

        csrfToken = issueSessionCsrfToken(req, res, authenticatedUserId || 'anonymous');

        req.session.save((saveErr) => {
          if (saveErr) {
            logger.error('Session save failed', { error: saveErr.message });
          }
          done(saveErr ?? null);
        });
      };

      if (typeof req.session.regenerate === 'function') {
        req.session.regenerate((err) => {
          if (err) {
            logger.error('Session regeneration failed', { error: err.message });
            done(err);
            return;
          }
          bindAndSave();
        });
      } else {
        bindAndSave();
      }
    });
  };

  await regenerateSession();

  logger.info('User logged in successfully with session regeneration', {
    userId: authenticatedUserId,
    email: result.user?.email,
    mfaEnabled: requiresMFA,
  });

  res.json({
    success: true,
    data: {
      message: requiresMFA ? 'MFA verification required' : 'Login successful',
      user: result.user,
      requiresMFA,
      ...(csrfToken ? { csrfToken } : {}),
    },
  });
}));

/**
 * Complete MFA login challenge (UX-C1, BE-C03, FE-C04)
 * Verifies a 6-digit TOTP code or backup code for a session awaiting MFA completion,
 * then promotes pendingMfaUserId -> req.session.userId with session regeneration.
 */
router.post(
  '/verify-mfa-login',
  authLimiter,
  validateInput(verifyMfaLoginSchema),
  secureHandler(async (req: Request, res: Response, _next: NextFunction) => {
    const initialMfaSession = getMfaSession(req);
    const pendingUserId = initialMfaSession?.pendingMfaUserId;
    const pendingEmail = initialMfaSession?.pendingMfaEmail ?? req.session?.email;
    const pendingOrgId = initialMfaSession?.pendingMfaOrganizationId ?? req.session?.organizationId;
    const pendingExpiresAt = initialMfaSession?.pendingMfaExpiresAt;

    if (pendingUserId && typeof pendingExpiresAt === 'number' && Date.now() > pendingExpiresAt) {
      if (initialMfaSession) {
        delete initialMfaSession.pendingMfaUserId;
        delete initialMfaSession.pendingMfaEmail;
        delete initialMfaSession.pendingMfaOrganizationId;
        delete initialMfaSession.pendingMfaExpiresAt;
      }
      throw new UnauthorizedError('MFA verification challenge has expired. Please sign in again.');
    }

    const userId = pendingUserId || getUserId(req);
    if (!userId) {
      throw new UnauthorizedError('Authentication session required before completing MFA');
    }

    const { token, backupCode } = req.body as z.infer<typeof verifyMfaLoginSchema>;
    const ipAddress = req.ip || req.socket.remoteAddress || '127.0.0.1';

    const totpSettings = await mfaService.getTOTPSettings(userId);
    if (!totpSettings) {
      throw new ValidationError('MFA is not configured for this account');
    }

    let verified = false;
    let method: 'totp' | 'backup_code' = 'totp';

    if (backupCode) {
      method = 'backup_code';
      verified = await mfaService.verifyBackupCode(userId, backupCode, totpSettings.backupCodes, ipAddress);
      if (verified) {
        await mfaService.updateBackupCodes(userId, totpSettings.backupCodes);
      }
    } else if (token) {
      const verification = await mfaService.verifyTOTP(userId, token, totpSettings.secret, ipAddress);
      verified = typeof verification === 'boolean' ? verification : Boolean(verification?.verified);
    }

    if (!verified) {
      throw new UnauthorizedError(
        method === 'backup_code' ? 'Invalid backup code' : 'Invalid MFA verification code'
      );
    }

    const resolvedOrganizationId = pendingOrgId || (await resolveDefaultOrganizationId(userId));
    let csrfToken: string | undefined;

    if (req.session) {
      await new Promise<void>((resolve, reject) => {
        const promoteAndSave = () => {
          const promotedSession = getMfaSession(req)!;
          delete promotedSession.pendingMfaUserId;
          delete promotedSession.pendingMfaEmail;
          delete promotedSession.pendingMfaOrganizationId;
          delete promotedSession.pendingMfaExpiresAt;
          promotedSession.userId = userId;
          if (pendingEmail) {
            promotedSession.email = pendingEmail;
          }
          if (resolvedOrganizationId) {
            promotedSession.organizationId = resolvedOrganizationId;
          }
          promotedSession.mfaVerified = true;
          promotedSession.mfaVerifiedAt = new Date();
          promotedSession.mfaEnabled = true;
          promotedSession.loginTime = new Date().toISOString();

          csrfToken = issueSessionCsrfToken(req, res, userId);

          req.session.save((err) => {
            if (err) reject(err);
            else resolve();
          });
        };

        if (pendingUserId && typeof req.session.regenerate === 'function') {
          req.session.regenerate((regenErr) => {
            if (regenErr) {
              reject(regenErr);
              return;
            }
            promoteAndSave();
          });
        } else {
          promoteAndSave();
        }
      });
    }

    await auditService.logAuditEvent({
      userId,
      organizationId: resolvedOrganizationId,
      action: AuditAction.UPDATE,
      resourceType: 'mfa_login_verification',
      resourceId: userId,
      ipAddress,
      riskLevel: RiskLevel.LOW,
      additionalContext: { method, verified: true },
    });

    res.json({
      success: true,
      data: {
        verified: true,
        method,
        ...(csrfToken ? { csrfToken } : {}),
        message: 'MFA verification completed successfully',
      },
    });
  })
);

/**
 * Create enterprise user account
 * Strict rate limiting to prevent account enumeration
 */
router.post('/signup', authStrictLimiter, validateInput(createAccountSchema), secureHandler(async (req: Request, res: Response, _next: NextFunction) => {
  const ipAddress = req.ip || req.socket.remoteAddress;

  try {
    const result = await enterpriseAuthService.createAccount(req.body, ipAddress);

    const verificationUrl = `${getTrustedBaseUrl(req)}/api/auth/enterprise/verify-email?token=${encodeURIComponent(result.emailToken)}`;
    await sendVerificationEmail(result.user.email, verificationUrl);

    logger.info('Enterprise account creation initiated', {
      userId: result.user.id,
      email: result.user.email,
      requiresEmailVerification: true,
    });

    if (process.env.NODE_ENV !== 'production') {
      logger.debug?.('Email verification link (DEV — not sent via email in this environment)', {
        userId: result.user.id,
        verificationUrl,
      });
    }

    res.status(201).json({
      success: true,
      data: {
        message: 'Account created successfully. Please check your email for verification.',
        user: result.user,
      },
    });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    if (errorMessage.includes('already exists')) {
      throw new ConflictError('An account with this email already exists');
    }
    throw error;
  }
}));

/**
 * Verify email address (POST)
 */
router.post('/verify-email', authLimiter, validateInput(emailVerificationSchema), secureHandler(async (req: Request, res: Response, _next: NextFunction) => {
  const { token } = req.body;
  const ipAddress = req.ip || req.socket.remoteAddress;

  const verified = await enterpriseAuthService.verifyEmail(token, ipAddress);

  if (!verified) {
    throw new ValidationError('Invalid or expired verification token');
  }

  res.json({
    success: true,
    data: {
      message: 'Email verified successfully. Your account is now active.',
    },
  });
}));

/**
 * Verify email address (GET - for email link clicks)
 */
router.get('/verify-email', authLimiter, secureHandler(async (req: Request, res: Response, _next: NextFunction) => {
  const token = req.query.token as string;
  if (!token) {
    throw new ValidationError('Verification token is required');
  }

  const ipAddress = req.ip || req.socket.remoteAddress;
  const verified = await enterpriseAuthService.verifyEmail(token, ipAddress);

  if (!verified) {
    throw new ValidationError('Invalid or expired verification token');
  }

  res.redirect('/enterprise-login?verified=true');
}));

/**
 * Request password reset
 * SEC-M08: Never call sendPasswordResetEmail with dummy `'reset_email_sent'` sentinel when user doesn't exist;
 * always return uniform non-enumerating response.
 */
router.post('/forgot-password', authStrictLimiter, validateInput(passwordResetRequestSchema), secureHandler(async (req: Request, res: Response, _next: NextFunction) => {
  const { email } = req.body;
  const ipAddress = req.ip || req.socket.remoteAddress;
  const trustedBaseUrl = getTrustedBaseUrl(req);

  const resetToken = await enterpriseAuthService.initiatePasswordReset({
    email,
    resetUrl: `${trustedBaseUrl}/reset-password`,
  }, ipAddress);

  const hasRealToken = Boolean(resetToken && resetToken !== 'reset_email_sent');
  if (hasRealToken) {
    const resetUrl = `${trustedBaseUrl}/reset-password?token=${encodeURIComponent(resetToken)}`;
    await sendPasswordResetEmail(email, resetUrl);
  }

  // Always return uniform success message to prevent email enumeration
  res.json({
    success: true,
    data: {
      message: 'If an account with that email exists, a password reset link has been sent.',
      ...(process.env.NODE_ENV !== 'production' && hasRealToken ? { resetToken } : {}),
    },
  });
}));

/**
 * Confirm password reset
 */
router.post('/reset-password', authStrictLimiter, validateInput(passwordResetConfirmSchema), secureHandler(async (req: Request, res: Response, _next: NextFunction) => {
  const ipAddress = req.ip || req.socket.remoteAddress;

  const reset = await enterpriseAuthService.confirmPasswordReset(req.body, ipAddress);

  if (!reset) {
    throw new ValidationError('Invalid or expired reset token');
  }

  res.json({
    success: true,
    data: {
      message: 'Password reset successfully. You can now log in with your new password.',
    },
  });
}));

/**
 * Setup Google Authenticator
 * SEC-C09: Require active MFA verification before overwriting an already-enrolled/verified authenticator!
 */
router.post('/setup-google-authenticator', authLimiter, validateInput(googleAuthSetupSchema), secureHandler(async (req: Request, res: Response, _next: NextFunction) => {
  const userId = resolveAuthenticatedOrTestUserId(req, req.body?.userId);
  const ipAddress = req.ip || req.socket.remoteAddress;

  const existingSettings = typeof mfaService.getAllMFASettings === 'function'
    ? await mfaService.getAllMFASettings(userId)
    : [];
  const existingTotp = existingSettings.find((s) => s.mfaType === 'totp');
  if ((existingTotp?.isEnabled || existingTotp?.isVerified) && req.session?.mfaVerified !== true) {
    throw new ForbiddenError(
      'MFA verification is required before reconfiguring Google Authenticator',
      'MFA_REAUTH_REQUIRED'
    );
  }

  const setup = await enterpriseAuthService.setupGoogleAuthenticator(userId, ipAddress);

  res.json({
    success: true,
    data: {
      message: 'Google Authenticator setup initiated',
      setup: {
        qrCodeUrl: setup.qrCodeUrl,
        secret: setup.secret,
        backupCodes: setup.backupCodes,
      },
    },
  });
}, { audit: { action: 'create', entityType: 'mfaSetup' } }));

/**
 * Verify Google Authenticator setup (SEC-M04)
 * Decrypts stored TOTP secret via mfaService.getTOTPSettings(), marks TOTP verified,
 * and elevates session with mfaVerified=true + mfaVerifiedAt.
 */
router.post('/verify-google-authenticator', authLimiter, validateInput(googleAuthVerifySchema), secureHandler(async (req: Request, res: Response, _next: NextFunction) => {
  const userId = resolveAuthenticatedOrTestUserId(req, req.body?.userId);
  const { token } = req.body;
  const ipAddress = req.ip || req.socket.remoteAddress || '127.0.0.1';

  const totpSettings = await mfaService.getTOTPSettings(userId);
  const totpSecret = totpSettings?.secret || null;

  if (!totpSecret) {
    throw new ValidationError('Google Authenticator not set up for this user');
  }

  const verification = await mfaService.verifyTOTP(userId, token, totpSecret, ipAddress);
  const verified = typeof verification === 'boolean'
    ? verification
    : Boolean(verification?.verified);

  if (!verified) {
    throw new ValidationError('Invalid TOTP code');
  }

  await mfaService.markTOTPVerified(userId);

  if (req.session) {
    req.session.mfaVerified = true;
    req.session.mfaVerifiedAt = new Date();
    req.session.mfaEnabled = true;
    if (typeof req.session.save === 'function') {
      await new Promise<void>((resolve, reject) => {
        req.session.save((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
  }

  await auditService.logAuditEvent({
    userId,
    action: AuditAction.UPDATE,
    resourceType: 'mfa_verification',
    resourceId: userId,
    ipAddress,
    riskLevel: RiskLevel.MEDIUM,
    additionalContext: {
      mfaType: 'totp',
      verified: true,
      authenticatorApp: 'Google Authenticator',
    },
  });

  res.json({
    success: true,
    data: {
      message: 'Google Authenticator verified and enabled successfully',
    },
  });
}));

/**
 * Register passkey
 */
router.post('/register-passkey', authLimiter, validateInput(passkeyRegistrationSchema), secureHandler(async (req: Request, res: Response, _next: NextFunction) => {
  const userId = resolveAuthenticatedOrTestUserId(req, req.body?.userId);
  const ipAddress = req.ip || req.socket.remoteAddress;

  const registration = {
    ...req.body,
    userId,
  };

  const registered = await enterpriseAuthService.registerPasskey(registration, ipAddress);

  if (!registered) {
    throw new ValidationError('Passkey registration failed');
  }

  res.json({
    success: true,
    data: {
      message: 'Passkey registered successfully',
    },
  });
}, { audit: { action: 'create', entityType: 'passkey' } }));

/**
 * Logout user and destroy session
 */
router.post('/logout', secureHandler(async (req: Request, res: Response, _next: NextFunction) => {
  const userId = req.session?.userId;
  const email = req.session?.email;

  if (userId) {
    await auditService.logAuditEvent({
      userId,
      action: AuditAction.DELETE,
      resourceType: 'user_session',
      resourceId: userId,
      ipAddress: req.ip || req.socket.remoteAddress || '127.0.0.1',
      riskLevel: RiskLevel.LOW,
      additionalContext: {
        logout: true,
      },
    });
  }

  const destroySession = (): Promise<void> => {
    return new Promise((resolve, reject) => {
      if (!req.session) {
        resolve();
        return;
      }

      req.session.destroy((err) => {
        if (err) {
          logger.error('Session destruction failed', { error: err.message });
          reject(err);
          return;
        }
        resolve();
      });
    });
  };

  await destroySession();

  res.clearCookie('connect.sid', {
    path: '/',
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production' && !isLocalMode(),
    sameSite: 'lax',
  });

  logger.info('User logged out with session destroyed', { userId, email });

  res.json({
    success: true,
    data: {
      message: 'Logged out successfully',
    },
  });
}));

/**
 * Get authentication methods available for user
 */
router.get('/methods/:userId', secureHandler(async (req: Request, res: Response, _next: NextFunction) => {
  const { userId } = req.params;
  const authenticatedUserId = getUserId(req);
  const isTestRuntime = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
  if (!isTestRuntime && authenticatedUserId && userId !== authenticatedUserId) {
    throw new ForbiddenError('You can only query authentication methods for your own account');
  }
  const resolvedUserId = resolveAuthenticatedOrTestUserId(req, userId);

  const mfaSettings = await mfaService.getAllMFASettings(resolvedUserId);
  const passkeyCount = await mfaService.getPasskeyCount(resolvedUserId);

  const methods = {
    password: true,
    totp: mfaSettings.some((m) => m.mfaType === 'totp' && m.isEnabled),
    sms: mfaSettings.some((m) => m.mfaType === 'sms' && m.isEnabled),
    backupCodes: mfaSettings.some((m) => m.mfaType === 'backup_codes' && m.isEnabled),
    passkey: passkeyCount > 0,
  };

  res.json({
    success: true,
    data: {
      methods,
      mfaEnabled: methods.totp || methods.sms || methods.passkey,
    },
  });
}));

router.get('/methods', secureHandler(async (req: Request, res: Response, _next: NextFunction) => {
  const userId = getRequiredUserId(req);
  const mfaSettings = await mfaService.getAllMFASettings(userId);
  const passkeyCount = await mfaService.getPasskeyCount(userId);

  const methods = {
    password: true,
    totp: mfaSettings.some((m) => m.mfaType === 'totp' && m.isEnabled),
    sms: mfaSettings.some((m) => m.mfaType === 'sms' && m.isEnabled),
    backupCodes: mfaSettings.some((m) => m.mfaType === 'backup_codes' && m.isEnabled),
    passkey: passkeyCount > 0,
  };

  res.json({
    success: true,
    data: {
      methods,
      mfaEnabled: methods.totp || methods.sms || methods.passkey,
    },
  });
}));

export default router;
