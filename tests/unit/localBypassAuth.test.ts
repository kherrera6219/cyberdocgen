import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const storageMock = vi.hoisted(() => ({
  getUser: vi.fn(),
  upsertUser: vi.fn(),
  updateUser: vi.fn(),
  getUserOrganizations: vi.fn(),
  createOrganization: vi.fn(),
  addUserToOrganization: vi.fn(),
  getNotifications: vi.fn(),
  createNotification: vi.fn(),
}));

vi.mock('../../server/storage', () => ({
  storage: storageMock,
}));

vi.mock('../../server/utils/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import {
  LocalAuthBypassProvider,
  localAuthBypassMiddleware,
} from '../../server/providers/auth/localBypass';
import { _resetRuntimeConfig } from '../../server/config/runtime';

function createMockResponse() {
  const res: any = {};
  res.status = vi.fn().mockReturnValue(res);
  res.json = vi.fn().mockReturnValue(res);
  return res;
}

describe('Local Auth Bypass Provider & Middleware (server/providers/auth/localBypass.ts)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env = { ...originalEnv, DEPLOYMENT_MODE: 'local', NODE_ENV: 'test', VITEST: 'true' };
    delete process.env.LOCAL_IPC_TOKEN;
    _resetRuntimeConfig();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    _resetRuntimeConfig();
  });

  describe('LocalAuthBypassProvider', () => {
    it('returns synthetic admin auth context and reports auth not required', async () => {
      const provider = new LocalAuthBypassProvider();
      expect(provider.isAuthRequired()).toBe(false);

      const ctx = await provider.authenticate({} as any);
      expect(ctx.user).toMatchObject({
        id: '1',
        email: 'admin@local',
        role: 'admin',
        organizationId: '1',
      });
      expect(ctx.tenant).toEqual({ id: '1', name: 'Local Workspace' });
    });

    it('provisions synthetic admin user, workspace organization, and starter notifications when missing', async () => {
      storageMock.getUser.mockResolvedValueOnce(undefined);
      storageMock.upsertUser.mockResolvedValueOnce({ id: '1' });
      storageMock.updateUser.mockResolvedValueOnce({ id: '1', role: 'admin' });
      storageMock.getUserOrganizations.mockResolvedValueOnce([]);
      storageMock.createOrganization.mockResolvedValueOnce({ id: 'org-local-1' });
      storageMock.addUserToOrganization.mockResolvedValueOnce(undefined);
      storageMock.getNotifications.mockResolvedValueOnce([]);
      storageMock.createNotification.mockResolvedValue(undefined);

      const provider = new LocalAuthBypassProvider();
      await provider.initialize();

      expect(storageMock.upsertUser).toHaveBeenCalledWith(
        expect.objectContaining({ id: '1', email: 'admin@local' })
      );
      expect(storageMock.updateUser).toHaveBeenCalledWith('1', { role: 'admin' });
      expect(storageMock.createOrganization).toHaveBeenCalledWith({
        name: 'Local Workspace',
        slug: 'local-workspace',
      });
      expect(storageMock.addUserToOrganization).toHaveBeenCalledWith({
        userId: '1',
        organizationId: 'org-local-1',
        role: 'owner',
      });
      expect(storageMock.createNotification).toHaveBeenCalledTimes(2);
    });

    it('skips seeding when local admin user already exists and swallows initialization errors safely', async () => {
      storageMock.getUser.mockResolvedValueOnce({ id: '1', email: 'admin@local' });
      const provider = new LocalAuthBypassProvider();
      await provider.initialize();
      expect(storageMock.upsertUser).not.toHaveBeenCalled();

      storageMock.getUser.mockRejectedValueOnce(new Error('DB offline'));
      await expect(provider.initialize()).resolves.toBeUndefined();
    });
  });

  describe('localAuthBypassMiddleware', () => {
    it('blocks bypass middleware completely outside local deployment mode', () => {
      process.env.DEPLOYMENT_MODE = 'cloud';
      _resetRuntimeConfig();

      const req: any = {
        path: '/api/documents',
        socket: { remoteAddress: '127.0.0.1' },
        headers: {},
      };
      const res = createMockResponse();
      const next = vi.fn();

      localAuthBypassMiddleware(req, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        message: 'Local auth bypass is only available in local mode',
      });
    });

    it('skips operational/telemetry probe paths without injecting synthetic admin', () => {
      for (const path of ['/metrics', '/live', '/ready', '/health', '/health/readiness']) {
        const req: any = {
          path,
          socket: { remoteAddress: '127.0.0.1' },
          headers: {},
          session: {},
        };
        const res = createMockResponse();
        const next = vi.fn();

        localAuthBypassMiddleware(req, res, next);

        expect(next).toHaveBeenCalledTimes(1);
        expect(req.user).toBeUndefined();
        expect(req.tenant).toBeUndefined();
      }
    });

    it('injects synthetic admin for IPv4, IPv6, and IPv4-mapped loopback peers', () => {
      for (const remoteAddress of ['127.0.0.1', '127.0.0.42', '::1', '::ffff:127.0.0.1']) {
        const req: any = {
          path: '/api/documents',
          socket: { remoteAddress },
          headers: {},
          session: {},
        };
        const res = createMockResponse();
        const next = vi.fn();

        localAuthBypassMiddleware(req, res, next);

        expect(next).toHaveBeenCalledTimes(1);
        expect(req.user).toMatchObject({
          id: '1',
          email: 'admin@local',
          role: 'admin',
          organizationId: '1',
          claims: { sub: '1', email: 'admin@local' },
        });
        expect(req.tenant).toEqual({ id: '1', name: 'Local Workspace' });
        expect(req.isAuthenticated()).toBe(true);
      }
    });

    it('allows non-loopback static assets, /api/config, and /api/health without injecting synthetic admin', () => {
      const publicPaths = [
        '/',
        '/index.html',
        '/favicon.ico',
        '/manifest.json',
        '/robots.txt',
        '/assets/index-abc.js',
        '/static/theme.css',
        '/images/logo.png',
        '/fonts/inter.woff2',
        '/icons/icon.svg',
        '/custom/bundle.mjs',
        '/api/config',
        '/api/health',
        '/api/health/live',
        '/@vite/client',
        '/src/main.tsx',
      ];

      for (const path of publicPaths) {
        const req: any = {
          path,
          socket: { remoteAddress: '::ffff:192.168.1.25' },
          headers: {},
          session: {},
        };
        const res = createMockResponse();
        const next = vi.fn();

        localAuthBypassMiddleware(req, res, next);

        expect(next).toHaveBeenCalledTimes(1);
        expect(req.user).toBeUndefined();
        expect(req.tenant).toBeUndefined();
        expect(res.status).not.toHaveBeenCalled();
      }
    });

    it('rejects non-loopback API and protected routes with 403', () => {
      process.env.NODE_ENV = 'production';
      delete process.env.VITEST;

      const blockedPaths = [
        '/api/documents',
        '/api/admin/feature-flags',
        '/api/privacy/export',
        '/workspace',
        '/@vite/client',
      ];

      for (const path of blockedPaths) {
        const req: any = {
          path,
          socket: { remoteAddress: '192.168.1.25' },
          headers: {},
          session: {},
        };
        const res = createMockResponse();
        const next = vi.fn();

        localAuthBypassMiddleware(req, res, next);

        expect(next).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith({
          message: 'Local auth bypass only accepts loopback requests',
        });
      }
    });

    it('rejects missing remote IP and enforces LOCAL_IPC_TOKEN outside test mode', () => {
      process.env.NODE_ENV = 'production';
      delete process.env.VITEST;
      process.env.LOCAL_IPC_TOKEN = 'super-secret-ipc-token-123456';

      // Missing remote address -> 403
      const noIpReq: any = { path: '/api/documents', socket: {}, headers: {} };
      const noIpRes = createMockResponse();
      const noIpNext = vi.fn();
      localAuthBypassMiddleware(noIpReq, noIpRes, noIpNext);
      expect(noIpNext).not.toHaveBeenCalled();
      expect(noIpRes.status).toHaveBeenCalledWith(403);

      // Loopback with wrong IPC token -> 403
      const badTokenReq: any = {
        path: '/api/documents',
        socket: { remoteAddress: '127.0.0.1' },
        headers: { 'x-local-ipc-token': 'wrong-token' },
        session: {},
      };
      const badTokenRes = createMockResponse();
      const badTokenNext = vi.fn();
      localAuthBypassMiddleware(badTokenReq, badTokenRes, badTokenNext);
      expect(badTokenNext).not.toHaveBeenCalled();
      expect(badTokenRes.status).toHaveBeenCalledWith(403);

      // Loopback with valid header IPC token -> 200/next + admin injected
      const goodHeaderReq: any = {
        path: '/api/documents',
        socket: { remoteAddress: '127.0.0.1' },
        headers: { 'x-local-ipc-token': 'super-secret-ipc-token-123456' },
        session: {},
      };
      const goodHeaderRes = createMockResponse();
      const goodHeaderNext = vi.fn();
      localAuthBypassMiddleware(goodHeaderReq, goodHeaderRes, goodHeaderNext);
      expect(goodHeaderNext).toHaveBeenCalledTimes(1);
      expect(goodHeaderReq.user.id).toBe('1');

      // Loopback with valid session IPC token -> 200/next + admin injected
      const goodSessionReq: any = {
        path: '/api/documents',
        socket: { remoteAddress: '127.0.0.1' },
        headers: {},
        session: { localIpcToken: 'super-secret-ipc-token-123456' },
      };
      const goodSessionRes = createMockResponse();
      const goodSessionNext = vi.fn();
      localAuthBypassMiddleware(goodSessionReq, goodSessionRes, goodSessionNext);
      expect(goodSessionNext).toHaveBeenCalledTimes(1);
      expect(goodSessionReq.user.id).toBe('1');
    });
  });
});
