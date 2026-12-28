/**
 * Local Filesystem Storage Provider
 *
 * Local mode storage implementation using local filesystem.
 * Stores files in user data directory with content-addressable naming.
 */

import type { IStorageProvider, StorageFile } from '../interfaces';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs/promises';
import fsSync from 'fs';
import { logger } from '../../utils/logger';

const STORAGE_STATS_CACHE_TTL_MS = 30_000; // 30s TTL cache avoids recursive disk walk per request (PS-M4)

function getErrnoCode(error: unknown): string | undefined {
  if (error && typeof error === 'object' && 'code' in error) {
    return String((error as { code?: unknown }).code);
  }
  return undefined;
}

export class LocalFsStorageProvider implements IStorageProvider {
  private basePath: string;
  private statsCache: {
    value: { totalSize: number; fileCount: number; path: string };
    expiresAt: number;
  } | null = null;

  constructor(basePath: string) {
    this.basePath = basePath;
    logger.debug(`[LocalFsStorageProvider] Initialized with basePath: ${basePath}`);

    if (!fsSync.existsSync(basePath)) {
      fsSync.mkdirSync(basePath, { recursive: true });
      logger.debug(`[LocalFsStorageProvider] Created base directory: ${basePath}`);
    }
  }

  private invalidateStatsCache(): void {
    this.statsCache = null;
  }

  /**
   * Ensure the storage directory exists
   */
  private async ensureDirectory(dir: string): Promise<void> {
    await fs.mkdir(dir, { recursive: true });
  }

  /**
   * Generate content-addressable filename
   * Format: basePath/hash[0:2]/hash[2:4]/hash_basename.ext
   */
  private generateStoragePath(file: Buffer, originalPath: string): string {
    const hash = crypto.createHash('sha256').update(file).digest('hex').substring(0, 16);
    const ext = path.extname(originalPath);
    const basename = path.basename(originalPath, ext);

    return path.join(
      this.basePath,
      hash.substring(0, 2),
      hash.substring(2, 4),
      `${hash}_${basename}${ext}`
    );
  }

  /**
   * Validate path to prevent directory traversal attacks
   */
  private validatePath(requestedPath: string): boolean {
    const resolved = path.resolve(requestedPath);
    const base = path.resolve(this.basePath);
    const normalizedResolved = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    const normalizedBase = process.platform === 'win32' ? base.toLowerCase() : base;
    const relative = path.relative(normalizedBase, normalizedResolved);

    if (relative === '') {
      return true;
    }

    return !relative.startsWith('..') && !path.isAbsolute(relative);
  }

