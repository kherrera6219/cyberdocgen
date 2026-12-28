import { Storage, Bucket } from "@google-cloud/storage";
import { logger } from "../utils/logger";
import { isLocalMode, getRuntimeConfig } from "../config/runtime";
import { circuitBreakers } from "../utils/circuitBreaker";
import fs from "fs";
import path from "path";

export interface UploadResult {
  success: boolean;
  path?: string;
  error?: string;
}

export interface DownloadResult {
  success: boolean;
  data?: any;
  error?: string;
}

export interface StorageListResult {
  success: boolean;
  files?: string[];
  error?: string;
}

export interface ListObjectsOptions {
  maxResults?: number;
}

const DEFAULT_LIST_MAX_RESULTS = 1000;
const HARD_LIST_MAX_RESULTS = 5000;

function normalizeMaxResults(maxResults?: number): number {
  if (typeof maxResults !== "number" || !Number.isFinite(maxResults) || maxResults < 1) {
    return DEFAULT_LIST_MAX_RESULTS;
  }
  return Math.min(Math.floor(maxResults), HARD_LIST_MAX_RESULTS);
}

// ---------------------------------------------------------------------------
// Local filesystem backend (SEC-H11, DM-M7, PS-C4, CRM-11)
// ---------------------------------------------------------------------------

export class LocalFileStorageService {
  private get basePath(): string {
    return path.resolve(
      getRuntimeConfig().storage.basePath || path.join(process.cwd(), "local-storage")
    );
  }

  /**
   * SEC-H11 / DM-M7: Boundary-safe path resolution using `path.relative()`
   * preventing sibling-directory prefix traversal (e.g. `<basePath>-secret`).
   */
  private resolvePath(relativePath: string): string {
    if (!relativePath || relativePath.includes("\0")) {
      throw new Error(`Invalid storage path: ${relativePath}`);
    }

    const baseResolved = this.basePath;
    const resolved = path.resolve(baseResolved, relativePath);
    const rel = path.relative(baseResolved, resolved);

    if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error(`Path traversal attempt blocked: ${relativePath}`);
    }

