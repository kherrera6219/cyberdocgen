import { db } from "../db";
import { cloudFiles, cloudIntegrations, companyProfiles } from "@shared/schema";
import { eq, and } from "drizzle-orm";
import { objectStorageService } from "./objectStorageService";
import { aiOrchestrator } from "./aiOrchestrator";
import { AppError } from "../utils/errorHandling";
import { createHash } from "crypto";
import * as path from "path";
import { logger } from "../utils/logger";
import { sanitizeFilename } from "../utils/validation";
import { runInTransaction } from "../repositories/utils";
import { z } from "zod";

const loadOptional = <T>(name: string): T | null => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require(name) as T;
  } catch {
    logger.warn(
      `[Ingestion] Optional dependency '${name}' not installed — ${name} extraction will be unavailable`
    );
    return null;
  }
};

const pdfParse = loadOptional<(buffer: Buffer) => Promise<{ text: string }>>("pdf-parse");
const mammoth = loadOptional<{
  extractRawText: (opts: { buffer: Buffer }) => Promise<{ value: string }>;
}>("mammoth");
const ExcelJS = loadOptional<any>("exceljs");

// Supported file types for ingestion
const SUPPORTED_TYPES = [".pdf", ".docx", ".xlsx", ".png", ".jpg", ".jpeg", ".txt"];

// Maximum file size: 50 MB
const MAX_FILE_BYTES = 50 * 1024 * 1024;

// Cache small extracted texts inline (<= 100 KB) in `cloud_files.extracted_text`
const INLINE_TEXT_THRESHOLD = 100 * 1024;

type CloudFileProcessingStatus =
  | "pending"
  | "extracting"
  | "indexing"
  | "analyzing"
  | "completed"
  | "failed";

const ExtractedProfileSchema = z
  .object({
    companyName: z.string().optional(),
    industry: z.string().optional(),
    companySize: z.string().optional(),
    headquarters: z.string().optional(),
    businessApplications: z.string().optional(),
    dataClassification: z.string().optional(),
    cloudInfrastructure: z.array(z.string()).optional(),
    complianceFrameworks: z.array(z.string()).optional(),
  })
  .partial();

type ExtractedProfile = z.infer<typeof ExtractedProfileSchema>;

export class IngestionService {
  /**
   * Process a new file upload: Validate -> Hash -> Store -> Transactional DB Record -> Async Processing
   *
   * Hardening applied:
   * - DM-H5: Wraps `cloudIntegrations` + `cloudFiles` inserts in `db.transaction()` with
   *   compensating `objectStorageService.deleteObject()` cleanup on DB failure.
   * - DM-H6: Strictly typed Drizzle columns (`extractedText`, valid `processingStatus` enum).
   * - DM-H8: Releases binary buffer immediately after text extraction before slow AI calls.
   */
  async ingestFile(data: {
    organizationId: string;
    userId: string;
    snapshotId: string;
    file: Buffer;
    fileName: string;
    category: "Company Profile" | "Product & System" | "Security Program" | "Evidence";
  }) {
    const { organizationId, userId, snapshotId, file, fileName, category } = data;

    const safeFileName = sanitizeFilename(path.basename(fileName));

    // 1. Validate file type (allowlist)
    const ext = path.extname(safeFileName).toLowerCase();
    if (!SUPPORTED_TYPES.includes(ext)) {
      throw new AppError(
        `Unsupported file type: ${ext}. Allowed: ${SUPPORTED_TYPES.join(", ")}`,
        400,
        "INVALID_FILE_TYPE"
      );
    }

    // 2. Validate file size
    if (file.length > MAX_FILE_BYTES) {
      throw new AppError(
        `File too large: ${(file.length / 1024 / 1024).toFixed(1)} MB. Maximum: 50 MB`,
        413,
        "FILE_TOO_LARGE"
      );
    }

    // 3. Compute SHA-256 hash for integrity
    const fileHash = createHash("sha256").update(file).digest("hex");

    // 4. Build canonical storage path
    const sanitizedCategory = category.replace(/[^a-zA-Z0-9]/g, "_").toLowerCase();
    const storagePath = `data/docs/${snapshotId}/source/${sanitizedCategory}/${safeFileName}`;

    // 5. Upload to object storage
    const upload = await objectStorageService.uploadFileFromBytes(
      safeFileName,
      file,
      path.dirname(storagePath)
    );
    if (!upload.success) {
      throw new AppError(upload.error || "Failed to upload evidence file", 500, "STORAGE_ERROR");
    }

    // 6. Atomically create/resolve manual integration + cloud_files row;
    //    compensate by deleting the uploaded blob if the DB transaction fails (DM-H5).
    let record: typeof cloudFiles.$inferSelect;
    try {
      record = await runInTransaction(db, async (tx) => {
        const existingIntegrations = await tx
          .select()
          .from(cloudIntegrations)
          .where(
            and(
              eq(cloudIntegrations.organizationId, organizationId),
              eq(cloudIntegrations.userId, userId),
              eq(cloudIntegrations.provider, "manual")
            )
          )
          .limit(1);

        let integrationRecord = existingIntegrations[0];
        if (!integrationRecord) {
          const [newIntegration] = await tx
            .insert(cloudIntegrations)
            .values({
              organizationId,
              userId,
              provider: "manual",
              providerUserId: "manual-upload",
              displayName: "Manual Upload",
              email: "manual@local",
              accessTokenEncrypted: "none",
              isActive: true,
            })
            .returning();
          integrationRecord = newIntegration;
        }

        const [insertedFile] = await tx
          .insert(cloudFiles)
          .values({
            organizationId,
            integrationId: integrationRecord.id,
            providerFileId: storagePath,
            fileName: safeFileName,
            filePath: storagePath,
            fileType: ext.replace(".", ""),
            fileSize: file.length,
            mimeType: this.getMimeType(ext),
            snapshotId,
            category,
            fileHash,
            processingStatus: "pending",
            permissions: { canView: true, canEdit: false, canDownload: true, canShare: false },
            metadata: {
              createdBy: userId,
              version: "1.0",
              tags: [category.toLowerCase().replace(/[^a-z0-9]+/g, "_")],
              description: `Classification: ${this.getDataClassification(category)}`,
            },
          })
          .returning();

        return insertedFile;
      });
    } catch (dbErr) {
      logger.error("[Ingestion] DB transaction failed after blob upload; cleaning up orphan blob", {
        storagePath,
        error: dbErr instanceof Error ? dbErr.message : String(dbErr),
      });
      await objectStorageService.deleteObject(storagePath).catch((cleanupErr) => {
        logger.warn("[Ingestion] Compensating blob cleanup failed", {
          storagePath,
          error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        });
      });
      throw dbErr;
    }

    // 7. Trigger async processing (fire-and-forget — never throws to caller)
    this.triggerProcessing(record.id, file, safeFileName, category, organizationId).catch(
      async (err) => {
        logger.error(`[Ingestion] Background processing failed for file ${record.id}`, {
          error: err instanceof Error ? err.message : String(err),
        });
        try {
          await this.updateStatus(record.id, "failed");
        } catch (statusErr) {
          logger.error(`[Ingestion] Failed to mark file ${record.id} as failed`, {
            error: statusErr instanceof Error ? statusErr.message : String(statusErr),
          });
        }
      }
    );

    return record;
  }

