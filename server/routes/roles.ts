import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { insertRoleSchema } from '@shared/schema';
import { rolesAdminRepository } from '../repositories/rolesAdminRepository';
import {
  isAuthenticated,
  getRequiredUserId,
  requireSystemAdmin,
  requireOrganizationRole,
} from '../replitAuth';
import { logger } from '../utils/logger';
import {
  secureHandler,
  validateInput,
  ConflictError,
  NotFoundError,
  ForbiddenError,
  ValidationError,
} from '../utils/errorHandling';
import {
  requireOrganization,
  invalidateUserOrganizationCache,
  type MultiTenantRequest,
} from '../middleware/multiTenant';

const router = Router();

const DEFAULT_ROLES = [
  {
    name: 'admin',
    displayName: 'Administrator',
    description: 'Full access to all features and settings',
    permissions: {
      documents: { create: true, read: true, update: true, delete: true, approve: true },
      users: { invite: true, manage: true, view: true },
      organization: { settings: true, billing: true, integrations: true },
      compliance: { view: true, audit: true, manage: true },
      ai: { chat: true, generate: true, finetune: true },
      admin: { full: true },
    },
    isSystem: true,
  },
  {
    name: 'standard_user',
    displayName: 'Standard User',
    description: 'Can create and manage documents, use AI features',
    permissions: {
      documents: { create: true, read: true, update: true, delete: false, approve: false },
      users: { invite: false, manage: false, view: true },
      organization: { settings: false, billing: false, integrations: false },
      compliance: { view: true, audit: false, manage: false },
      ai: { chat: true, generate: true, finetune: false },
      admin: { full: false },
    },
    isSystem: true,
  },
  {
    name: 'auditor',
    displayName: 'Auditor',
    description: 'Read-only access for compliance auditing',
    permissions: {
      documents: { create: false, read: true, update: false, delete: false, approve: false },
      users: { invite: false, manage: false, view: true },
      organization: { settings: false, billing: false, integrations: false },
      compliance: { view: true, audit: true, manage: false },
      ai: { chat: true, generate: false, finetune: false },
      admin: { full: false },
    },
    isSystem: true,
  },
];

// Validation schemas
const assignRoleSchema = z.object({
  userId: z.string().min(1, 'Invalid user ID'),
  organizationId: z.string().uuid('Invalid organization ID').optional(),
  roleId: z.string().uuid('Invalid role ID'),
});

/**
 * Get all roles
 */
router.get('/', isAuthenticated, secureHandler(async (_req: MultiTenantRequest, res: Response, _next: NextFunction) => {
  const allRoles = await rolesAdminRepository.listAllRoles();
  res.json({ success: true, data: allRoles });
}));

/**
 * Get single role by ID
 */
router.get('/:id', isAuthenticated, secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
  const role = await rolesAdminRepository.getRoleById(req.params.id);
  if (!role) {
    throw new NotFoundError('Role not found');
  }
  res.json({ success: true, data: role });
}));

/**
 * Seed default roles (system admin only)
 */
router.post(
  '/seed',
  isAuthenticated,
  requireSystemAdmin(),
  secureHandler(async (_req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    for (const roleData of DEFAULT_ROLES) {
      const existing = await rolesAdminRepository.getRoleByName(roleData.name);
      if (!existing) {
        await rolesAdminRepository.insertDefaultRole(roleData);
        logger.info('Created default role', { role: roleData.name });
      }
    }

    const allRoles = await rolesAdminRepository.listAllRoles();
    res.json({ success: true, message: 'Default roles seeded', data: allRoles });
  }, { audit: { action: 'create', entityType: 'roles' } })
);

/**
 * Create new role (system admin only)
 */
router.post(
  '/',
  isAuthenticated,
  requireSystemAdmin(),
  validateInput(insertRoleSchema),
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const newRole = await rolesAdminRepository.createRole(req.body);
    res.locals.auditEntityId = newRole.id;
    logger.info('Role created', { roleId: newRole.id, name: newRole.name });
    res.status(201).json({ success: true, data: newRole });
  }, { audit: { action: 'create', entityType: 'role' } })
);

/**
 * Get role assignments for a user
 */