    return resolved;
  }

  /**
   * SEC-H11 / DM-M7: Verify that neither the target nor any existing ancestor is a symlink
   * escaping `this.basePath`.
   */
  private async validateSymlinkBoundary(targetPath: string): Promise<void> {
    await fs.promises.mkdir(this.basePath, { recursive: true });
    const realBase = await fs.promises.realpath(this.basePath);

    let probe = targetPath;
    while (true) {
      try {
        const realProbe = await fs.promises.realpath(probe);
        const rel = path.relative(realBase, realProbe);
        if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
          throw new Error("Symlink path traversal attempt blocked");
        }
        return;
      } catch (err: any) {
        if (err?.code === "ENOENT") {
          const parent = path.dirname(probe);
          if (parent === probe) {
            return;
          }
          probe = parent;
          continue;
        }
        throw err;
      }
    }
  }

  private async ensureDir(filePath: string): Promise<void> {
    const dir = path.dirname(filePath);
    await fs.promises.mkdir(dir, { recursive: true });
  }

  private getOrganizationPrefix(organizationId?: string): string | null {
    return organizationId ? `organizations/${organizationId}` : null;
  }

  private buildScopedPath(basePath: string, organizationId?: string): string {
    const prefix = this.getOrganizationPrefix(organizationId);
    return prefix ? `${prefix}/${basePath}` : basePath;
  }

  private stripOrganizationPrefix(filePath: string, organizationId?: string): string {
    const prefix = this.getOrganizationPrefix(organizationId);
    if (!prefix) return filePath;
    const withSlash = `${prefix}/`;
    return filePath.startsWith(withSlash) ? filePath.slice(withSlash.length) : filePath;
  }

  private async upload(relativePath: string, data: string | Buffer): Promise<UploadResult> {
    try {
      const fullPath = this.resolvePath(relativePath);
      await this.validateSymlinkBoundary(fullPath);
      await this.ensureDir(fullPath);
      await fs.promises.writeFile(fullPath, data);
      logger.info("File saved to local storage", { path: relativePath });
      return { success: true, path: relativePath };
    } catch (error) {
      logger.error("Local storage write failed", {
        relativePath,
        error: error instanceof Error ? error.message : String(error),
      });
      return { success: false, error: error instanceof Error ? error.message : "Unknown error" };
    }
  }

  private async download(relativePath: string): Promise<DownloadResult> {
    try {
      const fullPath = this.resolvePath(relativePath);
      await this.validateSymlinkBoundary(fullPath);
      const data = await fs.promises.readFile(fullPath);
      logger.info("File read from local storage", { path: relativePath });
      return { success: true, data };
    } catch (error: any) {
      if (error?.code === "ENOENT") {
        return { success: false, error: `File not found: ${relativePath}` };
      }
      logger.error("Local storage read failed", {
        relativePath,
        error: error instanceof Error ? error.message : String(error),
      });
      return { success: false, error: error instanceof Error ? error.message : "Unknown error" };
    }
  }

  async uploadDocument(
    documentId: string,
    content: any,
    organizationId?: string
  ): Promise<UploadResult> {
    const relativePath = this.buildScopedPath(`documents/${documentId}.json`, organizationId);
    return this.upload(relativePath, JSON.stringify(content, null, 2));
  }

  async uploadFileFromBytes(
    filename: string,
    data: Buffer,
    folder: string = "files"
  ): Promise<UploadResult> {
    return this.upload(`${folder}/${filename}`, data);
  }

  async uploadCompanyProfile(
    profileId: string,
    profileData: any,
    organizationId?: string
  ): Promise<UploadResult> {
    const relativePath = this.buildScopedPath(`profiles/${profileId}.json`, organizationId);
    return this.upload(relativePath, JSON.stringify(profileData, null, 2));
  }

  async downloadDocument(documentId: string, organizationId?: string): Promise<DownloadResult> {
    const relativePath = this.buildScopedPath(`documents/${documentId}.json`, organizationId);
    const result = await this.download(relativePath);
    if (result.success && result.data) {
      try {
        result.data = JSON.parse(result.data.toString("utf-8"));
      } catch {
        return { success: false, error: "Failed to parse document JSON" };
      }
    }
    return result;
  }

  async downloadFileAsBytes(relativePath: string): Promise<DownloadResult> {
    return this.download(relativePath);
  }

  async downloadCompanyProfile(
    profileId: string,
    organizationId?: string
  ): Promise<DownloadResult> {
    const relativePath = this.buildScopedPath(`profiles/${profileId}.json`, organizationId);
    const result = await this.download(relativePath);
    if (result.success && result.data) {
      try {
        result.data = JSON.parse(result.data.toString("utf-8"));
      } catch {
        return { success: false, error: "Failed to parse profile JSON" };
      }
    }
    return result;
  }

  async downloadAsStream(relativePath: string): Promise<DownloadResult> {
    try {
      const fullPath = this.resolvePath(relativePath);
      await this.validateSymlinkBoundary(fullPath);
      await fs.promises.access(fullPath, fs.constants.R_OK);
      const stream = fs.createReadStream(fullPath);
      return { success: true, data: stream };
    } catch (error: any) {
      if (error?.code === "ENOENT") {
        return { success: false, error: "File not found" };
      }
      return { success: false, error: error instanceof Error ? error.message : "Unknown error" };
    }
  }

  async listObjects(prefix?: string, options?: ListObjectsOptions): Promise<StorageListResult> {
    try {
      const maxResults = normalizeMaxResults(options?.maxResults);
      const scanBase = prefix ? this.resolvePath(prefix) : this.basePath;
      await this.validateSymlinkBoundary(scanBase);

      try {
        await fs.promises.access(scanBase);
      } catch {
        return { success: true, files: [] };
      }

      const files: string[] = [];
      const walk = async (dir: string): Promise<void> => {
        if (files.length >= maxResults) return;
        const entries = await fs.promises.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          if (files.length >= maxResults) break;
          if (entry.isSymbolicLink()) continue;
          const fullEntry = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            await walk(fullEntry);
          } else {
            files.push(path.relative(this.basePath, fullEntry).replace(/\\/g, "/"));
          }
        }
      };

      await walk(scanBase);
      return { success: true, files };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : "Unknown error" };
    }
  }

  async listObjectsInFolder(
    folder: string,
    options?: ListObjectsOptions
  ): Promise<StorageListResult> {
    const prefix = folder.endsWith("/") ? folder : `${folder}/`;
    return this.listObjects(prefix, options);
  }

  async deleteObject(relativePath: string): Promise<UploadResult> {
    try {
      const fullPath = this.resolvePath(relativePath);
      await this.validateSymlinkBoundary(fullPath);
      try {
        await fs.promises.unlink(fullPath);
      } catch (err: any) {
        if (err?.code !== "ENOENT") {
          throw err;
        }
      }
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : "Unknown error" };
    }
  }

  async deleteDocument(documentId: string, organizationId?: string): Promise<UploadResult> {
    return this.deleteObject(this.buildScopedPath(`documents/${documentId}.json`, organizationId));
  }

  async deleteCompanyProfile(profileId: string, organizationId?: string): Promise<UploadResult> {
    return this.deleteObject(this.buildScopedPath(`profiles/${profileId}.json`, organizationId));
  }

  async uploadBackup(
    backupId: string,
    data: any,
    organizationId?: string
  ): Promise<UploadResult> {
    return this.upload(
      this.buildScopedPath(`backups/${backupId}.json`, organizationId),
      JSON.stringify(data, null, 2)
    );
  }

  async downloadBackup(backupId: string, organizationId?: string): Promise<DownloadResult> {
    const relativePath = this.buildScopedPath(`backups/${backupId}.json`, organizationId);
    const result = await this.download(relativePath);
    if (result.success && result.data) {
      try {
        result.data = JSON.parse(result.data.toString("utf-8"));
      } catch {
        return { success: false, error: "Failed to parse backup JSON" };
      }
    }
    return result;
  }

  async uploadAuditLogs(
    logId: string,
    logs: any[],
    organizationId?: string
  ): Promise<UploadResult> {
    return this.upload(
      this.buildScopedPath(`audit-logs/${logId}.json`, organizationId),
      JSON.stringify(logs, null, 2)
    );
  }

  async getStorageStats(organizationId?: string): Promise<DownloadResult> {
    try {
      const prefix = this.getOrganizationPrefix(organizationId);
      const listResult = await this.listObjects(prefix ? `${prefix}/` : undefined);
      if (!listResult.success || !listResult.files) {
        return { success: false, error: "Failed to get storage stats" };
      }
      const files = listResult.files.map((f) => this.stripOrganizationPrefix(f, organizationId));
      const stats = {
        totalFiles: files.length,
        byFolder: {
          documents: files.filter((f) => f.startsWith("documents/")).length,
          profiles: files.filter((f) => f.startsWith("profiles/")).length,
          backups: files.filter((f) => f.startsWith("backups/")).length,
          auditLogs: files.filter((f) => f.startsWith("audit-logs/")).length,
          files: files.filter((f) => f.startsWith("files/")).length,
          other: files.filter((f) => !f.includes("/")).length,
        },
        lastUpdated: new Date().toISOString(),
      };
      return { success: true, data: stats };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : "Unknown error" };
    }
  }
}

