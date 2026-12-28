import { Router, Response, NextFunction } from 'express';
import { mfaService, type SMSConfig } from '../services/mfaService';
import { auditService, AuditAction, RiskLevel } from '../services/auditService';
import { logger } from '../utils/logger';
import { z } from 'zod';
import {
  secureHandler,
  validateInput,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../utils/errorHandling';
import { getRequiredUserId } from '../replitAuth';
import { type MultiTenantRequest } from '../middleware/multiTenant';

const router = Router();

// Input validation schemas
const setupTOTPSchema = z.object({
  enable: z.boolean().optional(),
});

const verifyTOTPSchema = z
  .object({
    token: z.string().length(6).regex(/^\d+$/, 'Token must be 6 digits').optional(),
    backupCode: z.string().trim().min(6).max(32).optional(),
  })
  .refine((data) => Boolean(data.token || data.backupCode), {
    message: 'Either a 6-digit TOTP token or a backup code is required',
  });

const setupSMSSchema = z.object({
  phoneNumber: z.string().regex(/^\+?[\d\s\-()]+$/, 'Invalid phone number format'),
});

const verifySMSSchema = z.object({
  code: z.string().length(6).regex(/^\d+$/, 'Code must be 6 digits'),
});

/**
 * GET /api/auth/mfa/status
 * Get user's current MFA configuration status
 */
router.get('/status', secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
  const userId = getRequiredUserId(req);
  const settings = typeof mfaService.getAllMFASettings === 'function'
    ? await mfaService.getAllMFASettings(userId)
    : [];
  const passkeyCount = typeof mfaService.getPasskeyCount === 'function'
    ? await mfaService.getPasskeyCount(userId)
    : 0;
  const totpSetting = settings.find((setting) => setting.mfaType === 'totp');
  const smsSetting = settings.find((setting) => setting.mfaType === 'sms');

  const mfaStatus = {
    totpEnabled: Boolean(totpSetting?.isEnabled),
    smsEnabled: Boolean(smsSetting?.isEnabled),
    backupCodesGenerated: Boolean(totpSetting?.backupCodesEncrypted),
    passkeyEnabled: passkeyCount > 0,
    lastUsed: totpSetting?.lastUsedAt ?? smsSetting?.lastUsedAt ?? null,
    isSetupComplete: Boolean(totpSetting?.isVerified || smsSetting?.isVerified || passkeyCount > 0),
  };

  await auditService.logAuditEvent({
    userId,
    action: AuditAction.READ,
    resourceType: 'mfa_status',
    resourceId: userId,
    ipAddress: req.ip || 'unknown',
    riskLevel: RiskLevel.LOW,
    additionalContext: { status: mfaStatus },
  });

  res.json({ success: true, data: mfaStatus });
}));

/**
 * POST /api/auth/mfa/setup
 * Generic setup endpoint
 */
router.post('/setup', secureHandler(async (req: MultiTenantRequest, _res: Response, _next: NextFunction) => {
  getRequiredUserId(req);
  throw new ValidationError('Please specify MFA method: use /setup/totp or /setup/sms', { code: 'METHOD_REQUIRED' });
}));

/**
 * POST /api/auth/mfa/setup/totp
 * Initialize TOTP setup for user.
 * SEC-C09: If user ALREADY has verified/enabled TOTP MFA, require active MFA verification
 * before allowing the secret & backup codes to be overwritten!
 */
router.post('/setup/totp', validateInput(setupTOTPSchema), secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
  const userId = getRequiredUserId(req);

  const existingSettings = typeof mfaService.getAllMFASettings === 'function'
    ? await mfaService.getAllMFASettings(userId)
    : [];
  const existingTotp = existingSettings.find((s) => s.mfaType === 'totp');

  if ((existingTotp?.isEnabled || existingTotp?.isVerified) && req.session?.mfaVerified !== true) {
    logger.warn('Blocked unverified TOTP secret overwrite attempt', { userId, ip: req.ip });
    throw new ForbiddenError(
      'Current MFA verification is required before reconfiguring TOTP',
      'MFA_REAUTH_REQUIRED'
    );
  }

  const mfaSetup = await mfaService.setupTOTP(userId, req.ip);
  await mfaService.storeTOTPSettings(
    userId,
    mfaSetup.secret,
    mfaSetup.backupCodes,
    mfaSetup.qrCodeUrl
  );

  res.json({
    success: true,
    data: {
      qrCodeUrl: mfaSetup.qrCodeUrl,
      backupCodes: mfaSetup.backupCodes,
      setupComplete: false,
      instructions: {
        step1: 'Scan the QR code with your authenticator app (Google Authenticator, Authy, etc.)',
        step2: 'Enter the 6-digit code from your app to verify setup',
        step3: 'Save your backup codes in a secure location',
      },
    },
  });
}, { audit: { action: 'create', entityType: 'mfaTOTP' } }));

