import { Router, Response, NextFunction } from 'express';
import { storage } from '../storage';
import { isAuthenticated, getRequiredUserId } from '../replitAuth';
import {
  createOrganizationSchema,
  paginationQuerySchema,
  type PaginationQueryInput,
} from '../validation/requestSchemas';
import {
  secureHandler,
  validateInput,
  validateQuery,
  getClientIp,
} from '../utils/errorHandling';
import { auditService, AuditAction } from '../services/auditService';
import { idempotencyMiddleware } from '../middleware/idempotency';
import {
  invalidateUserOrganizationCache,
  type MultiTenantRequest,
} from '../middleware/multiTenant';

export function registerOrganizationsRoutes(router: Router) {
  /**
   * Get all organizations for current user (API-06 paginated)
   */
  router.get(
    '/',
    isAuthenticated,
    validateQuery(paginationQuerySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const userId = getRequiredUserId(req);
      const query = (req.validatedQuery ?? paginationQuerySchema.parse(req.query)) as PaginationQueryInput;
      const page = query.page ?? Math.floor(query.offset / query.limit) + 1;
      const offset = (page - 1) * query.limit;

      const userOrganizationsList = await storage.getUserOrganizations(userId, {
        limit: query.limit,
        page,
      });
      const organizations = (
        await Promise.all(
          userOrganizationsList.map(async (userOrg) => {
            const organization = await storage.getOrganization(userOrg.organizationId);
            return organization ? { ...organization, role: userOrg.role } : null;
          })
        )
      ).filter((org): org is NonNullable<typeof org> => org !== null);

      res.json({
        success: true,
        data: organizations,
        pagination: { limit: query.limit, offset },
      });
    })
  );

  /**
   * Create new organization (API-05 idempotency)
   */
  router.post(
    '/',
    isAuthenticated,
    idempotencyMiddleware(),
    validateInput(createOrganizationSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const userId = getRequiredUserId(req);
      const organizationData = req.body;

      const organization = await storage.createOrganization(organizationData);

      await storage.addUserToOrganization({
        userId,
        organizationId: organization.id,
        role: 'owner',
      });
      invalidateUserOrganizationCache(userId);

      await auditService.logAction({
        action: AuditAction.CREATE,
        entityType: 'organization',
        entityId: organization.id,
        userId,
        organizationId: organization.id,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        metadata: {
          action: 'organization_creation',
          name: organization.name,
        },
      });

      res.status(201).json({ success: true, data: organization });
    })
  );
}
