import { db } from "../db";
import { evidenceSnapshots, cloudFiles } from "@shared/schema";
import { eq, and } from "drizzle-orm";
import { objectStorageService } from "./objectStorageService";
import { AppError } from "../utils/errorHandling";
import { logger } from "../utils/logger";
import {
  createIntegrityEnvelope,
  stableStringify,
  type IntegrityEnvelope,
  verifyIntegrityEnvelope,
} from "../utils/dataIntegrity";
import { runInTransaction } from "../repositories/utils";
import { ZipArchive } from "archiver";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import pLimit from "p-limit";
import { Readable, Transform } from "stream";

interface SnapshotManifestFile {
  id: string;
  name: string;
  path: string;
  hash: string | null;
  category: string | null;
  classification: "public" | "internal" | "confidential" | "restricted";
  size: number | null;
  createdAt: Date | null;
}

interface SnapshotManifestData {
  snapshotId: string;
  organizationId: string;
  generatedAt: string;
  fileCount: number;
  files: SnapshotManifestFile[];
}

export interface SnapshotManifest extends SnapshotManifestData {
  integrity: IntegrityEnvelope;
}

export interface SnapshotVerificationResult {
  valid: boolean;
  hashValid: boolean;
  hmacValid: boolean;
  checkedFiles: number;
  fileHashMismatches: string[];
  manifestGeneratedAt?: string;
}

interface EvidencePackageResult {
  packagePath: string;
  packageFilename: string;
  includedFiles: number;
  verification: SnapshotVerificationResult;
}

const STREAM_CONCURRENCY = 4;

export class SnapshotService {
  private getManifestStoragePath(snapshotId: string): string {
    return `data/docs/${snapshotId}/MANIFEST.json`;
  }

  private classifyFile(
    category: string | null
  ): "public" | "internal" | "confidential" | "restricted" {
    const normalized = (category || "").toLowerCase();
    if (normalized.includes("security")) return "restricted";
    if (normalized.includes("evidence")) return "confidential";
    return "internal";
  }

  private createManifestData(
    snapshotId: string,
    organizationId: string,
    files: Array<any>
  ): SnapshotManifestData {
    return {
      snapshotId,
      organizationId,
      generatedAt: new Date().toISOString(),
      fileCount: files.length,
      files: files.map((f: any) => ({
        id: f.id,
        name: f.fileName,
        path: f.filePath,
        hash: f.fileHash || null,
        category: f.category || null,
        classification: this.classifyFile(f.category || null),
        size: f.fileSize || null,
        createdAt: f.createdAt || null,
      })),
    };
  }

  private createSignedManifest(manifestData: SnapshotManifestData): SnapshotManifest {
    const canonicalPayload = stableStringify(manifestData);
    return {
      ...manifestData,
      integrity: createIntegrityEnvelope(canonicalPayload),
    };
  }

  /**
   * Open a readable stream for a stored object (falls back to Readable.from(Buffer) if stream unsupported).
   */
  private async openObjectStream(storagePath: string): Promise<Readable | null> {
    if (typeof objectStorageService.downloadAsStream === "function") {
      const streamRes = await objectStorageService.downloadAsStream(storagePath);
      if (streamRes.success && streamRes.data) {
        return streamRes.data as Readable;
      }
    }

    const bytesRes = await objectStorageService.downloadFileAsBytes(storagePath);
    if (!bytesRes.success || !bytesRes.data) {
      return null;
    }
    const buf = Buffer.isBuffer(bytesRes.data) ? bytesRes.data : Buffer.from(bytesRes.data);
    return Readable.from([buf]);
  }

  /**
   * Compute SHA-256 of a readable stream without buffering the entire payload in memory (DM-H8).
   */
  private hashStream(stream: Readable): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash("sha256");
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("end", () => resolve(hash.digest("hex")));
      stream.on("error", (err) => reject(err));
    });
  }

  /**
   * Create a new evidence snapshot (Audit bucket)
   */
  async createSnapshot(organizationId: string, name: string) {
    const [snapshot] = await db
      .insert(evidenceSnapshots)
      .values({
        organizationId,
        name,
        status: "open",
      })
      .returning();
    return snapshot;
  }

  /**
   * DM-H5: Lock a snapshot inside a DB transaction using a `FOR UPDATE` row lock
   * so concurrent uploads/locks cannot race during manifest sealing.
   * Performs compensating manifest deletion if the DB commit fails.
   */
  async lockSnapshot(snapshotId: string, organizationId: string) {
    const manifestPath = this.getManifestStoragePath(snapshotId);
    let manifestUploaded = false;

    try {
      return await runInTransaction(db, async (tx) => {
        const snapshotQuery = tx
          .select()
          .from(evidenceSnapshots)
          .where(
            and(
              eq(evidenceSnapshots.id, snapshotId),
              eq(evidenceSnapshots.organizationId, organizationId)
            )
          );

        const lockedRows =
          typeof (snapshotQuery as any).for === "function"
            ? await (snapshotQuery as any).for("update")
            : await snapshotQuery;

        const snapshot = lockedRows[0];
        if (!snapshot) {
          throw new AppError("Snapshot not found", 404, "NOT_FOUND");
        }

        if (snapshot.status === "locked") {
          throw new AppError("Snapshot is already locked", 400, "BAD_REQUEST");
        }

        const files = await tx
          .select()
          .from(cloudFiles)
          .where(
            and(
              eq(cloudFiles.snapshotId, snapshotId),
              eq(cloudFiles.organizationId, organizationId)
            )
          );

        const manifest = this.createSignedManifest(
          this.createManifestData(snapshotId, organizationId, files)
        );

        const upload = await objectStorageService.uploadFileFromBytes(
          "MANIFEST.json",
          Buffer.from(JSON.stringify(manifest, null, 2)),
          `data/docs/${snapshotId}`
        );
        if (!upload.success) {
          throw new AppError(
            upload.error || "Failed to persist snapshot manifest",
            500,
            "STORAGE_ERROR"
          );
        }
        manifestUploaded = true;
        logger.info("Snapshot manifest persisted", { snapshotId, manifestPath });

        const [updatedSnapshot] = await tx
          .update(evidenceSnapshots)
          .set({
            status: "locked",
            lockedAt: new Date(),
          })
          .where(eq(evidenceSnapshots.id, snapshotId))
          .returning();

        return updatedSnapshot;
      });
    } catch (err) {
      if (manifestUploaded) {
        await objectStorageService.deleteObject(manifestPath).catch((cleanupErr) => {
          logger.warn("Compensating cleanup of snapshot manifest failed", {
            snapshotId,
            manifestPath,
            error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          });
        });
      }
      throw err;
    }
  }

  /**
   * Generate a manifest of all files in the snapshot
   */
  async generateManifest(snapshotId: string, organizationId: string) {
    const files = await db
      .select()
      .from(cloudFiles)
      .where(
        and(eq(cloudFiles.snapshotId, snapshotId), eq(cloudFiles.organizationId, organizationId))
      );

    const manifestData = this.createManifestData(snapshotId, organizationId, files);
    return this.createSignedManifest(manifestData);
  }

  async getManifest(snapshotId: string, organizationId: string): Promise<SnapshotManifest> {
    const [snapshot] = await db
      .select()
      .from(evidenceSnapshots)
      .where(
        and(
          eq(evidenceSnapshots.id, snapshotId),
          eq(evidenceSnapshots.organizationId, organizationId)
        )
      )
      .limit(1);

    if (!snapshot) {
      throw new AppError("Snapshot not found", 404, "NOT_FOUND");
    }

    const download = await objectStorageService.downloadFileAsBytes(
      this.getManifestStoragePath(snapshotId)
    );
    if (!download.success || !download.data) {
      throw new AppError(download.error || "Snapshot manifest not found", 404, "NOT_FOUND");
    }

    try {
      return JSON.parse(Buffer.from(download.data).toString("utf8")) as SnapshotManifest;
    } catch (error) {
      logger.error("Failed to parse snapshot manifest", {
        snapshotId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new AppError("Snapshot manifest is invalid", 500, "INVALID_MANIFEST");
    }
  }

  /**
   * Stream-verify manifest & all file hashes with bounded concurrency (`pLimit(4)`).
   */
  async verifyManifest(
    snapshotId: string,
    organizationId: string
  ): Promise<SnapshotVerificationResult> {
    const manifest = await this.getManifest(snapshotId, organizationId);
    const { integrity, ...manifestData } = manifest;

    if (!integrity) {
      return {
        valid: false,
        hashValid: false,
        hmacValid: false,
        checkedFiles: 0,
        fileHashMismatches: [],
        manifestGeneratedAt: manifest.generatedAt,
      };
    }

    const manifestVerification = verifyIntegrityEnvelope(stableStringify(manifestData), integrity);
    const fileHashMismatches: string[] = [];
    let checkedFiles = 0;

    const limit = pLimit(STREAM_CONCURRENCY);
    await Promise.all(
      (manifest.files || []).map((file) =>
        limit(async () => {
          if (!file.hash || !file.path) return;

          const stream = await this.openObjectStream(file.path);
          if (!stream) {
            fileHashMismatches.push(`${file.name}:missing`);
            return;
          }

          try {
            const actualHash = await this.hashStream(stream);
            checkedFiles += 1;
            if (actualHash !== file.hash) {
              fileHashMismatches.push(`${file.name}:hash_mismatch`);
            }
          } catch {
            fileHashMismatches.push(`${file.name}:read_error`);
          }
        })
      )
    );

    return {
      valid: manifestVerification.valid && fileHashMismatches.length === 0,
      hashValid: manifestVerification.hashValid,
      hmacValid: manifestVerification.hmacValid,
      checkedFiles,
      fileHashMismatches,
      manifestGeneratedAt: manifest.generatedAt,
    };
  }

  /**
   * PS-H9, DM-H8, DM-M8: Single-pass streaming ZIP packaging with simultaneous SHA-256
   * verification tee and bounded concurrency (`pLimit(4)`).
   * - Eliminates downloading every file twice.
   * - Prefixes archived filenames with `${file.id}_${safeName}` to prevent silent overwrites.
   */
  async packageSnapshotEvidence(
    snapshotId: string,
    organizationId: string,
    options?: { includeSourceFiles?: boolean }
  ): Promise<EvidencePackageResult> {
    const includeSourceFiles = options?.includeSourceFiles ?? false;
    const manifest = await this.getManifest(snapshotId, organizationId);
    const { integrity, ...manifestData } = manifest;

    const manifestVerification = integrity
      ? verifyIntegrityEnvelope(stableStringify(manifestData), integrity)
      : { valid: false, hashValid: false, hmacValid: false };

    const fileHashMismatches: string[] = [];
    let checkedFiles = 0;
    let includedFiles = 0;

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const packageFilename = `evidence-package-${snapshotId}-${timestamp}.zip`;
    const packageFolder = `data/docs/${snapshotId}/packages`;
    const tempDir = path.join(os.tmpdir(), "cyberdocgen-snapshot-packages");
    await fs.promises.mkdir(tempDir, { recursive: true });
    const tempZipPath = path.join(tempDir, `${crypto.randomUUID()}.zip`);

    try {
      const output = fs.createWriteStream(tempZipPath);
      const archive = new ZipArchive({ zlib: { level: 6 } });

      const archiveDone = new Promise<void>((resolve, reject) => {
        output.on("close", () => resolve());
        output.on("error", reject);
        archive.on("error", reject);
      });

      archive.pipe(output);
      archive.append(Buffer.from(JSON.stringify(manifest, null, 2), "utf8"), {
        name: "manifest.json",
      });

      const limit = pLimit(STREAM_CONCURRENCY);

      if (includeSourceFiles) {
        // Stage each file stream ONCE into a temp file while hashing (bounded concurrency = 4),
        // then stream into archiver so we never double-download and never buffer all files in RAM.
        const stagedFiles: Array<{ tempPath: string; archiveName: string }> = [];

        try {
          await Promise.all(
            (manifest.files || []).map((file) =>
              limit(async () => {
                if (!file.path) return;

                const sourceStream = await this.openObjectStream(file.path);
                if (!sourceStream) {
                  if (file.hash) {
                    fileHashMismatches.push(`${file.name}:missing`);
                  }
                  return;
                }

                const stagedPath = path.join(tempDir, `${crypto.randomUUID()}.part`);
                const hash = crypto.createHash("sha256");

                const hashTee = new Transform({
                  transform(chunk, _encoding, callback) {
                    hash.update(chunk);
                    callback(null, chunk);
                  },
                });

                await new Promise<void>((resolve, reject) => {
                  const dest = fs.createWriteStream(stagedPath);
                  sourceStream.on("error", reject);
                  hashTee.on("error", reject);
                  dest.on("error", reject);
                  dest.on("finish", resolve);
                  sourceStream.pipe(hashTee).pipe(dest);
                });

                const actualHash = hash.digest("hex");
                if (file.hash) {
                  checkedFiles += 1;
                  if (actualHash !== file.hash) {
                    fileHashMismatches.push(`${file.name}:hash_mismatch`);
                  }
                }

                // DM-M8: Prefix with `${file.id}_` so duplicate filenames never collide/overwrite
                const safeName = path
                  .basename(file.name || file.path)
                  .replace(/[^a-zA-Z0-9._-]/g, "_");
                stagedFiles.push({
                  tempPath: stagedPath,
                  archiveName: `files/${file.id}_${safeName}`,
                });
              })
            )
          );

          for (const staged of stagedFiles) {
            archive.file(staged.tempPath, { name: staged.archiveName });
            includedFiles += 1;
          }

          const verification: SnapshotVerificationResult = {
            valid: manifestVerification.valid && fileHashMismatches.length === 0,
            hashValid: manifestVerification.hashValid,
            hmacValid: manifestVerification.hmacValid,
            checkedFiles,
            fileHashMismatches,
            manifestGeneratedAt: manifest.generatedAt,
          };

          archive.append(Buffer.from(JSON.stringify(verification, null, 2), "utf8"), {
            name: "verification.json",
          });

          await archive.finalize();
          await archiveDone;

          const zipBuffer = await fs.promises.readFile(tempZipPath);
          const upload = await objectStorageService.uploadFileFromBytes(
            packageFilename,
            zipBuffer,
            packageFolder
          );
          if (!upload.success || !upload.path) {
            throw new AppError(
              upload.error || "Failed to persist evidence package",
              500,
              "STORAGE_ERROR"
            );
          }

          logger.info("Evidence package generated (single-pass streaming)", {
            snapshotId,
            packagePath: upload.path,
            includeSourceFiles,
            includedFiles,
          });

          return {
            packagePath: upload.path,
            packageFilename,
            includedFiles,
            verification,
          };
        } finally {
          await Promise.allSettled(
            stagedFiles.map((s) => fs.promises.unlink(s.tempPath))
          );
        }
      } else {
        // Metadata/verification-only package: single-pass streaming hash verification with pLimit(4)
        await Promise.all(
          (manifest.files || []).map((file) =>
            limit(async () => {
              if (!file.hash || !file.path) return;
              const stream = await this.openObjectStream(file.path);
              if (!stream) {
                fileHashMismatches.push(`${file.name}:missing`);
                return;
              }
              try {
                const actualHash = await this.hashStream(stream);
                checkedFiles += 1;
                if (actualHash !== file.hash) {
                  fileHashMismatches.push(`${file.name}:hash_mismatch`);
                }
              } catch {
                fileHashMismatches.push(`${file.name}:read_error`);
              }
            })
          )
        );

        const verification: SnapshotVerificationResult = {
          valid: manifestVerification.valid && fileHashMismatches.length === 0,
          hashValid: manifestVerification.hashValid,
          hmacValid: manifestVerification.hmacValid,
          checkedFiles,
          fileHashMismatches,
          manifestGeneratedAt: manifest.generatedAt,
        };

        archive.append(Buffer.from(JSON.stringify(verification, null, 2), "utf8"), {
          name: "verification.json",
        });

        await archive.finalize();
        await archiveDone;

        const zipBuffer = await fs.promises.readFile(tempZipPath);
        const upload = await objectStorageService.uploadFileFromBytes(
          packageFilename,
          zipBuffer,
          packageFolder
        );
        if (!upload.success || !upload.path) {
          throw new AppError(
            upload.error || "Failed to persist evidence package",
            500,
            "STORAGE_ERROR"
          );
        }

        logger.info("Evidence package generated (verification-only)", {
          snapshotId,
          packagePath: upload.path,
          includeSourceFiles,
          includedFiles,
        });

        return {
          packagePath: upload.path,
          packageFilename,
          includedFiles,
          verification,
        };
      }
    } finally {
      await fs.promises.unlink(tempZipPath).catch(() => {});
    }
  }

  /**
   * Get all snapshots for an organization
   */
  async getSnapshots(organizationId: string) {
    return db
      .select()
      .from(evidenceSnapshots)
      .where(eq(evidenceSnapshots.organizationId, organizationId))
      .orderBy(evidenceSnapshots.createdAt);
  }
}

export const snapshotService = new SnapshotService();
