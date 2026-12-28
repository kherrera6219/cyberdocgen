/**
 * Cloud Storage Provider
 *
 * Cloud mode storage implementation using Google Cloud Storage HEAD metadata APIs
 * for `exists()`, `getMetadata()`, and `list()`, backed by `objectStorageService`
 * for uploads/downloads/deletes.
 */

import path from 'path';
import crypto from 'crypto';
import { Storage, type Bucket } from '@google-cloud/storage';
import type { IStorageProvider, StorageFile } from '../interfaces';
import { logger } from '../../utils/logger';
import { objectStorageService } from '../../services/objectStorageService';

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: number | string; status?: number; message?: string };
  if (err.code === 404 || err.code === '404' || err.status === 404) {
    return true;
  }
  if (typeof err.message === 'string' && /\b404\b|no such object|not found/i.test(err.message)) {
    return true;
  }
  return false;
}

export class CloudStorageProvider implements IStorageProvider {
  private bucket: string;
  private gcsStorage: Storage | null = null;
  private gcsBucket: Bucket | null = null;

  constructor(bucket: string) {
    this.bucket = bucket;
  }

  private getGcsBucket(): Bucket | null {
    if (this.gcsBucket) {
      return this.gcsBucket;
    }
    if (!this.bucket) {
      return null;
    }
    try {
      this.gcsStorage = new Storage();
      this.gcsBucket = this.gcsStorage.bucket(this.bucket);
      return this.gcsBucket;
    } catch (error) {
      logger.warn('[CloudStorageProvider] Failed to initialize GCS client', {
        bucket: this.bucket,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  private sanitizePath(input: string): string {
    const normalized = input.replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = normalized.split('/').filter(Boolean);
    if (parts.includes('..')) {
      throw new Error('Invalid path: path traversal is not allowed');
    }
    return parts.join('/');
  }

  private toObjectPath(uriOrPath: string): string {
    const fromUri = uriOrPath.startsWith('gs://')
      ? uriOrPath.slice('gs://'.length)
      : uriOrPath;
    const sanitized = this.sanitizePath(fromUri);

    if (sanitized.startsWith(`${this.bucket}/`)) {
      return sanitized;
    }

    return `${this.bucket}/${sanitized}`;
  }

  /**
   * Returns the object key relative to the configured bucket for GCS SDK file() calls.
   */
  private toBucketObjectKey(uriOrPath: string): string {
    const objectPath = this.toObjectPath(uriOrPath);
    const prefix = `${this.bucket}/`;
    return objectPath.startsWith(prefix) ? objectPath.slice(prefix.length) : objectPath;
  }

  private toUri(objectPath: string): string {
    return `gs://${objectPath}`;
  }

  private getContentType(filePath: string): string {
    const ext = path.posix.extname(filePath).toLowerCase();
    const mimeMap = new Map<string, string>([
      ['.json', 'application/json'],
      ['.pdf', 'application/pdf'],
      ['.txt', 'text/plain'],
      ['.md', 'text/markdown'],
      ['.csv', 'text/csv'],
      ['.png', 'image/png'],
      ['.jpg', 'image/jpeg'],
      ['.jpeg', 'image/jpeg'],
      ['.webp', 'image/webp'],
      ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
      ['.zip', 'application/zip'],
    ]);

    return mimeMap.get(ext) || 'application/octet-stream';
  }

  async save(
    file: Buffer,
    filePath: string,
    metadata?: { contentType?: string }
  ): Promise<StorageFile> {
    const objectPath = this.toObjectPath(filePath);
    const folder = path.posix.dirname(objectPath);
    const fileName = path.posix.basename(objectPath);

    const upload = await objectStorageService.uploadFileFromBytes(fileName, file, folder);
    if (!upload.success || !upload.path) {
      throw new Error(upload.error || 'Cloud storage upload failed');
    }

    const savedPath = this.sanitizePath(upload.path);
    const hash = crypto.createHash('sha256').update(file).digest('hex');

    logger.debug('[CloudStorageProvider] File saved', { path: savedPath, size: file.length });

    return {
      path: savedPath,
      uri: this.toUri(savedPath),
      size: file.length,
      contentType: metadata?.contentType || this.getContentType(savedPath),
      hash,
    };
  }

  async read(uri: string): Promise<Buffer> {
    const objectPath = this.toObjectPath(uri);
    const downloaded = await objectStorageService.downloadFileAsBytes(objectPath);

    if (!downloaded.success || !downloaded.data) {
      throw new Error(downloaded.error || `Failed to read object: ${objectPath}`);
    }

    return Buffer.from(downloaded.data);
  }

  /**
   * Checks object existence via a lightweight GCS HEAD metadata request (never downloads file bytes).
   * Distinguishes 404 Not Found (returns false) from network/auth/5xx failures (rethrows).
   */
  async exists(uri: string): Promise<boolean> {
    const objectKey = this.toBucketObjectKey(uri);
    const bucket = this.getGcsBucket();

    if (!bucket) {
      throw new Error(`Cloud storage bucket '${this.bucket}' is not initialized`);
    }

    try {
      const [fileExists] = await bucket.file(objectKey).exists();
      return Boolean(fileExists);
    } catch (error) {
      if (isNotFoundError(error)) {
        return false;
      }
      logger.error('[CloudStorageProvider] HEAD exists check failed with non-404 error', {
        objectKey,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  async delete(uri: string): Promise<void> {
    const objectPath = this.toObjectPath(uri);
    const result = await objectStorageService.deleteObject(objectPath);
    if (!result.success) {
      throw new Error(result.error || `Failed to delete object: ${objectPath}`);
    }
  }

  /**
   * Lists objects under an optional prefix with real object byte sizes and content types from GCS metadata.
   */
  async list(prefix?: string): Promise<StorageFile[]> {
    const bucket = this.getGcsBucket();
    if (bucket) {
      const keyPrefix = prefix ? this.toBucketObjectKey(prefix) : undefined;
      const [files] = await bucket.getFiles(keyPrefix ? { prefix: keyPrefix } : undefined);
      return files.map((file) => {
        const fullPath = this.toObjectPath(file.name);
        return {
          path: fullPath,
          uri: this.toUri(fullPath),
          size: Number(file.metadata?.size || 0),
          contentType:
            (typeof file.metadata?.contentType === 'string' && file.metadata.contentType)
            || this.getContentType(fullPath),
        };
      });
    }

    const objectPrefix = prefix ? this.toObjectPath(prefix) : this.bucket;
    const result = await objectStorageService.listObjectsInFolder(objectPrefix);

    if (!result.success || !result.files) {
      throw new Error(result.error || 'Failed to list cloud storage objects');
    }

    return result.files.map((filePath) => ({
      path: filePath,
      uri: this.toUri(filePath),
      size: 0,
      contentType: this.getContentType(filePath),
    }));
  }

  /**
   * Fetches object size and content type via GCS HEAD metadata call (never downloads file bytes into RAM).
   */
  async getMetadata(uri: string): Promise<Pick<StorageFile, 'size' | 'contentType'>> {
    const objectKey = this.toBucketObjectKey(uri);
    const bucket = this.getGcsBucket();

    if (!bucket) {
      throw new Error(`Cloud storage bucket '${this.bucket}' is not initialized`);
    }

    const [metadata] = await bucket.file(objectKey).getMetadata();
    return {
      size: Number(metadata.size || 0),
      contentType:
        (typeof metadata.contentType === 'string' && metadata.contentType)
        || this.getContentType(objectKey),
    };
  }
}
