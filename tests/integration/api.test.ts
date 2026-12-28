import { describe, it, expect, beforeAll, afterAll } from '../setup';
import request from 'supertest';
import express from 'express';
import { registerRoutes } from '../../server/routes';
import { healthCheckHandler, livenessCheckHandler, readinessCheckHandler } from '../../server/utils/health';
import { globalErrorHandler } from '../../server/utils/errorHandling';

describe('API Integration Tests', () => {
  let app: express.Express;
  let server: any;

  beforeAll(async () => {
    app = express();
    app.use(express.json());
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

  describe('Health Endpoints', () => {
    it('should return system health status (may be degraded without DB init)', async () => {
      const response = await request(app).get('/health');

      expect([200, 503]).toContain(response.status);
      expect(response.body).toHaveProperty('status');
      expect(response.body).toHaveProperty('timestamp');
    });

    it('should require authentication for /api/ai/health (SEC-H02)', async () => {
      const response = await request(app).get('/api/ai/health');
      expect([401, 403]).toContain(response.status);
    });
  });

  describe('Authentication Required Endpoints', () => {
    it('should require authentication for user profile (never 500)', async () => {
      const response = await request(app).get('/api/auth/user');
      expect([401, 403]).toContain(response.status);
    });

    it('should require authentication for company profiles', async () => {
      const response = await request(app).get('/api/company-profiles');
      expect([401, 403]).toContain(response.status);
    });
  });

  describe('API Error Handling', () => {
    it('should return 404 for non-existent endpoints', async () => {
      await request(app)
        .get('/api/non-existent-route')
        .expect(404);
    });
  });
});
