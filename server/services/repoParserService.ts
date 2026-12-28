/**
 * Repository Parser Service
 *
 * Handles secure extraction, indexing, and analysis of uploaded repository ZIP files.
 * Implements production-grade security controls:
 * - Path traversal prevention with canonical containment check
 * - Streaming zip bomb protection (actual decompressed byte counting)
 * - File type & secret-file validation (.env, private keys, keystores blocked)
 * - Size and entry count limits
 * - Streaming SHA-256 integrity verification with bounded concurrency
 * - Read-only extraction and safe cleanup helper
 */

import path from 'path';
import fs from 'fs/promises';
import fsSync from 'fs';
import crypto from 'crypto';
import yauzl from 'yauzl';
import pLimit from 'p-limit';
import { logger } from '../utils/logger';
import { AppError, ValidationError } from '../utils/errorHandling';
import { auditService } from './auditService';
import { eq } from 'drizzle-orm';
import { db } from '../db';
import {
  repositorySnapshots,
  repositoryFiles,
  type InsertRepositorySnapshot,
  type InsertRepositoryFile,
} from '@shared/schema';

// Security limits
const MAX_UPLOAD_SIZE = 200 * 1024 * 1024; // 200MB
const MAX_EXTRACTED_SIZE = 2 * 1024 * 1024 * 1024; // 2GB uncompressed
const MAX_FILE_COUNT = 50000; // Prevent excessive file operations
const MAX_PATH_LENGTH = 4096; // Prevent excessively long paths
const COMPRESSION_RATIO_THRESHOLD = 100; // Detect zip bombs (100:1)
const FILE_HASH_CONCURRENCY = 8;

// Allowed file extensions for repo content (.env deliberately excluded)
const ALLOWED_EXTENSIONS = new Set([
  // Source code
  '.js', '.ts', '.jsx', '.tsx', '.py', '.java', '.go', '.rb', '.php', '.c', '.cpp', '.h', '.hpp',
  '.cs', '.rs', '.kt', '.swift', '.m', '.scala', '.clj', '.ex', '.exs', '.erl', '.lua', '.pl',
  '.r', '.jl', '.dart', '.v', '.vhd', '.sv', '.vhdl', '.asm', '.s', '.sql', '.sh', '.bash', '.zsh',
  // Config
  '.json', '.yaml', '.yml', '.toml', '.ini', '.conf', '.config', '.properties', '.xml',
  // Docs
  '.md', '.txt', '.rst', '.adoc', '.tex',
  // CI/CD & IaC
  '.tf', '.hcl', '.dockerfile', '.dockerignore', '.gitignore', '.gitattributes',
  // Package management
  '.lock', '.sum', '.gradle', '.maven', '.sbt',
  // No extension (README, LICENSE, etc.)
  ''
]);

// Dangerous and secret-bearing extensions to explicitly block
const BLOCKED_EXTENSIONS = new Set([
  '.exe', '.dll', '.so', '.dylib', '.app', '.dmg', '.pkg', '.deb', '.rpm',
  '.msi', '.bat', '.cmd', '.ps1', '.vbs', '.scr', '.com',
  '.env', '.pem', '.key', '.p12', '.pfx', '.jks'
]);

interface ExtractionResult {
  extractedPath: string;
  fileCount: number;
  totalSize: number;
  fileHash: string;
}

interface TechnologyDetection {
  languages: string[];
  frameworks: string[];
  infraTools: string[];
}

type ZipInput = Buffer | { filePath: string; fileSize: number };

interface FileManifest {
  snapshotId: string;
  files: Array<{
    relativePath: string;
    fileName: string;
    fileType: string;
    fileSize: number;
    fileHash: string;
    language: string | null;
    category: 'source' | 'config' | 'docs' | 'ci_cd' | 'iac' | 'test' | 'other';
    isSecurityRelevant: boolean;
  }>;
  totalFiles: number;
  totalSize: number;
  generatedAt: string;
  manifestHash: string;
}

/**
 * Restore write permissions recursively before removing a read-only extracted snapshot directory.
 */
