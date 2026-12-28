/**
 * Entra ID Authentication Provider
 *
 * Cloud mode authentication using Microsoft Entra ID (Azure AD) OIDC/PKCE.
 * Supports contextual authentication signals from Entra ID tokens including
 * MFA status, device compliance, and conditional access policy evaluation.
 */

import type { Request } from 'express';
import ipaddr from 'ipaddr.js';
import type { IAuthProvider, AuthContext, User, Tenant } from '../interfaces';
import type { MultiTenantRequest } from '../../middleware/multiTenant';
import { logger } from '../../utils/logger';

/**
 * Entra ID token claims that indicate authentication context
 */
interface EntraIdClaims {
  /** Authentication methods satisfied */
  amr?: string[];
  /** Authentication context class reference */
  acr?: string;
  /** IP address */
  ipaddr?: string;
  /** Device ID */
  deviceid?: string;
  /** Conditional Access device compliance claims */
  device_compliant?: boolean;
  isDeviceCompliant?: boolean;
  deviceCompliance?: string;
  trustType?: string;
  /** Trust Framework Policy (B2C) */
  tfp?: string;
  /** MFA timestamp */
  mfa_ts?: number;
}

/**
 * Contextual authentication signals extracted from Entra ID tokens
 */
export interface AuthContextSignals {
  /** Whether MFA was completed in this session */
  mfaCompleted: boolean;
  /** Authentication methods used (e.g., 'pwd', 'mfa', 'wia') */
  authMethods: string[];
  /** Device compliance status */
  deviceCompliant: boolean;
  /** Session risk level (low, medium, high) */
  riskLevel: 'low' | 'medium' | 'high';
  /** Client IP address */
  clientIp?: string;
  /** Device identifier */
  deviceId?: string;
  /** Timestamp of last MFA verification */
  lastMfaTimestamp?: Date;
}

function parseNormalizedIp(raw: string): ipaddr.IPv4 | ipaddr.IPv6 | null {
  const trimmed = raw.trim().replace(/^\[|\]$/g, '');
  if (!trimmed || !ipaddr.isValid(trimmed)) {
    return null;
  }
  const parsed = ipaddr.parse(trimmed);
  if (parsed.kind() === 'ipv6' && (parsed as ipaddr.IPv6).isIPv4MappedAddress()) {
    return (parsed as ipaddr.IPv6).toIPv4Address();
  }
  return parsed;
}

function ipMatchesRule(ip: ipaddr.IPv4 | ipaddr.IPv6, rawRule: string): boolean {
  const rule = rawRule.trim();
  if (!rule) return false;

  try {
    if (rule.includes('/')) {
      const [rangeAddr, prefixLen] = ipaddr.parseCIDR(rule);
      const normalizedRange =
        rangeAddr.kind() === 'ipv6' && (rangeAddr as ipaddr.IPv6).isIPv4MappedAddress()
          ? (rangeAddr as ipaddr.IPv6).toIPv4Address()
          : rangeAddr;
      if (ip.kind() !== normalizedRange.kind()) {
        return false;
      }
      if (ip.kind() === 'ipv4') {
        return (ip as ipaddr.IPv4).match(normalizedRange as ipaddr.IPv4, prefixLen);
      }
      return (ip as ipaddr.IPv6).match(normalizedRange as ipaddr.IPv6, prefixLen);
    }

    const parsedRule = parseNormalizedIp(rule);
    if (!parsedRule || ip.kind() !== parsedRule.kind()) {
      return false;
    }
    return ip.toNormalizedString() === parsedRule.toNormalizedString();
  } catch {
    return false;
  }
}

export class EntraIdAuthProvider implements IAuthProvider {

  async authenticate(req: Request): Promise<AuthContext | null> {
    if (!req.user) {
      return null;
    }

    const user = req.user as unknown as User;
    const multiTenantReq = req as MultiTenantRequest;
    const orgId =
      multiTenantReq.organizationId
      || (req.session as any)?.organizationId
      || ((req as any).tenant as Tenant | undefined)?.id;

    if (!orgId) {
      logger.warn('[EntraIdAuthProvider] User authenticated but no organizationId context');
      return null;
    }

    const tenant: Tenant = ((req as any).tenant as Tenant | undefined)?.id === orgId
      ? (req as any).tenant
      : { id: orgId, name: orgId };

    // Extract contextual authentication signals from the token
    const signals = this.extractAuthSignals(req);

    // Store signals in session for downstream MFA decisions
    if (req.session) {
      (req.session as any).authContextSignals = signals;

      // Auto-verify MFA only when Entra ID `amr` confirms MFA completion
      if (signals.mfaCompleted) {
        req.session.mfaVerified = true;
        req.session.mfaVerifiedAt = signals.lastMfaTimestamp ?? new Date();
        logger.info('[EntraIdAuthProvider] MFA verified from Entra ID token claims', {
          userId: user.id,
          authMethods: signals.authMethods,
        });
      }
    }

    return { user, tenant };
  }

