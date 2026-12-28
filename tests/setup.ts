// Polyfill requestSubmit FIRST before any imports (required by React Hook Form in jsdom).
// jsdom may define requestSubmit but throw "Not implemented", so always override in tests.
const installRequestSubmitPolyfill = (FormElement: typeof HTMLFormElement | undefined) => {
  if (!FormElement) {
    return;
  }

  Object.defineProperty(FormElement.prototype, 'requestSubmit', {
    configurable: true,
    writable: true,
    value: function() {
      this.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
    },
  });
};

if (typeof global !== 'undefined' && typeof HTMLFormElement !== 'undefined') {
  installRequestSubmitPolyfill(HTMLFormElement);
}
if (typeof window !== 'undefined' && typeof window.HTMLFormElement !== 'undefined') {
  installRequestSubmitPolyfill(window.HTMLFormElement);
}

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { toHaveNoViolations } from 'jest-axe';
import React from 'react';
import fs from 'fs';
import os from 'os';
import path from 'path';

expect.extend(toHaveNoViolations);
(globalThis as any).React = React;

// Set test environment variables
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://test:test@localhost:5432/test';
process.env.DEPLOYMENT_MODE = process.env.DEPLOYMENT_MODE || 'cloud';
// Force test environment - must override any shell-level NODE_ENV to ensure
// React act() works and logger doesn't redact IPs in tests.
process.env.NODE_ENV = 'test';
process.env.REPLIT_DOMAINS = process.env.REPLIT_DOMAINS || 'localhost,test.local';
process.env.REPL_ID = process.env.REPL_ID || 'test-repl-id';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret-key-for-testing-only';

// Isolate PGlite data directory per test file inside os.tmpdir() (NEVER repo root)
const tempDataRoot = process.env.CYBERDOCGEN_TEST_TMP_ROOT || os.tmpdir();
const workerId = process.env.VITEST_POOL_ID || process.env.VITEST_WORKER_ID || '0';
const isolatedTestDataPath = path.join(
  tempDataRoot,
  `cyberdocgen-pgdata-test-${workerId}-${Date.now()}-${Math.random().toString(36).slice(2)}`
);
process.env.LOCAL_DATA_PATH = isolatedTestDataPath;

function cleanupIsolatedTestDataDir(): void {
  try {
    if (fs.existsSync(isolatedTestDataPath)) {
      fs.rmSync(isolatedTestDataPath, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 50,
      });
    }
  } catch {
    // globalTeardown handles any remaining dirs once worker file handles close
  }
}

afterAll(() => {
  cleanupIsolatedTestDataDir();
});

process.once('exit', () => {
  cleanupIsolatedTestDataDir();
});

// Mock @replit/object-storage to prevent connection errors in tests
vi.mock('@replit/object-storage', () => {
  return {
    Client: vi.fn().mockImplementation(() => ({
      init: vi.fn().mockResolvedValue(undefined),
      uploadFromText: vi.fn().mockResolvedValue({ ok: true, error: null }),
      uploadFromBytes: vi.fn().mockResolvedValue({ ok: true, error: null }),
      downloadAsText: vi.fn().mockResolvedValue({ ok: true, value: '{}', error: null }),
      downloadAsBytes: vi.fn().mockResolvedValue({ ok: true, value: Buffer.from(''), error: null }),
      list: vi.fn().mockResolvedValue({ ok: true, value: [], error: null }),
      delete: vi.fn().mockResolvedValue({ ok: true, error: null }),
      exists: vi.fn().mockResolvedValue({ ok: true, value: true, error: null }),
    })),
  };
});

// Polyfill ResizeObserver for jsdom (required by Radix UI)
if (typeof global.ResizeObserver === 'undefined') {
  global.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as any;
}

// Polyfill pointer capture methods for jsdom (required by Radix UI)
if (typeof Element !== 'undefined') {
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = function() {
      return false;
    };
  }
  if (!Element.prototype.setPointerCapture) {
    Element.prototype.setPointerCapture = function() {};
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = function() {};
  }
}

// Polyfill scrollIntoView for jsdom
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = function() {};
}

// Mock window.matchMedia (only in browser/jsdom environment)
if (typeof window !== 'undefined') {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation(query => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });

  // Normalize relative fetch calls in jsdom so components using browser-style
  // "/api/*" URLs don't throw URL parsing/runtime connection errors in tests.
  const nativeFetch = globalThis.fetch?.bind(globalThis);
  if (nativeFetch) {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof input === 'string' && input.startsWith('/')) {
        const absoluteUrl = new URL(input, 'http://localhost').toString();
        try {
          return await nativeFetch(absoluteUrl, init);
        } catch {
          return new Response('{}', {
            status: 503,
            headers: { 'content-type': 'application/json' },
          });
        }
      }

      return nativeFetch(input as RequestInfo, init);
    }) as typeof fetch;
  }

  // Polyfill localStorage for jsdom
  const localStorageMock = (() => {
    let store: Record<string, string> = {};
    return {
      getItem: (key: string) => store[key] || null,
      setItem: (key: string, value: string) => { store[key] = value.toString(); },
      removeItem: (key: string) => { delete store[key]; },
      clear: () => { store = {}; },
      get length() { return Object.keys(store).length; },
      key: (i: number) => Object.keys(store)[i] || null
    };
  })();
  Object.defineProperty(window, 'localStorage', {
    value: localStorageMock,
    writable: true
  });
}

// Export all vitest functions
export { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi };
