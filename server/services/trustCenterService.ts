import { db } from "../db";
import {
  cloudFiles,
  companyProfiles,
  documents,
  type TrustCenterNda,
} from "@shared/schema";
import { eq, and, or, inArray, isNull } from "drizzle-orm";
import { objectStorageService } from "./objectStorageService";
import { auditService, RiskLevel } from "./auditService";
import { AppError } from "../utils/errorHandling";
import { PDFDocument, StandardFonts, rgb, degrees } from "pdf-lib";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { logger } from "../utils/logger";
import { storage } from "../storage";

const EPHEMERAL_PDF_DIR = path.join(os.tmpdir(), "cyberdocgen-trust-center");
const EPHEMERAL_PDF_TTL_MS = 10 * 60 * 1000; // 10 minutes
const ALLOWED_TRUST_CENTER_POLICY_STATUSES = ["approved", "published"] as const;

/**
 * Sanitize text to WinAnsi-encodable characters so pdf-lib StandardFonts
 * never throw HTTP 500 on Unicode bullets, arrows, or emoji (BE-M06).
 */
function sanitizeWinAnsiText(input: string): string {
  const normalized = input
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2022/g, "*")
    .replace(/\u2192/g, "->")
    .replace(/\u2264/g, "<=")
    .replace(/\u2265/g, ">=");

  let out = "";
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code <= 0xff)) {
      out += normalized.charAt(i);
    } else {
      out += " ";
    }
  }
  return out;
}

export interface TrustCenterDownloadResult {
  filePath: string;
  fileName: string;
  buffer: Buffer;
  cleanup: () => Promise<void>;
}

export class TrustCenterService {
  private getNdaSigningSecret(): string {
    const configured =
      process.env.DATA_INTEGRITY_SECRET ||
      process.env.AUDIT_LOG_SECRET ||
      process.env.ENCRYPTION_KEY;
    if (configured && configured.length >= 16) {
      return configured;
    }
    return "CyberDocGenTrustCenterNDASecret-DevFallback";
  }

  /**
   * Best-effort cleanup of expired per-request watermarked PDF temp files (CRM-04).
   */
  private async pruneStaleTempPdfs(): Promise<void> {
    try {
      const entries = await fs.promises.readdir(EPHEMERAL_PDF_DIR);
      const cutoff = Date.now() - EPHEMERAL_PDF_TTL_MS;
      await Promise.allSettled(
        entries.map(async (entry) => {
          const fullPath = path.join(EPHEMERAL_PDF_DIR, entry);
          const stat = await fs.promises.stat(fullPath);
          if (stat.mtimeMs < cutoff) {
            await fs.promises.unlink(fullPath);
          }
        })
      );
    } catch {
      // Directory may not exist yet; safe to ignore
    }
  }

  /**
   * Apply buyer-specific NDA watermark directly in memory without mutating
   * shared `cloud_files` / `pdf_security_settings` records or shared disk paths (CRM-04, DM-H6).
   */
  private async watermarkPdfBuffer(sourceBuffer: Buffer, watermarkText: string): Promise<Buffer> {
    const safeWatermark = sanitizeWinAnsiText(watermarkText);
    const pdfDoc = await PDFDocument.load(sourceBuffer, { ignoreEncryption: true });
    const font = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const pages = pdfDoc.getPages();

    for (const page of pages) {
      const { width, height } = page.getSize();
      const fontSize = Math.max(10, Math.min(18, Math.floor(width / 42)));
      const textWidth = font.widthOfTextAtSize(safeWatermark, fontSize);

      page.drawText(safeWatermark, {
        x: Math.max(24, (width - textWidth * 0.7) / 2),
        y: height / 2,
        size: fontSize,
        font,
        color: rgb(0.55, 0.55, 0.55),
        opacity: 0.25,
        rotate: degrees(35),
      });
    }

    const watermarkedBytes = await pdfDoc.save({ useObjectStreams: false });
    return Buffer.from(watermarkedBytes);
  }

  /**
   * List all security documents available in the trust center (DM-C4 fix).
   */
  async getTrustCenterDocuments(organizationId: string) {
    if (!organizationId || !organizationId.trim()) {
      throw new AppError("Organization context is required", 403, "ORGANIZATION_REQUIRED");
    }

    const files = await db
      .select()
      .from(cloudFiles)
      .where(and(eq(cloudFiles.organizationId, organizationId), eq(cloudFiles.fileType, "pdf")));

    // DM-C4: Query companyProfiles by `companyProfiles.organizationId` (was erroneously `cloudFiles.organizationId`)
    const orgProfiles = await db
      .select({ id: companyProfiles.id })
      .from(companyProfiles)
      .where(eq(companyProfiles.organizationId, organizationId));

    const profileIds = orgProfiles.map((p) => p.id);

    const orgScopeCondition =
      profileIds.length > 0
        ? or(
            eq(documents.organizationId, organizationId),
            inArray(documents.companyProfileId, profileIds)
          )
        : eq(documents.organizationId, organizationId);

    const policies = await db
      .select()
      .from(documents)
      .where(
        and(
          orgScopeCondition,
          inArray(documents.status, [...ALLOWED_TRUST_CENTER_POLICY_STATUSES]),
          isNull(documents.deletedAt)
        )
      );

    return {
      files: files.map((f) => ({
        id: f.id,
        name: f.fileName,
        type: "file",
        size: f.fileSize,
        category: f.category,
        updatedAt: f.updatedAt,
      })),
      policies: policies.map((p) => ({
        id: p.id,
        name: p.title,
        type: "policy",
        size: p.content.length,
        category: p.category,
        updatedAt: p.updatedAt,
      })),
    };
  }