// ---------------------------------------------------------------------------
// GCS cloud backend (CRM-05, EHR-04, PS-H2, runtime.ts config)
// ---------------------------------------------------------------------------

export class GoogleCloudStorageService {
  private storage: Storage | null = null;
  private bucket: Bucket | null = null;
  private initialized: boolean = false;
  private initPromise: Promise<void> | null = null;
  private retryAfter: number = 0;
  private static readonly RETRY_INTERVAL_MS = 30_000;

  constructor() {}

  private async initializeClient(): Promise<void> {
    if (this.initialized) return;

    const runtimeStorage = getRuntimeConfig().storage;
    if (runtimeStorage.type !== "cloud") {
      logger.warn("Google Cloud Storage is not active for current deployment mode.");
      this.initialized = true;
      return;
    }

    const bucketName = runtimeStorage.bucket?.trim();
    if (!bucketName) {
      logger.error("STORAGE_BUCKET environment variable is not set for cloud GCS provider.");
      this.initialized = true;
      return;
    }

    try {
      const storageClient = new Storage();
      const targetBucket = storageClient.bucket(bucketName);
      const [exists] = await circuitBreakers.cloudStorage.execute(() => targetBucket.exists());
      if (!exists) {
        throw new Error(`Bucket ${bucketName} does not exist.`);
      }
      this.storage = storageClient;
      this.bucket = targetBucket;
      logger.info(`Successfully connected to GCS bucket: ${bucketName}`);
      this.initialized = true;
      this.retryAfter = 0;
    } catch (error) {
      logger.error("Failed to initialize Google Cloud Storage client — will retry in 30 s", {
        error: error instanceof Error ? error.message : String(error),
      });
      this.storage = null;
      this.bucket = null;
      this.retryAfter = Date.now() + GoogleCloudStorageService.RETRY_INTERVAL_MS;
    }
  }

