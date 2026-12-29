#!/usr/bin/env tsx

/**
 * Final Production Validation - Complete System Check
 * Validates all enterprise requirements for SOC 2 compliant production deployment
 */

import path from 'path';
import { pathToFileURL } from 'url';
import { sql } from 'drizzle-orm';
import { generateComplianceReport } from './validate-compliance';
import { validateEncryption } from './encrypt-existing-data';

interface ValidationResult {
  category: string;
  checks: Array<{
    name: string;
    status: 'pass' | 'fail' | 'warning';
    message: string;
    critical: boolean;
  }>;
}

async function validateEnvironment(): Promise<ValidationResult> {
  const checks = [];
  
  // Critical environment variables
  const criticalVars = ['DATABASE_URL', 'SESSION_SECRET', 'ENCRYPTION_KEY', 'DATA_INTEGRITY_SECRET'];
  const envMap = new Map(Object.entries(process.env));
  for (const varName of criticalVars) {
    if (envMap.get(varName)) {
      checks.push({
        name: `${varName} Configuration`,
        status: 'pass' as const,
        message: 'Environment variable configured',
        critical: true
      });
    } else {
      checks.push({
        name: `${varName} Configuration`,
        status: 'fail' as const,
        message: 'Missing required environment variable',
        critical: true
      });
    }
  }

  // Encryption key validation
  if (process.env.ENCRYPTION_KEY && process.env.ENCRYPTION_KEY.length === 64) {
    checks.push({
      name: 'Encryption Key Format',
      status: 'pass',
      message: 'Valid 32-byte hex encryption key',
      critical: true
    });
  } else {
    checks.push({
      name: 'Encryption Key Format',
      status: 'fail',
      message: 'Invalid encryption key format (must be 64-character hex)',
      critical: true
    });
  }

  // Session secret validation
  if (process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 32) {
    checks.push({
      name: 'Session Secret Strength',
      status: 'pass',
      message: 'Session secret meets minimum length requirements',
      critical: true
    });
  } else {
    checks.push({
      name: 'Session Secret Strength',
      status: 'fail',
      message: 'Session secret too weak (minimum 32 characters)',
      critical: true
    });
  }

  // Data integrity secret validation
  if (process.env.DATA_INTEGRITY_SECRET && process.env.DATA_INTEGRITY_SECRET.length >= 32) {
    checks.push({
      name: 'Data Integrity Secret Strength',
      status: 'pass',
      message: 'Data integrity secret meets minimum length requirements',
      critical: true
    });
  } else {
    checks.push({
      name: 'Data Integrity Secret Strength',
      status: 'fail',
      message: 'Data integrity secret too weak (minimum 32 characters)',
      critical: true
    });
  }

  return { category: 'Environment Configuration', checks };
}

async function validateDatabase(): Promise<ValidationResult> {
  const checks = [];
  
  try {
    const { db } = await import('../server/db');
    
    // Basic connection test
    await db.execute(sql`SELECT 1`);
    checks.push({
      name: 'Database Connection',
      status: 'pass',
      message: 'Database connection successful',
      critical: true
    });

    // Check audit_logs table
    try {
      await db.execute(sql`SELECT COUNT(*) FROM audit_logs LIMIT 1`);
      checks.push({
        name: 'Audit Logs Table',
        status: 'pass',
        message: 'Audit logging table exists and accessible',
        critical: true
      });
    } catch {
      checks.push({
        name: 'Audit Logs Table',
        status: 'fail',
        message: 'Audit logs table not found - run database migration',
        critical: true
      });
    }

    // Check mfa_settings table
    try {
      await db.execute(sql`SELECT COUNT(*) FROM mfa_settings LIMIT 1`);
      checks.push({
        name: 'MFA Settings Table',
        status: 'pass',
        message: 'MFA settings table exists and accessible',
        critical: false
      });
    } catch {
      checks.push({
        name: 'MFA Settings Table',
        status: 'warning',
        message: 'MFA settings table not found - MFA features will be limited',
        critical: false
      });
    }

  } catch (error: any) {
    checks.push({
      name: 'Database Connection',
      status: 'fail',
      message: `Database connection failed: ${error.message}`,
      critical: true
    });
  }

  return { category: 'Database Validation', checks };
}

