/**
 * AI Document Generation & API Performance Benchmark Script (TST-H4)
 *
 * Measures authenticated API latency and throughput using autocannon.
 * Fails non-zero on ANY non-2xx responses (4xx/5xx), transport errors, or SLO breaches
 * so unauthenticated 401/403 responses can never be misgraded as Grade A.
 *
 * Usage:
 *   npx tsx scripts/benchmark-ai.ts
 *   npx tsx scripts/benchmark-ai.ts --endpoint /api/ai/analyze
 *   npx tsx scripts/benchmark-ai.ts --endpoint=/api/documents --duration 15 --connections 20
 *
 * Authentication (choose one):
 *   BENCHMARK_COOKIE="connect.sid=..."  (or --cookie "...")
 *   BENCHMARK_TOKEN="<bearer-token>"    (or --token "...")
 *   BENCHMARK_EMAIL="..." BENCHMARK_PASSWORD="..."  (auto-login via /api/auth/enterprise/login)
 */

import autocannon from 'autocannon';
import fs from 'node:fs/promises';

interface BenchmarkEndpoint {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
  body: string | null;
  requiresAuth: boolean;
}

interface BenchmarkResult {
  endpoint: string;
  method: string;
  latency: {
    p50: number;
    p90: number;
    p99: number;
    mean: number;
  };
  requests: {
    total: number;
    average: number;
    errors: number;
    timeouts: number;
    status2xx: number;
    status4xx: number;
    status5xx: number;
    non2xx: number;
  };
  throughput: {
    average: number;
    total: number;
  };
  passed: boolean;
}

interface CliOptions {
  baseUrl: string;
  endpointFilter?: string;
  duration: number;
  connections: number;
  cookie?: string;
  token?: string;
  csrfToken?: string;
  maxP99Ms: number;
}

const ENDPOINTS: BenchmarkEndpoint[] = [
  { method: 'GET', path: '/health', body: null, requiresAuth: false },
  { method: 'GET', path: '/api/documents', body: null, requiresAuth: true },
  {
    method: 'POST',
    path: '/api/ai/analyze',
    body: JSON.stringify({
      documentId: 'test-doc-123',
      analysisType: 'compliance',
    }),
    requiresAuth: true,
  },
  {
    method: 'POST',
    path: '/api/gap-analysis',
    body: JSON.stringify({
      frameworkIds: ['iso27001'],
      scope: 'full',
    }),
    requiresAuth: true,
  },
];

function readFlagValue(argv: string[], flag: string): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv.at(i);
    if (!arg) continue;
    if (arg === flag) {
      return argv.at(i + 1);
    }
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1);
    }
  }
  return undefined;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseCliOptions(argv: string[]): CliOptions {
  return {
    baseUrl: (readFlagValue(argv, '--url') || process.env.BENCHMARK_URL || 'http://127.0.0.1:5000').replace(/\/+$/, ''),
    endpointFilter: readFlagValue(argv, '--endpoint'),
    duration: parsePositiveInt(readFlagValue(argv, '--duration') || process.env.BENCHMARK_DURATION, 10),
    connections: parsePositiveInt(readFlagValue(argv, '--connections') || process.env.BENCHMARK_CONNECTIONS, 10),
    cookie: readFlagValue(argv, '--cookie') || process.env.BENCHMARK_COOKIE,
    token: readFlagValue(argv, '--token') || process.env.BENCHMARK_TOKEN,
    csrfToken: readFlagValue(argv, '--csrf-token') || process.env.BENCHMARK_CSRF_TOKEN,
    maxP99Ms: parsePositiveInt(readFlagValue(argv, '--max-p99-ms') || process.env.BENCHMARK_MAX_P99_MS, 2000),
  };
}

function extractCookieHeader(setCookieHeaders: string[]): string {
  return setCookieHeaders
    .map((header) => header.split(';')[0]?.trim())
    .filter(Boolean)
    .join('; ');
}

function getSetCookies(headers: Headers): string[] {
  const withGetSetCookie = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof withGetSetCookie.getSetCookie === 'function') {
    return withGetSetCookie.getSetCookie();
  }
  const single = headers.get('set-cookie');
  return single ? [single] : [];
}

