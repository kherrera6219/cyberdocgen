import { z } from "zod";
import { logger } from "./logger";

const KNOWN_WEAK_ENCRYPTION_KEYS = new Set([
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  '0000000000000000000000000000000000000000000000000000000000000000',
  'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
]);

const KNOWN_WEAK_SECRETS = new Set([
  'default_secret',
  'changeme',
  'secret',
  'password',
  'test-secret',
  'dev-secret',
  'session-secret',
  'replace-me-with-a-long-random-secret',
  'grc-tamper-proof-ledger-ephemeral-key',
]);

function isTrivialSecret(secret: string): boolean {
  const lower = secret.trim().toLowerCase();
  if (KNOWN_WEAK_SECRETS.has(lower)) return true;
  if (KNOWN_WEAK_ENCRYPTION_KEYS.has(lower)) return true;
  // Reject repeated single character like "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  if (lower.length > 0 && new Set(lower).size <= 2) return true;
  return false;
}

const portValidator = (defaultPort: number) =>
  z.string().optional().transform((val, ctx) => {
    if (val === undefined || val.trim() === '') return defaultPort;
    if (!/^\d+$/.test(val.trim())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Port must be an integer between 1 and 65535 (received "${val}")`,
      });
      return z.NEVER;
    }
    const parsed = Number.parseInt(val.trim(), 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Port must be between 1 and 65535 (received ${parsed})`,
      });
      return z.NEVER;
    }
    return parsed;
  });

// Environment validation schema - created at runtime to detect cloud vs local mode accurately.
function createEnvSchema() {
  const rawMode = process.env.DEPLOYMENT_MODE?.trim().toLowerCase();
  const isLocalMode = rawMode === 'local';
  const isCloudProd = process.env.NODE_ENV === 'production' && !isLocalMode;

  const baseSchema = z.object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    DEPLOYMENT_MODE: z
      .string()
      .optional()
      .transform((val, ctx) => {
        if (val === undefined || val.trim() === '') return 'cloud' as const;
        const normalized = val.trim().toLowerCase();
        if (normalized === 'cloud' || normalized === 'local') {
          return normalized as 'cloud' | 'local';
        }
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Invalid DEPLOYMENT_MODE "${val}". Expected "cloud" or "local".`,
        });
        return z.NEVER;
      }),
    DATABASE_URL: isCloudProd
      ? z
          .string({ required_error: 'DATABASE_URL is required in cloud production' })
          .trim()
          .refine(
            (val) => /^postgres(ql)?:\/\/.+/i.test(val),
            'DATABASE_URL must be a valid postgres:// or postgresql:// connection URL in cloud production'
          )
      : z.string().optional(),
    SESSION_SECRET: isCloudProd
      ? z
          .string({ required_error: 'SESSION_SECRET is required in cloud production' })
          .trim()
          .min(32, 'SESSION_SECRET must be at least 32 characters in cloud production')
          .refine((val) => !isTrivialSecret(val), 'SESSION_SECRET must not be a trivial or default value')
      : z.string().optional(),
    ENCRYPTION_KEY: isCloudProd
      ? z
          .string({ required_error: 'ENCRYPTION_KEY is required in cloud production' })
          .trim()
          .regex(/^[a-fA-F0-9]{64}$/, 'ENCRYPTION_KEY must be a 64-character hex value in cloud production')
          .refine(
            (val) => !KNOWN_WEAK_ENCRYPTION_KEYS.has(val.toLowerCase()) && !isTrivialSecret(val),
            'ENCRYPTION_KEY must not be a known default or trivial sequence in production'
          )
      : z.string().optional(),
    DATA_INTEGRITY_SECRET: isCloudProd
      ? z
          .string({ required_error: 'DATA_INTEGRITY_SECRET is required in cloud production' })
          .trim()
          .min(32, 'DATA_INTEGRITY_SECRET must be at least 32 characters in cloud production')
          .refine((val) => !isTrivialSecret(val), 'DATA_INTEGRITY_SECRET must not be a trivial or default value')
      : z.string().optional(),
    AUDIT_LOG_SECRET: isCloudProd
      ? z
          .string({ required_error: 'AUDIT_LOG_SECRET is required in cloud production' })
          .trim()
          .min(32, 'AUDIT_LOG_SECRET must be at least 32 characters in cloud production')
          .refine((val) => !isTrivialSecret(val), 'AUDIT_LOG_SECRET must not be a trivial or default value')
      : z.string().optional(),
    ALLOWED_ORIGINS: isCloudProd
      ? z
          .string({ required_error: 'ALLOWED_ORIGINS is required in cloud production' })
          .trim()
          .min(1, 'ALLOWED_ORIGINS must specify at least one allowed origin in cloud production')
          .refine((val) => {
            const origins = val.split(',').map((o) => o.trim()).filter(Boolean);
            if (origins.length === 0) return false;
            return origins.every((origin) => {
              try {
                const parsed = new URL(origin);
                return parsed.protocol === 'https:' || parsed.protocol === 'http:';
              } catch {
                return false;
              }
            });
          }, 'ALLOWED_ORIGINS must contain valid comma-separated http(s) origins')
      : z.string().optional(),
    BASE_URL: isCloudProd
      ? z
          .string({ required_error: 'BASE_URL is required in cloud production' })
          .trim()
          .refine((val) => {
            try {
              const parsed = new URL(val);
              return parsed.protocol === 'https:';
            } catch {
              return false;
            }
          }, 'BASE_URL must be a valid https:// URL in cloud production')
      : z.string().optional(),
    STORAGE_BUCKET: isCloudProd
      ? z
          .string({ required_error: 'STORAGE_BUCKET is required when cloud storage is active in production' })
          .trim()
          .min(1, 'STORAGE_BUCKET must not be empty in cloud production')
      : z.string().optional(),
    OPENAI_API_KEY: z.string().optional(),
    ANTHROPIC_API_KEY: z.string().optional(),
    GOOGLE_GENERATIVE_AI_KEY: z.string().optional(),
    GEMINI_API_KEY: z.string().optional(),
    REPL_ID: z.string().optional(),
    REPLIT_DOMAINS: z.string().optional(),
    DEFAULT_OBJECT_STORAGE_BUCKET_ID: z.string().optional(),
    PORT: portValidator(5000),
    LOCAL_PORT: z.string().optional().transform((val, ctx) => {
      if (val === undefined || val.trim() === '') return undefined;
      if (!/^\d+$/.test(val.trim())) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `LOCAL_PORT must be an integer between 1 and 65535 (received "${val}")`,
        });
        return z.NEVER;
      }
      const parsed = Number.parseInt(val.trim(), 10);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `LOCAL_PORT must be between 1 and 65535 (received ${parsed})`,
        });
        return z.NEVER;
      }
      return String(parsed);
    }),
    LOCAL_DATA_PATH: z.string().optional(),
    AZURE_AD_CLIENT_ID: z.string().optional(),
    AZURE_AD_CLIENT_SECRET: z.string().optional(),
    AZURE_AD_TENANT_ID: z.string().optional(),
    AZURE_AD_ISSUER_URL: z.string().optional(),
    AZURE_AD_REDIRECT_URI: z.string().optional(),
    LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).optional(),
    SENTRY_DSN: z.string().optional(),
    OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional(),
    ENABLE_HEADER_MFA_VERIFICATION: z.string().optional(),
    ALLOW_DEV_SMS_CODE: z.string().optional(),
    ALLOW_UNSIGNED_BACKUP_RESTORE: z.string().optional(),
    ENABLE_TEMP_AUTH: z.string().optional(),
    LOCAL_AUTH_BYPASS: z.string().optional(),
  });

  return baseSchema;
}

export type EnvConfig = z.infer<ReturnType<typeof createEnvSchema>>;

const FORBIDDEN_CLOUD_PROD_FLAGS = [
  'ENABLE_HEADER_MFA_VERIFICATION',
  'ALLOW_DEV_SMS_CODE',
  'ALLOW_UNSIGNED_BACKUP_RESTORE',
  'ENABLE_TEMP_AUTH',
] as const;

export function validateEnvironment(): EnvConfig {
  try {
    const envSchema = createEnvSchema();
    const validated = envSchema.parse(process.env);

    // Block known weak encryption key in ALL production modes (including local desktop)
    if (validated.NODE_ENV === 'production') {
      const encryptionKey = (validated.ENCRYPTION_KEY || '').trim();
      if (encryptionKey && KNOWN_WEAK_ENCRYPTION_KEYS.has(encryptionKey.toLowerCase())) {
        throw new Error(
          'ENCRYPTION_KEY must not be a known default or trivial sequence in production. Generate a unique key with: npx tsx scripts/generate-encryption-key.ts'
        );
      }
    }

    // Block dangerous dev/bypass flags in cloud production (CFG-08)
    if (validated.NODE_ENV === 'production' && validated.DEPLOYMENT_MODE !== 'local') {
      const enabledForbiddenFlags = FORBIDDEN_CLOUD_PROD_FLAGS.filter((flag) => {
        const raw = Reflect.get(process.env, flag);
        return typeof raw === 'string' && raw.trim().toLowerCase() === 'true';
      });
      if (enabledForbiddenFlags.length > 0) {
        throw new Error(
          `Forbidden development/bypass flags enabled in cloud production: ${enabledForbiddenFlags.join(', ')}`
        );
      }
    }

    logger.info('Environment validation successful', {
      mode: validated.DEPLOYMENT_MODE,
      nodeEnv: validated.NODE_ENV,
    });

    if (!validated.OPENAI_API_KEY) {
      logger.warn('OPENAI_API_KEY is not set - AI features using OpenAI will not work');
    }
    if (!validated.ANTHROPIC_API_KEY) {
      logger.warn('ANTHROPIC_API_KEY is not set - AI features using Anthropic will not work');
    }

    return validated;
  } catch (error) {
    if (error instanceof z.ZodError) {
      const formattedErrors = error.errors.map((err) => ({
        path: err.path.join('.'),
        message: err.message,
        code: err.code,
      }));
      logger.error('Environment validation failed', { errors: formattedErrors });
      throw new Error(
        `Environment validation failed: ${formattedErrors.map((e) => `${e.path}: ${e.message}`).join('; ')}`
      );
    }
    throw error;
  }
}

// Request validation helpers
export function validateRequest<T>(schema: z.ZodSchema<T>) {
  return (req: any, res: any, next: any) => {
    try {
      req.validatedBody = schema.parse(req.body);
      next();
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({
          success: false,
          error: 'Validation error',
          details: error.errors.map((err) => ({
            field: err.path.join('.'),
            message: err.message,
          })),
        });
      }
      next(error);
    }
  };
}

// Common validation schemas
export const commonSchemas = {
  id: z.string().uuid('Invalid ID format'),
  email: z.string().email('Invalid email format'),
  url: z.string().url('Invalid URL format'),
  positiveInt: z.number().int().positive('Must be a positive integer'),
  nonEmptyString: z.string().trim().min(1, 'Cannot be empty'),
  pagination: z.object({
    page: z.number().int().min(1).default(1),
    limit: z.number().int().min(1).max(100).default(20),
  }),
};

// Pagination schema
export const paginationSchema = z.object({
  page: z.string().optional().transform((val, ctx) => {
    if (!val) return 1;
    const parsed = parseInt(val, 10);
    if (isNaN(parsed) || parsed < 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Page must be a positive number',
      });
      return z.NEVER;
    }
    return parsed;
  }),
  limit: z.string().optional().transform((val, ctx) => {
    if (!val) return 20;
    const parsed = parseInt(val, 10);
    if (isNaN(parsed) || parsed < 1 || parsed > 100) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Limit must be between 1 and 100',
      });
      return z.NEVER;
    }
    return parsed;
  }),
  sortBy: z.string().optional(),
  sortOrder: z.enum(['asc', 'desc']).optional().default('desc'),
}).transform((data) => ({
  page: data.page,
  limit: data.limit,
  sortBy: data.sortBy,
  sortOrder: data.sortOrder,
}));

// ID parameter schema
export const idParamSchema = z.object({
  id: z.string().uuid('Invalid UUID format'),
});

// Search schema
export const searchSchema = z.object({
  q: z.string().optional(),
  framework: z.enum(['SOC2', 'ISO27001', 'HIPAA', 'PCI-DSS', 'GDPR', 'FedRAMP']).optional(),
  status: z.enum(['draft', 'review', 'approved', 'archived']).optional(),
  category: z.string().optional(),
});

// Validation middleware
export function validateSchema<T>(schema: z.ZodSchema<T>) {
  return (req: any, res: any, next: any) => {
    try {
      const data = { ...req.body, ...req.query };
      const validated = schema.parse(data);
      req.validated = validated;
      next();
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({
          message: 'Validation failed',
          errors: error.errors.map((err) => ({
            field: err.path.join('.'),
            message: err.message,
          })),
        });
      }
      next(error);
    }
  };
}

// Input sanitization
export function sanitizeString(input: string, maxLength: number = 1000): string {
  return input
    .trim()
    // eslint-disable-next-line security/detect-unsafe-regex -- bounded scrub pattern for input sanitization
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    // eslint-disable-next-line security/detect-unsafe-regex -- bounded scrub pattern for input sanitization
    .replace(/<iframe\b[^<]*(?:(?!<\/iframe>)<[^<]*)*<\/iframe>/gi, '')
    .replace(/javascript:/gi, '')
    .replace(/on\w+\s*=\s*["'][^"']*["']/gi, '')
    .replace(/on\w+\s*=[^\s>]*/gi, '')
    .slice(0, maxLength);
}

export function sanitizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function sanitizeFilename(filename: string, maxLength: number = 255): string {
  return filename
    .replace(/[<>:"/\\|?* ]/g, '_')
    .replace(/_+/g, '_')
    .slice(0, maxLength);
}

export function sanitizeInput(input: any): any {
  if (typeof input === 'string') {
    return input
      .trim()
      // eslint-disable-next-line security/detect-unsafe-regex -- bounded scrub pattern for input sanitization
      .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
      .replace(/javascript:/gi, '')
      .replace(/on\w+\s*=/gi, '');
  }

  if (Array.isArray(input)) {
    return input.map(sanitizeInput);
  }

  if (input && typeof input === 'object') {
    const sanitizedEntries = Object.entries(input).map(([key, value]) => [key, sanitizeInput(value)] as const);
    return Object.fromEntries(sanitizedEntries);
  }

  return input;
}

// Rate limiting configuration
export const rateLimitConfig = {
  general: {
    windowMs: 15 * 60 * 1000,
    max: 1000,
  },
  ai: {
    windowMs: 60 * 1000,
    max: 10,
  },
  auth: {
    windowMs: 15 * 60 * 1000,
    max: 50,
  },
  upload: {
    windowMs: 60 * 1000,
    max: 20,
  },
};

export function validateDatabaseQuery(query: string): boolean {
  const dangerousPatterns = [
    /drop\s+table/i,
    /delete\s+from.*where\s+1\s*=\s*1/i,
    /truncate/i,
    /alter\s+table/i,
    /create\s+table/i,
    /grant/i,
    /revoke/i,
  ];

  return !dangerousPatterns.some((pattern) => pattern.test(query));
}

export const fileValidation = {
  allowedMimeTypes: [
    'application/pdf',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'text/plain',
    'application/json',
    'image/jpeg',
    'image/png',
    'image/webp',
  ],

  maxFileSize: 10 * 1024 * 1024,

  validateFile(file: any): { valid: boolean; error?: string } {
    if (!file) {
      return { valid: false, error: 'No file provided' };
    }

    if (!this.allowedMimeTypes.includes(file.mimetype)) {
      return { valid: false, error: 'File type not allowed' };
    }

    if (file.size > this.maxFileSize) {
      return { valid: false, error: 'File size exceeds limit' };
    }

    return { valid: true };
  },
};
