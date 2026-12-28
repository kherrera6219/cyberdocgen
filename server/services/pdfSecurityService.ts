import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { PDFDocument, rgb, StandardFonts, degrees } from 'pdf-lib';
import { eq } from 'drizzle-orm';
import { db } from '../db';
import { pdfSecuritySettings, cloudFiles } from '@shared/schema';
import { encryptionService, DataClassification } from './encryption';
import { auditService, AuditAction, RiskLevel } from './auditService';
import { logger } from '../utils/logger';

export interface PDFSecurityConfig {
  fileId: string;
  organizationId: string;
  createdBy: string;

  // Password protection (note: pdf-lib does not apply PDF stream encryption)
  userPassword?: string;
  ownerPassword?: string;

  // Permissions
  allowPrinting?: boolean;
  allowCopying?: boolean;
  allowModifying?: boolean;
  allowAnnotations?: boolean;
  allowFormFilling?: boolean;
  allowAssembly?: boolean;
  allowDegradedPrinting?: boolean;

  // Encryption
  encryptionLevel?: 'NONE_WATERMARK_ONLY' | 'RC4_40' | 'RC4_128' | 'AES128' | 'AES256';
  keyLength?: 0 | 40 | 128 | 256;

  // Watermark
  watermark?: {
    enabled: boolean;
    text: string;
    opacity: number;
    position: 'center' | 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right';
  };
}

export interface PDFProcessingResult {
  success: boolean;
  securedFileUrl?: string;
  securedBuffer?: Buffer;
  originalFileSize: number;
  securedFileSize: number;
  securityFeatures: {
    passwordProtected: boolean;
    permissionsRestricted: boolean;
    watermarkApplied: boolean;
    encryptionLevel: string;
  };
}

const EPHEMERAL_PDF_TTL_MS = 60 * 60 * 1000; // 1 hour

