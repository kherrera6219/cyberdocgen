import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

/**
 * Enterprise Frontend Bundle Budget Enforcement (UX-H3)
 *
 * Measures actual raw and gzipped byte sizes of `dist/public/assets/*.{js,css}`,
 * prints a per-chunk breakdown table + totals, and exits non-zero if any
 * configured budget is breached.
 */

interface ChunkMeasurement {
  file: string;
  ext: '.js' | '.css';
  rawBytes: number;
  gzipBytes: number;
  budgetBytes: number;
  exceeded: boolean;
  isInitial: boolean;
}

function parseBudgetKb(envVar: string, defaultKb: number): number {
  const envMap = new Map(Object.entries(process.env));
  const raw = envMap.get(envVar);
  if (!raw) return defaultKb * 1024;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return defaultKb * 1024;
  return Math.round(parsed * 1024);
}

const BUDGETS = {
  maxChunkBytes: parseBudgetKb('BUNDLE_BUDGET_CHUNK_KB', 250),              // 250 KB raw per JS/CSS chunk
  maxInitialAssetBytes: parseBudgetKb('BUNDLE_BUDGET_INITIAL_KB', 1536),    // 1.5 MB raw initial entry JS+CSS (index.html)
  maxInitialGzipBytes: parseBudgetKb('BUNDLE_BUDGET_INITIAL_GZIP_KB', 512), // 512 KB gzip initial entry JS+CSS
  maxTotalAssetBytes: parseBudgetKb('BUNDLE_BUDGET_TOTAL_KB', 3072),        // 3.0 MB raw across all lazy + entry chunks
  maxTotalGzipBytes: parseBudgetKb('BUNDLE_BUDGET_GZIP_KB', 1024),          // 1.0 MB gzip across all lazy + entry chunks
};

function parseInitialAssets(indexHtmlPath: string): Set<string> {
  const initial = new Set<string>();
  if (!existsSync(indexHtmlPath)) {
    return initial;
  }
  const html = readFileSync(indexHtmlPath, 'utf8');
  const assetRefRegex = /(?:src|href)=["']\/?assets\/([^"']+\.(?:js|css))["']/gi;
  let match: RegExpExecArray | null = assetRefRegex.exec(html);
  while (match !== null) {
    if (match[1]) {
      initial.add(match[1]);
    }
    match = assetRefRegex.exec(html);
  }
  return initial;
}

function formatKb(bytes: number): string {
  return `${(bytes / 1024).toFixed(2)} KB`;
}

