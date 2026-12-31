import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  authenticated: true,
  userId: 'sysadmin-1',
  systemAdmin: true,
  orgRole: 'admin' as string,
  organizationId: 'org-1',
}));

const adminRepositoryMock = vi.hoisted(() => ({
  getUserRoleById: vi.fn(),
  listCloudIntegrations: vi.fn(),
  findCloudIntegration: vi.fn(),
  deleteCloudIntegration: vi.fn(),
  getStatsData: vi.fn(),
}));

const systemConfigMock = vi.hoisted(() => ({
  getOAuthSettingsForUI: vi.fn(),
  setOAuthCredentials: vi.fn(),
  getPDFDefaults: vi.fn(),
  setPDFDefaults: vi.fn(),
}));

const auditLogEventMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const performanceMetricsMock = vi.hoisted(() => vi.fn());
const alertMetricsMock = vi.hoisted(() => vi.fn());
const securityMetricsMock = vi.hoisted(() => vi.fn());

vi.mock('../../server/replitAuth', () => ({
  isAuthenticated: (_req: any, res: any, next: any) => {
    if (!authState.authenticated) {
      return res.status(401).json({
        success: false,
        error: { code: 'UNAUTHORIZED', message: 'Authentication required' },
      });
    }
    next();
  },
  getRequiredUserId: () => authState.userId,
  getUserId: () => (authState.authenticated ? authState.userId : undefined),
  requireSystemAdmin: () => (_req: any, res: any, next: any) => {
    if (!authState.systemAdmin) {
      return res.status(403).json({
        success: false,
        error: { code: 'FORBIDDEN', message: 'System admin access required' },
      });
    }
    next();
  },
  requireOrganizationRole:
    (...allowedRoles: string[]) =>
    (_req: any, res: any, next: any) => {
      if (!allowedRoles.includes(authState.orgRole)) {
        return res.status(403).json({
          success: false,
          error: { code: 'FORBIDDEN', message: 'Insufficient organization role' },
        });
      }
      next();
    },
}));

vi.mock('../../server/middleware/multiTenant', () => ({
  requireOrganization: (req: any, _res: any, next: any) => {
    req.organizationId = authState.organizationId;
    next();
  },
}));

vi.mock('../../server/repositories/adminRepository', () => ({
  adminRepository: adminRepositoryMock,
}));

vi.mock('../../server/services/systemConfigService', () => ({
  systemConfigService: systemConfigMock,
}));

vi.mock('../../server/services/auditService', () => ({
  auditService: {
    logAuditEvent: auditLogEventMock,
    logAction: vi.fn().mockResolvedValue(undefined),
  },
  AuditAction: {
    DELETE: 'delete',
    UPDATE: 'update',
  },
  RiskLevel: {
    HIGH: 'high',
    MEDIUM: 'medium',
  },
}));

vi.mock('../../server/services/performanceService', () => ({
  performanceService: { getMetrics: performanceMetricsMock },
}));

vi.mock('../../server/services/alertingService', () => ({
  alertingService: { getAlertMetrics: alertMetricsMock },
}));

vi.mock('../../server/services/threatDetectionService', () => ({
  threatDetectionService: { getSecurityMetrics: securityMetricsMock },
}));

vi.mock('../../server/utils/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import adminRouter from '../../server/routes/admin';
import { featureFlags } from '../../server/config/featureFlags';

function createAdminApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  return app;
}

