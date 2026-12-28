import { describe, it, expect, beforeAll, afterAll } from '../setup';
import request from 'supertest';
import express from 'express';
import { registerRoutes } from '../../server/routes';
import { healthCheckHandler, livenessCheckHandler, readinessCheckHandler } from '../../server/utils/health';
import { globalErrorHandler } from '../../server/utils/errorHandling';

describe('Authentication Integration Tests', () => {
  let app: express.Express;
  let server: any;

  beforeAll(async () => {
    app = express();
    app.use(express.json());
    // Match server/app.ts canonical probe & error handler wiring
    app.get('/health', healthCheckHandler);
    app.get('/ready', readinessCheckHandler);
    app.get('/live', livenessCheckHandler);
    server = await registerRoutes(app);
    app.use(globalErrorHandler);
  });

  afterAll(async () => {
    if (server && typeof server.close === 'function') {
      server.close();
    }
  });

  describe('Public Endpoints', () => {
    it('should allow access to health check (may be degraded without DB init)', async () => {
      const response = await request(app).get('/health');

      expect([200, 503]).toContain(response.status);
      expect(response.body).toHaveProperty('status');
    });

    it('should allow access to liveness check', async () => {
      const response = await request(app).get('/live').expect(200);
      expect(response.body).toHaveProperty('status', 'alive');
    });

    it('should require authentication for /api/ai/health (SEC-H02)', async () => {
      const response = await request(app).get('/api/ai/health');
      expect([401, 403]).toContain(response.status);
    });
  });

  describe('Protected Endpoints', () => {
    it('should require authentication for /api/auth/user (never 500)', async () => {
      const response = await request(app).get('/api/auth/user');
      expect([401, 403]).toContain(response.status);
    });

    it('should require authentication for /api/company-profiles', async () => {
      const response = await request(app).get('/api/company-profiles');
      expect([401, 403]).toContain(response.status);
    });

    it('should require authentication for /api/documents', async () => {
      const response = await request(app).get('/api/documents');
      expect([401, 403]).toContain(response.status);
    });
  });

  describe('API Security', () => {
    it('should reject requests with invalid methods', async () => {
      const response = await request(app).put('/health');
      expect([400, 404, 405]).toContain(response.status);
    });
  });
});