function checkBundleSize(): void {
  const publicDir = resolve(process.cwd(), 'dist', 'public');
  const assetsDir = join(publicDir, 'assets');
  const indexHtmlPath = join(publicDir, 'index.html');

  if (!existsSync(assetsDir)) {
    console.error(`❌ Bundle assets directory not found: ${assetsDir}`);
    console.error('   Run "npm run build" before running bundle size checks.');
    process.exit(1);
  }

  const initialAssetSet = parseInitialAssets(indexHtmlPath);

  const entries = readdirSync(assetsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => {
      const ext = extname(name).toLowerCase();
      return ext === '.js' || ext === '.css';
    })
    .sort();

  if (entries.length === 0) {
    console.error(`❌ No .js or .css assets found in ${assetsDir}`);
    process.exit(1);
  }

  const measurements: ChunkMeasurement[] = entries.map((file) => {
    const content = readFileSync(join(assetsDir, file));
    const rawBytes = content.byteLength;
    const gzipBytes = gzipSync(content, { level: 9 }).byteLength;
    const ext = extname(file).toLowerCase() as '.js' | '.css';

    return {
      file,
      ext,
      rawBytes,
      gzipBytes,
      budgetBytes: BUDGETS.maxChunkBytes,
      exceeded: rawBytes > BUDGETS.maxChunkBytes,
      isInitial: initialAssetSet.has(file),
    };
  });

  // Sort largest chunks first for actionable reporting
  measurements.sort((a, b) => b.rawBytes - a.rawBytes);

  const initialMeasurements = measurements.filter((item) => item.isInitial);
  const initialRawBytes = initialMeasurements.reduce((sum, item) => sum + item.rawBytes, 0);
  const initialGzipBytes = initialMeasurements.reduce((sum, item) => sum + item.gzipBytes, 0);

  const totalRawBytes = measurements.reduce((sum, item) => sum + item.rawBytes, 0);
  const totalGzipBytes = measurements.reduce((sum, item) => sum + item.gzipBytes, 0);
  const jsRawBytes = measurements
    .filter((item) => item.ext === '.js')
    .reduce((sum, item) => sum + item.rawBytes, 0);
  const cssRawBytes = measurements
    .filter((item) => item.ext === '.css')
    .reduce((sum, item) => sum + item.rawBytes, 0);

  const chunkViolations = measurements.filter((item) => item.exceeded);
  const initialRawExceeded = initialRawBytes > BUDGETS.maxInitialAssetBytes;
  const initialGzipExceeded = initialGzipBytes > BUDGETS.maxInitialGzipBytes;
  const totalRawExceeded = totalRawBytes > BUDGETS.maxTotalAssetBytes;
  const totalGzipExceeded = totalGzipBytes > BUDGETS.maxTotalGzipBytes;

  console.log('\n📦 CyberDocGen Frontend Bundle Size Report');
  console.log('==========================================');
  console.log(
    `Budgets: Chunk <= ${formatKb(BUDGETS.maxChunkBytes)} raw | ` +
      `Initial <= ${formatKb(BUDGETS.maxInitialAssetBytes)} raw / ${formatKb(BUDGETS.maxInitialGzipBytes)} gzip | ` +
      `All Chunks <= ${formatKb(BUDGETS.maxTotalAssetBytes)} raw / ${formatKb(BUDGETS.maxTotalGzipBytes)} gzip\n`,
  );

  const colFile = 44;
  const colRaw = 14;
  const colGzip = 14;
  const colStatus = 12;

  console.log(
    `| ${'Asset Chunk'.padEnd(colFile)} | ${'Raw Size'.padStart(colRaw)} | ${'Gzip Size'.padStart(colGzip)} | ${'Status'.padEnd(colStatus)} |`,
  );
  console.log(
    `|-${'-'.repeat(colFile)}-|-${'-'.repeat(colRaw)}-|-${'-'.repeat(colGzip)}-|-${'-'.repeat(colStatus)}-|`,
  );

  for (const item of measurements) {
    const label = item.file.length > colFile ? `${item.file.slice(0, colFile - 3)}...` : item.file;
    const tag = item.isInitial ? ' (init)' : '';
    const status = `${item.exceeded ? 'OVER' : 'OK'}${tag}`;
    console.log(
      `| ${label.padEnd(colFile)} | ${formatKb(item.rawBytes).padStart(colRaw)} | ${formatKb(item.gzipBytes).padStart(colGzip)} | ${status.padEnd(colStatus)} |`,
    );
  }

  console.log('\nInitial Entry Payload (index.html script/modulepreload/stylesheet):');
  console.log(`  Initial chunks  : ${initialMeasurements.length}`);
  console.log(
    `  Initial raw     : ${formatKb(initialRawBytes)} / ${formatKb(BUDGETS.maxInitialAssetBytes)} ${initialRawExceeded ? '[BREACH]' : '[OK]'}`,
  );
  console.log(
    `  Initial gzip    : ${formatKb(initialGzipBytes)} / ${formatKb(BUDGETS.maxInitialGzipBytes)} ${initialGzipExceeded ? '[BREACH]' : '[OK]'}`,
  );

  console.log('\nTotals (all JS + CSS chunks, including lazy-loaded routes):');
  console.log(`  Chunks analyzed : ${measurements.length}`);
  console.log(`  JS total (raw)  : ${formatKb(jsRawBytes)}`);
  console.log(`  CSS total (raw) : ${formatKb(cssRawBytes)}`);
  console.log(
    `  Combined raw    : ${formatKb(totalRawBytes)} / ${formatKb(BUDGETS.maxTotalAssetBytes)} ${totalRawExceeded ? '[BREACH]' : '[OK]'}`,
  );
  console.log(
    `  Combined gzip   : ${formatKb(totalGzipBytes)} / ${formatKb(BUDGETS.maxTotalGzipBytes)} ${totalGzipExceeded ? '[BREACH]' : '[OK]'}`,
  );

  const violations: string[] = [];
  for (const item of chunkViolations) {
    violations.push(
      `Chunk "${item.file}" (${formatKb(item.rawBytes)} raw, ${formatKb(item.gzipBytes)} gzip) exceeds ${formatKb(item.budgetBytes)} budget`,
    );
  }
  if (initialRawExceeded) {
    violations.push(
      `Initial entry raw JS+CSS size (${formatKb(initialRawBytes)}) exceeds ${formatKb(BUDGETS.maxInitialAssetBytes)} budget`,
    );
  }
  if (initialGzipExceeded) {
    violations.push(
      `Initial entry gzipped JS+CSS size (${formatKb(initialGzipBytes)}) exceeds ${formatKb(BUDGETS.maxInitialGzipBytes)} budget`,
    );
  }
  if (totalRawExceeded) {
    violations.push(
      `Total raw JS+CSS size (${formatKb(totalRawBytes)}) exceeds ${formatKb(BUDGETS.maxTotalAssetBytes)} budget`,
    );
  }
  if (totalGzipExceeded) {
    violations.push(
      `Total gzipped JS+CSS size (${formatKb(totalGzipBytes)}) exceeds ${formatKb(BUDGETS.maxTotalGzipBytes)} budget`,
    );
  }

  if (violations.length > 0) {
    console.error(`\n❌ Bundle size budget check FAILED (${violations.length} violation(s)):`);
    for (const violation of violations) {
      console.error(`  - ${violation}`);
    }
    process.exit(1);
  }

  console.log('\n✅ Bundle size budget check PASSED.');
}

checkBundleSize();
