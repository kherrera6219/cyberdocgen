import { Request, Response, NextFunction } from 'express';
import { LRUCache } from 'lru-cache';
import { storage } from '../storage';
import { logger } from '../utils/logger';
import { getUserId } from '../replitAuth';
import {
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../utils/errorHandling';
import { updateRequestContext } from '../utils/requestContext';

export interface MultiTenantRequest extends Request {
  organizationId?: string;
  organizationRole?: string;
  userOrganizations?: Array<{ organizationId: string; role: string }>;
}

type UserOrgMembership = Array<{ organizationId: string; role: string }>;

// Bounded short-TTL LRU cache for user-organization memberships (PS-H6)
const userOrgMembershipCache = new LRUCache<string, UserOrgMembership>({
  max: 2000,
  ttl: 30_000, // 30 seconds
});

/**
 * Invalidate cached user-organization memberships (call when org memberships/roles change).
 */
export function invalidateUserOrganizationCache(userId?: string): void {
  if (userId) {
    userOrgMembershipCache.delete(userId);
  } else {
    userOrgMembershipCache.clear();
  }
}

async function getCachedUserOrganizations(userId: string): Promise<UserOrgMembership> {
  const useCache = process.env.NODE_ENV !== 'test' || process.env.ENABLE_ORG_CACHE_IN_TEST === 'true';
  if (useCache) {
    const cached = userOrgMembershipCache.get(userId);
    if (cached) {
      return cached;
    }
  }

  const userOrgs = await storage.getUserOrganizations(userId);
  const mapped: UserOrgMembership = userOrgs.map((org) => ({
    organizationId: org.organizationId,
    role: org.role,
  }));

  if (useCache) {
    userOrgMembershipCache.set(userId, mapped);
  }

  return mapped;
}

/**
 * Extract organization context for authenticated requests (SEC-M09, PS-H6).
 * - Immediately returns 403 Forbidden if an explicit X-Organization-Id or query.organizationId
 *   does not belong to the user (never silently leaves organizationId undefined).
 * - Fails closed on database errors instead of swallowing them.
 */
export async function extractOrganizationContext(
  req: MultiTenantRequest,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const userId = getUserId(req);

    if (!userId) {
      return next();
    }

    const userOrgs = await getCachedUserOrganizations(userId);
    req.userOrganizations = userOrgs;

    const headerOrgId = req.headers['x-organization-id'];
    const queryOrgId = req.query?.organizationId;
    const requestedOrgId =
      (typeof headerOrgId === 'string' && headerOrgId.trim()) ||
      (typeof queryOrgId === 'string' && queryOrgId.trim()) ||
      undefined;

    if (requestedOrgId) {
      const matchedOrg = userOrgs.find((org) => org.organizationId === requestedOrgId);
      if (!matchedOrg) {
        logger.warn('Unauthorized explicit organization access attempt blocked', {
          userId,
          requestedOrgId,
          ip: req.ip,
        });
        return next(
          new ForbiddenError('Access denied to requested organization', 'ORG_ACCESS_DENIED')
        );
      }
      req.organizationId = matchedOrg.organizationId;
      req.organizationRole = matchedOrg.role;
    } else if (userOrgs.length > 0) {
      const primaryOrg = userOrgs[0];
      if (primaryOrg) {
        req.organizationId = primaryOrg.organizationId;
        req.organizationRole = primaryOrg.role;
      }
    }

    updateRequestContext({
      userId,
      organizationId: req.organizationId,
    });

    next();
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Failed to extract organization context', { error: message });
    // Fail closed on DB/lookup errors (SEC-M09)
    next(error instanceof Error ? error : new Error(message));
  }
}

export function requireOrganization(
  req: MultiTenantRequest,
  _res: Response,
  next: NextFunction
): void {
  if (!req.organizationId) {
    return next(new ForbiddenError('Organization context required', 'ORG_CONTEXT_REQUIRED'));
  }
  next();
}

