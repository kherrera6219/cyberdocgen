/**
 * Real OpenAPI & API Envelope Contract Tests (TST-C1)
 *
 * Exercises REAL production modules:
 * - `server/config/swagger.ts` (`swaggerSpec`)
 * - `server/utils/health.ts` (`healthCheckHandler`, `readinessCheckHandler`, `livenessCheckHandler`)
 * - `server/routes/health.ts` (real Zod `metricsSchema` validation & response envelopes)
 * - `server/utils/errorHandling.ts` (`globalErrorHandler`, `validateQuery`, `commonSchemas`, AppErrors)
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

const { authState, mockDatabaseHealthService, mockRetentionSchedulerService } = vi.hoisted(() => ({
  authState: {
    authenticated: true,
    isSystemAdmin: true,
    userId: 'contract-admin-1',
  },
  mockDatabaseHealthService: {
    checkHealth: vi.fn(),
    getDatabaseStats: vi.fn(),
    verifyIntegrity: vi.fn(),
    logUsageMetric: vi.fn(),
  },
  mockRetentionSchedulerService: {
    getStatus: vi.fn(),
    runNow: vi.fn(),
  },
}));

vi.mock('../../server/replitAuth', () => ({
  isAuthenticated: (req: any, res: any, next: any) => {
    if (!authState.authenticated) {
      return res.status(401).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Authentication required' },
      });
    }
    req.session = { userId: authState.userId };
    req.user = { id: authState.userId, role: authState.isSystemAdmin ? 'admin' : 'user' };
    next();
  },
  requireSystemAdmin: () => (_req: any, res: any, next: any) => {
    if (!authState.isSystemAdmin) {
      return res.status(403).json({
        success: false,
        error: { code: 'FORBIDDEN', message: 'System administrator privileges required' },
      });
    }
    next();
  },
  getUserId: (req: any) => req.user?.id || req.session?.userId,
}));

vi.mock('../../server/services/databaseHealthService', () => ({
  databaseHealthService: mockDatabaseHealthService,
}));

vi.mock('../../server/services/retentionSchedulerService', () => ({
  retentionSchedulerService: mockRetentionSchedulerService,
}));

vi.mock('../../server/services/auditService', () => ({
  auditService: {
    logAction: vi.fn().mockResolvedValue(undefined),
  },
}));

import healthRouter from '../../server/routes/health';
import {
  healthCheckHandler,
  readinessCheckHandler,
  livenessCheckHandler,
  setShuttingDown,
  setMigrationsReady,
} from '../../server/utils/health';
import { swaggerSpec } from '../../server/config/swagger';
import {
  globalErrorHandler,
  validateQuery,
  commonSchemas,
  NotFoundError,
  ForbiddenError,
  UnauthorizedError,
  ValidationError,
  ConflictError,
  createSuccessResponse,
} from '../../server/utils/errorHandling';

function expectSuccessShape(body: any) {
  expect(body).toHaveProperty('success', true);
  expect(body).toHaveProperty('data');
}

function expectErrorShape(body: any) {
  expect(body).toHaveProperty('success', false);
  expect(body).toHaveProperty('error');
  expect(typeof body.error.code).toBe('string');
  expect(typeof body.error.message).toBe('string');
}

describe('OpenAPI 3.1 Specification Contract (server/config/swagger.ts)', () => {
  const spec = swaggerSpec as Record<string, any>;

  it('exposes valid OpenAPI 3.1.0 metadata and CyberDocGen API identity', () => {
    expect(spec.openapi).toBe('3.1.0');
    expect(spec.info?.title).toBe('CyberDocGen API');
    expect(typeof spec.info?.version).toBe('string');
    expect(Array.isArray(spec.servers)).toBe(true);
    expect(spec.servers.length).toBeGreaterThan(0);
  });

  it('defines canonical securitySchemes, Error/HealthCheck/Document schemas, and standard error responses', () => {
    const schemes = spec.components?.securitySchemes;
    expect(schemes).toBeDefined();
    expect(schemes.cookieAuth).toMatchObject({ type: 'apiKey', in: 'cookie', name: 'connect.sid' });
    expect(schemes.csrfToken).toMatchObject({ type: 'apiKey', in: 'header', name: 'X-CSRF-Token' });

    const schemas = spec.components?.schemas;
    expect(schemas?.Error?.properties?.error?.required).toEqual(
      expect.arrayContaining(['code', 'message'])
    );
    expect(schemas?.HealthCheck?.properties?.status?.enum).toEqual([
      'healthy',
      'degraded',
      'unhealthy',
    ]);
    expect(schemas?.Document).toBeDefined();
    expect(schemas?.User).toBeDefined();

    const responses = spec.components?.responses;
    expect(responses?.UnauthorizedError).toBeDefined();
    expect(responses?.ForbiddenError).toBeDefined();
    expect(responses?.NotFoundError).toBeDefined();
    expect(responses?.ValidationError).toBeDefined();
    expect(responses?.RateLimitError).toBeDefined();
  });

  it('includes documented API paths from server/routes', () => {
    expect(spec.paths).toBeDefined();
    expect(typeof spec.paths).toBe('object');
  });
});

describe('Real Health Probe Contracts (server/utils/health.ts)', () => {
  let app: express.Express;

  beforeEach(() => {
    setShuttingDown(false);
    setMigrationsReady(true);
    app = express();
    app.use(express.json());
    app.get('/health', healthCheckHandler);
    app.get('/ready', readinessCheckHandler);
    app.get('/live', livenessCheckHandler);
  });

  afterEach(() => {
    setShuttingDown(false);
  });

  it('GET /live returns 200 with alive status, ISO timestamp, and numeric uptime', async () => {
    const res = await request(app).get('/live');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body.status).toBe('alive');
    expect(Number.isNaN(Date.parse(res.body.timestamp))).toBe(false);
    expect(typeof res.body.uptime).toBe('number');
  });

  it('GET /health conforms to the OpenAPI HealthCheck schema', async () => {
    const res = await request(app).get('/health');
    expect([200, 503]).toContain(res.status);
    expect(['healthy', 'degraded', 'unhealthy']).toContain(res.body.status);
    expect(Number.isNaN(Date.parse(res.body.timestamp))).toBe(false);
    expect(typeof res.body.version).toBe('string');
    expect(typeof res.body.uptime).toBe('number');
    expect(res.body.checks).toHaveProperty('database');
    expect(res.body.checks).toHaveProperty('memory');
    expect(res.body.checks).toHaveProperty('disk');
    expect(res.body.checks).toHaveProperty('external_services');
  });

  it('GET /ready returns 503 immediately while draining (setShuttingDown(true))', async () => {
    setShuttingDown(true);
    const res = await request(app).get('/ready');
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('not ready');
    expect(res.body.message).toMatch(/shutting down/i);
  });
});

describe('Real globalErrorHandler & Validation Contracts (server/utils/errorHandling.ts)', () => {
  let app: express.Express;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.requestId = 'req-contract-123';
      next();
    });

    app.get('/not-found', (_req, _res, next) => next(new NotFoundError('Document not found')));
    app.get('/forbidden', (_req, _res, next) => next(new ForbiddenError('Insufficient permissions')));
    app.get('/unauthorized', (_req, _res, next) => next(new UnauthorizedError('Authentication required')));
    app.get('/validation', (_req, _res, next) => next(new ValidationError('Invalid input', { field: 'title' })));
    app.get('/conflict', (_req, _res, next) => next(new ConflictError('Duplicate entry')));
    app.get('/pg-unique', (_req, _res, next) => next(Object.assign(new Error('dup key'), { code: '23505' })));
    app.get('/pg-fk', (_req, _res, next) => next(Object.assign(new Error('fk'), { code: '23503' })));
    app.get('/pg-uuid', (_req, _res, next) => next(Object.assign(new Error('invalid uuid'), { code: '22P02' })));
    app.get('/unhandled', () => {
      throw new Error('Sensitive internal DB stack detail');
    });
    app.get('/paginated', validateQuery(commonSchemas.pagination), (req, res) => {
      res.json(createSuccessResponse({ query: req.validatedQuery }, req.requestId));
    });
    app.delete('/resource', (_req, res) => res.status(204).end());

    app.use(globalErrorHandler);
  });

  it('maps AppError subclasses to canonical error envelopes with requestId', async () => {
    const cases = [
      { path: '/not-found', status: 404, code: 'NOT_FOUND' },
      { path: '/forbidden', status: 403, code: 'FORBIDDEN' },
      { path: '/unauthorized', status: 401, code: 'UNAUTHORIZED' },
      { path: '/validation', status: 400, code: 'VALIDATION_ERROR' },
      { path: '/conflict', status: 409, code: 'CONFLICT' },
    ];

    for (const c of cases) {
      const res = await request(app).get(c.path);
      expect(res.status).toBe(c.status);
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expectErrorShape(res.body);
      expect(res.body.error.code).toBe(c.code);
      expect(res.body.error.requestId).toBe('req-contract-123');
    }
  });

  it('maps PostgreSQL error codes (23505, 23503, 22P02) without leaking SQL details', async () => {
    const uniqueRes = await request(app).get('/pg-unique');
    expect(uniqueRes.status).toBe(409);
    expect(uniqueRes.body.error.code).toBe('CONFLICT');

    const fkRes = await request(app).get('/pg-fk');
    expect(fkRes.status).toBe(400);
    expect(fkRes.body.error.code).toBe('FOREIGN_KEY_VIOLATION');

    const uuidRes = await request(app).get('/pg-uuid');
    expect(uuidRes.status).toBe(400);
    expect(uuidRes.body.error.code).toBe('INVALID_INPUT');
  });

  it('sanitizes generic 500 errors and never leaks internal Error.message', async () => {
    const res = await request(app).get('/unhandled');
    expect(res.status).toBe(500);
    expectErrorShape(res.body);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
    expect(res.body.error.message).not.toContain('Sensitive internal DB stack detail');
  });

  it('enforces real commonSchemas.pagination query validation', async () => {
    const valid = await request(app).get('/paginated?page=2&limit=25&sortOrder=asc');
    expect(valid.status).toBe(200);
    expectSuccessShape(valid.body);
    expect(valid.body.data.query).toMatchObject({ page: 2, limit: 25, sortOrder: 'asc' });

    const negativePage = await request(app).get('/paginated?page=-1');
    expect(negativePage.status).toBe(400);
    expectErrorShape(negativePage.body);
    expect(negativePage.body.error.code).toBe('VALIDATION_ERROR');

    const oversizedLimit = await request(app).get('/paginated?limit=9999');
    expect(oversizedLimit.status).toBe(400);
    expect(oversizedLimit.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns empty body for 204 No Content', async () => {
    const res = await request(app).delete('/resource');
    expect(res.status).toBe(204);
    expect(res.text).toBe('');
  });
});

describe('Real Health Router Contracts (server/routes/health.ts)', () => {
  let app: express.Express;

  beforeEach(() => {
    vi.clearAllMocks();
    authState.authenticated = true;
    authState.isSystemAdmin = true;

    mockDatabaseHealthService.checkHealth.mockResolvedValue({
      status: 'healthy',
      latencyMs: 3,
      engine: 'pglite',
    });
    mockDatabaseHealthService.logUsageMetric.mockResolvedValue(undefined);
    mockRetentionSchedulerService.getStatus.mockReturnValue({ running: false, lastRunAt: null });

    app = express();
    app.use(express.json());
    app.use('/api/health', healthRouter);
    app.use(globalErrorHandler);
  });

  it('GET /api/health/database returns canonical success envelope for system admins', async () => {
    const res = await request(app).get('/api/health/database');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expectSuccessShape(res.body);
    expect(res.body.data).toMatchObject({ status: 'healthy', engine: 'pglite' });
  });

  it('GET /api/health/database rejects non-admin callers with 403', async () => {
    authState.isSystemAdmin = false;
    const res = await request(app).get('/api/health/database');
    expect(res.status).toBe(403);
    expectErrorShape(res.body);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('POST /api/health/metrics enforces real Zod regex /^[a-zA-Z0-9._:-]+$/ including colons', async () => {
    const validDot = await request(app)
      .post('/api/health/metrics')
      .send({ eventType: 'page.view', eventData: { page: '/dashboard' } });
    expect(validDot.status).toBe(200);
    expect(validDot.body.success).toBe(true);

    // Parity check with server/routes/health.ts:14 (allows colons)
    const validColon = await request(app)
      .post('/api/health/metrics')
      .send({ eventType: 'ai:doc.generated_v1', eventData: { count: 1 } });
    expect(validColon.status).toBe(200);
    expect(validColon.body.success).toBe(true);
    expect(mockDatabaseHealthService.logUsageMetric).toHaveBeenCalledWith(
      'ai:doc.generated_v1',
      { count: 1 }
    );
  });

  it('POST /api/health/metrics rejects missing, XSS, or invalid eventType payloads with 400 VALIDATION_ERROR', async () => {
    const invalidPayloads = [
      {},
      { eventType: '' },
      { eventType: '<script>alert(1)</script>' },
      { eventType: 'metric with spaces' },
      { eventType: 'a'.repeat(101) },
    ];

    for (const payload of invalidPayloads) {
      const res = await request(app).post('/api/health/metrics').send(payload);
      expect(res.status).toBe(400);
      expectErrorShape(res.body);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(mockDatabaseHealthService.logUsageMetric).not.toHaveBeenCalled();
  });
});
