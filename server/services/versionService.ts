import { db } from "../db";
import { storage } from "../storage";
import {
  documents,
  documentVersions,
  type InsertDocumentVersion,
  type DocumentVersion,
} from "@shared/schema";
import { eq, sql } from "drizzle-orm";
import { logger } from "../utils/logger";
import * as crypto from "crypto";

export interface CreateVersionData {
  documentId: string;
  title: string;
  content: string;
  changes?: string;
  changeType?: "major" | "minor" | "patch";
  createdBy: string;
}

export interface VersionComparison {
  version1: any;
  version2: any;
  diff: {
    added: string[];
    removed: string[];
    modified: string[];
  };
}

function canUseDbTransaction(): boolean {
  try {
    return typeof (db as any).transaction === "function";
  } catch {
    return false;
  }
}

class VersionService {
  private calculateChecksum(content: string): string {
    return crypto.createHash("sha256").update(content, "utf8").digest("hex");
  }

  private calculateFileSize(content: string): number {
    return Buffer.byteLength(content, "utf8");
  }

  /**
   * DM-C2: Atomically compute `MAX(version_number) + 1`, insert `document_versions`,
   * and update `documents` inside a single database transaction with a row-level lock
   * on the parent document (`FOR UPDATE`) so concurrent version creations never collide.
   */
  async createVersion(data: CreateVersionData): Promise<DocumentVersion> {
    try {
      const fileSize = this.calculateFileSize(data.content);
      const checksum = this.calculateChecksum(data.content);
      const changeType = data.changeType || "minor";

      if (canUseDbTransaction()) {
        const version = await db.transaction(async (tx) => {
          // Lock the parent document row to serialize concurrent version number allocation
          const lockedRows = await tx
            .select()
            .from(documents)
            .where(eq(documents.id, data.documentId))
            .for("update");

          const doc = lockedRows[0];
          if (!doc) {
            throw new Error("Document not found");
          }

          const [maxRow] = await tx
            .select({
              maxVersion: sql<number>`COALESCE(MAX(${documentVersions.versionNumber}), 0)::int`,
            })
            .from(documentVersions)
            .where(eq(documentVersions.documentId, data.documentId));

          const nextVersionNumber = Number(maxRow?.maxVersion ?? 0) + 1;

          const [inserted] = await tx
            .insert(documentVersions)
            .values({
              documentId: data.documentId,
              organizationId: doc.organizationId ?? null,
              versionNumber: nextVersionNumber,
              title: data.title,
              content: data.content,
              changes: data.changes,
              changeType,
              createdBy: data.createdBy,
              fileSize,
              checksum,
              status: "draft",
            })
            .returning();

          await tx
            .update(documents)
            .set({
              version: nextVersionNumber,
              content: data.content,
              title: data.title,
              updatedAt: new Date(),
            })
            .where(eq(documents.id, data.documentId));

          return inserted;
        });

        logger.info("Document version created", {
          documentId: data.documentId,
          versionNumber: version.versionNumber,
          createdBy: data.createdBy,
        });

        return version;
      }

      // Fallback path strictly for isolated unit tests that mock `storage` without initializing `db`.
      const document = await storage.getDocument(data.documentId);
      if (!document) {
        throw new Error("Document not found");
      }

      const latestVersions = await storage.getDocumentVersions(data.documentId);
      const nextVersionNumber =
        latestVersions.length > 0 ? latestVersions[0].versionNumber + 1 : 1;

      const versionData: InsertDocumentVersion = {
        documentId: data.documentId,
        organizationId: document.organizationId ?? null,
        versionNumber: nextVersionNumber,
        title: data.title,
        content: data.content,
        changes: data.changes,
        changeType,
        createdBy: data.createdBy,
        fileSize,
        checksum,
        status: "draft",
      };

      const version = await storage.createDocumentVersion(versionData);

      await storage.updateDocument(data.documentId, {
        version: nextVersionNumber,
        content: data.content,
        title: data.title,
      });

      logger.info("Document version created", {
        documentId: data.documentId,
        versionNumber: nextVersionNumber,
        createdBy: data.createdBy,
      });

      return version;
    } catch (error: any) {
      logger.error("Failed to create document version", {
        error: error.message,
        documentId: data.documentId,
      });
      throw error;
    }
  }

  async getVersionHistory(documentId: string): Promise<DocumentVersion[]> {
    try {
      return await storage.getDocumentVersions(documentId);
    } catch (error: any) {
      logger.error("Failed to retrieve version history", {
        error: error.message,
        documentId,
      });
      throw error;
    }
  }

  async getVersion(documentId: string, versionNumber: number): Promise<DocumentVersion | null> {
    try {
      const version = await storage.getDocumentVersion(documentId, versionNumber);
      return version || null;
    } catch (error: any) {
      logger.error("Failed to retrieve document version", {
        error: error.message,
        documentId,
        versionNumber,
      });
      throw error;
    }
  }

  async restoreVersion(
    documentId: string,
    versionNumber: number,
    userId: string
  ): Promise<DocumentVersion> {
    try {
      const versionToRestore = await this.getVersion(documentId, versionNumber);
      if (!versionToRestore) {
        throw new Error("Version not found");
      }

      const restoredVersion = await this.createVersion({
        documentId,
        title: versionToRestore.title,
        content: versionToRestore.content,
        changes: `Restored from version ${versionNumber}`,
        changeType: "major",
        createdBy: userId,
      });

      logger.info("Document version restored", {
        documentId,
        restoredFromVersion: versionNumber,
        restoredBy: userId,
      });

      return restoredVersion;
    } catch (error: any) {
      logger.error("Failed to restore document version", {
        error: error.message,
        documentId,
        versionNumber,
      });
      throw error;
    }
  }

  async compareVersions(
    documentId: string,
    version1: number,
    version2: number
  ): Promise<VersionComparison> {
    try {
      const [v1, v2] = await Promise.all([
        this.getVersion(documentId, version1),
        this.getVersion(documentId, version2),
      ]);

      if (!v1 || !v2) {
        throw new Error("One or both versions not found");
      }

      const diff = this.calculateDiff(v1.content, v2.content);

      return {
        version1: v1,
        version2: v2,
        diff,
      };
    } catch (error: any) {
      logger.error("Failed to compare document versions", {
        error: error.message,
        documentId,
        version1,
        version2,
      });
      throw error;
    }
  }

  private calculateDiff(
    content1: string,
    content2: string
  ): {
    added: string[];
    removed: string[];
    modified: string[];
  } {
    const lines1 = content1.split("\n");
    const lines2 = content2.split("\n");

    const added: string[] = [];
    const removed: string[] = [];
    const modified: string[] = [];

    const iterator1 = lines1[Symbol.iterator]();
    const iterator2 = lines2[Symbol.iterator]();

    while (true) {
      const nextLine1 = iterator1.next();
      const nextLine2 = iterator2.next();
      if (nextLine1.done && nextLine2.done) {
        break;
      }
      const line1 = nextLine1.done ? undefined : nextLine1.value;
      const line2 = nextLine2.done ? undefined : nextLine2.value;

      if (line1 === undefined && line2 !== undefined) {
        added.push(line2);
      } else if (line1 !== undefined && line2 === undefined) {
        removed.push(line1);
      } else if (line1 !== line2) {
        modified.push(`- ${line1}\n+ ${line2}`);
      }
    }

    return { added, removed, modified };
  }

  async verifyIntegrity(documentId: string, versionNumber: number): Promise<boolean> {
    try {
      const version = await this.getVersion(documentId, versionNumber);
      if (!version) {
        return false;
      }

      const calculatedChecksum = this.calculateChecksum(version.content);
      const calculatedFileSize = this.calculateFileSize(version.content);

      return version.checksum === calculatedChecksum && version.fileSize === calculatedFileSize;
    } catch (error: any) {
      logger.error("Failed to verify version integrity", {
        error: error.message,
        documentId,
        versionNumber,
      });
      return false;
    }
  }

  async deleteVersion(documentId: string, versionNumber: number): Promise<void> {
    try {
      const document = await storage.getDocument(documentId);

      if (document && document.version === versionNumber) {
        throw new Error("Cannot delete current version");
      }

      await storage.deleteDocumentVersion(documentId, versionNumber);

      logger.info("Document version deleted", {
        documentId,
        versionNumber,
      });
    } catch (error: any) {
      logger.error("Failed to delete document version", {
        error: error.message,
        documentId,
        versionNumber,
      });
      throw error;
    }
  }
}

export const versionService = new VersionService();