async function restoreWritePermissionsRecursive(targetPath: string): Promise<void> {
  let stats: fsSync.Stats;
  try {
    stats = await fs.lstat(targetPath);
  } catch (err: any) {
    if (err?.code === 'ENOENT') {
      return;
    }
    throw err;
  }

  if (stats.isDirectory()) {
    // Ensure directory is writable/executable before reading or modifying its children
    await fs.chmod(targetPath, 0o700).catch(() => undefined);
    const entries = await fs.readdir(targetPath, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      await restoreWritePermissionsRecursive(path.join(targetPath, entry.name));
    }
  } else if (!stats.isSymbolicLink()) {
    await fs.chmod(targetPath, 0o600).catch(() => undefined);
  }
}

/**
 * Clean up an extracted repository snapshot directory by restoring write permissions
 * recursively (0o700 dirs / 0o600 files) before removing it.
 */
export async function cleanupSnapshotFiles(extractedPath: string): Promise<void> {
  if (!extractedPath) {
    return;
  }

  try {
    await restoreWritePermissionsRecursive(extractedPath);
    await fs.rm(extractedPath, { recursive: true, force: true });
  } catch (error: any) {
    if (error?.code === 'ENOENT') {
      return;
    }
    logger.warn('Failed to clean up extracted snapshot files', {
      extractedPath,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function openZipInput(zipInput: ZipInput): Promise<yauzl.ZipFile> {
  return new Promise<yauzl.ZipFile>((resolve, reject) => {
    const callback = (err: Error | null, zipfile?: yauzl.ZipFile) => {
      if (err || !zipfile) {
        reject(
          new ValidationError('Invalid or corrupted ZIP file', {
            error: err ? err.message : 'Unable to open ZIP archive',
          })
        );
        return;
      }
      resolve(zipfile);
    };

    if (Buffer.isBuffer(zipInput)) {
      yauzl.fromBuffer(zipInput, { lazyEntries: true }, callback);
    } else {
      yauzl.open(zipInput.filePath, { lazyEntries: true }, callback);
    }
  });
}

function exceedsCompressionRatio(
  uncompressedBytes: number,
  compressedBytes: number
): boolean {
  if (compressedBytes <= 0) {
    // Avoid 0/0 = NaN; 0 compressed bytes producing >0 uncompressed bytes is invalid/suspicious
    return uncompressedBytes > 0;
  }
  return uncompressedBytes / compressedBytes > COMPRESSION_RATIO_THRESHOLD;
}

export class RepoParserService {
  private readonly baseExtractPath: string;

  constructor() {
    // Use data/repos for extracted repositories
    this.baseExtractPath = path.join(process.cwd(), 'data', 'repos');
  }

  /**
   * Clean up extracted snapshot files (delegates to exported helper)
   */
  async cleanupSnapshotFiles(extractedPath: string): Promise<void> {
    return cleanupSnapshotFiles(extractedPath);
  }

  /**
   * Upload and extract a repository ZIP file
   */
  async uploadAndExtract(
    zipInput: ZipInput,
    fileName: string,
    organizationId: string,
    companyProfileId: string,
    createdBy: string,
    snapshotName: string
  ): Promise<{ snapshotId: string; extractedPath: string; fileCount: number }> {
    let snapshotId: string | null = null;
    let extractPath: string | null = null;

    try {
      const fileSize = this.getZipInputSize(zipInput);

      // Security: validate file size
      if (fileSize > MAX_UPLOAD_SIZE) {
        throw new ValidationError(
          `File size exceeds maximum allowed size of ${MAX_UPLOAD_SIZE / 1024 / 1024}MB`,
          { size: fileSize, maxSize: MAX_UPLOAD_SIZE }
        );
      }

      // Security: validate file extension
      const ext = path.extname(fileName).toLowerCase();
      if (ext !== '.zip') {
        throw new ValidationError('Only .zip files are allowed', { extension: ext });
      }

      // Calculate file hash before extraction
      const fileHash = await this.calculateZipInputHash(zipInput);

      // Create database record with "extracting" status
      const [snapshot] = await db.insert(repositorySnapshots).values({
        organizationId,
        companyProfileId,
        createdBy,
        name: snapshotName,
        status: 'extracting',
        uploadedFileName: fileName,
        uploadedFileHash: fileHash,
      } as InsertRepositorySnapshot).returning();

      snapshotId = snapshot.id;
      extractPath = path.join(this.baseExtractPath, organizationId, snapshot.id);

      logger.info('Repository snapshot created', {
        snapshotId: snapshot.id,
        organizationId,
        fileName,
        fileHash,
      });

      // Audit log
      await auditService.logAction({
        action: 'create',
        entityType: 'repository_snapshot',
        entityId: snapshot.id,
        userId: createdBy,
        organizationId,
        ipAddress: 'system',
        metadata: {
          fileName,
          fileSize,
          fileHash,
        },
      });

      // Extract to secure location
      const extractionResult = await this.extractZipSecurely(
        zipInput,
        snapshot.id,
        organizationId,
        fileHash
      );

      // Update snapshot with extraction details
      await db.update(repositorySnapshots)
        .set({
          extractedPath: extractionResult.extractedPath,
          fileCount: extractionResult.fileCount,
          repositorySize: extractionResult.totalSize,
          status: 'indexed',
          updatedAt: new Date(),
        })
        .where(eq(repositorySnapshots.id, snapshot.id));

      logger.info('Repository extracted successfully', {
        snapshotId: snapshot.id,
        fileCount: extractionResult.fileCount,
        totalSize: extractionResult.totalSize,
      });

      return {
        snapshotId: snapshot.id,
        extractedPath: extractionResult.extractedPath,
        fileCount: extractionResult.fileCount,
      };
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      logger.error('Failed to upload and extract repository', {
        error: errMsg,
        fileName,
        organizationId,
        snapshotId,
      });

      if (extractPath) {
        await cleanupSnapshotFiles(extractPath).catch((cleanupErr) => {
          logger.warn('Cleanup after failed extraction failed', {
            extractPath,
            error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          });
        });
      }

      if (snapshotId) {
        try {
          await db.update(repositorySnapshots)
            .set({
              status: 'failed',
              errorMessage: errMsg,
              updatedAt: new Date(),
            })
            .where(eq(repositorySnapshots.id, snapshotId));
        } catch (dbErr) {
          logger.error('Failed to mark repository snapshot as failed', {
            snapshotId,
            error: dbErr instanceof Error ? dbErr.message : String(dbErr),
          });
        }
      }

      throw error;
    }
  }

  /**
   * Extract ZIP file securely using streaming yauzl with live decompressed-byte accounting
   */
  private async extractZipSecurely(
    zipInput: ZipInput,
    snapshotId: string,
    organizationId: string,
    fileHash: string = ''
  ): Promise<ExtractionResult> {
    const zipfile = await openZipInput(zipInput);
    const compressedArchiveSize = this.getZipInputSize(zipInput);

    // Quick header-level entry count guard
    if (zipfile.entryCount > MAX_FILE_COUNT) {
      zipfile.close();
      throw new ValidationError(
        `ZIP contains too many files (${zipfile.entryCount}). Maximum allowed: ${MAX_FILE_COUNT}`,
        { fileCount: zipfile.entryCount, maxFiles: MAX_FILE_COUNT }
      );
    }

    const extractPath = path.resolve(this.baseExtractPath, organizationId, snapshotId);
    await fs.mkdir(extractPath, { recursive: true });

    let entriesSeen = 0;
    let fileCount = 0;
    let totalActualBytes = 0;

    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;

        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          try {
            zipfile.close();
          } catch {
            // Ignore double-close errors
          }
          reject(err);
        };

        const succeed = () => {
          if (settled) return;
          settled = true;
          resolve();
        };

        zipfile.on('error', (err) => {
          fail(
            new ValidationError('Invalid or corrupted ZIP file', {
              error: err.message,
            })
          );
        });

        zipfile.on('end', () => {
          succeed();
        });

        zipfile.on('entry', (entry: yauzl.Entry) => {
          if (settled) return;

          entriesSeen++;
          if (entriesSeen > MAX_FILE_COUNT) {
            fail(
              new ValidationError(
                `ZIP contains too many files (>${MAX_FILE_COUNT}). Maximum allowed: ${MAX_FILE_COUNT}`,
                { fileCount: entriesSeen, maxFiles: MAX_FILE_COUNT }
              )
            );
            return;
          }

          // Skip directory entries
          if (/\/$/.test(entry.fileName)) {
            zipfile.readEntry();
            return;
          }

          // Header-level fast-fail checks for zip bombs
          if (
            entry.uncompressedSize > MAX_EXTRACTED_SIZE ||
            totalActualBytes + entry.uncompressedSize > MAX_EXTRACTED_SIZE
          ) {
            fail(
              new ValidationError(
                `Extracted size would exceed maximum of ${MAX_EXTRACTED_SIZE / 1024 / 1024 / 1024}GB`,
                { size: totalActualBytes + entry.uncompressedSize, maxSize: MAX_EXTRACTED_SIZE }
              )
            );
            return;
          }

          if (exceedsCompressionRatio(entry.uncompressedSize, entry.compressedSize)) {
            fail(
              new ValidationError(
                'Suspicious compression ratio detected (possible zip bomb)',
                {
                  uncompressedSize: entry.uncompressedSize,
                  compressedSize: entry.compressedSize,
                  threshold: COMPRESSION_RATIO_THRESHOLD,
                }
              )
            );
            return;
          }

          // Security: validate and sanitize entry name (prevent path traversal)
          const sanitizedPath = this.sanitizeEntryPath(entry.fileName);
          if (!sanitizedPath) {
            logger.warn('Skipped suspicious file path', { entryName: entry.fileName });
            zipfile.readEntry();
            return;
          }

          // Security: check path length
          if (sanitizedPath.length > MAX_PATH_LENGTH) {
            logger.warn('Skipped file with excessively long path', {
              path: sanitizedPath.substring(0, 100) + '...',
            });
            zipfile.readEntry();
            return;
          }

          // Security: block secret files and dangerous extensions
          if (this.isBlockedFile(sanitizedPath)) {
            logger.warn('Blocked sensitive or dangerous file', { path: sanitizedPath });
            zipfile.readEntry();
            return;
          }

          const ext = path.extname(sanitizedPath).toLowerCase();
          if (ext && !ALLOWED_EXTENSIONS.has(ext)) {
            logger.warn('Skipped file with disallowed extension', { path: sanitizedPath, ext });
            zipfile.readEntry();
            return;
          }

          // Security: canonical path containment check
          const fullPath = path.resolve(extractPath, sanitizedPath);
          const rel = path.relative(extractPath, fullPath);
          if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
            logger.warn('Rejected path escaping extraction root', {
              entryName: entry.fileName,
              sanitizedPath,
            });
            zipfile.readEntry();
            return;
          }

          const dir = path.dirname(fullPath);

          fs.mkdir(dir, { recursive: true })
            .then(() => {
              zipfile.openReadStream(entry, (streamErr, readStream) => {
                if (settled) {
                  readStream?.destroy();
                  return;
                }
                if (streamErr || !readStream) {
                  fail(
                    new ValidationError('Failed to read ZIP entry stream', {
                      entryName: entry.fileName,
                      error: streamErr?.message || 'Missing read stream',
                    })
                  );
                  return;
                }

                const writeStream = fsSync.createWriteStream(fullPath);
                let entryActualBytes = 0;
                let aborted = false;

                const abortStream = (err: Error) => {
                  if (aborted) return;
                  aborted = true;
                  readStream.destroy();
                  writeStream.destroy();
                  fail(err);
                };

                readStream.on('data', (chunk: Buffer) => {
                  if (aborted || settled) return;

                  entryActualBytes += chunk.length;
                  totalActualBytes += chunk.length;

                  if (totalActualBytes > MAX_EXTRACTED_SIZE) {
                    abortStream(
                      new ValidationError(
                        `Extracted size exceeded maximum of ${MAX_EXTRACTED_SIZE / 1024 / 1024 / 1024}GB`,
                        { size: totalActualBytes, maxSize: MAX_EXTRACTED_SIZE }
                      )
                    );
                    return;
                  }

                  if (
                    exceedsCompressionRatio(entryActualBytes, entry.compressedSize) ||
                    exceedsCompressionRatio(totalActualBytes, compressedArchiveSize)
                  ) {
                    abortStream(
                      new ValidationError(
                        'Suspicious compression ratio detected (possible zip bomb)',
                        {
                          entryActualBytes,
                          entryCompressedSize: entry.compressedSize,
                          totalActualBytes,
                          compressedArchiveSize,
                          threshold: COMPRESSION_RATIO_THRESHOLD,
                        }
                      )
                    );
                  }
                });

                readStream.on('error', (err) => {
                  abortStream(
                    new ValidationError('ZIP stream decompression failed', {
                      entryName: entry.fileName,
                      error: err.message,
                    })
                  );
                });

                writeStream.on('error', (err) => {
                  abortStream(err);
                });

                writeStream.on('finish', () => {
                  if (aborted || settled) return;

                  fs.chmod(fullPath, 0o444)
                    .then(() => {
                      fileCount++;
                      zipfile.readEntry();
                    })
                    .catch((chmodErr) => {
                      fail(chmodErr instanceof Error ? chmodErr : new Error(String(chmodErr)));
                    });
                });

                readStream.pipe(writeStream);
              });
            })
            .catch((mkdirErr) => {
              fail(mkdirErr instanceof Error ? mkdirErr : new Error(String(mkdirErr)));
            });
        });

        zipfile.readEntry();
      });

      // Make entire directory read-only
      await this.makeDirectoryReadOnly(extractPath);

      logger.info('ZIP extraction completed securely', {
        snapshotId,
        fileCount,
        totalSize: totalActualBytes,
        extractPath,
      });

      return {
        extractedPath: extractPath,
        fileCount,
        totalSize: totalActualBytes,
        fileHash,
      };
    } catch (error) {
      await cleanupSnapshotFiles(extractPath).catch(() => undefined);
      throw error;
    }
  }

  /**
   * Check whether a sanitized file path matches blocked extensions or secret filenames
   */
  private isBlockedFile(sanitizedPath: string): boolean {
    const baseName = path.posix.basename(sanitizedPath).toLowerCase();
    const ext = path.posix.extname(baseName).toLowerCase();

    if (BLOCKED_EXTENSIONS.has(ext)) {
      return true;
    }

    // Explicitly block .env, .env.*, private keys, and keystores
    if (
      baseName === '.env' ||
      baseName.startsWith('.env.') ||
      baseName.endsWith('.pem') ||
      baseName.endsWith('.key') ||
      baseName.endsWith('.p12') ||
      baseName.endsWith('.pfx') ||
      baseName.endsWith('.jks') ||
      baseName.startsWith('id_rsa') ||
      baseName.startsWith('id_ed25519')
    ) {
      return true;
    }

    return false;
  }

  /**
   * Sanitize ZIP entry path to prevent directory traversal
   */
  private sanitizeEntryPath(entryName: string): string | null {
    if (!entryName || entryName.includes('\0')) {
      return null;
    }

    // Normalize path separators
    const normalized = entryName.replace(/\\/g, '/');

    // Reject Windows drive-letter paths (e.g. C:/...) and absolute paths
    if (/^[a-zA-Z]:/.test(normalized) || path.isAbsolute(normalized) || normalized.startsWith('/')) {
      return null;
    }

    const rawSegments = normalized.split('/');
    const cleanSegments: string[] = [];

    for (const segment of rawSegments) {
      if (segment === '..') {
        return null;
      }
      if (!segment || segment === '.') {
        continue;
      }
      cleanSegments.push(segment);
    }

    if (cleanSegments.length === 0) {
      return null;
    }

    return cleanSegments.join('/');
  }

  /**
   * Make directory and all contents read-only recursively
   */
  private async makeDirectoryReadOnly(dir: string): Promise<void> {
    try {
      const entries = await fs.readdir(dir, { withFileTypes: true });

      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);

        if (entry.isDirectory()) {
          await this.makeDirectoryReadOnly(fullPath);
          await fs.chmod(fullPath, 0o555); // read + execute for directories
        } else {
          await fs.chmod(fullPath, 0o444); // read-only for files
        }
      }

      // Make parent directory read-only
      await fs.chmod(dir, 0o555);
    } catch (error) {
      logger.warn('Failed to set read-only permissions', {
        dir,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /**
   * Generate file manifest with streaming SHA-256 hashes (bounded concurrency)
   */
  async generateManifest(snapshotId: string, extractedPath: string): Promise<FileManifest> {
    try {
      const files: FileManifest['files'] = [];
      await this.indexDirectory(extractedPath, extractedPath, files);

      const totalSize = files.reduce((sum, f) => sum + f.fileSize, 0);

      const manifest: FileManifest = {
        snapshotId,
        files,
        totalFiles: files.length,
        totalSize,
        generatedAt: new Date().toISOString(),
        manifestHash: '', // Calculated below
      };

      // Calculate manifest hash
      const manifestJson = JSON.stringify(manifest, null, 2);
      manifest.manifestHash = this.calculateHash(Buffer.from(manifestJson));

      // Update snapshot with manifest hash
      await db.update(repositorySnapshots)
        .set({ manifestHash: manifest.manifestHash })
        .where(eq(repositorySnapshots.id, snapshotId));

      logger.info('File manifest generated', {
        snapshotId,
        fileCount: files.length,
        totalSize,
      });

      return manifest;
    } catch (error) {
      logger.error('Failed to generate manifest', {
        snapshotId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new AppError('Failed to generate file manifest', 500, 'MANIFEST_GENERATION_ERROR');
    }
  }

  /**
   * Recursively collect files and stream-hash them with bounded concurrency (p-limit(8))
   */
  private async indexDirectory(
    basePath: string,
    currentPath: string,
    files: FileManifest['files']
  ): Promise<void> {
    const fileEntries: Array<{ fullPath: string; fileName: string }> = [];
    await this.collectFileEntries(currentPath, fileEntries);

    const limit = pLimit(FILE_HASH_CONCURRENCY);
    const indexed = await Promise.all(
      fileEntries.map(({ fullPath, fileName }) =>
        limit(async () => {
          const relativePath = path.relative(basePath, fullPath);
          const [stats, fileHash] = await Promise.all([
            fs.stat(fullPath),
            this.streamFileHash(fullPath),
          ]);
          const ext = path.extname(fileName).toLowerCase();

          const language = this.detectLanguage(fileName, ext);
          const category = this.categorizeFile(relativePath, fileName);
          const isSecurityRelevant = this.isSecurityRelevant(relativePath, fileName, category);

          return {
            relativePath,
            fileName,
            fileType: ext || 'none',
            fileSize: stats.size,
            fileHash,
            language,
            category,
            isSecurityRelevant,
          };
        })
      )
    );

    files.push(...indexed);
  }

  private async collectFileEntries(
    currentPath: string,
    fileEntries: Array<{ fullPath: string; fileName: string }>
  ): Promise<void> {
    const entries = await fs.readdir(currentPath, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(currentPath, entry.name);
      if (entry.isDirectory()) {
        await this.collectFileEntries(fullPath, fileEntries);
      } else if (entry.isFile()) {
        fileEntries.push({ fullPath, fileName: entry.name });
      }
    }
  }

  private streamFileHash(filePath: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      const stream = fsSync.createReadStream(filePath);

      stream.on('data', (chunk) => {
        hash.update(chunk);
      });
      stream.on('end', () => resolve(hash.digest('hex')));
      stream.on('error', reject);
    });
  }

  /**
   * Detect programming language from file extension
   */
  private detectLanguage(fileName: string, ext: string): string | null {
    const languageMap = new Map<string, string>([
      ['.js', 'JavaScript'],
      ['.jsx', 'JavaScript'],
      ['.ts', 'TypeScript'],
      ['.tsx', 'TypeScript'],
      ['.py', 'Python'],
      ['.java', 'Java'],
      ['.go', 'Go'],
      ['.rb', 'Ruby'],
      ['.php', 'PHP'],
      ['.c', 'C'],
      ['.cpp', 'C++'],
      ['.cs', 'C#'],
      ['.rs', 'Rust'],
      ['.kt', 'Kotlin'],
      ['.swift', 'Swift'],
      ['.sql', 'SQL'],
      ['.sh', 'Shell'],
      ['.bash', 'Bash'],
      ['.ps1', 'PowerShell'],
      ['.yaml', 'YAML'],
      ['.yml', 'YAML'],
      ['.json', 'JSON'],
      ['.xml', 'XML'],
      ['.md', 'Markdown'],
      ['.tf', 'Terraform'],
    ]);

    return languageMap.get(ext) || null;
  }

  /**
   * Categorize file by path and name
   */
  private categorizeFile(relativePath: string, fileName: string): 'source' | 'config' | 'docs' | 'ci_cd' | 'iac' | 'test' | 'other' {
    const lowerPath = relativePath.replace(/\\/g, '/').toLowerCase();
    const lowerName = fileName.toLowerCase();

    // CI/CD
    if (lowerPath.includes('.github/workflows') ||
        lowerPath.includes('.gitlab-ci') ||
        lowerPath.includes('jenkinsfile') ||
        lowerName === 'jenkinsfile' ||
        lowerName === '.travis.yml' ||
        lowerName === 'circle.yml' ||
        lowerName === '.circleci') {
      return 'ci_cd';
    }

    // IaC (Infrastructure as Code)
    if (lowerPath.includes('terraform') ||
        lowerPath.includes('cloudformation') ||
        lowerPath.includes('kubernetes') ||
        lowerPath.includes('k8s') ||
        lowerName.endsWith('.tf') ||
        lowerName === 'dockerfile' ||
        lowerName.includes('docker-compose')) {
      return 'iac';
    }

    // Tests
    if (lowerPath.includes('test/') ||
        lowerPath.includes('tests/') ||
        lowerPath.includes('__tests__') ||
        lowerPath.includes('spec/') ||
        lowerName.includes('.test.') ||
        lowerName.includes('.spec.')) {
      return 'test';
    }

    // Documentation
    if (lowerName === 'readme.md' ||
        lowerName === 'changelog.md' ||
        lowerName === 'license' ||
        lowerName === 'contributing.md' ||
        lowerPath.includes('docs/')) {
      return 'docs';
    }

    // Config files
    if (lowerName.endsWith('.json') && (
        lowerName.includes('package.json') ||
        lowerName.includes('tsconfig') ||
        lowerName.includes('config'))) {
      return 'config';
    }

    if (lowerName.endsWith('.yaml') ||
        lowerName.endsWith('.yml') ||
        lowerName.endsWith('.toml') ||
        lowerName.endsWith('.ini') ||
        lowerName === '.gitignore' ||
        lowerName === '.dockerignore') {
      return 'config';
    }

    // Source code
    const sourceExtensions = ['.js', '.ts', '.py', '.java', '.go', '.rb', '.php', '.c', '.cpp', '.cs', '.rs'];
    if (sourceExtensions.some(ext => lowerName.endsWith(ext))) {
      return 'source';
    }

    return 'other';
  }

  /**
   * Determine if file is security-relevant
   */
  private isSecurityRelevant(relativePath: string, fileName: string, category: string): boolean {
    const lowerPath = relativePath.replace(/\\/g, '/').toLowerCase();
    const lowerName = fileName.toLowerCase();

    // Security-relevant paths
    if (lowerPath.includes('auth') ||
        lowerPath.includes('security') ||
        lowerPath.includes('crypto') ||
        lowerPath.includes('middleware') ||
        lowerPath.includes('jwt') ||
        lowerPath.includes('oauth') ||
        lowerPath.includes('encryption')) {
      return true;
    }

    // Security-relevant files
    if (lowerName.includes('auth') ||
        lowerName.includes('security') ||
        lowerName.includes('encrypt') ||
        lowerName.includes('permission') ||
        lowerName.includes('role') ||
        lowerName.includes('access') ||
        lowerName.includes('session') ||
        lowerName.includes('token')) {
      return true;
    }

    // CI/CD and IaC are security-relevant
    if (category === 'ci_cd' || category === 'iac') {
      return true;
    }

    return false;
  }

  /**
   * Calculate SHA-256 hash
   */
  private calculateHash(buffer: Buffer): string {
    return crypto.createHash('sha256').update(buffer).digest('hex');
  }

  private getZipInputSize(zipInput: ZipInput): number {
    return Buffer.isBuffer(zipInput) ? zipInput.length : zipInput.fileSize;
  }

  private async calculateZipInputHash(zipInput: ZipInput): Promise<string> {
    if (Buffer.isBuffer(zipInput)) {
      return this.calculateHash(zipInput);
    }

    return this.streamFileHash(zipInput.filePath);
  }

  /**
   * Detect technologies in repository
   */
  async detectTechnologies(snapshotId: string, files: FileManifest['files']): Promise<TechnologyDetection> {
    const languages = new Set<string>();
    const frameworks = new Set<string>();
    const infraTools = new Set<string>();

    for (const file of files) {
      const normalizedPath = file.relativePath.replace(/\\/g, '/');

      // Collect languages
      if (file.language) {
        languages.add(file.language);
      }

      // Framework detection
      if (file.fileName === 'package.json') {
        frameworks.add('Node.js');
      }
      if (file.fileName === 'requirements.txt' || file.fileName === 'Pipfile') {
        frameworks.add('Python');
      }
      if (file.fileName === 'pom.xml' || file.fileName === 'build.gradle') {
        frameworks.add('Java/Maven/Gradle');
      }
      if (file.fileName === 'go.mod') {
        frameworks.add('Go Modules');
      }
      if (file.fileName === 'Cargo.toml') {
        frameworks.add('Rust/Cargo');
      }

      // Infrastructure tools
      if (file.fileName.endsWith('.tf')) {
        infraTools.add('Terraform');
      }
      if (file.fileName.toLowerCase().includes('docker')) {
        infraTools.add('Docker');
      }
      if (normalizedPath.includes('kubernetes') || normalizedPath.includes('k8s')) {
        infraTools.add('Kubernetes');
      }
      if (normalizedPath.includes('.github/workflows')) {
        infraTools.add('GitHub Actions');
      }
      if (normalizedPath.includes('.gitlab-ci')) {
        infraTools.add('GitLab CI');
      }
    }

    const result = {
      languages: Array.from(languages),
      frameworks: Array.from(frameworks),
      infraTools: Array.from(infraTools),
    };

    // Update snapshot with detected technologies
    await db.update(repositorySnapshots)
      .set({
        detectedLanguages: result.languages,
        detectedFrameworks: result.frameworks,
        detectedInfraTools: result.infraTools,
      })
      .where(eq(repositorySnapshots.id, snapshotId));

    logger.info('Technologies detected', { snapshotId, ...result });

    return result;
  }

  /**
   * Index files into database
   */
  async indexFiles(snapshotId: string, files: FileManifest['files']): Promise<void> {
    try {
      // Batch insert files (chunk to avoid query size limits)
      const BATCH_SIZE = 1000;

      for (let i = 0; i < files.length; i += BATCH_SIZE) {
        const batch = files.slice(i, i + BATCH_SIZE);

        await db.insert(repositoryFiles).values(
          batch.map(f => ({
            snapshotId,
            relativePath: f.relativePath,
            fileName: f.fileName,
            fileType: f.fileType,
            fileSize: f.fileSize,
            fileHash: f.fileHash,
            language: f.language,
            category: f.category,
            isSecurityRelevant: f.isSecurityRelevant,
            indexedAt: new Date(),
          } as InsertRepositoryFile))
        );
      }

      logger.info('Files indexed in database', { snapshotId, fileCount: files.length });
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      logger.error('Failed to index files', {
        snapshotId,
        error: errMsg,
      });

      try {
        await db.update(repositorySnapshots)
          .set({
            status: 'failed',
            errorMessage: `Failed to index repository files: ${errMsg}`,
            updatedAt: new Date(),
          })
          .where(eq(repositorySnapshots.id, snapshotId));
      } catch (dbErr) {
        logger.error('Failed to mark snapshot as failed after indexing error', {
          snapshotId,
          error: dbErr instanceof Error ? dbErr.message : String(dbErr),
        });
      }

      throw new AppError('Failed to index repository files', 500, 'FILE_INDEXING_ERROR');
    }
  }
}

export const repoParserService = new RepoParserService();
