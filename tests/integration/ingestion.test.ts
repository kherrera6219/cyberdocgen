import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import { registerEvidenceRoutes } from '../../server/routes/evidence';
import { globalErrorHandler } from '../../server/utils/errorHandling';

const { mockSnapshotService, mockIngestionService, mockAuditService, mockDbSelect } = vi.hoisted(() => ({
  mockSnapshotService: {
    createSnapshot: vi.fn(),
    getSnapshots: vi.fn(),
    lockSnapshot: vi.fn(),
  },
  mockIngestionService: {
    ingestFile: vi.fn(),
  },
  mockAuditService: {
    logAction: vi.fn().mockResolvedValue(undefined),
  },
  mockDbSelect: vi.fn(),
}));

vi.mock('../../server/db', () => ({
  db: {
    select: mockDbSelect,
  },
}));

vi.mock('../../server/services/snapshotService', () => ({
  snapshotService: mockSnapshotService,
}));

vi.mock('../../server/services/ingestionService', () => ({
  ingestionService: mockIngestionService,
}));

vi.mock('../../server/services/auditService', () => ({
  auditService: mockAuditService,
  AuditAction: { CREATE: 'CREATE' },
}));

vi.mock('../../server/replitAuth', () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { id: 'test-user-id' };
    req.session = { userId: 'test-user-id' };
    next();
  },
  getRequiredUserId: () => 'test-user-id',
  getUserId: () => 'test-user-id',
}));

vi.mock('../../server/middleware/multiTenant', () => ({
  requireOrganization: (req: any, _res: any, next: any) => {
    req.organizationId = 'test-org-id';
    next();
  },
}));

describe('Evidence Ingestion Integration', () => {
  let app: express.Express;

  beforeEach(() => {
    vi.clearAllMocks();
    mockSnapshotService.getSnapshots.mockResolvedValue([{ id: 'snap-123', name: 'Q1 Audit' }]);
    mockDbSelect.mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          limit: vi.fn().mockResolvedValue([{ id: 'snap-123' }]),
        }),
      }),
    });
    app = express();
    app.use(express.json());
    registerEvidenceRoutes(app);
    app.use(globalErrorHandler);
  });

  describe('POST /api/evidence/snapshots', () => {
    it('creates a new snapshot successfully', async () => {
      mockSnapshotService.createSnapshot.mockResolvedValue({
        id: 'snap-123',
        name: 'Q1 Audit',
        status: 'open',
      });

      const response = await request(app)
        .post('/api/evidence/snapshots')
        .send({ name: 'Q1 Audit' });

      expect(response.status).toBe(201);
      expect(response.body.success).toBe(true);
      expect(response.body.data.id).toBe('snap-123');
      expect(mockSnapshotService.createSnapshot).toHaveBeenCalledWith('test-org-id', 'Q1 Audit');
    });

    it('returns 400 if name is missing', async () => {
      const response = await request(app)
        .post('/api/evidence/snapshots')
        .send({});

      expect(response.status).toBe(400);
    });
  });

  describe('POST /api/evidence/upload', () => {
    it('uploads evidence successfully with verified snapshot context', async () => {
      mockIngestionService.ingestFile.mockResolvedValue({
        id: 'file-123',
        fileName: 'policy.pdf',
        snapshotId: 'snap-123',
        status: 'pending',
      });

      const response = await request(app)
        .post('/api/evidence/upload')
        .send({
          fileName: 'policy.pdf',
          fileData: Buffer.from('%PDF-1.4 test').toString('base64'),
          snapshotId: 'snap-123',
          category: 'Company Profile',
        });

      expect(response.status).toBe(201);
      expect(response.body.success).toBe(true);
      expect(mockDbSelect).toHaveBeenCalled();
      expect(mockIngestionService.ingestFile).toHaveBeenCalledWith(
        expect.objectContaining({
          fileName: 'policy.pdf',
          snapshotId: 'snap-123',
          organizationId: 'test-org-id',
          userId: 'test-user-id',
        })
      );
      expect(mockAuditService.logAction).toHaveBeenCalled();
    });

    it('fails if snapshotId is missing', async () => {
      const response = await request(app)
        .post('/api/evidence/upload')
        .send({
          fileName: 'policy.pdf',
          fileData: Buffer.from('%PDF-1.4 test').toString('base64'),
        });

      expect(response.status).toBe(400);
    });
  });

  describe('POST /api/evidence/snapshots/:id/lock', () => {
    it('locks a snapshot', async () => {
      mockSnapshotService.lockSnapshot.mockResolvedValue({
        id: 'snap-123',
        status: 'locked',
      });

      const response = await request(app)
        .post('/api/evidence/snapshots/snap-123/lock');

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(mockSnapshotService.lockSnapshot).toHaveBeenCalledWith('snap-123', 'test-org-id');
    });
  });
});