  isAuthRequired(): boolean {
    return true; // Cloud mode always requires authentication
  }

  async initialize(): Promise<void> {
    logger.info('[EntraIdAuthProvider] Initializing Entra ID OIDC...');
    logger.info('[EntraIdAuthProvider] Contextual MFA signals enabled');
  }

  /**
   * Extract authentication context signals from Entra ID token claims
   */
  private extractAuthSignals(req: Request): AuthContextSignals {
    const tokenClaims = this.getTokenClaims(req);

    const amr = tokenClaims.amr || [];
    const mfaCompleted = this.checkMfaInAmr(amr);
    const deviceCompliant = this.checkDeviceCompliance(tokenClaims);
    const riskLevel = this.evaluateRiskLevel(req, tokenClaims, deviceCompliant);

    return {
      mfaCompleted,
      authMethods: amr,
      deviceCompliant,
      riskLevel,
      clientIp: tokenClaims.ipaddr || req.ip,
      deviceId: tokenClaims.deviceid,
      lastMfaTimestamp: tokenClaims.mfa_ts
        ? new Date(tokenClaims.mfa_ts * 1000)
        : undefined,
    };
  }

  /**
   * Get token claims from request (via Passport or session)
   */
  private getTokenClaims(req: Request): EntraIdClaims {
    const session = req.session as any;
    const user = req.user as any;
    const claims = user?.claims || session?.tokenClaims || {};

    return {
      amr: user?.amr || claims.amr || [],
      acr: user?.acr || claims.acr,
      ipaddr: user?.ipaddr || claims.ipaddr,
      deviceid: user?.deviceid || claims.deviceid,
      device_compliant: user?.device_compliant ?? claims.device_compliant,
      isDeviceCompliant: user?.isDeviceCompliant ?? claims.isDeviceCompliant,
      deviceCompliance: user?.deviceCompliance ?? claims.deviceCompliance,
      trustType: user?.trustType ?? claims.trustType,
      tfp: user?.tfp || claims.tfp,
      mfa_ts: user?.mfa_ts || claims.mfa_ts,
    };
  }

  /**
   * Check if MFA was completed based on amr claim
   * See: https://learn.microsoft.com/en-us/entra/identity-platform/access-token-claims-reference
   */
  private checkMfaInAmr(amr: string[]): boolean {
    const mfaMethods = new Set([
      'mfa',
      'otp',
      'hwk',
      'swk',
      'sms',
      'ngcmfa',
      'pop',
      'rsa',
      'fido',
    ]);

    return amr.some((method) => mfaMethods.has(method.toLowerCase()));
  }

  /**
   * Evaluate session risk level based on contextual signals and CIDR network boundaries
   */
  private evaluateRiskLevel(
    req: Request,
    claims: EntraIdClaims,
    deviceCompliant: boolean
  ): 'low' | 'medium' | 'high' {
    let riskScore = 0;
    const user = req.user as any;

    if (!deviceCompliant) {
      riskScore += 1;
    }

    const amr = claims.amr || [];
    if (amr.includes('pwd') && !this.checkMfaInAmr(amr)) {
      riskScore += 2;
    }

    const rawIp = claims.ipaddr || req.ip;
    if (rawIp) {
      const parsedIp = parseNormalizedIp(rawIp);
      const allowedRules = (process.env.ALLOWED_CORPORATE_IPS || '127.0.0.1/32,::1/128')
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);

      const isCorporateNetwork = parsedIp
        ? allowedRules.some((rule) => ipMatchesRule(parsedIp, rule))
        : false;

      if (!isCorporateNetwork) {
        riskScore += 2;
        logger.warn('[EntraIdAuthProvider] Sign-in detected from outside corporate CIDR boundary', {
          ip: rawIp,
          userId: user?.id,
        });
      }
    }

    if (riskScore >= 3) return 'high';
    if (riskScore >= 1) return 'medium';
    return 'low';
  }

  /**
   * Check real Entra ID Conditional Access device compliance claims rather than
   * merely checking for the presence of a deviceid.
   */
  private checkDeviceCompliance(claims: EntraIdClaims): boolean {
    if (claims.device_compliant === true || claims.isDeviceCompliant === true) {
      return true;
    }
    if (typeof claims.deviceCompliance === 'string' && claims.deviceCompliance.toLowerCase() === 'compliant') {
      return true;
    }
    // Conditional Access Authentication Context Class Reference (e.g., c1/compliant_device)
    const configuredCompliantAcrs = (process.env.ENTRA_COMPLIANT_ACR_VALUES || '')
      .split(',')
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean);
    if (claims.acr && configuredCompliantAcrs.includes(claims.acr.trim().toLowerCase())) {
      return true;
    }
    return false;
  }
}