function sanitizeFileIdSegment(fileId: string): string {
  return fileId.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export class PDFSecurityService {
  private readonly UPLOAD_DIR = './uploads/secured-pdfs';

  constructor() {
    this.ensureUploadDirectorySync();
  }

  /**
   * Apply PDF watermarking and generate a per-request isolated PDF output.
   *
   * Security note (SEC-H12 / CMP-H07): `pdf-lib` does NOT support native PDF AES-256
   * password encryption. This service honestly reports `encryptionLevel: 'NONE_WATERMARK_ONLY'`
   * and `passwordProtected: false` rather than falsely claiming AES-256 encryption.
   *
   * Concurrency note (CRM-04): Writes to a unique per-request UUID filename (never a static
   * `${fileId}-secured.pdf`) and returns `securedBuffer` so concurrent buyers never overwrite each other.
   */
  async securePDF(
    fileBuffer: Buffer,
    config: PDFSecurityConfig
  ): Promise<PDFProcessingResult> {
    try {
      const cloudFile = await db.query.cloudFiles.findFirst({
        where: eq(cloudFiles.id, config.fileId),
      });

      if (!cloudFile) {
        throw new Error('Original file metadata not found');
      }

      const pdfDoc = await PDFDocument.load(fileBuffer);
      const watermarkApplied = Boolean(config.watermark?.enabled);

      if (config.watermark?.enabled) {
        await this.addWatermark(pdfDoc, config.watermark);
      }

      if (config.userPassword || config.ownerPassword) {
        logger.warn(
          'PDF password/AES encryption requested, but pdf-lib only supports watermarking; outputting unencrypted watermarked PDF with encryptionLevel=NONE_WATERMARK_ONLY',
          { fileId: config.fileId }
        );
      }

      pdfDoc.setSubject(watermarkApplied ? 'Watermarked by CyberDocGen' : 'Processed by CyberDocGen');
      pdfDoc.setKeywords(watermarkApplied ? ['watermarked', 'cyberdocgen'] : ['cyberdocgen']);

      const securedBytes = await pdfDoc.save({ useObjectStreams: false });
      const securedBuffer = Buffer.from(securedBytes);

      // Unique per-request output filename prevents concurrent buyers from overwriting one another (CRM-04)
      await this.ensureUploadDirectoryAsync();
      const safeFileId = sanitizeFileIdSegment(config.fileId);
      const securedFilePath = path.join(
        this.UPLOAD_DIR,
        `${safeFileId}-${crypto.randomUUID()}-secured.pdf`
      );

      await fs.promises.writeFile(securedFilePath, securedBuffer);

      // Opportunistically purge stale ephemeral secured PDFs older than 1 hour
      void this.cleanupStaleEphemeralFiles();

      const effectiveEncryptionLevel = 'NONE_WATERMARK_ONLY';

      await db.update(cloudFiles)
        .set({
          isSecurityLocked: watermarkApplied,
          securityLevel: effectiveEncryptionLevel,
          updatedAt: new Date(),
        })
        .where(eq(cloudFiles.id, config.fileId));

      await this.savePDFSecuritySettings(config, securedFilePath, effectiveEncryptionLevel);

      await auditService.logAuditEvent({
        userId: config.createdBy,
        organizationId: config.organizationId,
        action: AuditAction.UPDATE,
        resourceType: 'pdf_security',
        resourceId: config.fileId,
        ipAddress: '127.0.0.1',
        riskLevel: watermarkApplied ? RiskLevel.LOW : RiskLevel.MEDIUM,
        additionalContext: {
          encryptionLevel: effectiveEncryptionLevel,
          passwordProtected: false,
          watermark: watermarkApplied,
        },
      });

      logger.info('PDF watermark processing completed', {
        fileId: config.fileId,
        originalSize: fileBuffer.length,
        securedSize: securedBuffer.length,
        encryptionLevel: effectiveEncryptionLevel,
      });

      return {
        success: true,
        securedFileUrl: securedFilePath,
        securedBuffer,
        originalFileSize: fileBuffer.length,
        securedFileSize: securedBuffer.length,
        securityFeatures: {
          passwordProtected: false,
          permissionsRestricted: false,
          watermarkApplied,
          encryptionLevel: effectiveEncryptionLevel,
        },
      };
    } catch (error: any) {
      logger.error('Failed to secure PDF', {
        fileId: config.fileId,
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Add watermark to PDF document
   */
  private async addWatermark(
    pdfDoc: PDFDocument,
    watermarkConfig: NonNullable<PDFSecurityConfig['watermark']>
  ): Promise<void> {
    try {
      const pages = pdfDoc.getPages();
      const font = await pdfDoc.embedFont(StandardFonts.Helvetica);

      const watermarkColor = rgb(0.7, 0.7, 0.7);
      const fontSize = 24;
      const opacity = watermarkConfig.opacity;

      for (const page of pages) {
        const { width, height } = page.getSize();
        const textWidth = font.widthOfTextAtSize(watermarkConfig.text, fontSize);
        const textHeight = font.heightAtSize(fontSize);

        let x: number;
        let y: number;

        switch (watermarkConfig.position) {
          case 'top-left':
            x = 50;
            y = height - textHeight - 50;
            break;
          case 'top-right':
            x = width - textWidth - 50;
            y = height - textHeight - 50;
            break;
          case 'bottom-left':
            x = 50;
            y = textHeight + 50;
            break;
          case 'bottom-right':
            x = width - textWidth - 50;
            y = textHeight + 50;
            break;
          case 'center':
          default:
            x = (width - textWidth) / 2;
            y = (height - textHeight) / 2;
            break;
        }

        page.drawText(watermarkConfig.text, {
          x,
          y,
          size: fontSize,
          font,
          color: watermarkColor,
          opacity,
        });

        if (watermarkConfig.position === 'center') {
          page.drawText(watermarkConfig.text, {
            x: width / 2 - textWidth / 2,
            y: height / 2 - textHeight / 2,
            size: fontSize * 1.5,
            font,
            color: watermarkColor,
            opacity: opacity * 0.5,
            rotate: degrees(30),
          });
        }
      }

      logger.info('Watermark applied to PDF', {
        pages: pages.length,
        position: watermarkConfig.position,
        opacity: watermarkConfig.opacity,
      });
    } catch (error: any) {
      logger.error('Failed to add watermark to PDF', {
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Save PDF security settings to database (honestly reflecting watermark-only posture)
   */
  private async savePDFSecuritySettings(
    config: PDFSecurityConfig,
    securedFilePath: string,
    effectiveEncryptionLevel: string
  ): Promise<void> {
    try {
      const userPasswordEncrypted = config.userPassword
        ? JSON.stringify(await encryptionService.encryptSensitiveField(config.userPassword, DataClassification.RESTRICTED))
        : null;

      const ownerPasswordEncrypted = config.ownerPassword
        ? JSON.stringify(await encryptionService.encryptSensitiveField(config.ownerPassword, DataClassification.RESTRICTED))
        : null;

      await db.insert(pdfSecuritySettings).values({
        fileId: config.fileId,
        organizationId: config.organizationId,
        createdBy: config.createdBy,
        hasUserPassword: false,
        hasOwnerPassword: false,
        userPasswordEncrypted,
        ownerPasswordEncrypted,
        allowPrinting: config.allowPrinting || false,
        allowCopying: config.allowCopying || false,
        allowModifying: config.allowModifying || false,
        allowAnnotations: config.allowAnnotations || false,
        allowFormFilling: config.allowFormFilling || false,
        allowAssembly: config.allowAssembly || false,
        allowDegradedPrinting: config.allowDegradedPrinting || false,
        encryptionLevel: effectiveEncryptionLevel,
        keyLength: 0,
        hasWatermark: !!config.watermark?.enabled,
        watermarkText: config.watermark?.text,
        watermarkOpacity: config.watermark?.opacity?.toString(),
        watermarkPosition: config.watermark?.position || 'center',
      }).onConflictDoUpdate({
        target: [pdfSecuritySettings.fileId],
        set: {
          hasUserPassword: false,
          hasOwnerPassword: false,
          userPasswordEncrypted,
          ownerPasswordEncrypted,
          allowPrinting: config.allowPrinting || false,
          allowCopying: config.allowCopying || false,
          allowModifying: config.allowModifying || false,
          allowAnnotations: config.allowAnnotations || false,
          allowFormFilling: config.allowFormFilling || false,
          allowAssembly: config.allowAssembly || false,
          allowDegradedPrinting: config.allowDegradedPrinting || false,
          encryptionLevel: effectiveEncryptionLevel,
          keyLength: 0,
          hasWatermark: !!config.watermark?.enabled,
          watermarkText: config.watermark?.text,
          watermarkOpacity: config.watermark?.opacity?.toString(),
          watermarkPosition: config.watermark?.position || 'center',
          updatedAt: new Date(),
        },
      });

      logger.info('PDF security settings saved', {
        fileId: config.fileId,
        securedFilePath,
        encryptionLevel: effectiveEncryptionLevel,
      });
    } catch (error: any) {
      logger.error('Failed to save PDF security settings', {
        fileId: config.fileId,
        error: error.message,
      });
      throw error;
    }
  }

  /**
   * Get PDF security settings
   */
  async getPDFSecuritySettings(fileId: string) {
    return db.query.pdfSecuritySettings.findFirst({
      where: eq(pdfSecuritySettings.fileId, fileId),
    });
  }

  /**
   * Remove PDF security settings, delete generated disk artifacts, and reset cloudFiles.isSecurityLocked (DM-H5).
   */
  async removePDFSecurity(fileId: string, userId: string): Promise<boolean> {
    try {
      const settings = await this.getPDFSecuritySettings(fileId);
      if (!settings) {
        return false;
      }

      // Delete any generated secured PDF files on disk for this fileId
      await this.deleteSecuredFilesOnDisk(fileId);

      // Delete settings row
      await db.delete(pdfSecuritySettings)
        .where(eq(pdfSecuritySettings.fileId, fileId));

      // Reset security lock flag on cloudFiles
      if (typeof db.update === 'function') {
        await db.update(cloudFiles)
          .set({
            isSecurityLocked: false,
            securityLevel: null,
            updatedAt: new Date(),
          })
          .where(eq(cloudFiles.id, fileId));
      }

      await auditService.logAuditEvent({
        userId,
        action: AuditAction.DELETE,
        resourceType: 'pdf_security_removed',
        resourceId: fileId,
        ipAddress: '127.0.0.1',
        riskLevel: RiskLevel.MEDIUM,
        additionalContext: {
          previousEncryption: settings.encryptionLevel,
          hadWatermark: settings.hasWatermark,
        },
      });

      logger.info('PDF security settings and artifacts removed', { fileId, userId });
      return true;
    } catch (error: any) {
      logger.error('Failed to remove PDF security settings', {
        fileId,
        userId,
        error: error.message,
      });
      throw error;
    }
  }

  private async deleteSecuredFilesOnDisk(fileId: string): Promise<void> {
    try {
      if (typeof fs.promises?.readdir !== 'function' || typeof fs.promises?.unlink !== 'function') {
        return;
      }
      const safeFileId = sanitizeFileIdSegment(fileId);
      const entries = await fs.promises.readdir(this.UPLOAD_DIR);
      const matches = entries.filter(
        (name) =>
          name === `${safeFileId}-secured.pdf` ||
          (name.startsWith(`${safeFileId}-`) && name.endsWith('-secured.pdf'))
      );

      await Promise.all(
        matches.map(async (name) => {
          try {
            await fs.promises.unlink(path.join(this.UPLOAD_DIR, name));
          } catch {
            // Ignore already-deleted files
          }
        })
      );
    } catch {
      // Directory may not exist or fs may be mocked in unit tests
    }
  }

  async cleanupStaleEphemeralFiles(maxAgeMs: number = EPHEMERAL_PDF_TTL_MS): Promise<number> {
    let deleted = 0;
    try {
      if (
        typeof fs.promises?.readdir !== 'function' ||
        typeof fs.promises?.stat !== 'function' ||
        typeof fs.promises?.unlink !== 'function'
      ) {
        return 0;
      }
      const entries = await fs.promises.readdir(this.UPLOAD_DIR);
      const cutoff = Date.now() - maxAgeMs;
      for (const entry of entries) {
        if (!entry.endsWith('-secured.pdf')) continue;
        const fullPath = path.join(this.UPLOAD_DIR, entry);
        try {
          const st = await fs.promises.stat(fullPath);
          if (st.mtimeMs < cutoff) {
            await fs.promises.unlink(fullPath);
            deleted++;
          }
        } catch {
          // Ignore races with concurrent cleanup
        }
      }
    } catch {
      // Ignore missing directory
    }
    return deleted;
  }

  private ensureUploadDirectorySync(): void {
    try {
      if (!fs.existsSync(this.UPLOAD_DIR)) {
        fs.mkdirSync(this.UPLOAD_DIR, { recursive: true });
        logger.info('Created secured PDF upload directory', { path: this.UPLOAD_DIR });
      }
    } catch {
      // Best-effort at constructor time; retried asynchronously on save
    }
  }

  private async ensureUploadDirectoryAsync(): Promise<void> {
    try {
      if (typeof fs.promises?.mkdir === 'function') {
        await fs.promises.mkdir(this.UPLOAD_DIR, { recursive: true });
      } else if (!fs.existsSync(this.UPLOAD_DIR)) {
        fs.mkdirSync(this.UPLOAD_DIR, { recursive: true });
      }
    } catch {
      // Ignore if directory already exists or mocked
    }
  }
}

export const pdfSecurityService = new PDFSecurityService();