async function resolveAuthHeaders(options: CliOptions): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };

  let cookie = options.cookie;
  let csrfToken = options.csrfToken;

  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }

  // Optional auto-login using BENCHMARK_EMAIL & BENCHMARK_PASSWORD
  if (!cookie && !options.token && process.env.BENCHMARK_EMAIL && process.env.BENCHMARK_PASSWORD) {
    const loginRes = await fetch(`${options.baseUrl}/api/auth/enterprise/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        email: process.env.BENCHMARK_EMAIL,
        password: process.env.BENCHMARK_PASSWORD,
      }),
    });

    if (!loginRes.ok) {
      throw new Error(`Benchmark login failed with HTTP ${loginRes.status}`);
    }

    cookie = extractCookieHeader(getSetCookies(loginRes.headers));
  }

  if (cookie) {
    headers.Cookie = cookie;
  }

  // Fetch CSRF token when authenticating with session cookies for POST mutations
  if (!csrfToken) {
    try {
      const csrfRes = await fetch(`${options.baseUrl}/api/csrf-token`, {
        headers: cookie ? { Cookie: cookie } : undefined,
      });
      if (csrfRes.ok) {
        const csrfCookies = extractCookieHeader(getSetCookies(csrfRes.headers));
        if (csrfCookies) {
          headers.Cookie = headers.Cookie ? `${headers.Cookie}; ${csrfCookies}` : csrfCookies;
        }
        const data = (await csrfRes.json()) as { csrfToken?: string; token?: string };
        csrfToken = data.csrfToken || data.token;
      }
    } catch {
      // CSRF endpoint unavailable; proceed and let response status validation enforce correctness.
    }
  }

  if (csrfToken) {
    headers['X-CSRF-Token'] = csrfToken;
  }

  return headers;
}

async function runBenchmark(
  options: CliOptions,
  endpoint: BenchmarkEndpoint,
  authHeaders: Record<string, string>,
): Promise<BenchmarkResult> {
  return new Promise((resolve, reject) => {
    const instance = autocannon({
      url: `${options.baseUrl}${endpoint.path}`,
      method: endpoint.method,
      duration: options.duration,
      connections: options.connections,
      pipelining: 1,
      headers: authHeaders,
      body: endpoint.body || undefined,
    });

    autocannon.track(instance, { renderProgressBar: process.stdout.isTTY ?? false });

    instance.on('done', (result) => {
      const status2xx = result['2xx'] ?? 0;
      const status4xx = result['4xx'] ?? 0;
      const status5xx = result['5xx'] ?? 0;
      const non2xx = result.non2xx ?? status4xx + status5xx;
      const passed =
        result.errors === 0 &&
        result.timeouts === 0 &&
        non2xx === 0 &&
        status4xx === 0 &&
        status5xx === 0 &&
        status2xx > 0 &&
        result.latency.p99 <= options.maxP99Ms;

      resolve({
        endpoint: endpoint.path,
        method: endpoint.method,
        latency: {
          p50: result.latency.p50,
          p90: result.latency.p90,
          p99: result.latency.p99,
          mean: result.latency.mean,
        },
        requests: {
          total: result.requests.total,
          average: result.requests.average,
          errors: result.errors,
          timeouts: result.timeouts,
          status2xx,
          status4xx,
          status5xx,
          non2xx,
        },
        throughput: {
          average: result.throughput.average,
          total: result.throughput.total,
        },
        passed,
      });
    });

    instance.on('error', reject);
  });
}

function formatLatency(ms: number): string {
  if (ms < 1) return `${(ms * 1000).toFixed(0)}us`;
  if (ms < 1000) return `${ms.toFixed(2)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

async function main() {
  const options = parseCliOptions(process.argv.slice(2));

  console.log('========================================');
  console.log('CyberDocGen AI Performance Benchmark');
  console.log('========================================\n');
  console.log(`Base URL    : ${options.baseUrl}`);
  console.log(`Connections : ${options.connections} | Duration: ${options.duration}s per endpoint`);
  console.log(`SLO Max p99 : ${options.maxP99Ms}ms | Allowed non-2xx: 0\n`);

  const filteredEndpoints = options.endpointFilter
    ? ENDPOINTS.filter((e) => e.path.includes(options.endpointFilter!))
    : ENDPOINTS;

  if (filteredEndpoints.length === 0) {
    console.error(`No matching endpoints found for filter: "${options.endpointFilter}"`);
    process.exit(1);
  }

  const requiresAuth = filteredEndpoints.some((e) => e.requiresAuth);
  const authHeaders = await resolveAuthHeaders(options);

  if (requiresAuth && !authHeaders.Cookie && !authHeaders.Authorization) {
    console.warn(
      'WARNING: No authentication credentials provided (BENCHMARK_COOKIE, BENCHMARK_TOKEN, or BENCHMARK_EMAIL/BENCHMARK_PASSWORD).',
    );
    console.warn('         Protected endpoints returning 401/403 will fail the benchmark.\n');
  }

  const results: BenchmarkResult[] = [];
  let hadExecutionFailure = false;

  for (const endpoint of filteredEndpoints) {
    console.log(`\nBenchmarking: ${endpoint.method} ${endpoint.path}`);
    console.log('-'.repeat(55));

    try {
      const result = await runBenchmark(options, endpoint, authHeaders);
      results.push(result);

      console.log(`  Latency (p50) : ${formatLatency(result.latency.p50)}`);
      console.log(`  Latency (p90) : ${formatLatency(result.latency.p90)}`);
      console.log(`  Latency (p99) : ${formatLatency(result.latency.p99)}`);
      console.log(`  Requests/sec  : ${result.requests.average.toFixed(2)}`);
      console.log(
        `  HTTP Statuses : 2xx=${result.requests.status2xx} 4xx=${result.requests.status4xx} 5xx=${result.requests.status5xx} non2xx=${result.requests.non2xx}`,
      );
      console.log(`  Net Errors    : errors=${result.requests.errors} timeouts=${result.requests.timeouts}`);
      console.log(`  Outcome       : ${result.passed ? 'PASS' : 'FAIL'}`);
    } catch (error) {
      hadExecutionFailure = true;
      console.error(`  Failed to benchmark ${endpoint.path}:`, error);
    }
  }

  console.log('\n========================================');
  console.log('SUMMARY');
  console.log('========================================\n');

  console.log(
    '| Endpoint'.padEnd(26) +
      '| p50'.padEnd(12) +
      '| p99'.padEnd(12) +
      '| 2xx'.padEnd(9) +
      '| non2xx'.padEnd(9) +
      '| Status |',
  );
  console.log(
    '|' +
      '-'.repeat(25) +
      '|' +
      '-'.repeat(11) +
      '|' +
      '-'.repeat(11) +
      '|' +
      '-'.repeat(8) +
      '|' +
      '-'.repeat(8) +
      '|--------|',
  );

  for (const result of results) {
    console.log(
      `| ${result.endpoint.padEnd(24)}` +
        `| ${formatLatency(result.latency.p50).padEnd(10)}` +
        `| ${formatLatency(result.latency.p99).padEnd(10)}` +
        `| ${String(result.requests.status2xx).padEnd(7)}` +
        `| ${String(result.requests.non2xx).padEnd(7)}` +
        `| ${(result.passed ? 'PASS' : 'FAIL').padEnd(6)} |`,
    );
  }

  const outputPath = `benchmark-results-${Date.now()}.json`;
  await fs.writeFile(
    outputPath,
    JSON.stringify(
      {
        timestamp: new Date().toISOString(),
        baseUrl: options.baseUrl,
        sloMaxP99Ms: options.maxP99Ms,
        results,
      },
      null,
      2,
    ),
  );
  console.log(`\nResults saved to: ${outputPath}`);

  const totalErrors = results.reduce((sum, r) => sum + r.requests.errors + r.requests.timeouts, 0);
  const totalNon2xx = results.reduce(
    (sum, r) => sum + r.requests.non2xx + r.requests.status4xx + r.requests.status5xx,
    0,
  );
  const avgP99 =
    results.length > 0 ? results.reduce((sum, r) => sum + r.latency.p99, 0) / results.length : Number.POSITIVE_INFINITY;
  const anyFailed = hadExecutionFailure || results.length === 0 || results.some((r) => !r.passed);

  console.log('\n========================================');
  console.log('PERFORMANCE GRADE');
  console.log('========================================');

  if (anyFailed || totalNon2xx > 0 || totalErrors > 0) {
    console.log('Grade: FAIL (Non-2xx responses, transport errors, or SLO breach detected)');
    console.log(`Average p99 latency : ${Number.isFinite(avgP99) ? formatLatency(avgP99) : 'N/A'}`);
    console.log(`Total transport err : ${totalErrors}`);
    console.log(`Total non-2xx/4xx/5x: ${totalNon2xx}`);
    process.exit(1);
  }

  if (avgP99 < 100) {
    console.log('Grade: A (Excellent)');
  } else if (avgP99 < 500) {
    console.log('Grade: B (Good)');
  } else if (avgP99 < 1000) {
    console.log('Grade: C (Acceptable)');
  } else {
    console.log('Grade: D (Needs Improvement)');
  }

  console.log(`Average p99 latency : ${formatLatency(avgP99)}`);
  console.log(`Total transport err : ${totalErrors}`);
  console.log(`Total non-2xx       : ${totalNon2xx}`);
}

main().catch((error) => {
  console.error('Benchmark execution failed:', error);
  process.exit(1);
});
