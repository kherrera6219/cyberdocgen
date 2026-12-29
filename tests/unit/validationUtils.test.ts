import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  commonSchemas,
  fileValidation,
  paginationSchema,
  sanitizeEmail,
  sanitizeFilename,
  sanitizeInput,
  sanitizeString,
  validateDatabaseQuery,
  validateEnvironment,
  validateRequest,
} from '../../server/utils/validation';

describe('server/utils/validation edge cases', () => {
  describe('sanitizeString', () => {
    it('handles empty and whitespace-only strings cleanly', () => {
      expect(sanitizeString('')).toBe('');
      expect(sanitizeString('   \t\r\n  ')).toBe('');
    });

    it('strips script tags, iframe tags, javascript: URLs, and quoted/unquoted event handlers', () => {
      const payload =
        '  <ScRiPt type="text/javascript">alert(1)</ScRiPt>' +
        '<iframe src="https://evil.example">fallback</iframe>' +
        'javascript:void(0) onload="steal()" onerror=alert(2) SafeText  ';

      const cleaned = sanitizeString(payload);
      expect(cleaned).not.toMatch(/<script/i);
      expect(cleaned).not.toMatch(/<iframe/i);
      expect(cleaned).not.toMatch(/javascript:/i);
      expect(cleaned).not.toMatch(/onload\s*=/i);
      expect(cleaned).not.toMatch(/onerror\s*=/i);
      expect(cleaned).toContain('SafeText');
    });

    it('handles null bytes and SQLi strings safely without throwing', () => {
      const sqli = "admin' OR '1'='1'; -- \0";
      const result = sanitizeString(sqli);
      expect(typeof result).toBe('string');
      expect(result.length).toBeLessThanOrEqual(1000);
    });

    it('enforces exact maxLength boundaries including default 1000 and 0', () => {
      const exact = 'x'.repeat(1000);
      expect(sanitizeString(exact)).toHaveLength(1000);
      expect(sanitizeString('x'.repeat(1001))).toHaveLength(1000);
      expect(sanitizeString('hello world', 5)).toBe('hello');
      expect(sanitizeString('hello world', 0)).toBe('');
    });
  });

  describe('sanitizeFilename', () => {
    it('neutralizes Unix and Windows path traversal sequences and reserved characters', () => {
      expect(sanitizeFilename('../../etc/passwd')).toBe('.._.._etc_passwd');
      expect(sanitizeFilename('..\\..\\Windows\\System32\\cmd.exe')).toBe(
        '.._.._Windows_System32_cmd.exe'
      );
      expect(sanitizeFilename('report<>:"/\\|?* name.pdf')).toBe('report_name.pdf');
    });

    it('handles empty filenames, valid filenames, and length boundaries', () => {
      expect(sanitizeFilename('')).toBe('');
      expect(sanitizeFilename('soc2-report_2026.pdf')).toBe('soc2-report_2026.pdf');
      expect(sanitizeFilename('a'.repeat(255))).toHaveLength(255);
      expect(sanitizeFilename('a'.repeat(256))).toHaveLength(255);
      expect(sanitizeFilename('a'.repeat(50), 12)).toHaveLength(12);
    });
  });

  describe('sanitizeEmail', () => {
    it('normalizes mixed-case and padded emails and handles empty inputs', () => {
      expect(sanitizeEmail('')).toBe('');
      expect(sanitizeEmail('   ')).toBe('');
      expect(sanitizeEmail('  Admin.User+Tag@Example.ORG  ')).toBe('admin.user+tag@example.org');
    });
  });

  describe('sanitizeInput', () => {
    it('recursively sanitizes nested objects and arrays while preserving primitives', () => {
      const dirty = {
        title: '  <script>evil()</script>Policy  ',
        nested: {
          href: 'javascript:alert(1)',
          handler: 'onclick=evil()',
          count: 42,
          active: true,
          nullable: null,
        },
        tags: ['  clean  ', '<script>x</script>tag', 123],
      };

      const sanitized = sanitizeInput(dirty);
      expect(sanitized).toEqual({
        title: 'Policy',
        nested: {
          href: 'alert(1)',
          handler: 'evil()',
          count: 42,
          active: true,
          nullable: null,
        },
        tags: ['clean', 'tag', 123],
      });
      expect(sanitizeInput(undefined)).toBeUndefined();
      expect(sanitizeInput(null)).toBeNull();
      expect(sanitizeInput(99)).toBe(99);
    });
  });

  describe('validateDatabaseQuery', () => {
    it('rejects destructive SQL / DDL statements regardless of casing', () => {
      expect(validateDatabaseQuery('DROP TABLE users;')).toBe(false);
      expect(validateDatabaseQuery('delete from documents where 1 = 1')).toBe(false);
      expect(validateDatabaseQuery('TRUNCATE TABLE audit_logs')).toBe(false);
      expect(validateDatabaseQuery('ALTER TABLE users ADD COLUMN x text')).toBe(false);
      expect(validateDatabaseQuery('CREATE TABLE rogue (id int)')).toBe(false);
      expect(validateDatabaseQuery('GRANT ALL PRIVILEGES ON ALL TABLES TO public')).toBe(false);
      expect(validateDatabaseQuery('REVOKE SELECT ON users FROM app')).toBe(false);
    });

    it('permits benign read queries', () => {
      expect(validateDatabaseQuery('SELECT id, title FROM documents WHERE org_id = $1')).toBe(true);
      expect(validateDatabaseQuery('')).toBe(true);
    });
  });

  describe('fileValidation.validateFile', () => {
    it('rejects missing files, disallowed MIME types, and oversized payloads', () => {
      expect(fileValidation.validateFile(null)).toEqual({
        valid: false,
        error: 'No file provided',
      });
      expect(fileValidation.validateFile(undefined)).toEqual({
        valid: false,
        error: 'No file provided',
      });

      expect(
        fileValidation.validateFile({ mimetype: 'text/html', size: 1024 })
      ).toEqual({ valid: false, error: 'File type not allowed' });

      expect(
        fileValidation.validateFile({ mimetype: 'image/svg+xml', size: 512 })
      ).toEqual({ valid: false, error: 'File type not allowed' });

      expect(
        fileValidation.validateFile({
          mimetype: 'application/pdf',
          size: fileValidation.maxFileSize + 1,
        })
      ).toEqual({ valid: false, error: 'File size exceeds limit' });
    });

    it('accepts allowed MIME types up to the exact 10 MB boundary', () => {
      for (const mimetype of fileValidation.allowedMimeTypes) {
        expect(fileValidation.validateFile({ mimetype, size: 0 })).toEqual({ valid: true });
        expect(
          fileValidation.validateFile({ mimetype, size: fileValidation.maxFileSize })
        ).toEqual({ valid: true });
      }
    });
  });

  describe('commonSchemas, paginationSchema, and validateRequest middleware', () => {
    it('validates commonSchemas boundaries', () => {
      expect(commonSchemas.nonEmptyString.safeParse('   ').success).toBe(false);
      expect(commonSchemas.nonEmptyString.parse('  ok  ')).toBe('ok');
      expect(commonSchemas.positiveInt.safeParse(0).success).toBe(false);
      expect(commonSchemas.positiveInt.safeParse(-5).success).toBe(false);
      expect(commonSchemas.positiveInt.safeParse(1.5).success).toBe(false);
      expect(commonSchemas.positiveInt.parse(1)).toBe(1);
      expect(commonSchemas.email.safeParse('not-an-email').success).toBe(false);
      expect(commonSchemas.url.safeParse('not-a-url').success).toBe(false);
    });

    it('enforces paginationSchema min/max bounds', () => {
      expect(paginationSchema.safeParse({ page: '0' }).success).toBe(false);
      expect(paginationSchema.safeParse({ page: '-1' }).success).toBe(false);
      expect(paginationSchema.safeParse({ limit: '0' }).success).toBe(false);
      expect(paginationSchema.safeParse({ limit: '101' }).success).toBe(false);
      expect(paginationSchema.parse({ page: '2', limit: '100', sortOrder: 'asc' })).toEqual({
        page: 2,
        limit: 100,
        sortBy: undefined,
        sortOrder: 'asc',
      });
    });

    it('populates req.validatedBody on valid input and returns 400 with field details on failure', () => {
      const schema = z.object({ name: z.string().trim().min(2) });
      const middleware = validateRequest(schema);

      const okReq: any = { body: { name: '  Alice  ' } };
      const okRes: any = { status: vi.fn().mockReturnThis(), json: vi.fn() };
      const okNext = vi.fn();
      middleware(okReq, okRes, okNext);
      expect(okReq.validatedBody).toEqual({ name: 'Alice' });
      expect(okNext).toHaveBeenCalledTimes(1);

      const badReq: any = { body: { name: ' ' } };
      const badRes: any = { status: vi.fn().mockReturnThis(), json: vi.fn() };
      const badNext = vi.fn();
      middleware(badReq, badRes, badNext);
      expect(badRes.status).toHaveBeenCalledWith(400);
      expect(badRes.json).toHaveBeenCalledWith({
        success: false,
        error: 'Validation error',
        details: [{ field: 'name', message: expect.any(String) }],
      });
      expect(badNext).not.toHaveBeenCalled();
    });
  });

  describe('validateEnvironment', () => {
    const trackedKeys = [
      'NODE_ENV',
      'DEPLOYMENT_MODE',
      'DATABASE_URL',
      'SESSION_SECRET',
      'ENCRYPTION_KEY',
      'DATA_INTEGRITY_SECRET',
      'AUDIT_LOG_SECRET',
      'ALLOWED_ORIGINS',
      'BASE_URL',
      'STORAGE_BUCKET',
      'PORT',
      'LOCAL_PORT',
      'ENABLE_TEMP_AUTH',
    ];
    const originalEnv: Record<string, string | undefined> = {};

    const validCloudProdEnv: Record<string, string> = {
      NODE_ENV: 'production',
      DEPLOYMENT_MODE: 'cloud',
      DATABASE_URL: 'postgresql://app:strongpass@db.example.com:5432/cyberdocgen?sslmode=require',
      SESSION_SECRET: 's3cr3t-session-key-with-high-entropy-9f8e7d6c5b4a',
      ENCRYPTION_KEY: '1a2b3c4d5e6f708192a3b4c5d6e7f8091a2b3c4d5e6f708192a3b4c5d6e7f809',
      DATA_INTEGRITY_SECRET: 'd4t4-integrity-secret-high-entropy-1234567890abcdef',
      AUDIT_LOG_SECRET: '4ud1t-log-hmac-secret-high-entropy-abcdef1234567890',
      ALLOWED_ORIGINS: 'https://app.cyberdocgen.com',
      BASE_URL: 'https://app.cyberdocgen.com',
      STORAGE_BUCKET: 'cyberdocgen-prod-bucket',
      PORT: '5000',
    };

    beforeEach(() => {
      for (const key of trackedKeys) {
        originalEnv[key] = process.env[key];
      }
    });

    afterEach(() => {
      for (const key of trackedKeys) {
        if (originalEnv[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = originalEnv[key];
        }
      }
    });

    it('accepts a valid cloud production configuration', () => {
      Object.assign(process.env, validCloudProdEnv);
      delete process.env.ENABLE_TEMP_AUTH;

      const validated = validateEnvironment();
      expect(validated.NODE_ENV).toBe('production');
      expect(validated.DEPLOYMENT_MODE).toBe('cloud');
      expect(validated.PORT).toBe(5000);
    });

    it('rejects trivial secrets, known weak encryption keys, invalid URLs, bad ports, and forbidden cloud flags', () => {
      Object.assign(process.env, validCloudProdEnv, {
        SESSION_SECRET: 'a'.repeat(40),
      });
      expect(() => validateEnvironment()).toThrow(/SESSION_SECRET/i);

      Object.assign(process.env, validCloudProdEnv, {
        ENCRYPTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      });
      expect(() => validateEnvironment()).toThrow(/ENCRYPTION_KEY/i);

      Object.assign(process.env, validCloudProdEnv, {
        BASE_URL: 'http://insecure.example.com',
      });
      expect(() => validateEnvironment()).toThrow(/BASE_URL/i);

      Object.assign(process.env, validCloudProdEnv, {
        PORT: '70000',
      });
      expect(() => validateEnvironment()).toThrow(/Port must be between 1 and 65535/i);

      Object.assign(process.env, validCloudProdEnv, {
        DEPLOYMENT_MODE: 'invalid-mode',
      });
      expect(() => validateEnvironment()).toThrow(/Invalid DEPLOYMENT_MODE/i);

      Object.assign(process.env, validCloudProdEnv, {
        ENABLE_TEMP_AUTH: 'true',
      });
      expect(() => validateEnvironment()).toThrow(/Forbidden development\/bypass flags/i);
    });

    it('blocks known weak ENCRYPTION_KEY in local production mode as well', () => {
      process.env.NODE_ENV = 'production';
      process.env.DEPLOYMENT_MODE = 'local';
      process.env.ENCRYPTION_KEY =
        '0000000000000000000000000000000000000000000000000000000000000000';
      delete process.env.ENABLE_TEMP_AUTH;

      expect(() => validateEnvironment()).toThrow(/ENCRYPTION_KEY/i);
    });
  });
});