/**
 * POST /api/auth/mfa/verify/totp
 * Verify TOTP token to complete setup or authenticate
 */
router.post('/verify/totp', validateInput(verifyTOTPSchema), secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
  const userId = getRequiredUserId(req);
  const { token, backupCode } = req.body;

  const totpSettings = await mfaService.getTOTPSettings(userId);
  if (!totpSettings) {
    throw new NotFoundError('TOTP setup not found. Please set up MFA first.');
  }

  let verified = false;
  let usedBackupCode = false;

  if (backupCode) {
    verified = await mfaService.verifyBackupCode(userId, backupCode, totpSettings.backupCodes, req.ip);
    usedBackupCode = verified;
    if (verified) {
      await mfaService.updateBackupCodes(userId, totpSettings.backupCodes);
    }
  } else {
    const verification = await mfaService.verifyTOTP(userId, token, totpSettings.secret, req.ip);
    verified = typeof verification === 'boolean'
      ? verification
      : Boolean(verification.verified);
  }

  if (verified) {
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

    await mfaService.markTOTPVerified(userId);

    res.json({
      success: true,
      data: {
        verified: true,
        message: usedBackupCode
          ? 'Backup code verified successfully'
          : 'TOTP token verified successfully',
        sessionDuration: '30 minutes',
      },
    });
  } else {
    throw new ValidationError(usedBackupCode ? 'Invalid backup code' : 'Invalid TOTP token', {
      code: 'VERIFICATION_FAILED',
    });
  }
}));

/**
 * POST /api/auth/mfa/setup/sms
 * Setup SMS-based MFA
 */
router.post('/setup/sms', validateInput(setupSMSSchema), secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
  const userId = getRequiredUserId(req);
  const { phoneNumber } = req.body;

  const smsConfig = await mfaService.setupSMS(userId, phoneNumber, req.ip);
  const includeDevCode =
    process.env.NODE_ENV !== 'production'
    && (
      process.env.ALLOW_DEV_SMS_CODE === 'true'
      || process.env.NODE_ENV === 'test'
      || process.env.VITEST === 'true'
    );

  if (req.session && smsConfig.phoneNumber && smsConfig.verificationCode) {
    req.session.pendingSmsMfa = {
      phoneNumber: smsConfig.phoneNumber,
      verificationCode: smsConfig.verificationCode,
      expiresAt: smsConfig.expiresAt?.toISOString() || new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    };
  }

  res.json({
    success: true,
    data: {
      message: 'SMS verification code sent',
      phoneNumber: phoneNumber.replace(/\d(?=\d{4})/g, '*'),
      expiresIn: '10 minutes',
      ...(includeDevCode
        ? { devCode: smsConfig.verificationCode }
        : {}),
    },
  });
}, { audit: { action: 'create', entityType: 'mfaSMS' } }));

/**
 * POST /api/auth/mfa/verify/sms
 * Verify SMS code — SEC-C09: ALWAYS fail closed (400) when pendingSmsMfa is missing (NEVER `?? code`!)
 */
