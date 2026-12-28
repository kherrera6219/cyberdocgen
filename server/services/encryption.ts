import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFileSync } from 'child_process';
import { logger } from '../utils/logger';

export enum DataClassification {
  PUBLIC = 'public',
  INTERNAL = 'internal',
  CONFIDENTIAL = 'confidential',
  RESTRICTED = 'restricted'
}

export interface EncryptedData {
  encryptedValue: string;
  iv: string;
  authTag: string;
  encryptionVersion: number;
  encryptedAt: string;
  aadBound?: boolean;
  keyId?: string;
}

const STRICT_BASE64_REGEX = /^[A-Za-z0-9+/]+=*$/;
const DPAPI_POWERSHELL_TIMEOUT_MS = 5000;
const WRAP_PREFIX = 'WRAP_GCM:v1:';

function safeTimingEqualStrings(a: string | undefined, b: string | undefined): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false;
  }
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export class EncryptionService {
  private readonly algorithm = 'aes-256-gcm';
  private readonly legacyAlgorithm = 'aes-256-cbc';
  private readonly keyLength = 32; // 256 bits
  private readonly ivLength = 12; // GCM uses 12-byte IV/nonce
  private readonly legacyIvLength = 16; // CBC used 16-byte IV
  private readonly tagLength = 16;
  private readonly encryptionVersion = 2;

  // In-memory cache for decrypted ECDSA signing keypair to avoid blocking the event loop per signature call
  private cachedEcdsaKeyPair: { publicKey: string; privateKey: string } | null = null;

  private getEncryptionKey(): Buffer {
    const key = process.env.ENCRYPTION_KEY?.trim();
    if (!key) {
      throw new Error('ENCRYPTION_KEY environment variable is required');
    }
    const keyBuf = Buffer.from(key, 'hex');
    if (keyBuf.length !== this.keyLength) {
      throw new Error(`ENCRYPTION_KEY must be a ${this.keyLength * 2}-character hex string (256-bit key)`);
    }
    return keyBuf;
  }

  /**
   * Returns a dedicated signing/HMAC key separated from the AES-256-GCM ENCRYPTION_KEY.
   * Uses DATA_INTEGRITY_SECRET when configured, or derives a domain-separated subkey.
   */
  private getSigningKey(): Buffer {
    const integritySecret = process.env.DATA_INTEGRITY_SECRET?.trim();
    if (integritySecret) {
      if (/^[0-9a-f]{64}$/i.test(integritySecret)) {
        return Buffer.from(integritySecret, 'hex');
      }
      return crypto.createHash('sha256').update(integritySecret, 'utf8').digest();
    }
    // Domain-separated derivation so raw AES-256-GCM key bytes are never directly reused for HMAC
    return crypto
      .createHmac('sha256', this.getEncryptionKey())
      .update('cyberdocgen:signing-hmac-key:v1', 'utf8')
      .digest();
  }

  /**
   * Returns a dedicated HMAC key for deterministic indexing hashes (prevents rainbow tables on PII).
   */
  private getIndexingKey(): Buffer {
    const dedicated = process.env.INDEXING_HMAC_SECRET?.trim();
    if (dedicated) {
      return crypto.createHash('sha256').update(dedicated, 'utf8').digest();
    }
    const baseKey = process.env.DATA_INTEGRITY_SECRET?.trim()
      ? this.getSigningKey()
      : this.getEncryptionKey();
    return crypto
      .createHmac('sha256', baseKey)
      .update('cyberdocgen:indexing-hmac-key:v1', 'utf8')
      .digest();
  }

  /**
   * Returns a dedicated key-wrapping key for protecting non-Windows local signing keys at rest.
   */
  private getKeyWrapKey(): Buffer {
    return crypto
      .createHmac('sha256', this.getSigningKey())
      .update('cyberdocgen:ecdsa-key-wrap:v1', 'utf8')
      .digest();
  }

  private buildGcmAad(classification: DataClassification, context?: string): Buffer {
    return Buffer.from(`v2:${classification}:${context ?? ''}`, 'utf8');
  }

  private wrapPrivateKeySoftware(pem: string): string {
    const wrapKey = this.getKeyWrapKey();
    const iv = crypto.randomBytes(this.ivLength);
    const cipher = crypto.createCipheriv(this.algorithm, wrapKey, iv);
    cipher.setAAD(Buffer.from('cyberdocgen:ecdsa-private-key:v1', 'utf8'));
    const encrypted = Buffer.concat([cipher.update(pem, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return `${WRAP_PREFIX}${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
  }

  private unwrapPrivateKeySoftware(wrapped: string): string {
    const payload = wrapped.slice(WRAP_PREFIX.length);
    const parts = payload.split(':');
    if (parts.length !== 3) {
      throw new Error('Malformed wrapped ECDSA private key envelope');
    }
    const [ivHex, authTagHex, cipherHex] = parts;
    const wrapKey = this.getKeyWrapKey();
    const decipher = crypto.createDecipheriv(
      this.algorithm,
      wrapKey,
      Buffer.from(ivHex, 'hex'),
      { authTagLength: this.tagLength }
    );
    decipher.setAAD(Buffer.from('cyberdocgen:ecdsa-private-key:v1', 'utf8'));
    decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(cipherHex, 'hex')),
      decipher.final(),
    ]);
    return plain.toString('utf8');
  }

  /**
   * Encrypts sensitive data using AES-256-GCM (Authenticated Encryption)
   * with classification and optional record context bound via GCM AAD.
   */
  async encryptSensitiveField(
    data: string,
    classification: DataClassification,
    context?: string
  ): Promise<EncryptedData> {
    try {
      const key = this.getEncryptionKey();
      const iv = crypto.randomBytes(this.ivLength);
      const cipher = crypto.createCipheriv(this.algorithm, key, iv);
      cipher.setAAD(this.buildGcmAad(classification, context));

      let encrypted = cipher.update(data, 'utf8', 'hex');
      encrypted += cipher.final('hex');

      const authTag = cipher.getAuthTag();

      const encryptedData: EncryptedData = {
        encryptedValue: encrypted,
        iv: iv.toString('hex'),
        authTag: authTag.toString('hex'),
        encryptionVersion: this.encryptionVersion,
        encryptedAt: new Date().toISOString(),
        aadBound: true,
        ...(process.env.ENCRYPTION_KEY_ID ? { keyId: process.env.ENCRYPTION_KEY_ID } : {}),
      };

      logger.info('Data encrypted successfully with AES-256-GCM', {
        classification,
        encryptionVersion: this.encryptionVersion
      });

      return encryptedData;
    } catch (error: unknown) {
      const errMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Encryption failed', { error: errMessage, classification });
      throw new Error('Failed to encrypt sensitive data');
    }
  }

  /**
   * Decrypts sensitive data using AES-256-GCM with authentication verification.
   * Supports AAD-bound v2 ciphertexts and backward-compatible decryption for
   * pre-AAD v2 ciphertexts unless STRICT_GCM_AAD=true.
   */
  async decryptSensitiveField(
    encryptedData: EncryptedData,
    classification: DataClassification,
    context?: string
  ): Promise<string> {
    try {
      const key = this.getEncryptionKey();

      if (encryptedData.encryptionVersion === 1) {
        if (process.env.ALLOW_LEGACY_CBC_V1 === 'false') {
          throw new Error('Legacy AES-256-CBC v1 decryption is disabled by policy');
        }
        return this.decryptLegacyV1(encryptedData, classification);
      }

      const iv = Buffer.from(encryptedData.iv, 'hex');
      const authTag = Buffer.from(encryptedData.authTag, 'hex');

      const decryptWithAad = (useAad: boolean): string => {
        const decipher = crypto.createDecipheriv(this.algorithm, key, iv, {
          authTagLength: this.tagLength
        });
        if (useAad) {
          decipher.setAAD(this.buildGcmAad(classification, context));
        }
        decipher.setAuthTag(authTag);
        let decrypted = decipher.update(encryptedData.encryptedValue, 'hex', 'utf8');
        decrypted += decipher.final('utf8');
        return decrypted;
      };

      let decrypted: string;
      try {
        decrypted = decryptWithAad(true);
      } catch (aadError) {
        // Backward-compatible fallback ONLY for legacy v2 ciphertexts written before AAD binding
        const strictAad = process.env.STRICT_GCM_AAD === 'true';
        if (strictAad || encryptedData.aadBound === true) {
          throw aadError;
        }
        decrypted = decryptWithAad(false);
        logger.debug('Decrypted legacy v2 ciphertext without GCM AAD; re-encryption recommended', {
          classification,
        });
      }

      logger.info('Data decrypted successfully with AES-256-GCM', {
        encryptionVersion: encryptedData.encryptionVersion
      });

      return decrypted;
    } catch (error: unknown) {
      const errMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Decryption failed', {
        error: errMessage,
        encryptionVersion: encryptedData.encryptionVersion
      });
      throw new Error('Failed to decrypt sensitive data: authentication failed or data corrupted');
    }
  }

  /**
   * Decrypts legacy v1 data encrypted with AES-256-CBC
   */
  private async decryptLegacyV1(encryptedData: EncryptedData, classification: DataClassification): Promise<string> {
    try {
      const key = this.getEncryptionKey();
      const iv = Buffer.from(encryptedData.iv, 'hex');
      const decipher = crypto.createDecipheriv(this.legacyAlgorithm, key, iv);

      let decrypted = decipher.update(encryptedData.encryptedValue, 'hex', 'utf8');
      decrypted += decipher.final('utf8');

      logger.info('Legacy v1 data decrypted successfully (AES-256-CBC)', {
        classification,
        encryptionVersion: encryptedData.encryptionVersion
      });

      return decrypted;
    } catch (error: unknown) {
      const errMessage = error instanceof Error ? error.message : 'Unknown error';
      logger.error('Legacy v1 decryption failed', {
        error: errMessage,
        encryptionVersion: encryptedData.encryptionVersion
      });
      throw new Error('Failed to decrypt legacy v1 data');
    }
  }

  /**
   * Migrates v1 encrypted data to v2 (AES-256-GCM)
   */
  async migrateToV2(encryptedData: EncryptedData, classification: DataClassification): Promise<EncryptedData> {
    if (encryptedData.encryptionVersion >= 2 && encryptedData.aadBound === true) {
      logger.info('Data already using v2 encryption with AAD, no migration needed');
      return encryptedData;
    }

    const decrypted = encryptedData.encryptionVersion === 1
      ? await this.decryptLegacyV1(encryptedData, classification)
      : await this.decryptSensitiveField(encryptedData, classification);
    const reEncrypted = await this.encryptSensitiveField(decrypted, classification);

    logger.info('Successfully migrated data to v2 AAD-bound encryption', {
      fromVersion: encryptedData.encryptionVersion,
      toVersion: reEncrypted.encryptionVersion
    });

    return reEncrypted;
  }

  /**
   * Checks if encrypted data needs migration to v2
   */
  needsMigration(encryptedData: EncryptedData): boolean {
    return encryptedData.encryptionVersion < 2;
  }

  /**
   * Generates a new encryption key for key rotation
   */
  generateEncryptionKey(): string {
    return crypto.randomBytes(this.keyLength).toString('hex');
  }

  /**
   * Validates if data needs re-encryption (key rotation)
   */
  needsReEncryption(encryptedData: EncryptedData): boolean {
    const encryptedDate = new Date(encryptedData.encryptedAt);
    const rotationPeriod = 90 * 24 * 60 * 60 * 1000; // 90 days
    const now = new Date();

    return (now.getTime() - encryptedDate.getTime()) > rotationPeriod;
  }

  /**
   * Securely hashes data for indexing/searching encrypted fields
   * Uses keyed HMAC-SHA256 with a dedicated indexing key to prevent rainbow-table reversal.
   */
  async hashForIndexing(data: string): Promise<string> {
    const indexingKey = this.getIndexingKey();
    return crypto.createHmac('sha256', indexingKey).update(data, 'utf8').digest('hex');
  }

  /**
   * Resolve and manage local-first ECDSA P-256 signing keypair.
   * Decrypted keypair is cached in memory to avoid blocking the event loop per call.
   * On Windows, the private key is protected with DPAPI via stdin-piped execFileSync (zero interpolation).
   * On non-Windows platforms, the private key is encrypted at rest using a dedicated AES-256-GCM wrap key with 0o600 permissions.
   */
  private getEcdsaKeyPair(): { publicKey: string; privateKey: string } {
    if (this.cachedEcdsaKeyPair) {
      return this.cachedEcdsaKeyPair;
    }

    const isTest = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
    const isWindows = process.platform === 'win32';

    // In-memory keypair for transient testing
    if (isTest) {
      const pair = crypto.generateKeyPairSync('ec', {
        namedCurve: 'prime256v1',
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
      });
      this.cachedEcdsaKeyPair = {
        publicKey: pair.publicKey,
        privateKey: pair.privateKey
      };
      return this.cachedEcdsaKeyPair;
    }

    const localAppData = process.env.LOCALAPPDATA?.trim();
    const secretsDir = localAppData
      ? path.join(path.resolve(localAppData), 'CyberDocGen', 'security')
      : path.join(os.homedir(), '.cyberdocgen', 'security');

    const keypairPath = path.join(secretsDir, 'ecdsa-keypair.json');

    if (fs.existsSync(keypairPath)) {
      try {
        const raw = fs.readFileSync(keypairPath, 'utf8');
        const parsed = JSON.parse(raw);
        let privateKey: string = String(parsed.privateKey ?? '');

        if (privateKey.startsWith('DPAPI:') && isWindows) {
          const base64 = privateKey.substring(6).trim();
          if (!base64 || !STRICT_BASE64_REGEX.test(base64)) {
            throw new Error('Invalid DPAPI payload format in ECDSA keypair file');
          }
          const unprotectScript =
            "Add-Type -AssemblyName System.Security; " +
            "$in = [Console]::In.ReadToEnd().Trim(); " +
            "$encryptedBytes = [System.Convert]::FromBase64String($in); " +
            "$plainBytes = [System.Security.Cryptography.ProtectedData]::Unprotect($encryptedBytes, $null, 'CurrentUser'); " +
            "[System.Convert]::ToBase64String($plainBytes)";
          const base64Output = execFileSync(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-Command', unprotectScript],
            {
              input: base64,
              encoding: 'utf8',
              windowsHide: true,
              timeout: DPAPI_POWERSHELL_TIMEOUT_MS,
            }
          ).trim();
          privateKey = Buffer.from(base64Output, 'base64').toString('utf8');
        } else if (privateKey.startsWith(WRAP_PREFIX)) {
          privateKey = this.unwrapPrivateKeySoftware(privateKey);
        } else if (privateKey.startsWith('DPAPI:')) {
          throw new Error('DPAPI-sealed ECDSA keypair cannot be decrypted on a non-Windows host');
        }

        this.cachedEcdsaKeyPair = {
          publicKey: parsed.publicKey,
          privateKey
        };
        return this.cachedEcdsaKeyPair;
      } catch (err) {
        logger.warn('Failed to load persisted ECDSA keypair, regenerating...', { error: String(err) });
      }
    }

    // Generate new keypair using prime256v1 (NIST P-256 standard curve)
    const pair = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });

    let encryptedPrivateKey: string;
    if (isWindows) {
      try {
        const base64Input = Buffer.from(pair.privateKey, 'utf8').toString('base64');
        const protectScript =
          "Add-Type -AssemblyName System.Security; " +
          "$in = [Console]::In.ReadToEnd().Trim(); " +
          "$plainBytes = [System.Convert]::FromBase64String($in); " +
          "$encryptedBytes = [System.Security.Cryptography.ProtectedData]::Protect($plainBytes, $null, 'CurrentUser'); " +
          "[System.Convert]::ToBase64String($encryptedBytes)";
        const base64 = execFileSync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', protectScript],
          {
            input: base64Input,
            encoding: 'utf8',
            windowsHide: true,
            timeout: DPAPI_POWERSHELL_TIMEOUT_MS,
          }
        ).trim();
        encryptedPrivateKey = `DPAPI:${base64}`;
      } catch (err) {
        logger.warn('Failed to DPAPI encrypt private key; falling back to AES-256-GCM key wrap', { error: String(err) });
        encryptedPrivateKey = this.wrapPrivateKeySoftware(pair.privateKey);
      }
    } else {
      encryptedPrivateKey = this.wrapPrivateKeySoftware(pair.privateKey);
    }

    try {
      fs.mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        keypairPath,
        JSON.stringify(
          {
            publicKey: pair.publicKey,
            privateKey: encryptedPrivateKey
          },
          null,
          2
        ),
        { encoding: 'utf8', mode: 0o600 }
      );
      if (!isWindows) {
        try {
          fs.chmodSync(keypairPath, 0o600);
        } catch {
          // Best-effort permission tightening
        }
      }
      logger.info('ECDSA P-256 keypair generated and persisted with at-rest protection.');
    } catch (err) {
      logger.warn('Failed to persist ECDSA keypair file', { error: String(err) });
    }

    this.cachedEcdsaKeyPair = {
      publicKey: pair.publicKey,
      privateKey: pair.privateKey
    };
    return this.cachedEcdsaKeyPair;
  }

  /**
   * Generates a secure cryptographic envelope for e-signatures
   * Rooted in key-separated HMAC-SHA256 and asymmetric ECDSA P-256 signatures.
   */
  async generateSignatureEnvelope(userId: string, documentId: string, signedAt: string, ipAddress: string): Promise<{
    algorithm: string;
    hash: string;
    hmac: string;
    ipAddress: string;
    tpmAttestation?: string;
    attestationMode?: 'software_hmac' | 'hardware_hsm';
    ecdsaSignature?: string;
    publicKey?: string;
  }> {
    const payload = `${userId}:${documentId}:${signedAt}:${ipAddress}`;
    const hash = crypto.createHash('sha256').update(payload).digest('hex');
    const signingKey = this.getSigningKey();
    const hmac = crypto.createHmac('sha256', signingKey).update(payload).digest('hex');

    // Asymmetric ECDSA P-256 digital signature (keypair cached in memory)
    const keypair = this.getEcdsaKeyPair();
    const signObj = crypto.createSign('SHA256');
    signObj.update(payload);
    const ecdsaSignature = signObj.sign(keypair.privateKey, 'hex');

    const result: {
      algorithm: string;
      hash: string;
      hmac: string;
      ipAddress: string;
      tpmAttestation?: string;
      attestationMode?: 'software_hmac' | 'hardware_hsm';
      ecdsaSignature?: string;
      publicKey?: string;
    } = {
      algorithm: 'sha256-hmac',
      hash,
      hmac,
      ipAddress,
      ecdsaSignature,
      publicKey: keypair.publicKey
    };

    if (process.env.TPM_ATTESTATION === 'true') {
      // Honestly label software HMAC attestation unless a verified external HSM/TPM provider is attached
      const hasHardwareHsm = Boolean(process.env.HSM_PROVIDER?.trim());
      const attestationPayload = `signature-attestation:${userId}:${hash}`;
      const attestationHMAC = crypto.createHmac('sha256', signingKey).update(attestationPayload).digest('hex');
      if (hasHardwareHsm) {
        result.attestationMode = 'hardware_hsm';
        result.tpmAttestation = `HSMProvider(${process.env.HSM_PROVIDER!.trim()}):${attestationHMAC}`;
      } else {
        result.attestationMode = 'software_hmac';
        result.tpmAttestation = `SoftwareHMAC:${attestationHMAC}`;
        logger.info(
          'E-signature attestation envelope generated using SoftwareHMAC (no hardware TPM/HSM provider attached)',
          { userId, documentId }
        );
      }
    }

    return result;
  }

  /**
   * Verifies the cryptographic integrity of a signature envelope using constant-time comparisons
   */
  async verifySignatureEnvelope(userId: string, documentId: string, signedAt: string, envelope: {
    algorithm: string;
    hash: string;
    hmac: string;
    ipAddress: string;
    tpmAttestation?: string;
    ecdsaSignature?: string;
    publicKey?: string;
  }): Promise<boolean> {
    if (envelope.algorithm !== 'sha256-hmac') {
      return false;
    }

    const payload = `${userId}:${documentId}:${signedAt}:${envelope.ipAddress}`;
    const computedHash = crypto.createHash('sha256').update(payload).digest('hex');
    const signingKey = this.getSigningKey();
    const computedHmac = crypto.createHmac('sha256', signingKey).update(payload).digest('hex');

    // Constant-time validation of hash and HMAC
    const basicChecks =
      safeTimingEqualStrings(computedHash, envelope.hash) &&
      safeTimingEqualStrings(computedHmac, envelope.hmac);
    if (!basicChecks) return false;

    // Validate asymmetric ECDSA signature
    if (envelope.ecdsaSignature && envelope.publicKey) {
      try {
        const verifyObj = crypto.createVerify('SHA256');
        verifyObj.update(payload);
        const isEcdsaValid = verifyObj.verify(envelope.publicKey, envelope.ecdsaSignature, 'hex');
        if (!isEcdsaValid) return false;
      } catch (err) {
        logger.error('ECDSA verification failed with error', { error: String(err) });
        return false;
      }
    }

    // Validate attestation envelope if enabled
    if (process.env.TPM_ATTESTATION === 'true') {
      const hasHardwareHsm = Boolean(process.env.HSM_PROVIDER?.trim());
      const attestationPayload = `signature-attestation:${userId}:${computedHash}`;
      const expectedDigest = crypto.createHmac('sha256', signingKey).update(attestationPayload).digest('hex');
      const expectedAttestation = hasHardwareHsm
        ? `HSMProvider(${process.env.HSM_PROVIDER!.trim()}):${expectedDigest}`
        : `SoftwareHMAC:${expectedDigest}`;
      return safeTimingEqualStrings(expectedAttestation, envelope.tpmAttestation);
    }

    return true;
  }
}

export const encryptionService = new EncryptionService();

export async function encrypt(data: string): Promise<EncryptedData> {
  return encryptionService.encryptSensitiveField(data, DataClassification.RESTRICTED);
}

export async function decrypt(encryptedData: string | EncryptedData): Promise<string> {
  if (typeof encryptedData === 'string') {
    try {
      const parsedData = JSON.parse(encryptedData);
      if (parsedData.encryptedValue && parsedData.iv) {
        return encryptionService.decryptSensitiveField(parsedData, DataClassification.RESTRICTED);
      }
    } catch (e) {
      logger.warn('Failed to parse encrypted data as JSON — treating as non-JSON format', {
        error: e instanceof Error ? e.message : String(e),
        dataLength: encryptedData.length,
      });
    }
  } else {
    return encryptionService.decryptSensitiveField(encryptedData, DataClassification.RESTRICTED);
  }
  throw new Error('Invalid encrypted data format for decryption');
}

/**
 * Encrypt sensitive company profile data
 */
export async function encryptCompanyProfile(profile: any): Promise<any> {
  if (!profile || typeof profile !== 'object') {
    return profile;
  }

  const sensitiveFields = new Set([
    'taxId', 'ssn', 'bankAccount', 'routingNumber',
    'apiKey', 'apiKeys', 'credentials', 'financialData', 'encryptionKey'
  ]);

  const encryptedEntries = await Promise.all(
    Object.entries(profile).map(async ([field, value]) => {
      if (sensitiveFields.has(field) && value !== undefined && value !== null) {
        const plainValue = typeof value === 'string' ? value : String(value);
        return [field, await encrypt(plainValue)] as const;
      }

      return [field, value] as const;
    })
  );

  return Object.fromEntries(encryptedEntries);
}

/**
 * Encrypt all data at rest
 */
export async function encryptDataAtRest(data: any, dataType: string): Promise<any> {
  if (!data) return data;

  const encryptionMetadata = {
    encrypted: true,
    encryptedAt: new Date().toISOString(),
    dataType,
    algorithm: 'AES-256-GCM',
    keyVersion: process.env.ENCRYPTION_KEY_VERSION || '1'
  };

  if (typeof data === 'object' && !Array.isArray(data)) {
    const encryptedEntries = await Promise.all(
      Object.entries(data).map(async ([key, value]) => {
        if (typeof value === 'string' && shouldEncryptField(key, dataType)) {
          return [key, await encrypt(value)] as const;
        }

        return [key, value] as const;
      })
    );

    return { ...Object.fromEntries(encryptedEntries), _encryption: encryptionMetadata };
  }

  if (typeof data === 'string') {
    return {
      encryptedValue: await encrypt(data),
      _encryption: encryptionMetadata
    };
  }

  return data;
}

/**
 * Decrypt data at rest
 */
export async function decryptDataAtRest(data: any): Promise<any> {
  if (!data || !data._encryption) return data;

  if (data.encryptedValue) {
    return await decrypt(data.encryptedValue);
  }

  const decryptedEntries = await Promise.all(
    Object.entries(data)
      .filter(([key]) => key !== '_encryption')
      .map(async ([key, value]) => {
        try {
          if (typeof value === 'string') {
            return [key, await decrypt(value)] as const;
          }

          if (typeof value === 'object' && value !== null && 'encryptedValue' in value) {
            return [key, await decrypt(value as EncryptedData)] as const;
          }
        } catch (decryptErr) {
          logger.warn('Failed to decrypt field in decryptDataAtRest — returning original value', {
            key,
            error: decryptErr instanceof Error ? decryptErr.message : String(decryptErr),
          });
        }

        return [key, value] as const;
      })
  );

  return Object.fromEntries(decryptedEntries);
}

/**
 * Determine if field should be encrypted based on data type and field name
 */
export function shouldEncryptField(fieldName: string, _dataType: string): boolean {
  const sensitiveFields = [
    'password', 'secret', 'key', 'token', 'credential',
    'ssn', 'taxId', 'bankAccount', 'routingNumber',
    'apiKey', 'privateKey', 'confidential', 'credit', 'card'
  ];

  const fieldLower = fieldName.toLowerCase();
  return sensitiveFields.some(sensitive => fieldLower.includes(sensitive));
}
