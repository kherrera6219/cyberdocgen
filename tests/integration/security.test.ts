/**
 * Real Enterprise Security Integration Tests (TST-C1)
 *
 * Exercises REAL production security middleware, SSRF egress controls,
 * XSS/CSP vault sanitization, multi-tenant PGlite isolation, rate limiting
 * on dot-containing paths, and SQLi input/threat defenses.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import express from 'express';
import request from 'supertest';
import cookieParser from 'cookie-parser';
import session from 'express-session';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { eq, sql } from 'drizzle-orm';

import {
  securityHeaders,
  csrfProtection,
  threatDetection,
  errorHandler,
  requestLogger,
  requireMFAForHighRisk,
  generalLimiter,
} from '../../server/middleware/security';
import {
  validateUrl,
  isBlockedIP,
  egressControlMiddleware,
} from '../../server/middleware/egressControl';
import {
  extractOrganizationContext,
  requireOrganization,
  getDocumentWithOrgCheck,
  invalidateUserOrganizationCache,
  type MultiTenantRequest,
} from '../../server/middleware/multiTenant';
import {
  ForbiddenError,
  globalErrorHandler,
  validateQuery,
  commonSchemas,
} from '../../server/utils/errorHandling';
import { auditorVaultService } from '../../server/services/auditorVaultService';
import { threatDetectionService } from '../../server/services/threatDetectionService';
import { db, getDbAsync } from '../../server/db';
import {
  organizations,
  users,
  userOrganizations,
  companyProfiles,
  documents,
} from '@shared/schema';

describe('Real Security Middleware (server/middleware/security.ts)', () => {
  let app: express.Express;

  beforeEach(() => {
    app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use(
      session({
        secret: 'test-secret-key-for-security-suite-only',
        resave: false,
        saveUninitialized: true,
      })
    );
  });

  describe('securityHeaders', () => {
    it('sets hardened security headers and omits legacy Replit CSP origins', async () => {
      app.use(securityHeaders);
      app.get('/test', (_req, res) => res.sendStatus(200));

      const response = await request(app).get('/test');

      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['x-frame-options']).toBe('DENY');
      expect(response.headers['x-xss-protection']).toBe('1; mode=block');
      expect(response.headers['content-security-policy']).toBeDefined();
      expect(response.headers['content-security-policy']).not.toContain('replit.com');
    });

    it('sets HSTS in production', async () => {
      const originalEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        app.use(securityHeaders);
        app.get('/test', (_req, res) => res.sendStatus(200));

        const response = await request(app).get('/test');
        expect(response.headers['strict-transport-security']).toBeDefined();
      } finally {
        process.env.NODE_ENV = originalEnv;
      }
    });
  });

  describe('generalLimiter on dot-containing API paths (SEC-H05)', () => {
    it('applies rate-limit headers on API paths containing dots (no blanket `.` bypass)', async () => {
      const originalEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'development';
      try {
        app.use(generalLimiter);
        app.get('/api/v1/users/john.doe', (_req, res) => res.json({ ok: true }));
        app.get('/api/documents/soc2.report.v1', (_req, res) => res.json({ ok: true }));

        const userRes = await request(app).get('/api/v1/users/john.doe');
        expect(userRes.status).toBe(200);
        expect(userRes.headers['ratelimit-limit'] || userRes.headers['x-ratelimit-limit']).toBeDefined();

        const docRes = await request(app).get('/api/documents/soc2.report.v1');
        expect(docRes.status).toBe(200);
        expect(docRes.headers['ratelimit-limit'] || docRes.headers['x-ratelimit-limit']).toBeDefined();
      } finally {
        process.env.NODE_ENV = originalEnv;
      }
    });
  });

  describe('csrfProtection', () => {
    it('skips CSRF check in test environment (default)', async () => {
      app.use(csrfProtection);
      app.post('/test', (_req, res) => res.sendStatus(200));

      const response = await request(app).post('/test');
      expect(response.status).toBe(200);
    });

    it('enforces CSRF when NODE_ENV is not test', () => {
      const originalEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'development';
      try {
        const mockReq: any = {
          method: 'POST',
          path: '/api/action',
          cookies: {},
          get: vi.fn().mockReturnValue(undefined),
          session: { csrfToken: 'token' },
        };
        const mockRes: any = {};
        const mockNext = vi.fn();

        csrfProtection(mockReq, mockRes, mockNext);

        expect(mockNext).toHaveBeenCalledWith(expect.any(ForbiddenError));
        const error = mockNext.mock.calls[0][0];
        expect(error.code).toBe('CSRF_TOKEN_MISSING');
      } finally {
        process.env.NODE_ENV = originalEnv;
      }
    });

    it('sets CSRF cookie on GET requests and blocks state-changing POST without token', async () => {
      const originalEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'development';
      try {
        app.use(csrfProtection);
        app.get('/csrf-init', (_req, res) => res.sendStatus(200));
        app.post('/state-change', (_req, res) => res.json({ success: true }));
        app.use(globalErrorHandler);

        const getRes = await request(app).get('/csrf-init');
        expect(getRes.headers['set-cookie']).toEqual(
          expect.arrayContaining([expect.stringContaining('csrf-token=')])
        );

        const postRes = await request(app)
          .post('/state-change')
          .set('Content-Type', 'application/json')
          .send({ data: 'test' });
        expect(postRes.status).toBe(403);
        expect(postRes.body.error.code).toBe('CSRF_TOKEN_MISSING');
      } finally {
        process.env.NODE_ENV = originalEnv;
      }
    });
  });

  describe('Real threatDetection & SQL Injection Validation', () => {
    const SQL_INJECTION_PAYLOADS = [
      "' OR '1'='1",
      "'; DROP TABLE users; --",
      "' UNION SELECT * FROM users --",
      '1; SELECT * FROM information_schema.tables',
      "admin'--",
      "' OR 1=1--",
    ];

    it('detects real SQL injection payloads via real threatDetectionService', () => {
      const threat = threatDetectionService.analyzeRequest({
        ip: '198.51.100.10',
        path: '/api/documents',
        method: 'GET',
        query: { search: "' UNION SELECT * FROM users --" },
        body: {},
        headers: { 'user-agent': 'vitest-security-agent' },
        get: (h: string) => (h.toLowerCase() === 'user-agent' ? 'vitest-security-agent' : undefined),
      } as any);

      expect(threat).not.toBeNull();
      expect(threat?.type).toBe('sql_injection');
    });

    it('blocks SQL injection payloads in real pagination query validation', async () => {
      app.get('/api/audit', validateQuery(commonSchemas.pagination), (req, res) => {
        res.json({ success: true, query: req.validatedQuery });
      });
      app.use(globalErrorHandler);

      for (const payload of SQL_INJECTION_PAYLOADS) {
        const res = await request(app).get(`/api/audit?page=${encodeURIComponent(payload)}`);
        expect(res.status).toBe(400);
        expect(res.body.success).toBe(false);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
      }
    });

    it('passes clean requests through threatDetection middleware', async () => {
      app.use(threatDetection);
      app.get('/api/clean', (_req, res) => res.sendStatus(200));
      app.use(errorHandler);

      const response = await request(app).get('/api/clean?page=1&limit=10');
      expect(response.status).toBe(200);
    });
  });

  describe('errorHandler & requestLogger', () => {
    it('handles generic errors with 500 status', async () => {
      app.get('/error', () => {
        throw new Error('Boom');
      });
      app.use(errorHandler);

      const response = await request(app).get('/error');
      expect(response.status).toBe(500);
      expect(response.body.code).toBe('INTERNAL_ERROR');
    });

    it('logs requests cleanly through requestLogger', async () => {
      app.use(requestLogger);
      app.get('/logged', (_req, res) => res.sendStatus(200));

      const response = await request(app).get('/logged');
      expect(response.status).toBe(200);
    });
  });

  describe('requireMFAForHighRisk', () => {
    it('accepts high-risk requests with recent session MFA verification', () => {
      const req: any = {
        path: '/api/admin/users',
        session: {
          userId: 'enterprise-user',
          mfaVerified: true,
          mfaVerifiedAt: new Date().toISOString(),
        },
      };
      const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn() };
      const next = vi.fn();

      requireMFAForHighRisk(req, res, next);
      expect(next).toHaveBeenCalledWith();
      expect(res.status).not.toHaveBeenCalled();
    });

    it('blocks high-risk requests when MFA verification is stale', () => {
      const req: any = {
        path: '/api/admin/users',
        session: {
          userId: 'enterprise-user',
          mfaVerified: true,
          mfaVerifiedAt: new Date(Date.now() - 31 * 60 * 1000).toISOString(),
        },
      };
      const res: any = { status: vi.fn().mockReturnThis(), json: vi.fn() };
      const next = vi.fn();

      requireMFAForHighRisk(req, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          error: expect.objectContaining({ code: 'MFA_VERIFICATION_EXPIRED' }),
        })
      );
    });
  });
});

describe('Real SSRF Egress Control (server/middleware/egressControl.ts)', () => {
  it('blocks IPv6 loopback, IPv4-mapped IPv6, cloud metadata, RFC1918, and CGNAT IPs', () => {
    const blockedIps = [
      '::1',
      '[::1]',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '169.254.169.254',
      '100.100.100.200',
      'fd00:ec2::254',
      '127.0.0.1',
      '10.0.0.1',
      '172.16.0.1',
      '192.168.1.10',
      '100.64.0.1',
      '0.0.0.0',
      '2130706433', // decimal 127.0.0.1
    ];

    for (const ip of blockedIps) {
      expect(isBlockedIP(ip), `Expected ${ip} to be blocked`).toBe(true);
    }

    expect(isBlockedIP('8.8.8.8')).toBe(false);
    expect(isBlockedIP('1.1.1.1')).toBe(false);
  });

  it('rejects SSRF URLs including IPv6 [::1], ::ffff:127.0.0.1, metadata, and file:// schemes', () => {
    const blockedUrls = [
      'http://[::1]:5000/admin',
      'http://[::ffff:127.0.0.1]/secret',
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://localhost:5432/',
      'file:///etc/passwd',
      'https://user:pass@api.github.com/repos',
    ];

    for (const target of blockedUrls) {
      const check = validateUrl(target);
      expect(check.valid, `Expected ${target} to fail validateUrl`).toBe(false);
    }

    expect(validateUrl('https://api.github.com/repos/org/repo', { strictMode: true }).valid).toBe(true);
  });

  it('blocks SSRF via baseUrl/webhookUrl in body & query and refuses phantom /api/webhooks bypass', async () => {
    const app = express();
    app.use(express.json());
    app.use(egressControlMiddleware({ bypassPaths: ['/api/webhooks'] }));
    app.post('/api/connectors', (_req, res) => res.json({ ok: true }));
    app.post('/api/webhooks', (_req, res) => res.json({ ok: true }));
    app.get('/api/crawler', (_req, res) => res.json({ ok: true }));

    // baseUrl SSRF in body
    const baseUrlRes = await request(app)
      .post('/api/connectors')
      .send({ baseUrl: 'http://169.254.169.254/latest/meta-data/' });
    expect(baseUrlRes.status).toBe(400);
    expect(baseUrlRes.body.error.code).toBe('INVALID_URL');

    // IPv6 loopback in query
    const queryRes = await request(app).get(
      `/api/crawler?url=${encodeURIComponent('http://[::1]:5000/internal')}`
    );
    expect(queryRes.status).toBe(400);
    expect(queryRes.body.error.code).toBe('INVALID_URL');

    // Phantom /api/webhooks bypass must NOT skip egress control
    const webhookRes = await request(app)
      .post('/api/webhooks')
      .send({ webhookUrl: 'http://[::ffff:127.0.0.1]/admin' });
    expect(webhookRes.status).toBe(400);
    expect(webhookRes.body.error.code).toBe('INVALID_URL');

    // Public URL passes
    const validRes = await request(app)
      .post('/api/connectors')
      .send({ baseUrl: 'https://api.github.com' });
    expect(validRes.status).toBe(200);
  });
});

describe('Real AuditorVaultService XSS Escaping & CSP (server/services/auditorVaultService.ts)', () => {
  it('HTML-escapes all attacker payloads, avoids inline handlers, and emits strict nonce CSP', () => {
    const xssTitle = '<script>alert("xss-title")</script>';
    const xssOrg = '"><img src=x onerror=alert("xss-org")>';
    const xssMarkdown = '# Policy\n<svg onload=alert(1)>Body</svg>';

    const html = auditorVaultService.generateStandaloneVaultHtml({
      documentId: 'doc-xss-1',
      documentTitle: xssTitle,
      framework: 'SOC2',
      version: '1.0',
      organizationName: xssOrg,
      generatedAt: '2026-12-28T00:00:00.000Z',
      contentMarkdown: xssMarkdown,
      signatures: [],
      evidence: [
        {
          id: 'ev-1',
          fileName: '<script>evil()</script>.pdf',
          fileType: 'application/pdf',
          sha256Hash: 'a'.repeat(64),
          fileSizeBytes: 1024,
          uploadedAt: '2026-12-28T00:00:00.000Z',
          controlsCovered: ['CC6.1'],
        },
      ],
      controls: [
        {
          controlId: 'CC6.1',
          framework: 'SOC2',
          title: '<img src=x onerror=alert(2)>',
          status: 'implemented',
          implementationNarrative: 'Enforced via SSO',
          evidenceIds: ['ev-1'],
        },
      ],
    });

    // Raw HTML injection payloads must never appear unescaped
    expect(html).not.toContain('<script>alert("xss-title")</script>');
    expect(html).not.toContain('<img src=x onerror=alert("xss-org")>');
    expect(html).not.toContain('<svg onload=alert(1)>');
    expect(html).not.toContain('<script>evil()</script>');
    expect(html).not.toMatch(/\sonclick=/i);
    expect(html).not.toMatch(/\sonchange=/i);

    // Escaped output & strict nonce-based CSP must be present
    expect(html).toContain('&lt;script&gt;alert(&quot;xss-title&quot;)&lt;/script&gt;');
    expect(html).toMatch(
      /<meta http-equiv="Content-Security-Policy" content="default-src 'none';[^"]*script-src 'nonce-[A-Za-z0-9+/=]+';/
    );
  });
});

describe('Real Multi-Tenant Data Isolation Backed by PGlite (server/middleware/multiTenant.ts)', () => {
  let orgAId: string;
  let orgBId: string;
  let userAId: string;
  let userBId: string;
  let docAId: string;

  beforeAll(async () => {
    await getDbAsync();
    await db.execute(sql`CREATE EXTENSION IF NOT EXISTS vector`);
    await migrate(db, { migrationsFolder: './server/migrations/pglite' });

    const suffix = Date.now().toString(36);
    const [orgA] = await db
      .insert(organizations)
      .values({ name: 'Tenant Alpha', slug: `tenant-alpha-${suffix}` })
      .returning();
    const [orgB] = await db
      .insert(organizations)
      .values({ name: 'Tenant Beta', slug: `tenant-beta-${suffix}` })
      .returning();
    orgAId = orgA.id;
    orgBId = orgB.id;

    const [userA] = await db
      .insert(users)
      .values({
        email: `alice.${suffix}@alpha.test`,
        username: `alice_${suffix}`,
        role: 'user',
      })
      .returning();
    const [userB] = await db
      .insert(users)
      .values({
        email: `bob.${suffix}@beta.test`,
        username: `bob_${suffix}`,
        role: 'user',
      })
      .returning();
    userAId = userA.id;
    userBId = userB.id;

    await db.insert(userOrganizations).values([
      { userId: userAId, organizationId: orgAId, role: 'admin', isDefault: true },
      { userId: userBId, organizationId: orgBId, role: 'admin', isDefault: true },
    ]);

    const [profileA] = await db
      .insert(companyProfiles)
      .values({
        organizationId: orgAId,
        createdBy: userAId,
        companyName: 'Alpha Corp',
        industry: 'Technology',
        companySize: '50-200',
        headquarters: 'NYC',
        dataClassification: 'Confidential',
        businessApplications: 'Core SaaS',
      })
      .returning();

    const [docA] = await db
      .insert(documents)
      .values({
        organizationId: orgAId,
        companyProfileId: profileA.id,
        createdBy: userAId,
        title: 'Alpha Confidential SOC 2 Policy',
        framework: 'SOC2',
        category: 'policy',
        content: 'Alpha tenant secret controls',
        status: 'approved',
        version: 1,
      })
      .returning();
    docAId = docA.id;

    invalidateUserOrganizationCache(userAId);
    invalidateUserOrganizationCache(userBId);
  });

  afterAll(async () => {
    try {
      await db.delete(documents).where(eq(documents.id, docAId));
      await db.delete(companyProfiles).where(eq(companyProfiles.organizationId, orgAId));
      await db.delete(userOrganizations).where(eq(userOrganizations.userId, userAId));
      await db.delete(userOrganizations).where(eq(userOrganizations.userId, userBId));
      await db.delete(users).where(eq(users.id, userAId));
      await db.delete(users).where(eq(users.id, userBId));
      await db.delete(organizations).where(eq(organizations.id, orgAId));
      await db.delete(organizations).where(eq(organizations.id, orgBId));
    } catch {
      // Best-effort cleanup
    }
  });

  function buildTenantApp(activeUserId: string) {
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.user = { id: activeUserId, claims: { sub: activeUserId } };
      req.session = { userId: activeUserId };
      next();
    });
    app.use(extractOrganizationContext);
    app.get('/api/tenant-docs/:id', requireOrganization, async (req: MultiTenantRequest, res) => {
      const check = await getDocumentWithOrgCheck(req.params.id, req.organizationId!);
      if (!check.authorized || !check.document) {
        return res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
      }
      return res.json({ success: true, data: check.document });
    });
    app.use(globalErrorHandler);
    return app;
  }

  it('rejects cross-tenant X-Organization-Id header with 403 ORG_ACCESS_DENIED', async () => {
    const appForAlice = buildTenantApp(userAId);

    const res = await request(appForAlice)
      .get(`/api/tenant-docs/${docAId}`)
      .set('X-Organization-Id', orgBId);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ORG_ACCESS_DENIED');
  });

  it('allows owner tenant to read own document and denies cross-tenant IDOR read from org-B', async () => {
    const appForAlice = buildTenantApp(userAId);
    const appForBob = buildTenantApp(userBId);

    const aliceRes = await request(appForAlice)
      .get(`/api/tenant-docs/${docAId}`)
      .set('X-Organization-Id', orgAId);
    expect(aliceRes.status).toBe(200);
    expect(aliceRes.body.data.id).toBe(docAId);

    // Bob (member of org-B) attempts direct IDOR on org-A's document
    const bobRes = await request(appForBob)
      .get(`/api/tenant-docs/${docAId}`)
      .set('X-Organization-Id', orgBId);
    expect(bobRes.status).toBe(404);
    expect(bobRes.body.success).toBe(false);
  });

  it('returns 403 from requireOrganization when caller has no organization context', async () => {
    const app = express();
    app.get('/protected', requireOrganization, (_req, res) => res.json({ success: true }));
    app.use(globalErrorHandler);

    const res = await request(app).get('/protected');
    expect(res.status).toBe(403);
  });
});