  async save(
    file: Buffer,
    filePath: string,
    metadata?: { contentType?: string }
  ): Promise<StorageFile> {
    const storagePath = this.generateStoragePath(file, filePath);

    if (!this.validatePath(storagePath)) {
      throw new Error(`Invalid file path: ${storagePath}`);
    }

    logger.debug(`[LocalFsStorageProvider] Saving file: ${filePath} -> ${storagePath}`);

    try {
      const parentDir = path.dirname(storagePath);
      await this.ensureDirectory(parentDir);

      // Retry once on ENOENT in case concurrent cleanupEmptyDirectories() removed the parent dir (CRM-17)
      try {
        await fs.writeFile(storagePath, file);
      } catch (writeErr) {
        if (getErrnoCode(writeErr) === 'ENOENT') {
          await this.ensureDirectory(parentDir);
          await fs.writeFile(storagePath, file);
        } else {
          throw writeErr;
        }
      }

      this.invalidateStatsCache();

      const hash = crypto.createHash('sha256').update(file).digest('hex');

      logger.debug(`[LocalFsStorageProvider] File saved successfully: ${storagePath}`);

      return {
        path: filePath,
        uri: `file://${storagePath}`,
        size: file.length,
        contentType: metadata?.contentType || 'application/octet-stream',
        hash,
      };
    } catch (error) {
      logger.error('[LocalFsStorageProvider] Save error:', error);
      throw new Error(`Failed to save file: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async read(uri: string): Promise<Buffer> {
    const filePath = uri.replace('file://', '');

    if (!this.validatePath(filePath)) {
      throw new Error(`Invalid file URI: ${uri}`);
    }

    logger.debug(`[LocalFsStorageProvider] Reading file: ${filePath}`);

    try {
      const buffer = await fs.readFile(filePath);
      logger.debug(`[LocalFsStorageProvider] File read successfully: ${filePath} (${buffer.length} bytes)`);
      return buffer;
    } catch (error) {
      logger.error('[LocalFsStorageProvider] Read error:', error);
      throw new Error(`Failed to read file: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async exists(uri: string): Promise<boolean> {
    const filePath = uri.replace('file://', '');

    if (!this.validatePath(filePath)) {
      return false;
    }

    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  }

  async delete(uri: string): Promise<void> {
    const filePath = uri.replace('file://', '');

    if (!this.validatePath(filePath)) {
      throw new Error(`Invalid file URI: ${uri}`);
    }

    logger.debug(`[LocalFsStorageProvider] Deleting file: ${filePath}`);

    try {
      await fs.unlink(filePath);
      this.invalidateStatsCache();
      logger.debug(`[LocalFsStorageProvider] File deleted successfully: ${filePath}`);
    } catch (error) {
      if (getErrnoCode(error) === 'ENOENT') {
        logger.debug(`[LocalFsStorageProvider] File already deleted or does not exist: ${filePath}`);
        return;
      }
      logger.error('[LocalFsStorageProvider] Delete error:', error);
      throw new Error(`Failed to delete file: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  async list(prefix?: string): Promise<StorageFile[]> {
    const searchPath = prefix ? path.join(this.basePath, prefix) : this.basePath;

    logger.debug(`[LocalFsStorageProvider] Listing files in: ${searchPath}`);

    if (!fsSync.existsSync(this.basePath)) {
      await this.ensureDirectory(this.basePath);
      return [];
    }

    try {
      const files: StorageFile[] = [];
      await this.listFilesRecursive(searchPath, files);
      logger.debug(`[LocalFsStorageProvider] Found ${files.length} files`);
      return files;
    } catch (error) {
      logger.error('[LocalFsStorageProvider] List error:', error);
      throw new Error(`Failed to list files: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  private async listFilesRecursive(dir: string, fileList: StorageFile[]): Promise<void> {
    if (!this.validatePath(dir)) {
      return;
    }

    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
          await this.listFilesRecursive(fullPath, fileList);
        } else if (entry.isFile()) {
          const stats = await fs.stat(fullPath);
          const ext = path.extname(fullPath).toLowerCase();
          const contentType = this.getContentTypeFromExtension(ext);

          fileList.push({
            path: path.relative(this.basePath, fullPath),
            uri: `file://${fullPath}`,
            size: stats.size,
            contentType,
          });
        }
      }
    } catch (error) {
      if (getErrnoCode(error) !== 'ENOENT') {
        logger.warn(`[LocalFsStorageProvider] Cannot read directory: ${dir}`, error);
      }
    }
  }

  async getMetadata(uri: string): Promise<Pick<StorageFile, 'size' | 'contentType'>> {
    const filePath = uri.replace('file://', '');

    if (!this.validatePath(filePath)) {
      throw new Error(`Invalid file URI: ${uri}`);
    }

    logger.debug(`[LocalFsStorageProvider] Getting metadata for: ${filePath}`);

    try {
      const stats = await fs.stat(filePath);
      const ext = path.extname(filePath).toLowerCase();
      const contentType = this.getContentTypeFromExtension(ext);

      return {
        size: stats.size,
        contentType,
      };
    } catch (error) {
      logger.error('[LocalFsStorageProvider] Get metadata error:', error);
      throw new Error(`Failed to get file metadata: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  private getContentTypeFromExtension(ext: string): string {
    const mimeTypes = new Map<string, string>([
      ['.txt', 'text/plain'],
      ['.pdf', 'application/pdf'],
      ['.doc', 'application/msword'],
      ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['.xls', 'application/vnd.ms-excel'],
      ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
      ['.ppt', 'application/vnd.ms-powerpoint'],
      ['.pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
      ['.json', 'application/json'],
      ['.xml', 'application/xml'],
      ['.csv', 'text/csv'],
      ['.md', 'text/markdown'],
      ['.html', 'text/html'],
      ['.htm', 'text/html'],
      ['.jpg', 'image/jpeg'],
      ['.jpeg', 'image/jpeg'],
      ['.png', 'image/png'],
      ['.gif', 'image/gif'],
      ['.svg', 'image/svg+xml'],
      ['.zip', 'application/zip'],
      ['.tar', 'application/x-tar'],
      ['.gz', 'application/gzip'],
    ]);

    return mimeTypes.get(ext) || 'application/octet-stream';
  }

  /**
   * Get total storage size and file count (cached for 30s to avoid repeated recursive disk walks)
   */
  async getStorageStats(): Promise<{ totalSize: number; fileCount: number; path: string }> {
    const now = Date.now();
    if (this.statsCache && this.statsCache.expiresAt > now) {
      return { ...this.statsCache.value };
    }

    logger.debug('[LocalFsStorageProvider] Calculating storage statistics...');

    if (!fsSync.existsSync(this.basePath)) {
      const empty = { totalSize: 0, fileCount: 0, path: this.basePath };
      this.statsCache = { value: empty, expiresAt: now + STORAGE_STATS_CACHE_TTL_MS };
      return empty;
    }

    let totalSize = 0;
    let fileCount = 0;

    await this.calculateDirectorySize(this.basePath, (size) => {
      totalSize += size;
      fileCount++;
    });

    const stats = {
      totalSize,
      fileCount,
      path: this.basePath,
    };
    this.statsCache = { value: stats, expiresAt: Date.now() + STORAGE_STATS_CACHE_TTL_MS };

    logger.debug(`[LocalFsStorageProvider] Storage stats: ${fileCount} files, ${totalSize} bytes`);
    return { ...stats };
  }

  private async calculateDirectorySize(dir: string, onFile: (size: number) => void): Promise<void> {
    if (!this.validatePath(dir)) {
      return;
    }

    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
          await this.calculateDirectorySize(fullPath, onFile);
        } else if (entry.isFile()) {
          try {
            const stats = await fs.stat(fullPath);
            onFile(stats.size);
          } catch (statErr) {
            if (getErrnoCode(statErr) !== 'ENOENT') {
              throw statErr;
            }
          }
        }
      }
    } catch (error) {
      if (getErrnoCode(error) !== 'ENOENT') {
        logger.warn(`[LocalFsStorageProvider] Cannot calculate size for: ${dir}`, error);
      }
    }
  }

  /**
   * Clean up empty directories safely under concurrent writers (CRM-17).
   * Tolerates ENOTEMPTY, EEXIST, ENOENT, and EBUSY without error when writers race.
   */
  async cleanupEmptyDirectories(): Promise<number> {
    logger.debug('[LocalFsStorageProvider] Cleaning up empty directories...');

    let removedCount = 0;

    const tryRemoveEmptyDir = async (dir: string): Promise<boolean> => {
      try {
        await fs.rmdir(dir);
        removedCount++;
        logger.debug(`[LocalFsStorageProvider] Removed empty directory: ${dir}`);
        return true;
      } catch (err) {
        const code = getErrnoCode(err);
        if (code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOENT' || code === 'EBUSY') {
          // Directory was populated concurrently or already removed — safe no-op
          return false;
        }
        throw err;
      }
    };

    const cleanup = async (dir: string): Promise<boolean> => {
      if (!this.validatePath(dir)) {
        return false;
      }

      try {
        const entries = await fs.readdir(dir, { withFileTypes: true });

        // Recurse into subdirectories first
        const subdirs = entries.filter((e) => e.isDirectory());
        for (const subdir of subdirs) {
          await cleanup(path.join(dir, subdir.name));
        }

        if (path.resolve(dir) === path.resolve(this.basePath)) {
          return false;
        }

        const remainingEntries = await fs.readdir(dir);
        if (remainingEntries.length === 0) {
          return await tryRemoveEmptyDir(dir);
        }
      } catch (error) {
        const code = getErrnoCode(error);
        if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'EBUSY') {
          logger.warn(`[LocalFsStorageProvider] Cannot cleanup directory: ${dir}`, error);
        }
      }

      return false;
    };

    await cleanup(this.basePath);

    logger.debug(`[LocalFsStorageProvider] Cleanup complete. Removed ${removedCount} empty directories`);
    return removedCount;
  }
}