  /**
   * CRM-05: Single-flight promise deduplication prevents concurrent callers from
   * flooding `bucket.exists()` during cold start or GCS outages.
   */
  private async ensureClient(): Promise<Bucket | null> {
    if (this.initialized) {
      return this.bucket;
    }

    if (Date.now() < this.retryAfter) {
      return this.bucket;
    }

    if (!this.initPromise) {
      this.initPromise = this.initializeClient().finally(() => {
        this.initPromise = null;
      });
    }

    await this.initPromise;
    return this.bucket;
  }

  private getOrganizationPrefix(organizationId?: string): string | null {
    return organizationId ? `organizations/${organizationId}` : null;
  }

  private buildScopedPath(basePath: string, organizationId?: string): string {
    const prefix = this.getOrganizationPrefix(organizationId);
    return prefix ? `${prefix}/${basePath}` : basePath;
  }

  private stripOrganizationPrefix(filePath: string, organizationId?: string): string {
    const prefix = this.getOrganizationPrefix(organizationId);
    if (!prefix) return filePath;
    const withSlash = `${prefix}/`;
    return filePath.startsWith(withSlash) ? filePath.slice(withSlash.length) : filePath;
  }

  private async upload(p: string, data: string | Buffer): Promise<UploadResult> {
    const bucket = await this.ensureClient();
    if (!bucket) return { success: false, error: "Storage service not available" };
    try {
      await circuitBreakers.cloudStorage.execute(() => bucket.file(p).save(data));
      logger.info("File uploaded successfully", { path: p });
      return { success: true, path: p };
    } catch (error) {
      logger.error("Failed to upload to GCS", {
        path: p,
        error: error instanceof Error ? error.message : String(error),
      });
      return { success: false, error: error instanceof Error ? error.message : "Unknown error" };
    }
  }

  private async download(p: string): Promise<DownloadResult> {
    const bucket = await this.ensureClient();
    if (!bucket) return { success: false, error: "Storage service not available" };
    try {
      const [data] = await circuitBreakers.cloudStorage.execute(() => bucket.file(p).download());
      logger.info("File downloaded successfully", { path: p });
      return { success: true, data };
    } catch (error) {
      logger.error("Failed to download from GCS", {
        path: p,
        error: error instanceof Error ? error.message : String(error),
      });
      return { success: false, error: error instanceof Error ? error.message : "Unknown error" };
    }
  }

  async uploadDocument(
    documentId: string,
    content: any,
    organizationId?: string
  ): Promise<UploadResult> {
    return this.upload(
      this.buildScopedPath(`documents/${documentId}.json`, organizationId),
      JSON.stringify(content, null, 2)
    );
  }

  async uploadFileFromBytes(
    filename: string,
    data: Buffer,
    folder = "files"
  ): Promise<UploadResult> {
    return this.upload(`${folder}/${filename}`, data);
  }

  async uploadCompanyProfile(
    profileId: string,
    profileData: any,
    organizationId?: string
  ): Promise<UploadResult> {
    return this.upload(
      this.buildScopedPath(`profiles/${profileId}.json`, organizationId),
      JSON.stringify(profileData, null, 2)
    );
  }

  async downloadDocument(documentId: string, organizationId?: string): Promise<DownloadResult> {
    const result = await this.download(
      this.buildScopedPath(`documents/${documentId}.json`, organizationId)
    );
    if (result.success && result.data) {
      try {
        result.data = JSON.parse(result.data.toString("utf-8"));
      } catch {
        return { success: false, error: "Failed to parse document JSON" };
      }
    }
    return result;
  }

  async downloadFileAsBytes(p: string): Promise<DownloadResult> {
    return this.download(p);
  }

