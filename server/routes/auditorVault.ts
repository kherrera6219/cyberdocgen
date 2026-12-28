/**
 * Auditor Vault & WebAuthn Sign-Off API Routes (SEC-C11, SEC-H09, SEC-H12)
 */

import { Router, Response } from "express";
import { z } from "zod";
import { isAuthenticated, getRequiredUserId } from "../replitAuth";
import {
  requireOrganization,
  getDocumentWithOrgCheck,
  type MultiTenantRequest,
} from "../middleware/multiTenant";
import {
  secureHandler,
  validateInput,
  ValidationError,
  NotFoundError,
  getClientIp,
} from "../utils/errorHandling";
import { storage } from "../storage";
import { auditService, AuditAction, RiskLevel } from "../services/auditService";
import { auditorVaultService, type AuditorVaultData } from "../services/auditorVaultService";
import {
  webauthnSignoffService,
  type DocumentSignaturePayload,
} from "../services/webauthnSignoffService";

const vaultExportRequestSchema = z.object({
  documentId: z.string().trim().min(1, "documentId is required").max(128),
  version: z.string().trim().max(32).optional(),
  evidence: z.array(z.any()).max(500).optional(),
  controls: z.array(z.any()).max(500).optional(),
  signatures: z.array(z.any()).max(100).optional(),
});

const vaultSignRequestSchema = z.object({
  documentId: z.string().trim().min(1, "documentId is required").max(128),
  version: z.string().trim().min(1, "version is required").max(32),
  content: z.string().optional(),
  signatureHex: z.string().trim().min(2, "signatureHex is required").max(4096),
  signerRole: z.string().trim().max(128).optional(),
  algorithm: z.enum(["ES256", "RS256"]).optional().default("ES256"),
  publicKeyPem: z.string().trim().max(8192).optional(),
  challenge: z.string().trim().max(256).optional(),
});

function sanitizeHeaderFilename(raw: string): string {
  const cleaned = String(raw || "document").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
  return cleaned || "document";
}

export function registerAuditorVaultRoutes(app: Router) {
  const router = Router();

  /**
   * POST /api/auditor-vault/export
   * Generates a self-contained, CSP-hardened HTML auditor review package.
   * SEC-C11: Loads authoritative document metadata & organization name from DB after
   * verifying document ownership against `req.organizationId` (never blindly trusts raw req.body).
   */
  router.post(
    "/export",
    isAuthenticated,
    requireOrganization,
    validateInput(vaultExportRequestSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const body = req.body as z.infer<typeof vaultExportRequestSchema>;

      const { document: dbDocument, authorized } = await getDocumentWithOrgCheck(
        body.documentId,
        organizationId
      );
      if (!authorized || !dbDocument) {
        throw new NotFoundError("Document not found");
      }

      const org = await storage.getOrganization(organizationId);
      const authoritativeVaultData: AuditorVaultData = {
        documentId: dbDocument.id,
        documentTitle: dbDocument.title,
        framework: dbDocument.framework,
        version: body.version || String(dbDocument.version ?? "1"),
        organizationName: org?.name || "Organization",
        generatedAt: new Date().toISOString(),
        contentMarkdown: dbDocument.content || "",
        signatures: Array.isArray(body.signatures) ? body.signatures : [],
        evidence: Array.isArray(body.evidence) ? body.evidence : [],
        controls: Array.isArray(body.controls) ? body.controls : [],
      };

      const html = auditorVaultService.generateStandaloneVaultHtml(authoritativeVaultData);
      const safeDocId = sanitizeHeaderFilename(dbDocument.id);

      await auditService.logAuditEvent({
        userId,
        organizationId,
        action: AuditAction.DATA_EXPORT,
        resourceType: "auditor_vault",
        resourceId: dbDocument.id,
        ipAddress: getClientIp(req),
        userAgent: req.get("User-Agent"),
        riskLevel: RiskLevel.MEDIUM,
        additionalContext: {
          framework: dbDocument.framework,
          version: authoritativeVaultData.version,
        },
      });

      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="auditor-vault-${safeDocId}.html"`);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.send(html);
    })
  );

  /**
   * POST /api/auditor-vault/sign
   * Verifies a cryptographic WebAuthn / ECDSA / RSA signature against a registered passkey
   * or supplied public key before issuing a signed manifest (SEC-H12).
   */
  router.post(
    "/sign",
    isAuthenticated,
    requireOrganization,
    validateInput(vaultSignRequestSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response) => {
      const organizationId = req.organizationId!;
      const userId = getRequiredUserId(req);
      const {
        documentId,
        version,
        content,
        signatureHex,
        signerRole,
        algorithm,
        publicKeyPem,
        challenge,
      } = req.body as z.infer<typeof vaultSignRequestSchema>;

      const { document: dbDocument, authorized } = await getDocumentWithOrgCheck(
        documentId,
        organizationId
      );
      if (!authorized || !dbDocument) {
        throw new NotFoundError("Document not found");
      }

      const authoritativeContent = content || dbDocument.content || "";
      const contentHash = webauthnSignoffService.computeDocumentHash(
        authoritativeContent,
        dbDocument.id,
        version
      );

      const userRecord = await storage.getUser(userId);
      const payload: DocumentSignaturePayload = {
        documentId: dbDocument.id,
        version,
        contentHash,
        signerUserId: userId,
        signerEmail: userRecord?.email || (req.user as any)?.email || "approver@cyberdocgen.local",
        signerRole: signerRole || "Chief Information Security Officer",
        timestamp: new Date().toISOString(),
        ...(challenge ? { challenge } : {}),
      };

      let manifest;
      try {
        manifest = await webauthnSignoffService.verifyAndCreateSignatureManifest(
          payload,
          signatureHex,
          algorithm,
          publicKeyPem
        );
      } catch (err) {
        throw new ValidationError(
          err instanceof Error ? err.message : "Cryptographic signature verification failed",
          { code: "SIGNATURE_VERIFICATION_FAILED" }
        );
      }

      await auditService.logAuditEvent({
        userId,
        organizationId,
        action: AuditAction.UPDATE,
        resourceType: "document_signoff",
        resourceId: dbDocument.id,
        ipAddress: getClientIp(req),
        userAgent: req.get("User-Agent"),
        riskLevel: RiskLevel.HIGH,
        additionalContext: {
          signatureId: manifest.signatureId,
          version,
          algorithm: manifest.algorithm,
          verified: manifest.verified,
          verificationMethod: manifest.verificationMethod,
        },
      });

      res.status(201).json({
        success: true,
        data: manifest,
      });
    })
  );

  app.use("/api/auditor-vault", router);
}
