import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dataResidencyService } from '../../server/services/dataResidencyService';
import { db } from '../../server/db';
import { dataResidencyPolicies } from '../../shared/schema';
import { AppError, NotFoundError } from '../../server/utils/errorHandling';

// Mock DB
vi.mock('../../server/db', () => ({
  db: {
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        returning: vi.fn(),
      })),
    })),
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(),
      })),
    })),
    update: vi.fn(() => ({
      set: vi.fn(() => ({
        where: vi.fn(() => ({
          returning: vi.fn(),
        })),
      })),
    })),
    delete: vi.fn(() => ({
      where: vi.fn(),
    })),
  },
}));

// Mock logger
vi.mock('../../server/utils/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

describe('DataResidencyService', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalVitest = process.env.VITEST;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    process.env.NODE_ENV = originalNodeEnv;
    if (originalVitest !== undefined) {
      process.env.VITEST = originalVitest;
    } else {
      delete process.env.VITEST;
    }
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    if (originalVitest !== undefined) {
      process.env.VITEST = originalVitest;
    } else {
      delete process.env.VITEST;
    }
  });

  describe('createPolicy', () => {
    it('should create a new policy with default strict enforcement and region arrays', async () => {
      const input = {
        organizationId: 'org-123',
        policyName: 'EU Data Only',
        region: 'eu-west',
        dataTypes: ['pii', 'financial'],
        createdBy: 'user-123',
      };

      const mockPolicy = { ...input, id: 'policy-1', status: 'active' };

      const returningMock = vi.fn().mockResolvedValue([mockPolicy]);
      const valuesMock = vi.fn().mockReturnValue({ returning: returningMock });
      const insertMock = vi.fn().mockReturnValue({ values: valuesMock });

      (db.insert as any).mockImplementation(insertMock);

      const result = await dataResidencyService.createPolicy(input);

      expect(insertMock).toHaveBeenCalledWith(dataResidencyPolicies);
      expect(valuesMock).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: input.organizationId,
          policyName: input.policyName,
          enforceStrict: true,
          allowedRegions: [],
          blockedRegions: [],
          status: 'active',
        })
      );
      expect(result).toEqual(mockPolicy);
    });

    it('should throw wrapped error on creation failure', async () => {
      const input = {
        organizationId: 'org-123',
        policyName: 'Fail Policy',
        region: 'us-east',
        dataTypes: ['all'],
        createdBy: 'user-123',
      };

      (db.insert as any).mockReturnValue({
        values: vi.fn().mockReturnValue({
          returning: vi.fn().mockRejectedValue(new Error('DB Error')),
        }),
      });

      await expect(dataResidencyService.createPolicy(input)).rejects.toThrow(
        'Failed to create data residency policy: DB Error'
      );
    });
  });

  describe('getPoliciesByOrganization & getActivePolicies', () => {
    it('returns policies for an organization and wraps DB errors', async () => {
      const mockRows = [{ id: 'p1', organizationId: 'org-1', status: 'active' }];
      (db.select as any).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(mockRows),
        }),
      });

      const policies = await dataResidencyService.getPoliciesByOrganization('org-1');
      expect(policies).toEqual(mockRows);

      (db.select as any).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockRejectedValue(new Error('connection lost')),
        }),
      });

      await expect(dataResidencyService.getPoliciesByOrganization('org-1')).rejects.toThrow(
        'Failed to fetch residency policies: connection lost'
      );
    });

    it('returns active policies and wraps DB errors', async () => {
      const mockRows = [{ id: 'p-active', organizationId: 'org-1', status: 'active' }];
      (db.select as any).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockResolvedValue(mockRows),
        }),
      });

      const active = await dataResidencyService.getActivePolicies('org-1');
      expect(active).toEqual(mockRows);

      (db.select as any).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockRejectedValue(new Error('timeout')),
        }),
      });

      await expect(dataResidencyService.getActivePolicies('org-1')).rejects.toThrow(
        'Failed to fetch active residency policies: timeout'
      );
    });
  });

  describe('validateRegion & enforceRegionOrThrow', () => {
    const mockActivePolicies = [
      {
        id: 'p1',
        organizationId: 'org-1',
        policyName: 'EU Strict',
        region: 'eu',
        dataTypes: ['pii'],
        enforceStrict: true,
        allowedRegions: ['eu-west', 'eu-central'],
        blockedRegions: ['us-east'],
        status: 'active' as const,
        createdBy: 'u1',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ];

    it('should allow if no policies match data type', async () => {
      vi.spyOn(dataResidencyService, 'getActivePolicies').mockResolvedValue([]);

      const result = await dataResidencyService.validateRegion('org-1', 'finance', 'us-east');
      expect(result.allowed).toBe(true);
    });

    it('should block if region is in blockedRegions', async () => {
      vi.spyOn(dataResidencyService, 'getActivePolicies').mockResolvedValue(mockActivePolicies);

      const result = await dataResidencyService.validateRegion('org-1', 'pii', 'us-east');
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('is blocked by policy');
    });

    it('should block if strict enforcement and region not in allowedRegions', async () => {
      vi.spyOn(dataResidencyService, 'getActivePolicies').mockResolvedValue(mockActivePolicies);

      const result = await dataResidencyService.validateRegion('org-1', 'pii', 'asia-east');
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain('is not in allowed regions');
    });

    it('should match wildcard dataTypes ("all" / "*") and allow permitted regions', async () => {
      vi.spyOn(dataResidencyService, 'getActivePolicies').mockResolvedValue([
        {
          ...mockActivePolicies[0],
          dataTypes: ['all'],
        },
      ]);

      const allowed = await dataResidencyService.validateRegion('org-1', 'ai_processing', 'eu-west');
      expect(allowed.allowed).toBe(true);

      const denied = await dataResidencyService.validateRegion('org-1', 'ai_processing', 'ap-south');
      expect(denied.allowed).toBe(false);
    });

    it('should fail closed when policy lookup throws', async () => {
      vi.spyOn(dataResidencyService, 'getActivePolicies').mockRejectedValue(new Error('DB down'));

      const result = await dataResidencyService.validateRegion('org-1', 'pii', 'eu-west');
      expect(result).toEqual({
        allowed: false,
        reason: 'Region validation failed',
      });
    });

    it('enforceRegionOrThrow no-ops on blank args, resolves when allowed, and throws 403 DATA_RESIDENCY_VIOLATION when blocked', async () => {
      const validateSpy = vi.spyOn(dataResidencyService, 'validateRegion');

      await expect(dataResidencyService.enforceRegionOrThrow('', 'us-east')).resolves.toBeUndefined();
      await expect(dataResidencyService.enforceRegionOrThrow('org-1', '')).resolves.toBeUndefined();
      expect(validateSpy).not.toHaveBeenCalled();

      validateSpy.mockResolvedValueOnce({ allowed: true });
      await expect(
        dataResidencyService.enforceRegionOrThrow('org-1', 'eu-west', 'ai_processing')
      ).resolves.toBeUndefined();

      validateSpy.mockResolvedValueOnce({
        allowed: false,
        reason: 'Region us-east is blocked by policy: EU Strict',
        policy: mockActivePolicies[0],
      });
      await expect(
        dataResidencyService.enforceRegionOrThrow('org-1', 'us-east', 'ai_processing')
      ).rejects.toMatchObject({
        statusCode: 403,
        code: 'DATA_RESIDENCY_VIOLATION',
      });
    });
  });

  describe('updatePolicyStatus, markPolicyValidated & deletePolicy', () => {
    function mockUpdateReturning(result: unknown[] | Error) {
      const returningMock =
        result instanceof Error
          ? vi.fn().mockRejectedValue(result)
          : vi.fn().mockResolvedValue(result);
      const whereMock = vi.fn().mockReturnValue({ returning: returningMock });
      const setMock = vi.fn().mockReturnValue({ where: whereMock });
      (db.update as any).mockReturnValue({ set: setMock });
      return { setMock, whereMock, returningMock };
    }

    it('updatePolicyStatus succeeds when a row is updated and throws NotFoundError on 0 rows', async () => {
      mockUpdateReturning([{ id: 'pol-1' }]);
      await expect(
        dataResidencyService.updatePolicyStatus('pol-1', 'inactive', 'org-1')
      ).resolves.toBeUndefined();

      mockUpdateReturning([]);
      await expect(
        dataResidencyService.updatePolicyStatus('pol-missing', 'inactive', 'org-1')
      ).rejects.toBeInstanceOf(NotFoundError);

      mockUpdateReturning(new Error('deadlock'));
      await expect(
        dataResidencyService.updatePolicyStatus('pol-1', 'active', 'org-1')
      ).rejects.toThrow('Failed to update policy status: deadlock');
    });

    it('markPolicyValidated succeeds when a row is updated and throws NotFoundError on 0 rows', async () => {
      mockUpdateReturning([{ id: 'pol-1' }]);
      await expect(
        dataResidencyService.markPolicyValidated('pol-1', 'org-1')
      ).resolves.toBeUndefined();

      mockUpdateReturning([]);
      await expect(
        dataResidencyService.markPolicyValidated('pol-missing', 'org-1')
      ).rejects.toBeInstanceOf(NotFoundError);

      mockUpdateReturning(new Error('write failure'));
      await expect(
        dataResidencyService.markPolicyValidated('pol-1', 'org-1')
      ).rejects.toThrow('Failed to mark policy as validated: write failure');
    });

    it('deletePolicy deactivates policy when found and throws NotFoundError on 0 rows', async () => {
      mockUpdateReturning([{ id: 'pol-1' }]);
      await expect(dataResidencyService.deletePolicy('pol-1', 'org-1')).resolves.toBeUndefined();

      mockUpdateReturning([]);
      await expect(dataResidencyService.deletePolicy('pol-missing', 'org-1')).rejects.toBeInstanceOf(
        NotFoundError
      );
      await expect(dataResidencyService.deletePolicy('pol-missing', 'org-1')).rejects.toBeInstanceOf(
        AppError
      );
    });

    it('requires organizationId outside test environment for update, validate, and delete', async () => {
      process.env.NODE_ENV = 'production';
      delete process.env.VITEST;

      await expect(dataResidencyService.updatePolicyStatus('pol-1', 'active')).rejects.toThrow(
        'organizationId is required to update data residency policy status'
      );
      await expect(dataResidencyService.markPolicyValidated('pol-1')).rejects.toThrow(
        'organizationId is required to validate a data residency policy'
      );
      await expect(dataResidencyService.deletePolicy('pol-1')).rejects.toThrow(
        'organizationId is required to delete a data residency policy'
      );
    });
  });
});
