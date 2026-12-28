import * as client from 'openid-client';
import crypto from 'crypto';
import { logger } from '../utils/logger';

export interface MicrosoftUser {
  id: string;
  email: string;
  displayName?: string;
  firstName?: string;
  lastName?: string;
  tenantId: string;
  mfaVerified: boolean;
  authMethods?: string[];
}

export interface AuthState {
  codeVerifier: string;
  state: string;
  nonce: string;
}

const MFA_AMR_METHODS = new Set([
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

const UNRESTRICTED_TENANT_SEGMENTS = new Set(['common', 'organizations', 'consumers']);

function safeTimingEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export class MicrosoftAuthService {
  private config?: client.Configuration;
  private readonly issuerUrl: string;
  private readonly clientId: string;
  private readonly clientSecret?: string;
  private readonly redirectUri: string;
  private readonly configuredTenantId?: string;
  private readonly allowedTenantIds: Set<string>;

  constructor() {
    const tenantId = process.env.AZURE_AD_TENANT_ID?.trim();
    this.configuredTenantId = tenantId && !UNRESTRICTED_TENANT_SEGMENTS.has(tenantId.toLowerCase())
      ? tenantId
      : undefined;

    this.allowedTenantIds = new Set(
      (process.env.ALLOWED_AZURE_TENANT_IDS || '')
        .split(',')
        .map((id) => id.trim().toLowerCase())
        .filter(Boolean)
    );
    if (this.configuredTenantId) {
      this.allowedTenantIds.add(this.configuredTenantId.toLowerCase());
    }

    const explicitIssuer = process.env.AZURE_AD_ISSUER_URL?.trim();
    if (explicitIssuer) {
      this.issuerUrl = explicitIssuer;
    } else if (this.configuredTenantId) {
      this.issuerUrl = `https://login.microsoftonline.com/${encodeURIComponent(this.configuredTenantId)}/v2.0`;
    } else if (this.allowedTenantIds.size > 0) {
      this.issuerUrl = 'https://login.microsoftonline.com/organizations/v2.0';
    } else {
      // Never silently default to unrestricted /common/v2.0 without an allowlist
      this.issuerUrl = '';
    }

    this.clientId = process.env.AZURE_AD_CLIENT_ID || '';
    this.clientSecret = process.env.AZURE_AD_CLIENT_SECRET;
    this.redirectUri = process.env.AZURE_AD_REDIRECT_URI || 'http://localhost:5000/api/auth/microsoft/callback';
  }

  /**
   * Validates that an Entra ID tenant ID is explicitly authorized.
   * Refuses unrestricted /common logins when neither AZURE_AD_TENANT_ID nor ALLOWED_AZURE_TENANT_IDS is set.
   */
  validateTenantId(tenantId: string | undefined): void {
    const normalized = (tenantId || '').trim().toLowerCase();
    if (!normalized) {
      throw new Error('Microsoft ID token is missing required tenant identifier (tid)');
    }
    if (this.allowedTenantIds.size === 0) {
      throw new Error(
        'Microsoft Entra ID tenant restriction is not configured. Set AZURE_AD_TENANT_ID or ALLOWED_AZURE_TENANT_IDS.'
      );
    }
    if (!this.allowedTenantIds.has(normalized)) {
      logger.warn('[MicrosoftAuthService] Rejected login from unauthorized Entra ID tenant', {
        tenantId: normalized,
      });
      throw new Error('Unauthorized Microsoft Entra ID tenant');
    }
  }

  private async getConfig() {
    if (!this.config) {
      if (!this.clientId) {
        throw new Error('AZURE_AD_CLIENT_ID is not configured');
      }
      if (!this.issuerUrl || this.allowedTenantIds.size === 0) {
        throw new Error(
          'Microsoft Entra ID requires AZURE_AD_TENANT_ID (single-tenant) or ALLOWED_AZURE_TENANT_IDS allowlist; unrestricted /common logins are forbidden.'
        );
      }
      this.config = await client.discovery(
        new URL(this.issuerUrl),
        this.clientId,
        this.clientSecret
      );
    }
    return this.config;
  }

  /**
   * Generates PKCE parameters and authorization URL
   */
  async getAuthorizationParams(): Promise<{ url: URL; state: string; codeVerifier: string; nonce: string }> {
    const config = await this.getConfig();
    const codeVerifier = client.randomPKCECodeVerifier();
    const codeChallenge = await client.calculatePKCECodeChallenge(codeVerifier);
    const state = client.randomState();
    const nonce = client.randomNonce();

    const parameters: Record<string, string> = {
      redirect_uri: this.redirectUri,
      scope: 'openid profile email offline_access',
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      state,
      nonce,
      prompt: 'select_account'
    };

    const url = client.buildAuthorizationUrl(config, parameters);
    return { url, state, codeVerifier, nonce };
  }

  /**
   * Exchanges authorization code for tokens using constant-time state verification
   * and properly encoded callback URLSearchParams.
   */
  async exchangeCode(
    code: string,
    state: string,
    storedState: string,
    codeVerifier: string,
    nonce: string
  ): Promise<client.TokenEndpointResponse & client.TokenEndpointResponseHelpers> {
    if (!state || !storedState || !safeTimingEqual(state, storedState)) {
      throw new Error('Invalid state');
    }

    const config = await this.getConfig();
    const callbackUrl = new URL(this.redirectUri);
    callbackUrl.searchParams.set('code', code);
    callbackUrl.searchParams.set('state', state);

    const tokens = await client.authorizationCodeGrant(config, callbackUrl, {
      pkceCodeVerifier: codeVerifier,
      expectedState: storedState,
      expectedNonce: nonce
    });

    const claims = tokens.claims();
    if (claims) {
      this.validateTenantId(typeof claims.tid === 'string' ? claims.tid : undefined);
    }

    return tokens;
  }

  /**
   * Inspects Entra ID `amr` (Authentication Methods References) claim to determine
   * whether multi-factor authentication was genuinely satisfied.
   */
  isMfaVerifiedFromClaims(claims: Record<string, any>): boolean {
    const rawAmr = claims.amr;
    const amr = Array.isArray(rawAmr)
      ? rawAmr.filter((m): m is string => typeof m === 'string').map((m) => m.toLowerCase())
      : [];
    return amr.some((method) => MFA_AMR_METHODS.has(method));
  }

  /**
   * Extracts user profile and verified MFA status from ID token claims
   */
  mapClaimsToUser(claims: Record<string, any>): MicrosoftUser {
    const tenantId = typeof claims.tid === 'string' ? claims.tid : '';
    this.validateTenantId(tenantId);

    const authMethods = Array.isArray(claims.amr)
      ? claims.amr.filter((m): m is string => typeof m === 'string').map((m) => m.toLowerCase())
      : [];
    const mfaVerified = this.isMfaVerifiedFromClaims(claims);

    return {
      id: claims.sub as string,
      email: (claims.email as string) || (claims.preferred_username as string) || '',
      displayName: claims.name as string,
      firstName: claims.given_name as string,
      lastName: claims.family_name as string,
      tenantId,
      mfaVerified,
      authMethods,
    };
  }
}

export const microsoftAuthService = new MicrosoftAuthService();