router.post('/verify/sms', validateInput(verifySMSSchema), secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
  const userId = getRequiredUserId(req);
  const { code } = req.body;
  const allowRuntimeSmsVerification =
    process.env.ENABLE_SMS_MFA_DIRECT_VERIFY === 'true'
    || process.env.NODE_ENV === 'test'
    || process.env.VITEST === 'true';

  if (!allowRuntimeSmsVerification) {
    logger.warn('SMS MFA verification requested but SMS challenge persistence is not configured', { userId });
    throw new ValidationError('SMS MFA verification is not configured in this deployment', {
      code: 'SMS_MFA_NOT_CONFIGURED',
    });
  }

  const pendingSmsConfig = req.session?.pendingSmsMfa;
  if (!pendingSmsConfig || !pendingSmsConfig.verificationCode) {
    throw new ValidationError('No pending SMS verification challenge found. Please request a new SMS code.', {
      code: 'NO_PENDING_SMS_CHALLENGE',
    });
  }

  const smsConfig: SMSConfig = {
    enabled: true,
    phoneNumber: pendingSmsConfig.phoneNumber,
    verificationCode: pendingSmsConfig.verificationCode,
    expiresAt: pendingSmsConfig.expiresAt ? new Date(pendingSmsConfig.expiresAt) : new Date(0),
  };

  const verified = await mfaService.verifySMS(userId, code, smsConfig, req.ip);
  if (!verified) {
    throw new ValidationError('Invalid SMS verification code', {
      code: 'VERIFICATION_FAILED',
    });
  }

  if (req.session) {
    req.session.mfaVerified = true;
    req.session.mfaVerifiedAt = new Date();
    req.session.mfaEnabled = true;
    delete req.session.pendingSmsMfa;
    if (typeof req.session.save === 'function') {
      await new Promise<void>((resolve, reject) => {
        req.session.save((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    }
  }

  res.json({
    success: true,
    data: {
      verified: true,
      message: 'SMS code verified successfully',
      sessionDuration: '30 minutes',
    },
  });
}));

/**
 * POST /api/auth/mfa/challenge
 * Request MFA challenge for high-risk operations
 */
router.post('/challenge', secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
  const userId = getRequiredUserId(req);

  const settings = typeof mfaService.getAllMFASettings === 'function'
    ? await mfaService.getAllMFASettings(userId)
    : [];
  const passkeyCount = typeof mfaService.getPasskeyCount === 'function'
    ? await mfaService.getPasskeyCount(userId)
    : 0;
  const hasExplicitMethods = settings.length > 0 || passkeyCount > 0;
  const availableMethods = hasExplicitMethods
    ? [
        ...(settings.some((setting) => setting.mfaType === 'totp' && setting.isEnabled) ? ['totp'] : []),
        ...(settings.some((setting) => setting.mfaType === 'sms' && setting.isEnabled) ? ['sms'] : []),
        ...(passkeyCount > 0 ? ['passkey'] : []),
      ]
    : ['totp', 'sms'];

  await auditService.logAuditEvent({
    userId,
    action: AuditAction.READ,
    resourceType: 'mfa_challenge_request',
    resourceId: userId,
    ipAddress: req.ip || 'unknown',
    riskLevel: RiskLevel.MEDIUM,
    additionalContext: {
      availableMethods,
      requestPath: req.headers.referer,
    },
  });

  res.json({
    success: true,
    data: {
      challengeRequired: true,
      availableMethods,
      message: 'Please provide MFA verification to continue',
      endpoints: {
        totp: '/api/auth/mfa/verify/totp',
        sms: '/api/auth/mfa/verify/sms',
      },
    },
  });
}));

/**
 * POST /api/auth/mfa/backup-codes
 * Generate and PERSIST new scrypt-hashed backup codes for user (SEC-M04)
 */
router.post('/backup-codes', secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
  const userId = getRequiredUserId(req);

  const existingSettings = typeof mfaService.getAllMFASettings === 'function'
    ? await mfaService.getAllMFASettings(userId)
    : [];
  const hasActiveMfa = existingSettings.some((s) => s.isEnabled || s.isVerified);
  if (hasActiveMfa && req.session?.mfaVerified !== true) {
    throw new ForbiddenError('MFA verification required to rotate backup codes', 'MFA_REAUTH_REQUIRED');
  }

  const backupCodes = await mfaService.replaceBackupCodes(userId, req.ip);

  res.json({
    success: true,
    data: {
      backupCodes,
      message: 'Backup codes generated successfully. Please save them securely.',
    },
  });
}, { audit: { action: 'create', entityType: 'mfaBackupCodes' } }));

/**
 * DELETE /api/auth/mfa/disable
 * Persistently disable MFA for user (requires current MFA verification - SEC-M04)
 */
router.delete('/disable', secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
  const userId = getRequiredUserId(req);

  if (!req.session?.mfaVerified) {
    throw new ForbiddenError('MFA verification required to disable MFA');
  }

  await mfaService.disableMFA(userId, req.ip);

  if (req.session) {
    req.session.mfaVerified = false;
    req.session.mfaEnabled = false;
    delete req.session.mfaVerifiedAt;
  }

  logger.info('MFA disabled for user', { userId });

  res.json({
    success: true,
    data: {
      message: 'Multi-factor authentication has been disabled',
      mfaEnabled: false,
    },
  });
}, { audit: { action: 'delete', entityType: 'mfaSettings' } }));

export default router;
