import * as esbuild from 'esbuild';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.join(__dirname, '..');

/**
 * Rewrites PGlite's pgvector extension loader path from `../vector.tar.gz` to
 * `./vector.tar.gz` so the tarball lives cleanly inside `dist/` alongside
 * `dist/index.cjs`, `dist/pglite.wasm`, and `dist/pglite.data` without
 * polluting the repository root.
 */
const pgliteVectorPathPlugin = {
  name: 'pglite-vector-path',
  setup(build) {
    build.onLoad(
      { filter: /@electric-sql[\\/]+pglite[\\/]+dist[\\/]+vector[\\/]+index\.(c?js|mjs)$/ },
      async (args) => {
        const contents = await fs.promises.readFile(args.path, 'utf8');
        return {
          contents: contents.replace(/\.\.\/vector\.tar\.gz/g, './vector.tar.gz'),
          loader: 'js',
        };
      },
    );
  },
};

function copyDirectory(sourceDir, targetDir, label) {
  if (!fs.existsSync(sourceDir)) {
    console.warn(`[build-server] ${label} directory not found at ${sourceDir}, skipping`);
    return false;
  }
  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(targetDir, { recursive: true });
  fs.cpSync(sourceDir, targetDir, { recursive: true });
  console.log(`[build-server] Copied ${label} to ${path.relative(root, targetDir)}`);
  return true;
}

async function build() {
  console.log('[build-server] Building backend server...');

  try {
    const targetDistDir = path.join(root, 'dist');
    fs.mkdirSync(targetDistDir, { recursive: true });

    await esbuild.build({
      entryPoints: [path.join(root, 'server', 'index.ts')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      banner: {
        js: 'const __importMetaUrl = require("url").pathToFileURL(__filename).href;',
      },
      define: {
        'import.meta.url': '__importMetaUrl',
      },
      plugins: [pgliteVectorPathPlugin],
      external: [
        'pg-native',
        'keytar',
        'bcrypt',
        'jsdom',
        'punycode',
        '@aws-sdk/client-s3',
        './vite.js',
        './vite',
      ],
      outfile: path.join(targetDistDir, 'index.cjs'),
    });

    // Copy PGlite runtime binaries (.wasm, .data) and vector.tar.gz into dist/
    const pgliteDistDir = path.join(root, 'node_modules', '@electric-sql', 'pglite', 'dist');
    const requiredExtensions = ['vector.tar.gz'];
    if (fs.existsSync(pgliteDistDir)) {
      const files = fs.readdirSync(pgliteDistDir);
      for (const file of files) {
        if (
          file.endsWith('.wasm') ||
          file.endsWith('.data') ||
          requiredExtensions.includes(file)
        ) {
          fs.copyFileSync(path.join(pgliteDistDir, file), path.join(targetDistDir, file));
          console.log(`[build-server] Copied PGlite asset to dist/${file}`);
        }
      }
    }

    // Build Electron main process and preload script if sources exist
    const electronMain = path.join(root, 'electron', 'main.ts');
    const electronPreload = path.join(root, 'electron', 'preload.ts');
    if (fs.existsSync(electronMain)) {
      console.log('[build-server] Building Electron main process...');
      await esbuild.build({
        entryPoints: [electronMain],
        bundle: true,
        platform: 'node',
        format: 'cjs',
        banner: {
          js: 'const __importMetaUrl = require("url").pathToFileURL(__filename).href;',
        },
        define: {
          'import.meta.url': '__importMetaUrl',
        },
        external: ['electron', 'electron-updater', 'keytar'],
        outfile: path.join(targetDistDir, 'electron', 'main.js'),
      });
      console.log('[build-server] Built Electron main: dist/electron/main.js');
    }

    if (fs.existsSync(electronPreload)) {
      console.log('[build-server] Building Electron preload script...');
      await esbuild.build({
        entryPoints: [electronPreload],
        bundle: true,
        platform: 'node',
        format: 'cjs',
        external: ['electron'],
        outfile: path.join(targetDistDir, 'electron', 'preload.js'),
      });
      console.log('[build-server] Built Electron preload: dist/electron/preload.js');
    }

    // Write CommonJS package boundary for dist/electron so Electron/Node loads
    // bundled CJS .js files cleanly even when root package.json sets "type": "module".
    const electronDistDir = path.join(targetDistDir, 'electron');
    if (fs.existsSync(electronDistDir)) {
      const electronPkgPath = path.join(electronDistDir, 'package.json');
      fs.writeFileSync(electronPkgPath, `${JSON.stringify({ type: 'commonjs' }, null, 2)}\n`, 'utf8');
      console.log('[build-server] Wrote dist/electron/package.json ({"type": "commonjs"})');
    }

    // Remove any stale legacy SQLite migrations from dist/migrations
    const legacySqliteTarget = path.join(targetDistDir, 'migrations', 'sqlite');
    if (fs.existsSync(legacySqliteTarget)) {
      fs.rmSync(legacySqliteTarget, { recursive: true, force: true });
    }

    // Copy PostgreSQL migrations for cloud/container deployments
    copyDirectory(
      path.join(root, 'server', 'migrations', 'postgres'),
      path.join(targetDistDir, 'migrations', 'postgres'),
      'PostgreSQL migrations',
    );

    // Copy PGlite migrations for local/desktop deployments
    copyDirectory(
      path.join(root, 'server', 'migrations', 'pglite'),
      path.join(targetDistDir, 'migrations', 'pglite'),
      'PGlite migrations',
    );

    console.log('[build-server] Backend server build successful: dist/index.cjs');
  } catch (error) {
    console.error('[build-server] Backend server build failed:', error);
    process.exit(1);
  }
}

build();
