import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { validateEnvironment } from '../server/utils/validation';
import { logger } from '../server/utils/logger';
import { db } from '../server/db';

/**
 * Production startup validation and pre-flight verification
 */
async function productionStartup(): Promise<boolean> {
  try {
    logger.info('Starting production validation...');

    // 1. Validate environment variables via canonical Zod schema
    const env = validateEnvironment();
    logger.info('Environment validation passed', {
      nodeEnv: env.NODE_ENV,
      deploymentMode: env.DEPLOYMENT_MODE,
    });

    // 2. Test database connection
    await db.execute(sql`SELECT 1`);
    logger.info('Database connection verified');

    // 3. Verify required cloud production cryptographic & CORS configuration
    const isCloudProd = env.NODE_ENV === 'production' && env.DEPLOYMENT_MODE !== 'local';
    if (isCloudProd) {
      const encryptionKey = process.env.ENCRYPTION_KEY?.trim() || '';
      if (!/^[a-fA-F0-9]{64}$/.test(encryptionKey)) {
        throw new Error('ENCRYPTION_KEY must be a 64-character hex key in cloud production');
      }

      const integritySecret = process.env.DATA_INTEGRITY_SECRET?.trim() || '';
      if (integritySecret.length < 32) {
        throw new Error('DATA_INTEGRITY_SECRET must be at least 32 characters in cloud production');
      }

      const auditLogSecret = process.env.AUDIT_LOG_SECRET?.trim() || '';
      if (auditLogSecret.length < 32) {
        throw new Error('AUDIT_LOG_SECRET must be at least 32 characters in cloud production');
      }

      const sessionSecret = process.env.SESSION_SECRET?.trim() || '';
      if (sessionSecret.length < 32) {
        throw new Error('SESSION_SECRET must be at least 32 characters in cloud production');
      }

      const allowedOrigins = process.env.ALLOWED_ORIGINS?.trim() || '';
      if (!allowedOrigins) {
        throw new Error('ALLOWED_ORIGINS must be configured in cloud production');
      }
    }

    logger.info('Production startup validation completed successfully');
    return true;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Production startup validation failed', { error: message });
    process.exit(1);
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const currentPath = path.resolve(fileURLToPath(import.meta.url));
if (invokedPath && currentPath.toLowerCase() === invokedPath.toLowerCase()) {
  productionStartup();
}

export { productionStartup };