router.get('/assignments/user/:userId', isAuthenticated, secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
  const currentUserId = getRequiredUserId(req);
  const targetUserId = req.params.userId;

  const currentUserOrgs = await rolesAdminRepository.getUserOrganizationIds(currentUserId);

  const currentOrgIds = currentUserOrgs.map((o) => o.orgId);

  if (currentUserId !== targetUserId) {
    const targetOrgs = await rolesAdminRepository.getUserOrganizationIds(targetUserId);

    const hasSharedOrg = targetOrgs.some((t) => currentOrgIds.includes(t.orgId));
    if (!hasSharedOrg) {
      throw new ForbiddenError('Cannot view assignments for users outside your organizations');
    }
  }

  const allAssignments = await rolesAdminRepository.listUserAssignments(targetUserId);

  const filteredAssignments = currentUserId === targetUserId
    ? allAssignments
    : allAssignments.filter((a) => currentOrgIds.includes(a.organizationId));

  res.json({ success: true, data: filteredAssignments });
}));

/**
 * Get role assignments for an organization
 */
router.get('/assignments/organization/:orgId', isAuthenticated, secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
  const currentUserId = getRequiredUserId(req);
  const orgId = req.params.orgId;

  const membership = await rolesAdminRepository.getUserOrgMembership(currentUserId, orgId);

  if (!membership) {
    throw new ForbiddenError('Not a member of this organization');
  }

  const assignments = await rolesAdminRepository.listOrganizationAssignments(orgId);

  res.json({ success: true, data: assignments });
}));

/**
 * Assign role to user (SEC-M11, SEC-C14)
 * Enforces owner/admin role in req.organizationId AND verifies target userId is a member of that organization.
 */
router.post(
  '/assignments',
  isAuthenticated,
  requireOrganization,
  requireOrganizationRole('owner', 'admin'),
  validateInput(assignRoleSchema),
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const currentUserId = getRequiredUserId(req);
    const activeOrgId = req.organizationId!;
    const { userId, organizationId: bodyOrgId, roleId } = req.body as z.infer<typeof assignRoleSchema>;

    // Prevent assigning roles into a different organization than the active authorized tenant context
    const targetOrgId = bodyOrgId || activeOrgId;
    if (targetOrgId !== activeOrgId) {
      throw new ForbiddenError('Cannot assign roles outside your active organization context');
    }

    // Verify target user is actually a member of this organization (SEC-M11)
    const targetMembership = await rolesAdminRepository.getUserOrgMembership(userId, targetOrgId);

    if (!targetMembership) {
      throw new ValidationError('Target user is not a member of this organization', {
        code: 'TARGET_USER_NOT_IN_ORG',
      });
    }

    // Verify role exists
    const roleRecord = await rolesAdminRepository.getRoleById(roleId);
    if (!roleRecord) {
      throw new NotFoundError('Role not found');
    }

    const existing = await rolesAdminRepository.findExistingAssignment(userId, targetOrgId, roleId);

    if (existing) {
      throw new ConflictError('Role assignment already exists');
    }

    const assignment = await rolesAdminRepository.createAssignment({
      userId,
      organizationId: targetOrgId,
      roleId,
      assignedBy: currentUserId,
    });

    invalidateUserOrganizationCache(userId);
    res.locals.auditEntityId = assignment.id;

    logger.info('Role assigned', {
      userId,
      organizationId: targetOrgId,
      roleId,
      assignedBy: currentUserId,
    });
    res.status(201).json({ success: true, data: assignment });
  }, { audit: { action: 'create', entityType: 'roleAssignment' } })
);

/**
 * Remove role assignment (SEC-C14)
 */
router.delete(
  '/assignments/:id',
  isAuthenticated,
  requireOrganization,
  requireOrganizationRole('owner', 'admin'),
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const activeOrgId = req.organizationId!;
    const assignment = await rolesAdminRepository.getAssignmentInOrg(req.params.id, activeOrgId);

    if (!assignment) {
      throw new NotFoundError('Role assignment not found');
    }

    await rolesAdminRepository.deleteAssignmentInOrg(req.params.id, activeOrgId);

    invalidateUserOrganizationCache(assignment.userId);
    logger.info('Role assignment removed', { assignmentId: req.params.id, organizationId: activeOrgId });
    res.json({ success: true, message: 'Role assignment removed' });
  }, { audit: { action: 'delete', entityType: 'roleAssignment', getEntityId: (req) => req.params.id } })
);

export default router;
