import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  userId: 'user-dsar-1',
  organizationId: 'org-dsar-1',
  orgRole: 'admin' as string,
}));

const dbMock = vi.hoisted(() => ({
  select: vi.fn(),
  insert: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
}));

const runInTransactionMock = vi.hoisted(() => vi.fn());
const invalidateOrgCacheMock = vi.hoisted(() => vi.fn());
const objectStorageMock = vi.hoisted(() => ({
  deleteObject: vi.fn().mockResolvedValue(undefined),
  deleteDocument: vi.fn().mockResolvedValue(undefined),
}));
const retentionPolicyEngineMock = vi.hoisted(() => ({
  cleanupEphemeralData: vi.fn().mockResolvedValue(undefined),
}));
const dataResidencyServiceMock = vi.hoisted(() => ({
  getPoliciesByOrganization: vi.fn(),
  createPolicy: vi.fn(),
  updatePolicyStatus: vi.fn(),
  deletePolicy: vi.fn(),
}));
const auditLogEventMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock('../../server/db', () => ({
  db: dbMock,
}));

vi.mock('../../server/repositories/utils', () => ({
  runInTransaction: runInTransactionMock,
  sanitizeUser: (user: Record<string, unknown>) => {
    const { passwordHash: _omitted, ...safe } = user;
    return safe;
  },
}));

vi.mock('../../server/middleware/multiTenant', () => ({
  requireOrganization: (req: any, _res: any, next: any) => {
    req.organizationId = authState.organizationId;
    next();
  },
  invalidateUserOrganizationCache: invalidateOrgCacheMock,
}));

vi.mock('../../server/replitAuth', () => ({
  isAuthenticated: (_req: any, _res: any, next: any) => next(),
  getRequiredUserId: () => authState.userId,
  getUserId: () => authState.userId,
  requireOrganizationRole:
    (...roles: string[]) =>
    (_req: any, res: any, next: any) => {
      if (!roles.includes(authState.orgRole)) {
        return res.status(403).json({
          success: false,
          error: { code: 'FORBIDDEN', message: 'Admin role required' },
        });
      }
      next();
    },
}));

vi.mock('../../server/services/objectStorageService', () => ({
  objectStorageService: objectStorageMock,
}));

vi.mock('../../server/services/dataRetentionService', () => ({
  dataRetentionService: retentionPolicyEngineMock,
}));

vi.mock('../../server/services/dataResidencyService', () => ({
  dataResidencyService: dataResidencyServiceMock,
}));

vi.mock('../../server/services/auditService', () => ({
  auditService: {
    logAuditEvent: auditLogEventMock,
    logAction: vi.fn().mockResolvedValue(undefined),
  },
  AuditAction: {
    DATA_EXPORT: 'data_export',
    CREATE: 'create',
    UPDATE: 'update',
    DELETE: 'delete',
  },
  RiskLevel: {
    MEDIUM: 'medium',
    HIGH: 'high',
  },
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
  users,
  userOrganizations,
  roleAssignments,
  cloudIntegrations,
  userSessions,
  passwordResetTokens,
  emailVerificationTokens,
  mfaSettings,
  passkeyCredentials,
  oauthProviders,
  notifications,
  aiSessions,
  aiMessages,
  documents,
  cloudFiles,
  documentEmbeddings,
} from '@shared/schema';
import { dataRetentionService } from '../../server/services/dataRetentionAutomation';
import privacyRouter from '../../server/routes/privacy';
import { NotFoundError } from '../../server/utils/errorHandling';

function createPrivacyApp(sessionDestroy?: (cb: (err?: Error) => void) => void) {
  const app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.session = {
      destroy: sessionDestroy ?? ((cb: (err?: Error) => void) => cb()),
    };
    next();
  });
  app.use('/api/privacy', privacyRouter);
  return app;
}