export function requireOrganizationRole(...allowedRoles: string[]) {
  return (req: MultiTenantRequest, _res: Response, next: NextFunction): void => {
    if (!req.organizationId) {
      return next(new ForbiddenError('Organization context required', 'ORG_CONTEXT_REQUIRED'));
    }

    if (!req.organizationRole || !allowedRoles.includes(req.organizationRole)) {
      logger.warn('Insufficient organization role', {
        userId: getUserId(req),
        organizationId: req.organizationId,
        userRole: req.organizationRole,
        requiredRoles: allowedRoles,
      });
      return next(new ForbiddenError('Insufficient permissions for this operation', 'INSUFFICIENT_ORG_ROLE'));
    }

    next();
  };
}

export async function validateResourceOwnership(
  resourceType: 'document' | 'companyProfile' | 'gapAnalysisReport',
  resourceId: string,
  organizationId: string
): Promise<boolean> {
  try {
    switch (resourceType) {
      case 'document': {
        const doc = await storage.getDocument(resourceId);
        if (!doc) return false;
        if (doc.organizationId) {
          return doc.organizationId === organizationId;
        }
        const profile = await storage.getCompanyProfile(doc.companyProfileId);
        return profile?.organizationId === organizationId;
      }

      case 'companyProfile': {
        const profile = await storage.getCompanyProfile(resourceId);
        return profile?.organizationId === organizationId;
      }

      case 'gapAnalysisReport': {
        const report = await storage.getGapAnalysisReport(resourceId);
        return report?.organizationId === organizationId;
      }

      default:
        return false;
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Resource ownership validation failed', {
      resourceType,
      resourceId,
      organizationId,
      error: message,
    });
    return false;
  }
}

export function requireResourceOwnership(resourceType: 'document' | 'companyProfile' | 'gapAnalysisReport') {
  return async (req: MultiTenantRequest, _res: Response, next: NextFunction): Promise<void> => {
    const resourceId = req.params.id || req.params.documentId || req.params.profileId;

    if (!resourceId) {
      return next(new ValidationError('Resource ID required', { code: 'RESOURCE_ID_REQUIRED' }));
    }

    if (!req.organizationId) {
      return next(new ForbiddenError('Organization context required', 'ORG_CONTEXT_REQUIRED'));
    }

    const isOwner = await validateResourceOwnership(resourceType, resourceId, req.organizationId);

    if (!isOwner) {
      logger.warn('Cross-tenant access attempt blocked', {
        userId: getUserId(req),
        organizationId: req.organizationId,
        resourceType,
        resourceId,
        ip: req.ip,
      });

      return next(new NotFoundError('Resource not found', { code: 'RESOURCE_NOT_FOUND' }));
    }

    next();
  };
}

export async function getDocumentWithOrgCheck(
  documentId: string,
  organizationId: string
): Promise<{ document: any; authorized: boolean }> {
  const document = await storage.getDocument(documentId);

  if (!document) {
    return { document: null, authorized: false };
  }

  // Avoid redundant DB round-trip when document already carries organizationId (PS-C3)
  if (document.organizationId) {
    if (document.organizationId !== organizationId) {
      return { document: null, authorized: false };
    }
    return { document, authorized: true };
  }

  const profile = await storage.getCompanyProfile(document.companyProfileId);

  if (!profile || profile.organizationId !== organizationId) {
    return { document: null, authorized: false };
  }

  return { document, authorized: true };
}

export async function getCompanyProfileWithOrgCheck(
  profileId: string,
  organizationId: string
): Promise<{ profile: any; authorized: boolean }> {
  const profile = await storage.getCompanyProfile(profileId);

  if (!profile) {
    return { profile: null, authorized: false };
  }

  if (profile.organizationId !== organizationId) {
    return { profile: null, authorized: false };
  }

  return { profile, authorized: true };
}
