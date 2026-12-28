#!/usr/bin/env tsx

/**
 * Production Deployment Readiness Check
 * Validates all requirements for SOC 2 compliant production deployment
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { generateComplianceReport } from './validate-compliance';
import { validateEncryption } from './encrypt-existing-data';

interface DeploymentCheck {
  name: string;
  status: 'ready' | 'warning' | 'blocked';
  message: string;
  action?: string;
}

async function checkEnvironmentVariables(): Promise<DeploymentCheck> {
  const required = [
    'DATABASE_URL',
    'SESSION_SECRET',
    'ENCRYPTION_KEY',
    'DATA_INTEGRITY_SECRET',
    'AUDIT_LOG_SECRET',
    'ALLOWED_ORIGINS',
  ];
  const envMap = new Map(Object.entries(process.env));
  const missing = required.filter((key) => !envMap.get(key)?.trim());

  if (missing.length === 0) {
    return {
      name: 'Environment Variables',
      status: 'ready',
      message: 'All required environment variables configured',
    };
  }

  return {
    name: 'Environment Variables',
    status: 'blocked',
    message: `Missing required variables: ${missing.join(', ')}`,
    action: 'Configure missing environment variables before deployment (see .env.production.example)',
  };
}

async function checkDatabaseConnection(): Promise<DeploymentCheck> {
  try {
    const { db } = await import('../server/db');
    await db.execute(sql`SELECT 1`);

    return {
      name: 'Database Connection',
      status: 'ready',
      message: 'Database connection successful',
    };
  } catch (error: unknown) {
    return {
      name: 'Database Connection',
      status: 'blocked',
      message: `Database connection failed: ${error instanceof Error ? error.message : String(error)}`,
      action: 'Verify DATABASE_URL and PostgreSQL availability',
    };
  }
}

async function checkEncryptionReadiness(): Promise<DeploymentCheck> {
  try {
    const isValid = await validateEncryption();

    if (isValid) {
      return {
        name: 'Encryption Service',
        status: 'ready',
        message: 'Encryption service validated and operational',
      };
    }

    return {
      name: 'Encryption Service',
      status: 'blocked',
      message: 'Encryption validation failed',
      action: 'Verify ENCRYPTION_KEY configuration and re-run validation',
    };
  } catch (error: unknown) {
    return {
      name: 'Encryption Service',
      status: 'blocked',
      message: `Encryption check failed: ${error instanceof Error ? error.message : String(error)}`,
      action: 'Generate and configure ENCRYPTION_KEY: npx tsx scripts/generate-encryption-key.ts',
    };
  }
}

async function checkComplianceStatus(): Promise<DeploymentCheck> {
  try {
    const report = await generateComplianceReport();

    if (
      report.status === 'compliant' ||
      (report.status === 'conditional' && report.overallScore >= 80)
    ) {
      return {
        name: 'SOC 2 Compliance',
        status: 'ready',
        message: `Compliance score: ${report.overallScore}% - ${report.status}`,
      };
    }

    return {
      name: 'SOC 2 Compliance',
      status: 'warning',
      message: `Compliance score: ${report.overallScore}% - ${report.status}`,
      action: 'Address compliance issues identified in validation report',
    };
  } catch (error: unknown) {
    return {
      name: 'SOC 2 Compliance',
      status: 'blocked',
      message: `Compliance validation failed: ${error instanceof Error ? error.message : String(error)}`,
      action: 'Run compliance validation: npx tsx scripts/validate-compliance.ts',
    };
  }
}

async function checkSecurityConfiguration(): Promise<DeploymentCheck> {
  const checks = [
    process.env.NODE_ENV === 'production',
    Boolean(process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 32),
    Boolean(process.env.ENCRYPTION_KEY && /^[a-fA-F0-9]{64}$/.test(process.env.ENCRYPTION_KEY)),
    Boolean(process.env.DATA_INTEGRITY_SECRET && process.env.DATA_INTEGRITY_SECRET.length >= 32),
    Boolean(process.env.AUDIT_LOG_SECRET && process.env.AUDIT_LOG_SECRET.length >= 32),
    Boolean(process.env.ALLOWED_ORIGINS && process.env.ALLOWED_ORIGINS.trim().length > 0),
  ];

  const passedChecks = checks.filter(Boolean).length;
  const totalChecks = checks.length;

  if (passedChecks === totalChecks) {
    return {
      name: 'Security Configuration',
      status: 'ready',
      message: 'All security configurations validated',
    };
  }

  return {
    name: 'Security Configuration',
    status: 'warning',
    message: `${passedChecks}/${totalChecks} security checks passed`,
    action: 'Review environment configuration against .env.production.example',
  };
}

async function main() {
  console.log('CyberDocGen Production Deployment Readiness Check');
  console.log('=================================================\n');

  const checks = await Promise.all([
    checkEnvironmentVariables(),
    checkDatabaseConnection(),
    checkEncryptionReadiness(),
    checkComplianceStatus(),
    checkSecurityConfiguration(),
  ]);

  const ready = checks.filter((c) => c.status === 'ready').length;
  const warnings = checks.filter((c) => c.status === 'warning').length;
  const blocked = checks.filter((c) => c.status === 'blocked').length;

  for (const check of checks) {
    const icon = check.status === 'ready' ? 'READY' : check.status === 'warning' ? 'WARN' : 'BLOCK';
    console.log(`[${icon}] ${check.name}: ${check.message}`);
    if (check.action) {
      console.log(`        Action: ${check.action}`);
    }
  }

  console.log('\nDeployment Readiness Summary:');
  console.log(`  Ready   : ${ready}/${checks.length}`);
  console.log(`  Warnings: ${warnings}/${checks.length}`);
  console.log(`  Blocked : ${blocked}/${checks.length}\n`);

  if (blocked === 0 && warnings === 0) {
    console.log('DEPLOYMENT APPROVED');
  } else if (blocked === 0) {
    console.log('CONDITIONAL DEPLOYMENT (address warnings before production traffic)');
  } else {
    console.log('DEPLOYMENT BLOCKED (resolve all blocked checks before deployment)');
  }

  process.exit(blocked > 0 ? 1 : 0);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const currentPath = path.resolve(fileURLToPath(import.meta.url));
if (invokedPath && currentPath.toLowerCase() === invokedPath.toLowerCase()) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
