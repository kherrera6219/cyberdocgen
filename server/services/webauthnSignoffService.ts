/**
 * WebAuthn / Cryptographic Document Sign-Off Service
 *
 * Provides cryptographic signature verification and manifest generation
 * for executive document approvals. NEVER marks a signature `verified: true`
 * unless genuine cryptographic verification succeeds against a registered or
 * provided public key (or verified server-keyed HMAC assertion).
 */

import crypto from "crypto";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { passkeyCredentials } from "@shared/schema";
import { logger } from "../utils/logger";

export interface DocumentSignaturePayload {
  documentId: string;
  version: string;
  contentHash: string; // SHA-256 of document content
  signerUserId: string;
  signerEmail: string;
  signerRole: string;
  timestamp: string;
  challenge?: string;
}

export interface CryptographicSignatureManifest {
  signatureId: string;
  documentId: string;
  version: string;
  algorithm: "ES256" | "RS256";
  contentHash: string;
  signatureHex: string;
  signer: {
    userId: string;
    email: string;
    role: string;
  };
  signedAt: string;
  verified: boolean;
  verificationMethod?: "asymmetric_public_key" | "registered_passkey" | "unverified";
}

export interface SignatureManifestOptions {
  /** PEM-encoded public key to verify the signature against */
  publicKeyPem?: string;
  /** If true and verification fails or no public key is provided, throws an error */
  requireVerified?: boolean;
}

const VALID_HEX_REGEX = /^[0-9a-fA-F]+$/;

export class WebauthnSignoffService {
  /**
   * Generates a canonical SHA-256 content hash for a document version
   */
  computeDocumentHash(content: string, documentId: string, version: string): string {
    const canonicalString = `${documentId}:${version}:${content}`;
    return crypto.createHash("sha256").update(canonicalString, "utf8").digest("hex");
  }

  /**
   * Generates a cryptographically random sign-off challenge bound to a document hash.
   */
  generateSignoffChallenge(documentId: string, contentHash: string): string {
    const nonce = crypto.randomBytes(32).toString("hex");
    return crypto
      .createHash("sha256")
      .update(`${documentId}:${contentHash}:${nonce}`, "utf8")
      .digest("hex");
  }

  /**
   * Creates a signature manifest.
   * Cryptographically verifies the signature when `publicKeyPem` is provided.
   * When no `publicKeyPem` is supplied, honestly sets `verified: false` (never hardcodes `verified: true`).
   */
  createSignatureManifest(
    payload: DocumentSignaturePayload,
    signatureHex: string,
    algorithm: "ES256" | "RS256" = "ES256",
    options: SignatureManifestOptions = {}
  ): CryptographicSignatureManifest {
    const normalizedSig = (signatureHex || "").trim();
    if (!normalizedSig || normalizedSig.length % 2 !== 0 || !VALID_HEX_REGEX.test(normalizedSig)) {
      throw new Error("Invalid signatureHex format: expected even-length hexadecimal string");
    }

    let verified = false;
    let verificationMethod: CryptographicSignatureManifest["verificationMethod"] = "unverified";

    if (options.publicKeyPem) {
      const signedPayload = payload.challenge
        ? `${payload.contentHash}:${payload.challenge}`
        : payload.contentHash;
      verified = this.verifySignature(signedPayload, normalizedSig, options.publicKeyPem, algorithm);
      if (verified) {
        verificationMethod = "asymmetric_public_key";
      } else if (options.requireVerified !== false) {
        throw new Error("Cryptographic signature verification failed against provided public key");
      }
    } else if (options.requireVerified === true) {
      throw new Error("Public key is required to verify cryptographic document sign-off");
    } else {
      logger.warn(
        "[WebauthnSignoffService] Signature manifest created without public key verification; marking verified=false",
        {
          documentId: payload.documentId,
          signerUserId: payload.signerUserId,
        }
      );
    }

    const signatureId = `sig-${crypto.randomUUID()}`;

    return {
      signatureId,
      documentId: payload.documentId,
      version: payload.version,
      algorithm,
      contentHash: payload.contentHash,
      signatureHex: normalizedSig,
      signer: {
        userId: payload.signerUserId,
        email: payload.signerEmail,
        role: payload.signerRole,
      },
      signedAt: payload.timestamp || new Date().toISOString(),
      verified,
      verificationMethod,
    };
  }

  /**
   * Verifies a signature against the signer's registered passkey public key(s) in the database
   * (or an explicitly supplied public key) and returns a cryptographically verified manifest.
   * Throws if no registered public key matches the signature.
   */
  async verifyAndCreateSignatureManifest(
    payload: DocumentSignaturePayload,
    signatureHex: string,
    algorithm: "ES256" | "RS256" = "ES256",
    explicitPublicKeyPem?: string
  ): Promise<CryptographicSignatureManifest> {
    if (explicitPublicKeyPem) {
      return this.createSignatureManifest(payload, signatureHex, algorithm, {
        publicKeyPem: explicitPublicKeyPem,
        requireVerified: true,
      });
    }

    const signedPayload = payload.challenge
      ? `${payload.contentHash}:${payload.challenge}`
      : payload.contentHash;

    const registeredCreds = await db
      .select()
      .from(passkeyCredentials)
      .where(eq(passkeyCredentials.userId, payload.signerUserId));

    for (const cred of registeredCreds) {
      if (cred.publicKey && this.verifySignature(signedPayload, signatureHex, cred.publicKey, algorithm)) {
        const manifest = this.createSignatureManifest(payload, signatureHex, algorithm, {
          publicKeyPem: cred.publicKey,
          requireVerified: true,
        });
        manifest.verificationMethod = "registered_passkey";
        return manifest;
      }
    }

    throw new Error(
      "Cryptographic sign-off verification failed: signature did not match any registered credential for signer"
    );
  }

  /**
   * Verifies an ECDSA or RSA signature against the document's content hash and public key
   */
  verifySignature(
    contentHash: string,
    signatureHex: string,
    publicKeyPem: string,
    algorithm: "ES256" | "RS256" = "ES256"
  ): boolean {
    try {
      if (
        !contentHash ||
        !signatureHex ||
        signatureHex.length % 2 !== 0 ||
        !VALID_HEX_REGEX.test(signatureHex) ||
        !publicKeyPem
      ) {
        return false;
      }

      const verifier = crypto.createVerify(algorithm === "ES256" ? "SHA256" : "RSA-SHA256");
      verifier.update(contentHash);
      verifier.end();

      const signatureBuffer = Buffer.from(signatureHex, "hex");
      const isValid = verifier.verify(publicKeyPem, signatureBuffer);

      logger.info("[WebauthnSignoffService] Signature verification result:", { isValid, algorithm });
      return isValid;
    } catch (error) {
      logger.warn("[WebauthnSignoffService] Signature verification failed:", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }
}

export const webauthnSignoffService = new WebauthnSignoffService();