  async downloadCompanyProfile(
    profileId: string,
    organizationId?: string
  ): Promise<DownloadResult> {
    const result = await this.download(
      this.buildScopedPath(`profiles/${profileId}.json`, organizationId)
    );
    if (result.success && result.data) {
      try {
        result.data = JSON.parse(result.data.toString("utf-8"));
      } catch {
        return { success: false, error: "Failed to parse profile JSON" };
      }
    }
    return result;
  }

  async downloadAsStream(p: string): Promise<DownloadResult> {
    const bucket = await this.ensureClient();
    if (!bucket) return { success: false, error: "Storage service not available" };
    try {
      return { success: true, data: bucket.file(p).createReadStream() };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : "Unknown error" };
    }
  }

  async listObjects(prefix?: string, options?: ListObjectsOptions): Promise<StorageListResult> {
    const bucket = await this.ensureClient();
    if (!bucket) return { success: false, error: "Storage service not available" };
    try {
      const maxResults = normalizeMaxResults(options?.maxResults);
      const [files] = await circuitBreakers.cloudStorage.execute(() =>
        bucket.getFiles({ prefix, maxResults })
      );
      return { success: true, files: files.map((f) => f.name) };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : "Unknown error" };
    }
  }

  async listObjectsInFolder(
    folder: string,
    options?: ListObjectsOptions
  ): Promise<StorageListResult> {
    return this.listObjects(folder.endsWith("/") ? folder : `${folder}/`, options);
  }

  async deleteObject(p: string): Promise<UploadResult> {
    const bucket = await this.ensureClient();
    if (!bucket) return { success: false, error: "Storage service not available" };
    try {
      await circuitBreakers.cloudStorage.execute(() => bucket.file(p).delete());
      return { success: true };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : "Unknown error" };
    }
  }

  async deleteDocument(documentId: string, organizationId?: string): Promise<UploadResult> {
    return this.deleteObject(this.buildScopedPath(`documents/${documentId}.json`, organizationId));
  }

  async deleteCompanyProfile(profileId: string, organizationId?: string): Promise<UploadResult> {
    return this.deleteObject(this.buildScopedPath(`profiles/${profileId}.json`, organizationId));
  }

  async uploadBackup(
    backupId: string,
    data: any,
    organizationId?: string
  ): Promise<UploadResult> {
    return this.upload(
      this.buildScopedPath(`backups/${backupId}.json`, organizationId),
      JSON.stringify(data, null, 2)
    );
  }

  async downloadBackup(backupId: string, organizationId?: string): Promise<DownloadResult> {
    const result = await this.download(
      this.buildScopedPath(`backups/${backupId}.json`, organizationId)
    );
    if (result.success && result.data) {
      try {
        result.data = JSON.parse(result.data.toString("utf-8"));
      } catch {
        return { success: false, error: "Failed to parse backup JSON" };
      }
    }
    return result;
  }

  async uploadAuditLogs(
    logId: string,
    logs: any[],
    organizationId?: string
  ): Promise<UploadResult> {
    return this.upload(
      this.buildScopedPath(`audit-logs/${logId}.json`, organizationId),
      JSON.stringify(logs, null, 2)
    );
  }

  async getStorageStats(organizationId?: string): Promise<DownloadResult> {
    try {
      const prefix = this.getOrganizationPrefix(organizationId);
      const listPrefix = prefix ? `${prefix}/` : undefined;
      const listResult = await this.listObjects(listPrefix);
      if (!listResult.success || !listResult.files) {
        return { success: false, error: "Failed to get storage stats" };
      }
      const files = listResult.files.map((f) => this.stripOrganizationPrefix(f, organizationId));
      return {
        success: true,
        data: {
          totalFiles: files.length,
          byFolder: {
            documents: files.filter((f) => f.startsWith("documents/")).length,
            profiles: files.filter((f) => f.startsWith("profiles/")).length,
            backups: files.filter((f) => f.startsWith("backups/")).length,
            auditLogs: files.filter((f) => f.startsWith("audit-logs/")).length,
            files: files.filter((f) => f.startsWith("files/")).length,
            other: files.filter((f) => !f.includes("/")).length,
          },
          lastUpdated: new Date().toISOString(),
        },
      };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : "Unknown error" };
    }
  }
}

export const objectStorageService: LocalFileStorageService | GoogleCloudStorageService =
  isLocalMode() ? new LocalFileStorageService() : new GoogleCloudStorageService();