  /**
   * Ingest and cryptographically sign an NDA for a buyer
   */
  async signNda(data: {
    organizationId: string;
    fullName: string;
    email: string;
    companyName: string;
  }): Promise<TrustCenterNda> {
    const { organizationId, fullName, email, companyName } = data;

    const signaturePayload = `${organizationId}|${email.toLowerCase().trim()}|${companyName}|${Date.now()}`;
    const signatureHash = crypto
      .createHmac("sha256", this.getNdaSigningSecret())
      .update(signaturePayload)
      .digest("hex");

    const nda = await storage.createTrustCenterNda({
      organizationId,
      fullName,
      email,
      companyName,
      signatureHash,
      status: "active",
    });

    logger.info("[TrustCenterService] NDA signed successfully", {
      organizationId,
      ndaId: nda.id,
      companyName,
    });
    return nda;
  }

  /**
   * Verify whether a buyer has an active, signed NDA
   */
  async checkNdaStatus(
    organizationId: string,
    email: string
  ): Promise<TrustCenterNda | undefined> {
    return await storage.getTrustCenterNdaByEmail(organizationId, email);
  }

  /**
   * Retrieve a file or policy, apply buyer-specific watermarking into an ephemeral
   * Buffer & per-request UUID temp file (CRM-04), without mutating unrelated DB rows (DM-H6),
   * and without leaking internal file paths in error messages (EHR-06).
   */
  async secureAndDownloadFile(params: {
    organizationId: string;
    ndaId: string;
    targetId: string;
    targetType: "file" | "policy";
    ipAddress?: string;
  }): Promise<TrustCenterDownloadResult> {
    const { organizationId, ndaId, targetId, targetType, ipAddress } = params;

    if (!organizationId || !organizationId.trim()) {
      throw new AppError("Organization context is required", 403, "ORGANIZATION_REQUIRED");
    }

    const nda = await storage.getTrustCenterNda(ndaId, organizationId);
    if (!nda || nda.organizationId !== organizationId || nda.status !== "active") {
      throw new AppError("Active NDA is required to download secure documents", 403, "NDA_REQUIRED");
    }

    let sourceBuffer: Buffer;
    let fileName: string;
    let verifiedCloudFileId: string | null = null;

    if (targetType === "file") {
      const fileRecord = await db.query.cloudFiles.findFirst({
        where: and(
          eq(cloudFiles.id, targetId),
          eq(cloudFiles.organizationId, organizationId)
        ),
      });
      if (!fileRecord) {
        throw new AppError("Requested document file was not found", 404, "FILE_NOT_FOUND");
      }

      fileName = fileRecord.fileName;
      verifiedCloudFileId = fileRecord.id;

      const storageRes = await objectStorageService.downloadFileAsBytes(fileRecord.filePath);
      if (storageRes.success && storageRes.data) {
        sourceBuffer = Buffer.isBuffer(storageRes.data)
          ? storageRes.data
          : Buffer.from(storageRes.data);
      } else {
        // Confine fallback read strictly to the uploads directory (never arbitrary cwd paths)
        const uploadsRoot = path.resolve(process.cwd(), "uploads");
        const safeCandidate = path.resolve(uploadsRoot, path.basename(fileRecord.filePath));
        const rel = path.relative(uploadsRoot, safeCandidate);
        const isInsideUploads =
          !rel.startsWith("..") && !path.isAbsolute(rel);

        if (isInsideUploads) {
          try {
            sourceBuffer = await fs.promises.readFile(safeCandidate);
          } catch {
            // EHR-06: Never leak `fileRecord.filePath` in client-facing error messages
            logger.error("[TrustCenterService] Source file missing in storage and uploads", {
              organizationId,
              fileId: fileRecord.id,
            });
            throw new AppError(
              "Requested security document is temporarily unavailable",
              404,
              "FILE_UNAVAILABLE"
            );
          }
        } else {
          logger.error("[TrustCenterService] Source file unavailable in storage", {
            organizationId,
            fileId: fileRecord.id,
          });
          throw new AppError(
            "Requested security document is temporarily unavailable",
            404,
            "FILE_UNAVAILABLE"
          );
        }
      }
    } else {
      // BE-H08: Filter out soft-deleted and unapproved/draft policies, and fail closed when organizationId is null/empty
      const policyRecord = await db.query.documents.findFirst({
        where: and(eq(documents.id, targetId), isNull(documents.deletedAt)),
      });
      if (
        !policyRecord ||
        policyRecord.deletedAt != null ||
        !policyRecord.status ||
        !(ALLOWED_TRUST_CENTER_POLICY_STATUSES as readonly string[]).includes(policyRecord.status)
      ) {
        throw new AppError("Policy document not found", 404, "DOCUMENT_NOT_FOUND");
      }

      // Verify tenant ownership for policy download — fail closed when organizationId is null/empty
      let policyOrgId = policyRecord.organizationId?.trim() || null;
      if (!policyOrgId && policyRecord.companyProfileId) {
        const profile = await db.query.companyProfiles.findFirst({
          where: eq(companyProfiles.id, policyRecord.companyProfileId),
        });
        policyOrgId = profile?.organizationId?.trim() || null;
      }
      if (!policyOrgId || policyOrgId !== organizationId) {
        throw new AppError("Policy document not found", 404, "DOCUMENT_NOT_FOUND");
      }

      const safeTitle = policyRecord.title.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
      fileName = `${safeTitle || "policy"}.pdf`;

      const pdfDoc = await PDFDocument.create();
      let page = pdfDoc.addPage();
      const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
      const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

      const { width, height } = page.getSize();

      page.drawText(sanitizeWinAnsiText(policyRecord.title), {
        x: 50,
        y: height - 50,
        size: 20,
        font: boldFont,
      });

      page.drawText(
        sanitizeWinAnsiText(`Framework: ${policyRecord.framework} | Category: ${policyRecord.category}`),
        {
          x: 50,
          y: height - 75,
          size: 10,
          font,
        }
      );

      const safeContent = sanitizeWinAnsiText(policyRecord.content);
      const textLines = safeContent.split("\n").flatMap((line) => {
        const words = line.split(" ");
        const linesArr: string[] = [];
        let curLine = "";
        for (const w of words) {
          if (font.widthOfTextAtSize(`${curLine} ${w}`, 10) > width - 100) {
            linesArr.push(curLine.trim());
            curLine = w;
          } else {
            curLine += curLine ? ` ${w}` : w;
          }
        }
        if (curLine) linesArr.push(curLine.trim());
        return linesArr;
      });

      let currentY = height - 120;
      for (const line of textLines) {
        if (currentY < 50) {
          page = pdfDoc.addPage();
          currentY = height - 50;
        }
        page.drawText(line, {
          x: 50,
          y: currentY,
          size: 10,
          font,
        });
        currentY -= 15;
      }

      sourceBuffer = Buffer.from(await pdfDoc.save());
    }

    // Stamp buyer-specific watermark into an isolated ephemeral buffer (CRM-04)
    const watermarkText = `RESTRICTED - FOR ${nda.companyName.toUpperCase()} ONLY - ${nda.fullName.toUpperCase()} (${nda.email})`;
    const watermarkedBuffer = await this.watermarkPdfBuffer(sourceBuffer, watermarkText);

    // Write to per-request UUID temp file for safe concurrent streaming (no shared filename overwrite)
    await fs.promises.mkdir(EPHEMERAL_PDF_DIR, { recursive: true });
    const ephemeralPath = path.join(EPHEMERAL_PDF_DIR, `${crypto.randomUUID()}.pdf`);
    await fs.promises.writeFile(ephemeralPath, watermarkedBuffer);

    // Best-effort prune old ephemeral files in background
    this.pruneStaleTempPdfs().catch(() => {});

    // Record download transaction cleanly without mutating or borrowing unrelated `cloud_files` rows (DM-H6)
    if (verifiedCloudFileId) {
      await storage.createTrustCenterDownload({
        ndaId: nda.id,
        fileId: verifiedCloudFileId,
        ipAddress: ipAddress || "unknown",
      });
    } else {
      await auditService.logAuditEvent({
        organizationId,
        action: "download",
        resourceType: "trust_center_policy",
        resourceId: targetId,
        ipAddress: ipAddress || "unknown",
        riskLevel: RiskLevel.LOW,
        additionalContext: {
          ndaId: nda.id,
          companyName: nda.companyName,
          fileName,
        },
      });
    }

    logger.info("[TrustCenterService] Watermarked PDF prepared for download", {
      organizationId,
      ndaId: nda.id,
      targetType,
      targetId,
    });

    const cleanup = async () => {
      await fs.promises.unlink(ephemeralPath).catch(() => {});
    };

    return {
      filePath: ephemeralPath,
      fileName,
      buffer: watermarkedBuffer,
      cleanup,
    };
  }
}

export const trustCenterService = new TrustCenterService();