describe('Admin Routes & Runtime Feature Flags (server/routes/admin.ts)', () => {
  const app = createAdminApp();

  beforeEach(() => {
    vi.clearAllMocks();
    featureFlags.reset();

    authState.authenticated = true;
    authState.userId = 'sysadmin-1';
    authState.systemAdmin = true;
    authState.orgRole = 'admin';
    authState.organizationId = 'org-1';

    adminRepositoryMock.getUserRoleById.mockResolvedValue('admin');
    adminRepositoryMock.listCloudIntegrations.mockResolvedValue([
      {
        id: 'int-1',
        organizationId: 'org-1',
        provider: 'google_drive',
        userId: 'user-2',
      },
    ]);
    adminRepositoryMock.findCloudIntegration.mockResolvedValue({
      id: 'int-1',
      organizationId: 'org-1',
      provider: 'google_drive',
      userId: 'user-2',
    });
    adminRepositoryMock.deleteCloudIntegration.mockResolvedValue(undefined);
    adminRepositoryMock.getStatsData.mockResolvedValue([
      [
        { id: 'sysadmin-1', role: 'owner', isActive: true, twoFactorEnabled: true },
        { id: 'user-2', role: 'member', isActive: false, twoFactorEnabled: false },
      ],
      [
        { id: 'int-1', provider: 'google_drive' },
        { id: 'int-2', provider: 'onedrive' },
      ],
      [
        { fileType: 'pdf', isSecurityLocked: true },
        { fileType: 'docx', isSecurityLocked: false },
        { fileType: 'xlsx', isSecurityLocked: true },
      ],
      [{ id: 'audit-1' }, { id: 'audit-2' }],
    ]);

    systemConfigMock.getOAuthSettingsForUI.mockResolvedValue({
      googleConfigured: true,
      microsoftConfigured: true,
    });
    systemConfigMock.setOAuthCredentials.mockResolvedValue(true);
    systemConfigMock.getPDFDefaults.mockResolvedValue({
      defaultEncryptionLevel: 'AES256',
      defaultWatermarkText: 'CONFIDENTIAL',
    });
    systemConfigMock.setPDFDefaults.mockResolvedValue(true);

    performanceMetricsMock.mockResolvedValue({ p95Ms: 42 });
    alertMetricsMock.mockResolvedValue({ activeAlerts: 0 });
    securityMetricsMock.mockResolvedValue({ blockedRequests: 3 });
  });

  afterEach(() => {
    featureFlags.reset();
  });

  describe('Feature flags API (GET / PUT /api/admin/feature-flags)', () => {
    it('enforces authentication and system admin RBAC on feature flag endpoints', async () => {
      authState.authenticated = false;
      await request(app).get('/api/admin/feature-flags').expect(401);

      authState.authenticated = true;
      authState.systemAdmin = false;
      await request(app).get('/api/admin/feature-flags').expect(403);
      await request(app)
        .put('/api/admin/feature-flags/ai.generation')
        .send({ enabled: false })
        .expect(403);
    });

    it('lists global and organization-scoped feature flags via GET /api/admin/feature-flags', async () => {
      featureFlags.setOrgOverride('org-99', 'ai.generation', false, 'sysadmin-1');

      const globalRes = await request(app).get('/api/admin/feature-flags').expect(200);
      expect(globalRes.body.success).toBe(true);
      expect(globalRes.body.data['ai.generation']).toMatchObject({
        key: 'ai.generation',
        enabled: true,
        source: 'default',
      });
      expect(globalRes.body.data['maintenance.readOnly']).toMatchObject({
        enabled: false,
        source: 'default',
      });

      const orgRes = await request(app)
        .get('/api/admin/feature-flags?organizationId=org-99')
        .expect(200);
      expect(orgRes.body.data['ai.generation']).toMatchObject({
        enabled: false,
        source: 'org_override',
      });
    });

    it('sets and clears global and org-scoped feature flags and records high-risk audit events', async () => {
      const setGlobal = await request(app)
        .put('/api/admin/feature-flags/maintenance.readOnly')
        .send({ enabled: true })
        .expect(200);
      expect(setGlobal.body.success).toBe(true);
      expect(setGlobal.body.data).toMatchObject({
        key: 'maintenance.readOnly',
        enabled: true,
        source: 'runtime_override',
      });
      expect(auditLogEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'sysadmin-1',
          action: 'update',
          resourceType: 'feature_flag',
          resourceId: 'maintenance.readOnly',
          riskLevel: 'high',
          additionalContext: expect.objectContaining({
            scope: 'global',
            clear: false,
            enabled: true,
          }),
        })
      );

      const clearGlobal = await request(app)
        .put('/api/admin/feature-flags/maintenance.readOnly')
        .send({ clear: true })
        .expect(200);
      expect(clearGlobal.body.data).toMatchObject({
        enabled: false,
        source: 'default',
      });

      const setOrg = await request(app)
        .put('/api/admin/feature-flags/webCrawler')
        .send({ enabled: false, organizationId: 'org-42' })
        .expect(200);
      expect(setOrg.body.data).toMatchObject({
        key: 'webCrawler',
        enabled: false,
        source: 'org_override',
      });

      const clearOrg = await request(app)
        .put('/api/admin/feature-flags/webCrawler')
        .send({ clear: true, organizationId: 'org-42' })
        .expect(200);
      expect(clearOrg.body.data).toMatchObject({
        key: 'webCrawler',
        enabled: true,
        source: 'default',
      });
    });

    it('rejects invalid feature flag keys and missing enabled/clear fields with 400', async () => {
      const invalidBody = await request(app)
        .put('/api/admin/feature-flags/ai.generation')
        .send({})
        .expect(400);
      expect(invalidBody.body.error.code).toBe('VALIDATION_ERROR');

      const invalidKey = await request(app)
        .put('/api/admin/feature-flags/bad%20flag!key')
        .send({ enabled: false })
        .expect(400);
      expect(invalidKey.body.error.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('Tenant-scoped RBAC and platform superadmin overview routes', () => {
    it('enforces organization role RBAC on cloud-integrations and stats endpoints', async () => {
      authState.orgRole = 'member';
      await request(app).get('/api/admin/cloud-integrations').expect(403);
      await request(app).delete('/api/admin/cloud-integrations/int-1').expect(403);
      await request(app).get('/api/admin/stats').expect(403);
    });

    it('restricts ?scope=all to platform superadmins on stats and cloud-integrations', async () => {
      // Regular admin cannot escalate to platform scope
      adminRepositoryMock.getUserRoleById.mockResolvedValue('admin');
      const orgStats = await request(app).get('/api/admin/stats?scope=all').expect(200);
      expect(adminRepositoryMock.getStatsData).toHaveBeenCalledWith('org-1', false);
      expect(orgStats.body.data.scope).toBe('organization');
      expect(orgStats.body.data.organizationId).toBe('org-1');
      expect(orgStats.body.data.integrations).toEqual({ total: 2, google: 1, microsoft: 1 });
      expect(orgStats.body.data.security).toEqual({ mfaEnabled: 1, recentAudits: 2 });

      // Platform superadmin gets cross-tenant scope
      adminRepositoryMock.getUserRoleById.mockResolvedValue('platform_superadmin');
      const platformStats = await request(app).get('/api/admin/stats?scope=all').expect(200);
      expect(adminRepositoryMock.getStatsData).toHaveBeenCalledWith('org-1', true);
      expect(platformStats.body.data.scope).toBe('platform');
      expect(platformStats.body.data.organizationId).toBeUndefined();

      await request(app).get('/api/admin/cloud-integrations?scope=all').expect(200);
      expect(adminRepositoryMock.listCloudIntegrations).toHaveBeenCalledWith('org-1', true);
    });

    it('deletes cloud integrations with audit trail and returns 404 when not found', async () => {
      await request(app).delete('/api/admin/cloud-integrations/int-1').expect(200);
      expect(adminRepositoryMock.deleteCloudIntegration).toHaveBeenCalledWith('int-1', 'org-1', false);
      expect(auditLogEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'delete',
          resourceType: 'cloud_integration',
          resourceId: 'int-1',
          organizationId: 'org-1',
        })
      );

      adminRepositoryMock.findCloudIntegration.mockResolvedValueOnce(null);
      const missing = await request(app).delete('/api/admin/cloud-integrations/missing').expect(404);
      expect(missing.body.error.code).toBe('NOT_FOUND');
    });

    it('serves monitoring overview and validates OAuth/PDF defaults endpoints', async () => {
      const monitoring = await request(app).get('/api/admin/monitoring').expect(200);
      expect(monitoring.body.data).toMatchObject({
        performance: { p95Ms: 42 },
        alerts: { activeAlerts: 0 },
        security: { blockedRequests: 3 },
        health: { status: 'healthy' },
      });

      await request(app)
        .post('/api/admin/oauth-settings')
        .send({ googleClientId: 'gid', googleClientSecret: 'gsec' })
        .expect(200);
      expect(systemConfigMock.setOAuthCredentials).toHaveBeenCalledTimes(1);

      await request(app).post('/api/admin/oauth-settings').send({}).expect(400);

      systemConfigMock.setPDFDefaults.mockResolvedValueOnce(false);
      await request(app)
        .post('/api/admin/pdf-defaults')
        .send({ defaultWatermarkOpacity: 0.5 })
        .expect(400);
    });
  });
});