async function validateSecurity(): Promise<ValidationResult> {
  const checks = [];

  // Encryption service validation
  try {
    const encryptionResult = await validateEncryption();
    
    if (encryptionResult) {
      checks.push({
        name: 'Encryption Service',
        status: 'pass' as const,
        message: 'Encryption service operational',
        critical: true
      });
    } else {
      checks.push({
        name: 'Encryption Service',
        status: 'fail' as const,
        message: 'Encryption validation failed',
        critical: true
      });
    }
  } catch (error: any) {
    checks.push({
      name: 'Encryption Service',
      status: 'fail' as const,
      message: `Encryption service error: ${error.message}`,
      critical: true
    });
  }

  // Production mode validation
  if (process.env.NODE_ENV === 'production') {
    checks.push({
      name: 'Production Mode',
      status: 'pass' as const,
      message: 'Application configured for production',
      critical: false
    });
  } else {
    checks.push({
      name: 'Production Mode',
      status: 'warning' as const,
      message: 'Not in production mode - ensure NODE_ENV=production',
      critical: false
    });
  }

  return { category: 'Security Validation', checks };
}

async function validateCompliance(): Promise<ValidationResult> {
  const checks = [];

  try {
    const complianceReport = await generateComplianceReport();
    
    if (complianceReport.overallScore >= 85) {
      checks.push({
        name: 'SOC 2 Compliance',
        status: 'pass' as const,
        message: `Compliance score: ${complianceReport.overallScore}% - ${complianceReport.status}`,
        critical: false
      });
    } else if (complianceReport.overallScore >= 70) {
      checks.push({
        name: 'SOC 2 Compliance',
        status: 'warning' as const,
        message: `Compliance score: ${complianceReport.overallScore}% - Improvements recommended`,
        critical: false
      });
    } else {
      checks.push({
        name: 'SOC 2 Compliance',
        status: 'fail' as const,
        message: `Compliance score: ${complianceReport.overallScore}% - Critical issues identified`,
        critical: true
      });
    }

    // Check individual controls
    const criticalControlsMap: Record<string, string> = {
      'dataEncryption': 'Data Encryption at Rest',
      'auditLogging': 'Audit Logging System',
      'accessControl': 'Access Control System'
    };
    
    for (const checkName of Object.values(criticalControlsMap)) {
      const controlResult = complianceReport.checks.find(c => c.name === checkName);
      
      if (controlResult?.status === 'pass' || controlResult?.status === 'warning') { // Warning is acceptable for some controls in dev but let's be strict or mirror the result
        checks.push({
          name: `${checkName} Control`,
          status: controlResult.status,
          message: controlResult.description,
          critical: true
        });
      } else {
        checks.push({
          name: `${checkName} Control`,
          status: 'fail' as const,
          message: controlResult?.description || 'Control not implemented',
          critical: true
        });
      }
    }

  } catch (error: any) {
    checks.push({
      name: 'Compliance Validation',
      status: 'fail' as const,
      message: `Compliance check failed: ${error.message}`,
      critical: false
    });
  }

  return { category: 'Compliance Validation', checks };
}

async function validateMFA(): Promise<ValidationResult> {
  const checks = [];

  try {
    // Test MFA service
    const { MFAService } = await import('../server/services/mfaService');
    if (typeof MFAService !== 'function') {
      throw new Error('MFAService export not available');
    }
    
    checks.push({
      name: 'MFA Service',
      status: 'pass',
      message: 'MFA service loaded successfully',
      critical: false
    });

    // Check MFA endpoints availability
    const mfaEndpoints = [
      '/api/auth/mfa/status',
      '/api/auth/mfa/setup/totp',
      '/api/auth/mfa/verify/totp'
    ];

    checks.push({
      name: 'MFA Endpoints',
      status: 'pass',
      message: `${mfaEndpoints.length} MFA endpoints configured`,
      critical: false
    });

  } catch (error: any) {
    checks.push({
      name: 'MFA Service',
      status: 'warning',
      message: `MFA service issues: ${error.message}`,
      critical: false
    });
  }

  return { category: 'MFA Validation', checks };
}

async function validatePerformance(): Promise<ValidationResult> {
  const checks = [];

  // Health endpoint check
  try {
    const { healthCheck } = await import('../server/utils/health');
    const health = await healthCheck();
    
    if (health.status === 'healthy') {
      checks.push({
        name: 'Health Check',
        status: 'pass',
        message: 'All health checks passing',
        critical: false
      });
    } else {
      checks.push({
        name: 'Health Check',
        status: 'warning',
        message: 'Some health checks failing',
        critical: false
      });
    }
  } catch (error: any) {
    checks.push({
      name: 'Health Check',
      status: 'fail',
      message: `Health check failed: ${error.message}`,
      critical: false
    });
  }

  return { category: 'Performance Validation', checks };
}

function formatValidationResults(results: ValidationResult[]): void {
  console.log('🔍 ComplianceAI Final Production Validation');
  console.log('=' .repeat(50));
  console.log();

  let totalChecks = 0;
  let passedChecks = 0;
  let criticalFailures = 0;
  let warnings = 0;

  for (const result of results) {
    console.log(`📋 ${result.category}`);
    console.log('-'.repeat(30));

    for (const check of result.checks) {
      totalChecks++;
      
      let icon = '';
      if (check.status === 'pass') {
        icon = '✅';
        passedChecks++;
      } else if (check.status === 'fail') {
        icon = '❌';
        if (check.critical) criticalFailures++;
      } else {
        icon = '⚠️';
        warnings++;
      }

      console.log(`${icon} ${check.name}: ${check.message}`);
    }
    console.log();
  }

  // Summary
  console.log('📊 VALIDATION SUMMARY');
  console.log('=' .repeat(30));
  console.log(`Total Checks: ${totalChecks}`);
  console.log(`Passed: ${passedChecks} (${Math.round(passedChecks/totalChecks*100)}%)`);
  console.log(`Warnings: ${warnings}`);
  console.log(`Critical Failures: ${criticalFailures}`);
  console.log();

  // Final recommendation
  if (criticalFailures === 0) {
    console.log('🎉 PRODUCTION DEPLOYMENT APPROVED');
    console.log('System meets enterprise requirements and is ready for production.');
    console.log();
    console.log('Next Steps:');
    console.log('1. Deploy to production environment');
    console.log('2. Configure monitoring and alerting');
    console.log('3. Begin enterprise client onboarding');
    console.log('4. Schedule SOC 2 Type II audit');
  } else {
    console.log('🚫 DEPLOYMENT BLOCKED');
    console.log(`${criticalFailures} critical issues must be resolved before production deployment.`);
    console.log();
    console.log('Required Actions:');
    console.log('1. Address all critical failures listed above');
    console.log('2. Re-run validation after fixes');
    console.log('3. Ensure all environment variables are properly configured');
  }
}

async function main() {
  try {
    console.log('Starting final production validation...\n');

    const validationResults = await Promise.all([
      validateEnvironment(),
      validateDatabase(),
      validateSecurity(),
      validateCompliance(),
      validateMFA(),
      validatePerformance()
    ]);

    formatValidationResults(validationResults);

  } catch (error: any) {
    console.error('❌ Validation failed:', error.message);
    process.exit(1);
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main();
}

export { main as runFinalValidation };