describe('GDPR Privacy Routes & Data Retention Automation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authState.userId = 'user-dsar-1';
    authState.organizationId = 'org-dsar-1';
    authState.orgRole = 'admin';

    dbMock.insert.mockReturnValue({
      values: vi.fn().mockResolvedValue(undefined),
    });
  });

  describe('dataRetentionService.executeUserErasure', () => {
    it('deletes cloudIntegrations, roleAssignments, userOrganizations, AI history, files, documents, and pseudonymizes the user in a transaction', async () => {
      const deletedTables: unknown[] = [];

      const txMock: any = {
        delete: vi.fn((table: unknown) => {
          deletedTables.push(table);
          const rowsByTable = new Map<unknown, Array<{ id: string }>>([
            [userSessions, [{ id: 'sess-1' }, { id: 'sess-2' }]],
            [passwordResetTokens, [{ id: 'prt-1' }]],
            [emailVerificationTokens, [{ id: 'evt-1' }]],
            [mfaSettings, [{ id: 'mfa-1' }]],
            [passkeyCredentials, [{ id: 'pk-1' }]],
            [oauthProviders, [{ id: 'oa-1' }]],
            [cloudIntegrations, [{ id: 'ci-1' }, { id: 'ci-2' }]],
            [roleAssignments, [{ id: 'ra-1' }, { id: 'ra-2' }, { id: 'ra-3' }]],
            [userOrganizations, [{ id: 'uo-1' }]],
            [notifications, [{ id: 'n-1' }]],
            [aiMessages, [{ id: 'msg-1' }, { id: 'msg-2' }]],
          ]);
          const returnedRows = rowsByTable.get(table) ?? [];
          return {
            where: vi.fn(() => {
              const res = Promise.resolve(returnedRows) as any;
              res.returning = vi.fn().mockResolvedValue(returnedRows);
              return res;
            }),
          };
        }),
        select: vi.fn(() => ({
          from: vi.fn((table: unknown) => {
            if (table === aiSessions) {
              return { where: vi.fn().mockResolvedValue([{ id: 'ai-sess-1' }]) };
            }
            if (table === cloudFiles) {
              return {
                where: vi.fn().mockResolvedValue([
                  {
                    id: 'file-owned',
                    filePath: 'org-dsar-1/evidence.pdf',
                    metadata: { createdBy: 'user-dsar-1' },
                  },
                  {
                    id: 'file-other',
                    filePath: 'org-dsar-1/other.pdf',
                    metadata: { createdBy: 'another-user' },
                  },
                ]),
              };
            }
            if (table === documents) {
              return {
                where: vi
                  .fn()
                  .mockResolvedValue([{ id: 'doc-1', organizationId: 'org-dsar-1' }]),
              };
            }
            return { where: vi.fn().mockResolvedValue([]) };
          }),
        })),
        update: vi.fn((table: unknown) => {
          expect(table).toBe(users);
          return {
            set: vi.fn((payload: Record<string, unknown>) => {
              expect(String(payload.email)).toMatch(/^erased-[a-f0-9]{16}@anonymized\.local$/);
              expect(payload.isActive).toBe(false);
              expect(payload.accountStatus).toBe('suspended');
              expect(payload.passwordHash).toBeNull();
              return {
                where: vi.fn(() => ({
                  returning: vi.fn().mockResolvedValue([{ id: 'user-dsar-1' }]),
                })),
              };
            }),
          };
        }),
      };

      runInTransactionMock.mockImplementationOnce(async (_db: unknown, fn: (tx: any) => Promise<any>) =>
        fn(txMock)
      );

      const receipt = await dataRetentionService.executeUserErasure('user-dsar-1', 'org-dsar-1');

      expect(receipt.receiptId).toMatch(/^erasure_/);
      expect(receipt.userId).toBe('user-dsar-1');
      expect(receipt.organizationId).toBe('org-dsar-1');
      expect(receipt.pseudonymizedEmail).toMatch(/^erased-[a-f0-9]{16}@anonymized\.local$/);
      expect(receipt.counts).toEqual({
        userSessions: 2,
        passwordResetTokens: 1,
        emailVerificationTokens: 1,
        mfaSettings: 1,
        passkeyCredentials: 1,
        oauthProviders: 1,
        cloudIntegrations: 2,
        userOrganizations: 1,
        roleAssignments: 3,
        notifications: 1,
        aiMessages: 2,
        aiSessions: 1,
        cloudFiles: 1,
        documents: 1,
        userAnonymized: true,
      });

      expect(deletedTables).toContain(cloudIntegrations);
      expect(deletedTables).toContain(roleAssignments);
      expect(deletedTables).toContain(userOrganizations);
      expect(deletedTables).toContain(documentEmbeddings);
      expect(deletedTables).toContain(cloudFiles);
      expect(deletedTables).toContain(documents);

      expect(invalidateOrgCacheMock).toHaveBeenCalledWith('user-dsar-1');
      expect(objectStorageMock.deleteObject).toHaveBeenCalledWith('org-dsar-1/evidence.pdf');
      expect(objectStorageMock.deleteDocument).toHaveBeenCalledWith('doc-1', 'org-dsar-1');
    });
  });

  describe('dataRetentionService.markRequestsCompleted, approveDeletion & exportUserData', () => {
    it('marks scheduled requests as completed and ignores unknown request IDs', async () => {
      const reqA = await dataRetentionService.scheduleDeletion('session_logs', 'user-mc-1', {
        userId: 'user-mc-1',
        organizationId: 'org-mc-1',
        immediate: true,
      });
      const reqB = await dataRetentionService.scheduleDeletion('temp_files', 'user-mc-1', {
        userId: 'user-mc-1',
        organizationId: 'org-mc-1',
        immediate: true,
      });

      const updated = await dataRetentionService.markRequestsCompleted([
        reqA.id,
        'del_nonexistent',
        reqB.id,
      ]);

      expect(updated).toHaveLength(2);
      for (const item of updated) {
        expect(item.status).toBe('completed');
        expect(item.completedAt).toBeInstanceOf(Date);
      }
      expect(dataRetentionService.getRequestStatus(reqA.id)?.status).toBe('completed');
    });

    it('approves pending deletion requests and rejects missing or already-approved requests', async () => {
      const pending = await dataRetentionService.scheduleDeletion('generated_documents', 'doc-1', {
        userId: 'user-approve-1',
      });
      expect(pending.status).toBe('pending');

      await dataRetentionService.approveDeletion(pending.id, 'admin-approver');
      expect(dataRetentionService.getRequestStatus(pending.id)?.status).toBe('approved');
      expect(dataRetentionService.getRequestStatus(pending.id)?.approvedBy).toBe('admin-approver');

      await expect(
        dataRetentionService.approveDeletion(pending.id, 'admin-approver')
      ).rejects.toThrow('not pending approval');
      await expect(
        dataRetentionService.approveDeletion('del_missing_id', 'admin-approver')
      ).rejects.toThrow('not found');
    });

    it('hydrates persisted DSAR requests from DB while skipping malformed rows', async () => {
      const validReq = {
        id: 'del_hydrated_1',
        userId: 'user-hyd-1',
        organizationId: 'org-dsar-1',
        dataType: 'session_logs',
        requestedAt: '2026-06-01T00:00:00.000Z',
        scheduledAt: '2026-06-02T00:00:00.000Z',
        status: 'completed',
        completedAt: '2026-06-02T01:00:00.000Z',
      };

      dbMock.select.mockReturnValueOnce({
        from: vi.fn(() => ({
          where: vi.fn().mockResolvedValue([
            { eventData: JSON.stringify(validReq) },
            { eventData: '{not-valid-json' },
            { eventData: null },
          ]),
        })),
      });

      const hydrated = await dataRetentionService.syncRequestsFromDatabase();
      expect(hydrated).toHaveLength(1);
      expect(hydrated[0].id).toBe('del_hydrated_1');
      expect(hydrated[0].completedAt).toBeInstanceOf(Date);
    });

    it('exports sanitized user data across tables for GDPR Art. 15/20', async () => {
      const selectQueue = [
        // users (with .limit(1))
        [{ id: 'user-exp-1', email: 'alice@example.com', passwordHash: 'secret-hash' }],
        // userOrganizations
        [{ id: 'uo-1', organizationId: 'org-dsar-1', role: 'admin' }],
        // documents
        [{ id: 'doc-1', title: 'Security Policy' }],
        // aiSessions
        [{ id: 'ai-1', title: 'Compliance Chat' }],
        // aiMessages
        [{ id: 'msg-1', sessionId: 'ai-1', content: 'Hello' }],
        // notifications
        [{ id: 'notif-1', title: 'Review due' }],
        // policyAcknowledgments
        [{ id: 'ack-1', documentId: 'doc-1' }],
        // cloudFiles
        [
          { id: 'cf-1', metadata: { createdBy: 'user-exp-1' } },
          { id: 'cf-2', metadata: { createdBy: 'someone-else' } },
        ],
      ];

      dbMock.select.mockImplementation(() => ({
        from: vi.fn(() => ({
          where: vi.fn(() => {
            const nextResult = selectQueue.shift() ?? [];
            const promise = Promise.resolve(nextResult) as any;
            promise.limit = vi.fn().mockResolvedValue(nextResult);
            return promise;
          }),
        })),
      }));

      const exported = await dataRetentionService.exportUserData('user-exp-1', 'org-dsar-1');
      expect(exported.userId).toBe('user-exp-1');
      expect(exported.profile).toEqual({ id: 'user-exp-1', email: 'alice@example.com' });
      expect(exported.profile).not.toHaveProperty('passwordHash');
      expect(exported.documents).toHaveLength(1);
      expect(exported.aiSessions).toHaveLength(1);
      expect(exported.aiMessages).toHaveLength(1);
      expect(exported.cloudFiles).toHaveLength(1);
      expect(exported.cloudFiles[0].id).toBe('cf-1');
    });
  });

  describe('Privacy Express Routes (server/routes/privacy.ts)', () => {
    it('serves GET /api/privacy/export as JSON and as downloadable attachment', async () => {
      const app = createPrivacyApp();
      const exportPayload = {
        exportedAt: '2026-06-01T00:00:00.000Z',
        userId: 'user-dsar-1',
        organizationId: 'org-dsar-1',
        profile: { id: 'user-dsar-1', email: 'user@example.com' },
        organizations: [],
        documents: [{ id: 'doc-1' }],
        aiSessions: [],
        aiMessages: [],
        notifications: [],
        policyAcknowledgments: [],
        cloudFiles: [],
      };
      const exportSpy = vi
        .spyOn(dataRetentionService, 'exportUserData')
        .mockResolvedValue(exportPayload);

      const jsonRes = await request(app).get('/api/privacy/export').expect(200);
      expect(jsonRes.body.success).toBe(true);
      expect(jsonRes.body.data.userId).toBe('user-dsar-1');
      expect(auditLogEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'data_export',
          resourceType: 'gdpr_dsar_export',
        })
      );

      const dlRes = await request(app).get('/api/privacy/export?download=true').expect(200);
      expect(dlRes.headers['content-type']).toContain('application/json');
      expect(dlRes.headers['content-disposition']).toMatch(
        /attachment; filename="dsar-export-user-dsar-1-.*\.json"/
      );
      expect(dlRes.headers['x-content-type-options']).toBe('nosniff');
      expect(JSON.parse(dlRes.text).userId).toBe('user-dsar-1');

      exportSpy.mockRestore();
    });

    it('validates POST /api/privacy/erasure confirmation, scheduled mode (202), and immediate erasure + markRequestsCompleted (200)', async () => {
      const destroyMock = vi.fn((cb: (err?: Error) => void) => cb());
      const app = createPrivacyApp(destroyMock);

      // Missing confirm: true -> 400
      const invalidRes = await request(app)
        .post('/api/privacy/erasure')
        .send({ confirm: false })
        .expect(400);
      expect(invalidRes.body.error.code).toBe('VALIDATION_ERROR');

      const scheduledReqs = [
        {
          id: 'del_1',
          userId: 'user-dsar-1',
          organizationId: 'org-dsar-1',
          dataType: 'user_profile',
          requestedAt: new Date(),
          scheduledAt: new Date(),
          status: 'approved' as const,
        },
      ];
      const processSpy = vi
        .spyOn(dataRetentionService, 'processUserDeletionRequest')
        .mockResolvedValue(scheduledReqs);
      const executeSpy = vi
        .spyOn(dataRetentionService, 'executeUserErasure')
        .mockResolvedValue({
          receiptId: 'erasure_rcpt_1',
          userId: 'user-dsar-1',
          organizationId: 'org-dsar-1',
          pseudonymizedEmail: 'erased-1234@anonymized.local',
          executedAt: '2026-06-01T00:00:00.000Z',
          counts: {
            userSessions: 1,
            passwordResetTokens: 0,
            emailVerificationTokens: 0,
            mfaSettings: 0,
            passkeyCredentials: 0,
            oauthProviders: 0,
            cloudIntegrations: 1,
            userOrganizations: 1,
            roleAssignments: 1,
            notifications: 0,
            aiMessages: 0,
            aiSessions: 0,
            cloudFiles: 0,
            documents: 0,
            userAnonymized: true,
          },
        });
      const markSpy = vi
        .spyOn(dataRetentionService, 'markRequestsCompleted')
        .mockResolvedValue([{ ...scheduledReqs[0], status: 'completed', completedAt: new Date() }]);

      // Non-immediate mode -> 202 scheduled
      const schedRes = await request(app)
        .post('/api/privacy/erasure')
        .send({ confirm: true, immediate: false, reason: 'Leaving org' })
        .expect(202);
      expect(schedRes.body.data.status).toBe('scheduled');
      expect(executeSpy).not.toHaveBeenCalled();

      // Immediate mode -> 200 completed + session destroyed + cookie cleared
      const immRes = await request(app)
        .post('/api/privacy/erasure')
        .send({ confirm: true, immediate: true })
        .expect(200);
      expect(immRes.body.data.status).toBe('completed');
      expect(immRes.body.data.receipt.receiptId).toBe('erasure_rcpt_1');
      expect(executeSpy).toHaveBeenCalledWith('user-dsar-1', 'org-dsar-1');
      expect(markSpy).toHaveBeenCalledWith(['del_1']);
      expect(destroyMock).toHaveBeenCalledTimes(1);
      expect(immRes.headers['set-cookie']?.some((c: string) => c.startsWith('connect.sid='))).toBe(
        true
      );

      processSpy.mockRestore();
      executeSpy.mockRestore();
      markSpy.mockRestore();
    });

    it('filters GET /api/privacy/erasure/requests by active organization and enforces admin role', async () => {
      const app = createPrivacyApp();
      const syncSpy = vi.spyOn(dataRetentionService, 'syncRequestsFromDatabase').mockResolvedValue([
        {
          id: 'del_org1',
          organizationId: 'org-dsar-1',
          dataType: 'session_logs',
          requestedAt: new Date(),
          scheduledAt: new Date(),
          status: 'completed',
        },
        {
          id: 'del_org2',
          organizationId: 'org-other',
          dataType: 'session_logs',
          requestedAt: new Date(),
          scheduledAt: new Date(),
          status: 'completed',
        },
      ]);

      const okRes = await request(app).get('/api/privacy/erasure/requests').expect(200);
      expect(okRes.body.data).toHaveLength(1);
      expect(okRes.body.data[0].id).toBe('del_org1');

      authState.orgRole = 'member';
      await request(app).get('/api/privacy/erasure/requests').expect(403);

      syncSpy.mockRestore();
    });

    it('handles residency policy CRUD routes and maps NotFoundError to 404', async () => {
      const app = createPrivacyApp();
      dataResidencyServiceMock.getPoliciesByOrganization.mockResolvedValue([
        { id: 'pol-1', policyName: 'EU Strict', region: 'eu-west-1', status: 'active' },
      ]);
      dataResidencyServiceMock.createPolicy.mockResolvedValue({
        id: 'pol-2',
        policyName: 'US GovCloud',
        region: 'us-gov-west-1',
        enforceStrict: true,
        status: 'active',
      });
      dataResidencyServiceMock.updatePolicyStatus.mockResolvedValue(undefined);
      dataResidencyServiceMock.deletePolicy.mockResolvedValue(undefined);

      const listRes = await request(app).get('/api/privacy/residency').expect(200);
      expect(listRes.body.data).toHaveLength(1);

      const createRes = await request(app)
        .post('/api/privacy/residency')
        .send({
          policyName: 'US GovCloud',
          region: 'us-gov-west-1',
          dataTypes: ['pii', 'documents'],
          allowedRegions: ['us-gov-west-1'],
        })
        .expect(201);
      expect(createRes.body.data.id).toBe('pol-2');

      const patchRes = await request(app)
        .patch('/api/privacy/residency/pol-2')
        .send({ status: 'inactive' })
        .expect(200);
      expect(patchRes.body.data).toEqual({ policyId: 'pol-2', status: 'inactive' });

      dataResidencyServiceMock.updatePolicyStatus.mockRejectedValueOnce(
        new NotFoundError('Data residency policy not found')
      );
      await request(app)
        .patch('/api/privacy/residency/pol-missing')
        .send({ status: 'active' })
        .expect(404);

      await request(app).delete('/api/privacy/residency/pol-2').expect(200);

      dataResidencyServiceMock.deletePolicy.mockRejectedValueOnce(
        new NotFoundError('Data residency policy not found')
      );
      await request(app).delete('/api/privacy/residency/pol-missing').expect(404);
    });
  });
});