  /**
   * Background processing workflow:
   *   Extract Text -> Release Buffer -> Inline Cache -> Analyze Profile -> Complete
   */
  async triggerProcessing(
    fileId: string,
    fileBuffer: Buffer,
    fileName: string,
    category: string,
    organizationId: string
  ): Promise<void> {
    logger.info(`[Ingestion] Starting processing for file ${fileId} (${fileName})`);

    // --- Stage 1: Text Extraction ---
    await this.updateStatus(fileId, "extracting");
    let workingBuffer: Buffer | null = fileBuffer;
    let extractedText = "";

    try {
      extractedText = await this.extractText(workingBuffer, path.extname(fileName).toLowerCase());
      logger.info(`[Ingestion] Text extraction complete for ${fileId}: ${extractedText.length} chars`);
    } catch (err) {
      logger.warn(`[Ingestion] Text extraction failed for ${fileId}`, {
        error: err instanceof Error ? err.message : String(err),
      });
      workingBuffer = null;
      // DM-H6: Use valid schema enum `'failed'` instead of non-enum `'text_extraction_failed'` / `'completed_partial'`
      await this.finalizeWithStatus(fileId, "failed");
      return;
    } finally {
      // DM-H8: Release reference to large binary buffer before entering slow AI calls
      workingBuffer = null;
    }

    // Cache small texts inline in `cloud_files.extracted_text` (canonical schema column)
    if (extractedText.length > 0 && extractedText.length <= INLINE_TEXT_THRESHOLD) {
      await db
        .update(cloudFiles)
        .set({
          extractedText,
          processingStatus: "indexing",
          updatedAt: new Date(),
        })
        .where(eq(cloudFiles.id, fileId));
    } else {
      await this.updateStatus(fileId, "indexing");
    }

    // --- Stage 2: AI Profile Analysis ---
    await this.updateStatus(fileId, "analyzing");
    if (["Company Profile", "Security Program"].includes(category) && extractedText.length > 100) {
      try {
        await this.mergeProfileFromText(extractedText, category, organizationId);
        logger.info(`[Ingestion] Profile merge complete for org ${organizationId} from file ${fileId}`);
      } catch (err) {
        logger.warn(`[Ingestion] Profile analysis failed for ${fileId}, continuing`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // --- Stage 3: Complete ---
    await this.finalizeWithStatus(fileId, "completed");
    logger.info(`[Ingestion] Processing completed for ${fileId}`);
  }

  private async extractText(buffer: Buffer, ext: string): Promise<string> {
    try {
      switch (ext) {
        case ".pdf": {
          if (!pdfParse) throw new Error("pdf-parse is not installed");
          const data = await pdfParse(buffer);
          return data.text.trim();
        }
        case ".docx": {
          if (!mammoth) throw new Error("mammoth is not installed");
          const result = await mammoth.extractRawText({ buffer });
          return result.value.trim();
        }
        case ".txt": {
          return buffer.toString("utf-8").trim();
        }
        case ".xlsx":
          return this.extractSpreadsheetText(buffer);
        case ".png":
        case ".jpg":
        case ".jpeg": {
          logger.info(`[Ingestion] Skipping text extraction for image file (${ext}) — OCR not available`);
          return "";
        }
        default: {
          logger.warn(`[Ingestion] No text extractor for extension: ${ext}`);
          return "";
        }
      }
    } catch (err) {
      logger.error(`[Ingestion] Text extraction error for ext=${ext}`, {
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  private async extractSpreadsheetText(buffer: Buffer): Promise<string> {
    if (!ExcelJS) throw new Error("exceljs is not installed");

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);

    const sheets = workbook.worksheets
      .map((worksheet: any) => {
        const lines: string[] = [];
        const maxColumns = worksheet.actualColumnCount || 0;

        worksheet.eachRow({ includeEmpty: false }, (row: any) => {
          const width = Math.max(maxColumns, row.cellCount || 0);
          const cells = Array.from({ length: width }, (_, index) =>
            this.serializeSpreadsheetCell(row.getCell(index + 1).value)
          );

          lines.push(cells.join("\t").trimEnd());
        });

        const body = lines.filter(Boolean).join("\n").trim();
        if (!body) {
          return "";
        }

        return `[Sheet: ${worksheet.name}]\n${body}`;
      })
      .filter(Boolean);

    return sheets.join("\n\n").trim();
  }

  private serializeSpreadsheetCell(value: unknown): string {
    if (value == null) return "";
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) {
      return value.map((item) => this.serializeSpreadsheetCell(item)).join(", ");
    }

    if (typeof value === "object") {
      const record = value as Record<string, unknown>;
      if (typeof record.text === "string") return record.text;
      if (Array.isArray(record.richText)) {
        return record.richText
          .map((segment) =>
            segment && typeof segment === "object" && "text" in segment && typeof segment.text === "string"
              ? segment.text
              : ""
          )
          .join("");
      }
      if ("result" in record) return this.serializeSpreadsheetCell(record.result);
      if (typeof record.hyperlink === "string") return record.hyperlink;
      if (typeof record.formula === "string") return record.formula;
      return JSON.stringify(record);
    }

    return String(value);
  }

  private async mergeProfileFromText(
    text: string,
    category: string,
    organizationId: string
  ): Promise<void> {
    const trimmedText = text.slice(0, 12000);

    const prompt = `You are a compliance data extraction assistant. Extract structured company profile information from the following ${category} document excerpt.

Respond ONLY with a valid JSON object matching this schema (omit any fields you cannot determine):
{
  "companyName": "string or null",
  "industry": "string or null",
  "companySize": "string (e.g. '501-1000') or null",
  "headquarters": "string (city, country) or null",
  "businessApplications": "string or null",
  "dataClassification": "one of: public, internal, confidential, restricted",
  "cloudInfrastructure": ["array", "of", "cloud", "providers"] or null,
  "complianceFrameworks": ["array", "of", "framework", "names"] or null
}

Document excerpt:
---
${trimmedText}
---`;

    let rawJson: string;
    try {
      const guardrailedResult = await aiOrchestrator.generateContent({
        prompt,
        model: "claude-sonnet-4-6",
        enableGuardrails: true,
      });
      if (guardrailedResult.blocked) {
        logger.warn("[Ingestion] AI guardrails blocked profile extraction");
        return;
      }
      rawJson = guardrailedResult.result.content;
    } catch (err) {
      logger.error("[Ingestion] AI call failed during profile extraction", {
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }

    let parsed: ExtractedProfile;
    try {
      const jsonMatch = rawJson.match(/\{[\s\S]*\}/);
      if (!jsonMatch) throw new Error("No JSON object found in AI response");
      parsed = ExtractedProfileSchema.parse(JSON.parse(jsonMatch[0]));
    } catch (err) {
      logger.warn("[Ingestion] AI profile response failed validation, skipping merge", {
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const updates: Partial<typeof companyProfiles.$inferInsert> = {};
    if (parsed.companyName) updates.companyName = parsed.companyName;
    if (parsed.industry) updates.industry = parsed.industry;
    if (parsed.companySize) updates.companySize = parsed.companySize;
    if (parsed.headquarters) updates.headquarters = parsed.headquarters;
    if (parsed.businessApplications) updates.businessApplications = parsed.businessApplications;
    if (parsed.dataClassification) updates.dataClassification = parsed.dataClassification;
    if (parsed.cloudInfrastructure?.length) {
      updates.cloudInfrastructure = parsed.cloudInfrastructure;
    }
    if (parsed.complianceFrameworks?.length) {
      updates.complianceFrameworks = parsed.complianceFrameworks;
    }

    if (Object.keys(updates).length === 0) {
      logger.info("[Ingestion] No extractable profile fields found in document");
      return;
    }

    updates.updatedAt = new Date();
    const result = await db
      .update(companyProfiles)
      .set(updates)
      .where(eq(companyProfiles.organizationId, organizationId))
      .returning({ id: companyProfiles.id });

    if (result.length === 0) {
      logger.info(`[Ingestion] No company profile found for org ${organizationId} — skipping profile merge`);
    } else {
      logger.info(`[Ingestion] Merged ${Object.keys(updates).length - 1} profile fields for org ${organizationId}`);
    }
  }

  private async finalizeWithStatus(
    fileId: string,
    status: CloudFileProcessingStatus
  ): Promise<void> {
    await this.updateStatus(fileId, status);
  }

  private async updateStatus(fileId: string, status: CloudFileProcessingStatus): Promise<void> {
    await db
      .update(cloudFiles)
      .set({
        processingStatus: status,
        updatedAt: new Date(),
      })
      .where(eq(cloudFiles.id, fileId));
  }

  private getMimeType(ext: string): string {
    const mimeTypeMap = new Map<string, string>([
      [".pdf", "application/pdf"],
      [".docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
      [".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
      [".png", "image/png"],
      [".jpg", "image/jpeg"],
      [".jpeg", "image/jpeg"],
      [".txt", "text/plain"],
    ]);
    return mimeTypeMap.get(ext) || "application/octet-stream";
  }

  private getDataClassification(
    category: string
  ): "public" | "internal" | "confidential" | "restricted" {
    const normalized = category.toLowerCase();
    if (normalized.includes("security")) return "restricted";
    if (normalized.includes("evidence")) return "confidential";
    return "internal";
  }
}

export const ingestionService = new IngestionService();
