import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import cors from 'cors';
import request from 'supertest';
import { createApp, isFirebaseFunctionsRuntime } from '../../server/app';
import { _resetRuntimeConfig } from '../../server/config/runtime';
import { securityHeaders } from '../../server/middleware/security';
import { tracingMiddleware } from '../../server/middleware/tracing';
import {
  livenessCheckHandler,
  readinessCheckHandler,
  setShuttingDown,
} from '../../server/utils/health';

describe('App Security Headers, CORS & Health Wiring', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const envKeys = [
    'NODE_ENV',
    'DEPLOYMENT_MODE',
    'SENTRY_DSN',
    'FUNCTION_TARGET',
    'FIREBASE_CONFIG',
  ];

  beforeEach(() => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    process.env.NODE_ENV = 'test';
    process.env.DEPLOYMENT_MODE = 'cloud';
    _resetRuntimeConfig();
    setShuttingDown(false);
  });

  afterEach(() => {
    setShuttingDown(false);
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
    _resetRuntimeConfig();
  });

  it('detects Firebase Functions runtime from FUNCTION_TARGET or FIREBASE_CONFIG', () => {
    expect(isFirebaseFunctionsRuntime()).toBe(false);

    process.env.FUNCTION_TARGET = 'api';
    expect(isFirebaseFunctionsRuntime()).toBe(true);

    delete process.env.FUNCTION_TARGET;
    process.env.FIREBASE_CONFIG = '{"projectId":"demo"}';
    expect(isFirebaseFunctionsRuntime()).toBe(true);
  });

  it('mounts baseline security headers, tracing correlation ID, and /live health probe on createApp()', async () => {
    const app = createApp();
    app.use(securityHeaders);
    app.use(tracingMiddleware());
    app.get('/live', livenessCheckHandler);
    app.get('/api/storage/files/report.pdf', (_req, res) => res.json({ ok: true }));
    app.post('/api/logout', (_req, res) => res.json({ ok: true }));

    const liveRes = await request(app).get('/live');
    expect(liveRes.status).toBe(200);
    expect(liveRes.body).toMatchObject({
      status: 'alive',
      timestamp: expect.any(String),
      uptime: expect.any(Number),
    });
    expect(liveRes.headers['x-content-type-options']).toBe('nosniff');
    expect(liveRes.headers['x-frame-options']).toBe('DENY');
    expect(liveRes.headers['x-xss-protection']).toBe('1; mode=block');
    expect(liveRes.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(liveRes.headers['permissions-policy']).toContain('camera=()');
    expect(liveRes.headers['content-security-policy']).toContain("default-src 'self'");
    expect(liveRes.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(liveRes.headers['content-security-policy']).toContain("object-src 'none'");

    // API paths containing dots must never bypass security headers (SEC-H05)
    const dotPathRes = await request(app).get('/api/storage/files/report.pdf');
    expect(dotPathRes.status).toBe(200);
    expect(dotPathRes.headers['x-content-type-options']).toBe('nosniff');
    expect(dotPathRes.headers['x-frame-options']).toBe('DENY');

    // Logout paths clear site data
    const logoutRes = await request(app).post('/api/logout');
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers['clear-site-data']).toBe('"cache", "cookies", "storage"');
  });

  it('applies nonce-based CSP, HSTS, COEP, and Sentry connect-src in production cloud mode', async () => {
    process.env.NODE_ENV = 'production';
    process.env.DEPLOYMENT_MODE = 'cloud';
    process.env.SENTRY_DSN = 'https://key@o12345.ingest.sentry.io/999';

    const app = createApp();
    app.use(securityHeaders);
    app.get('/ping', (_req, res) => {
      res.json({ nonce: res.locals.cspNonce });
    });

    const first = await request(app).get('/ping');
    const second = await request(app).get('/ping');

    expect(first.status).toBe(200);
    expect(first.body.nonce).toBeTruthy();
    expect(second.body.nonce).toBeTruthy();
    expect(first.body.nonce).not.toBe(second.body.nonce);

    const csp = first.headers['content-security-policy'];
    expect(csp).toContain(`script-src 'self' 'nonce-${first.body.nonce}'`);
    expect(csp).toContain('https://o12345.ingest.sentry.io');
    expect(csp).toContain('upgrade-insecure-requests');
    expect(first.headers['strict-transport-security']).toBe(
      'max-age=31536000; includeSubDomains; preload'
    );
    expect(first.headers['cross-origin-embedder-policy']).toBe('credentialless');
    expect(first.headers['cross-origin-resource-policy']).toBe('same-origin');
  });

  it('omits HSTS and upgrade-insecure-requests in production local desktop mode', async () => {
    process.env.NODE_ENV = 'production';
    process.env.DEPLOYMENT_MODE = 'local';
    _resetRuntimeConfig();

    const app = createApp();
    app.use(securityHeaders);
    app.get('/ping', (_req, res) => res.json({ ok: true }));

    const res = await request(app).get('/ping');
    expect(res.status).toBe(200);
    expect(res.headers['strict-transport-security']).toBeUndefined();
    expect(res.headers['content-security-policy']).not.toContain('upgrade-insecure-requests');
  });

  it('enforces explicit CORS allowlist and returns 503 on /ready during graceful shutdown', async () => {
    const app = createApp();
    app.use(securityHeaders);
    app.use(
      cors({
        origin: ['https://app.cyberdocgen.com'],
        credentials: true,
        methods: ['GET', 'POST', 'OPTIONS'],
      })
    );
    app.get('/ready', readinessCheckHandler);
    app.get('/api/ping', (_req, res) => res.json({ ok: true }));

    const allowed = await request(app)
      .get('/api/ping')
      .set('Origin', 'https://app.cyberdocgen.com');
    expect(allowed.status).toBe(200);
    expect(allowed.headers['access-control-allow-origin']).toBe('https://app.cyberdocgen.com');
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');

    const disallowed = await request(app)
      .get('/api/ping')
      .set('Origin', 'https://evil.example.com');
    expect(disallowed.status).toBe(200);
    expect(disallowed.headers['access-control-allow-origin']).toBeUndefined();

    setShuttingDown(true);
    const shuttingDownReady = await request(app).get('/ready');
    expect(shuttingDownReady.status).toBe(503);
    expect(shuttingDownReady.body).toMatchObject({
      status: 'not ready',
      message: 'Server is shutting down',
      timestamp: expect.any(String),
    });
  });
});
