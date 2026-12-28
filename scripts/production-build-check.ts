#!/usr/bin/env tsx

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

interface BuildCheck {
  name: string;
  status: 'pass' | 'fail' | 'warning';
  message: string;
  details?: string;
}

const ALLOWED_COMMANDS = ['npm', 'npx', 'node'] as const;
type AllowedCommand = (typeof ALLOWED_COMMANDS)[number];

function isAllowedCommand(command: string): command is AllowedCommand {
  return ALLOWED_COMMANDS.includes(command as AllowedCommand);
}

async function runCommand(
  command: AllowedCommand,
  args: string[],
): Promise<{ success: boolean; output: string }> {
  if (!isAllowedCommand(command)) {
    return { success: false, output: `Command not allowed: ${command}` };
  }

  return new Promise((resolve) => {
    const proc = spawn(command, args, { stdio: 'pipe', shell: process.platform === 'win32' });
    let output = '';

    proc.stdout?.on('data', (data) => {
      output += data.toString();
    });
    proc.stderr?.on('data', (data) => {
      output += data.toString();
    });

    proc.on('close', (code) => {
      resolve({ success: code === 0, output });
    });
  });
}

async function checkClientBuild(): Promise<BuildCheck> {
  try {
    const result = await runCommand('npx', ['vite', 'build']);

    if (!result.success) {
      return {
        name: 'Client Build',
        status: 'fail',
        message: 'Vite client build failed',
        details: result.output,
      };
    }

    if (existsSync(path.join(process.cwd(), 'dist', 'public', 'index.html'))) {
      return {
        name: 'Client Build',
        status: 'pass',
        message: 'Client build successful (dist/public/index.html)',
      };
    }

    return {
      name: 'Client Build',
      status: 'fail',
      message: 'Vite build completed but dist/public/index.html was not found',
    };
  } catch (error: unknown) {
    return {
      name: 'Client Build',
      status: 'fail',
      message: `Build error: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function checkServerBuild(): Promise<BuildCheck> {
  try {
    const result = await runCommand('node', ['scripts/build-server.js']);

    if (!result.success) {
      return {
        name: 'Server Build',
        status: 'fail',
        message: 'Server build failed',
        details: result.output,
      };
    }

    const requiredOutputs = [
      'dist/index.cjs',
      'dist/electron/main.js',
      'dist/electron/preload.js',
      'dist/electron/package.json',
      'dist/migrations/postgres',
      'dist/migrations/pglite',
    ];
    const missing = requiredOutputs.filter((rel) => !existsSync(path.join(process.cwd(), rel)));

    if (missing.length > 0) {
      return {
        name: 'Server Build',
        status: 'fail',
        message: `Missing expected server build outputs: ${missing.join(', ')}`,
      };
    }

    return {
      name: 'Server Build',
      status: 'pass',
      message: 'Server build successful (dist/index.cjs + migrations)',
    };
  } catch (error: unknown) {
    return {
      name: 'Server Build',
      status: 'fail',
      message: `Build error: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function checkLinting(): Promise<BuildCheck> {
  try {
    const result = await runCommand('npm', ['run', 'lint']);

    if (!result.success) {
      return {
        name: 'Code Linting',
        status: 'fail',
        message: 'Linting errors found',
        details: result.output,
      };
    }

    return {
      name: 'Code Linting',
      status: 'pass',
      message: 'No linting errors',
    };
  } catch (error: unknown) {
    return {
      name: 'Code Linting',
      status: 'fail',
      message: `Linting error: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function checkTypeScript(): Promise<BuildCheck> {
  try {
    const result = await runCommand('npm', ['run', 'check']);

    if (!result.success) {
      return {
        name: 'TypeScript Check',
        status: 'fail',
        message: 'TypeScript errors found',
        details: result.output,
      };
    }

    return {
      name: 'TypeScript Check',
      status: 'pass',
      message: 'No TypeScript errors',
    };
  } catch (error: unknown) {
    return {
      name: 'TypeScript Check',
      status: 'fail',
      message: `TypeScript check error: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

interface AuditViaEntry {
  url?: string;
}

interface AuditVulnerability {
  severity?: string;
  via?: Array<string | AuditViaEntry>;
}

interface AuditJsonReport {
  vulnerabilities?: Record<string, AuditVulnerability>;
}

// Time-boxed upstream-blocked waiver (review by 2027-06-30):
// GHSA-mrhx-c7xc-m3w5 affects zod <4.6.6 (and transitive openai peer);
// upgrading zod v3 -> v4 is blocked pending drizzle-zod v4 compatibility.
const WAIVED_ZOD_ADVISORY_URL = 'https://github.com/advisories/GHSA-mrhx-c7xc-m3w5';

function isWaivedZodAdvisory(name: string, vuln: AuditVulnerability): boolean {
  if (vuln.severity !== 'high' || !Array.isArray(vuln.via) || vuln.via.length === 0) {
    return false;
  }

  if (name === 'zod') {
    return vuln.via.every(
      (entry) => typeof entry === 'object' && entry !== null && entry.url === WAIVED_ZOD_ADVISORY_URL,
    );
  }

  if (name === 'openai') {
    return vuln.via.every((entry) => entry === 'zod');
  }

  return false;
}

async function checkDependencies(): Promise<BuildCheck> {
  try {
    const criticalResult = await runCommand('npm', [
      'audit',
      '--omit=dev',
      '--audit-level=critical',
    ]);

    if (!criticalResult.success) {
      return {
        name: 'Dependency Security',
        status: 'fail',
        message: 'Critical production vulnerabilities found',
        details: criticalResult.output,
      };
    }

    const jsonResult = await runCommand('npm', ['audit', '--omit=dev', '--json']);
    let parsed: AuditJsonReport;
    try {
      parsed = JSON.parse(jsonResult.output) as AuditJsonReport;
    } catch {
      return {
        name: 'Dependency Security',
        status: 'fail',
        message: 'Failed to parse npm audit JSON output',
        details: jsonResult.output,
      };
    }

    const vulns = parsed.vulnerabilities ?? {};
    const blocking: string[] = [];
    const waived: string[] = [];

    for (const [name, vuln] of Object.entries(vulns)) {
      if (!vuln || (vuln.severity !== 'critical' && vuln.severity !== 'high')) {
        continue;
      }
      if (isWaivedZodAdvisory(name, vuln)) {
        waived.push(`${name} (${vuln.severity}, GHSA-mrhx-c7xc-m3w5)`);
      } else {
        blocking.push(`${name} (${vuln.severity})`);
      }
    }

    if (blocking.length > 0) {
      return {
        name: 'Dependency Security',
        status: 'fail',
        message: 'Unwaived high or critical production vulnerabilities found',
        details: blocking.join(', '),
      };
    }

    if (waived.length > 0) {
      return {
        name: 'Dependency Security',
        status: 'pass',
        message: `No unwaived high/critical production vulnerabilities (waived upstream-blocked: ${waived.join(', ')})`,
      };
    }

    return {
      name: 'Dependency Security',
      status: 'pass',
      message: 'No high or critical production vulnerabilities',
    };
  } catch (error: unknown) {
    return {
      name: 'Dependency Security',
      status: 'fail',
      message: `Audit error: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

async function main() {
  console.log('Production Build Verification');
  console.log('=============================\n');

  // Run client & server builds sequentially so dist/ is not clobbered concurrently
  const clientBuild = await checkClientBuild();
  const serverBuild = await checkServerBuild();
  const [lintCheck, tsCheck, depsCheck] = await Promise.all([
    checkLinting(),
    checkTypeScript(),
    checkDependencies(),
  ]);

  const checks = [clientBuild, serverBuild, lintCheck, tsCheck, depsCheck];
  const passed = checks.filter((c) => c.status === 'pass').length;
  const warnings = checks.filter((c) => c.status === 'warning').length;
  const failed = checks.filter((c) => c.status === 'fail').length;

  for (const check of checks) {
    const icon = check.status === 'pass' ? 'PASS' : check.status === 'warning' ? 'WARN' : 'FAIL';
    console.log(`[${icon}] ${check.name}: ${check.message}`);
    if (check.details) {
      console.log(
        `       Details: ${check.details.slice(0, 300)}${check.details.length > 300 ? '...' : ''}`,
      );
    }
  }

  console.log('\nBuild Check Summary:');
  console.log(`  Passed  : ${passed}/${checks.length}`);
  console.log(`  Warnings: ${warnings}/${checks.length}`);
  console.log(`  Failed  : ${failed}/${checks.length}\n`);

  if (failed === 0 && warnings === 0) {
    console.log('BUILD READY FOR PRODUCTION');
  } else if (failed === 0) {
    console.log('BUILD READY WITH WARNINGS');
  } else {
    console.log('BUILD NOT READY');
  }

  process.exit(failed > 0 ? 1 : 0);
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
const currentPath = path.resolve(fileURLToPath(import.meta.url));
if (invokedPath && currentPath.toLowerCase() === invokedPath.toLowerCase()) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
