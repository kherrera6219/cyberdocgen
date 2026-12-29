import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import request from "supertest";
import express from "express";

const { mockDbExecute, mockCheckDiskSpace } = vi.hoisted(() => ({
  mockDbExecute: vi.fn(),
  mockCheckDiskSpace: vi.fn(),
}));

vi.mock("../../server/db", () => ({
  db: {
    execute: mockDbExecute,
  },
}));

vi.mock("../../server/monitoring/diskMonitor", () => ({
  checkDiskSpace: mockCheckDiskSpace,
}));

vi.mock("../../server/replitAuth", () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { claims: { sub: "user-1" }, id: "user-1" };
    next();
  },
  requireSystemAdmin: () => (_req: any, _res: any, next: any) => next(),
}));

import {
  healthCheckHandler,
  readinessCheckHandler,
  livenessCheckHandler,
  setShuttingDown,
} from "../../server/utils/health";
import { _resetRuntimeConfig } from "../../server/config/runtime";
import healthRoutes from "../../server/routes/health";

describe("Health Check Endpoints", () => {
  let app: express.Application;
  const originalDeploymentMode = process.env.DEPLOYMENT_MODE;

  beforeAll(() => {
    process.env.DEPLOYMENT_MODE = "cloud";
    _resetRuntimeConfig();
    app = express();
    app.use(express.json());
    app.get("/health", healthCheckHandler);
    app.get("/ready", readinessCheckHandler);
    app.get("/live", livenessCheckHandler);
    app.use("/api/health", healthRoutes);
  });

  afterAll(() => {
    setShuttingDown(false);
    if (originalDeploymentMode === undefined) {
      delete process.env.DEPLOYMENT_MODE;
    } else {
      process.env.DEPLOYMENT_MODE = originalDeploymentMode;
    }
    _resetRuntimeConfig();
  });

  beforeEach(() => {
    setShuttingDown(false);
    mockDbExecute.mockReset().mockResolvedValue({ rows: [{ "?column?": 1 }] });
    mockCheckDiskSpace.mockReset().mockResolvedValue({
      available: true,
      targetPath: process.cwd(),
      freeBytes: 50 * 1024 * 1024 * 1024,
      totalBytes: 100 * 1024 * 1024 * 1024,
      freeGB: 50,
      totalGB: 100,
      usedPercent: 50,
    });
  });

  describe("GET /health", () => {
    it("should return 200 and full healthy payload when all dependencies pass", async () => {
      const response = await request(app).get("/health");

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        status: "healthy",
        timestamp: expect.any(String),
        version: expect.any(String),
        uptime: expect.any(Number),
        checks: {
          database: {
            status: "pass",
            message: expect.any(String),
            responseTime: expect.any(Number),
          },
          memory: {
            status: "pass",
            message: expect.any(String),
          },
          disk: {
            status: "pass",
            message: expect.any(String),
          },
          external_services: {
            status: "pass",
            message: expect.any(String),
          },
        },
      });
      expect(Number.isNaN(Date.parse(response.body.timestamp))).toBe(false);
      expect(response.body.uptime).toBeGreaterThanOrEqual(0);
    });

    it("should return 200 with degraded status when a non-critical check warns", async () => {
      mockCheckDiskSpace.mockResolvedValueOnce({
        available: true,
        targetPath: process.cwd(),
        freeBytes: 512 * 1024 * 1024,
        totalBytes: 100 * 1024 * 1024 * 1024,
        freeGB: 0.5,
        totalGB: 100,
        usedPercent: 92,
      });

      const response = await request(app).get("/health");

      expect(response.status).toBe(200);
      expect(response.body.status).toBe("degraded");
      expect(response.body.checks.disk.status).toBe("warn");
      expect(response.body.checks.database.status).toBe("pass");
    });

    it("should return 503 with unhealthy status when database check fails", async () => {
      mockDbExecute.mockRejectedValueOnce(new Error("ECONNREFUSED"));

      const response = await request(app).get("/health");

      expect(response.status).toBe(503);
      expect(response.body.status).toBe("unhealthy");
      expect(response.body.checks.database).toMatchObject({
        status: "fail",
        message: "Database connection failed",
      });
      expect(response.body.uptime).toBeGreaterThanOrEqual(0);
    });
  });

  describe("GET /ready", () => {
    it("should return 200 ready when database and storage are available", async () => {
      const response = await request(app).get("/ready");

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        status: "ready",
        checks: {
          database: "pass",
          storage: "pass",
          migrations: expect.stringMatching(/^(complete|pending_or_external)$/),
        },
        timestamp: expect.any(String),
      });
      expect(Number.isNaN(Date.parse(response.body.timestamp))).toBe(false);
    });

    it("should return 503 not ready when database connectivity fails", async () => {
      mockDbExecute.mockRejectedValueOnce(new Error("connection reset"));

      const response = await request(app).get("/ready");

      expect(response.status).toBe(503);
      expect(response.body).toMatchObject({
        status: "not ready",
        message: "Database not available",
        timestamp: expect.any(String),
        checks: {
          database: { status: "fail" },
        },
      });
    });

    it("should return 503 not ready while server is shutting down", async () => {
      setShuttingDown(true);

      const response = await request(app).get("/ready");

      expect(response.status).toBe(503);
      expect(response.body).toEqual({
        status: "not ready",
        message: "Server is shutting down",
        timestamp: expect.any(String),
      });
    });
  });

  describe("GET /live", () => {
    it("should return 200 with alive status, ISO timestamp, and positive uptime in seconds", async () => {
      const response = await request(app).get("/live");

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        status: "alive",
        timestamp: expect.any(String),
        uptime: expect.any(Number),
      });
      if ("uptimeSeconds" in response.body) {
        expect(response.body.uptimeSeconds).toBeGreaterThan(0);
      }
      expect(Number.isNaN(Date.parse(response.body.timestamp))).toBe(false);
      expect(response.body.uptime).toBeGreaterThan(0);
    });
  });

  describe("Health check reliability", () => {
    it("should respond consistently to multiple concurrent /live requests", async () => {
      const responses = await Promise.all([
        request(app).get("/live"),
        request(app).get("/live"),
        request(app).get("/live"),
      ]);

      responses.forEach((response) => {
        expect(response.status).toBe(200);
        expect(response.body.status).toBe("alive");
        expect(response.body.uptime).toBeGreaterThan(0);
      });
    });

    it("should return 200 healthy consistently on 10 concurrent /health requests", async () => {
      const promises = Array.from({ length: 10 }, () => request(app).get("/health"));

      const responses = await Promise.all(promises);

      responses.forEach((response) => {
        expect(response.status).toBe(200);
        expect(response.body.status).toBe("healthy");
        expect(response.body.checks.database.status).toBe("pass");
      });
    });
  });

  describe("POST /api/health/metrics telemetry allowlist (BE-C02)", () => {
    it("rejects internal system event types such as auditor_comment and dsar_deletion_request with 400", async () => {
      for (const forbiddenEvent of ["auditor_comment", "dsar_deletion_request", "arbitrary_event"]) {
        const response = await request(app)
          .post("/api/health/metrics")
          .send({ eventType: forbiddenEvent, eventData: { injected: true } });

        expect(response.status).toBe(400);
        expect(response.body).toHaveProperty("error");
      }
    });
  });
});
