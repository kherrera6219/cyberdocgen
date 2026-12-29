import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { projectsRepository } from '../repositories/projectsRepository';
import { isAuthenticated, getRequiredUserId } from '../replitAuth';
import { logger } from '../utils/logger';
import {
  secureHandler,
  validateInput,
  validateQuery,
  NotFoundError,
  ForbiddenError,
  ConflictError,
} from '../utils/errorHandling';
import { type MultiTenantRequest, requireOrganization } from '../middleware/multiTenant';
import { idempotencyMiddleware } from '../middleware/idempotency';
import { paginationQuerySchema, type PaginationQueryInput } from '../validation/requestSchemas';

const router = Router();

const addMemberSchema = z.object({
  userId: z.string().uuid('Invalid user ID'),
  role: z.enum(['owner', 'editor', 'viewer'], {
    errorMap: () => ({ message: 'Role must be owner, editor, or viewer' }),
  }),
});

const updateMemberSchema = z.object({
  role: z.enum(['owner', 'editor', 'viewer'], {
    errorMap: () => ({ message: 'Role must be owner, editor, or viewer' }),
  }),
});

const updateProjectSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).optional(),
  status: z.string().optional(),
  framework: z.string().optional(),
  targetCompletionDate: z.string().datetime().optional(),
});

const createProjectSchema = z
  .object({
    name: z.string().min(1).max(200),
    description: z.string().max(2000).optional(),
    status: z.enum(['active', 'archived', 'completed']).optional(),
    framework: z.string().optional(),
    targetCompletionDate: z.string().datetime().optional(),
  })
  .strict();

/**
 * Get all projects for current user (paginated)
 */
router.get(
  '/',
  isAuthenticated,
  validateQuery(paginationQuerySchema),
  secureHandler(
    async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const userId = getRequiredUserId(req);
      const query = (req.validatedQuery ?? paginationQuerySchema.parse(req.query)) as PaginationQueryInput;
      const offset = query.page ? (query.page - 1) * query.limit : query.offset;

      const userProjects = await projectsRepository.listUserProjects(userId, query.limit, offset);

      res.json({ success: true, data: userProjects, pagination: { limit: query.limit, offset } });
    },
    { audit: { action: 'read', entityType: 'projects' } }
  )
);

/**
 * Get projects by organization (paginated)
 */
router.get(
  '/organization/:orgId',
  isAuthenticated,
  validateQuery(paginationQuerySchema),
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const userId = getRequiredUserId(req);
    const orgId = req.params.orgId;
    const query = (req.validatedQuery ?? paginationQuerySchema.parse(req.query)) as PaginationQueryInput;
    const offset = query.page ? (query.page - 1) * query.limit : query.offset;

    const membership = await projectsRepository.getOrgMembership(userId, orgId);

    if (!membership) {
      throw new ForbiddenError('Not a member of this organization');
    }

    const orgProjects = await projectsRepository.listOrganizationProjects(orgId, query.limit, offset);

    res.json({ success: true, data: orgProjects, pagination: { limit: query.limit, offset } });
  })
);

/**
 * Get single project by ID
 */
router.get(
  '/:id',
  isAuthenticated,
  secureHandler(
    async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const userId = getRequiredUserId(req);
      const projectId = req.params.id;

      const membership = await projectsRepository.getProjectMembership(projectId, userId);

      if (!membership) {
        throw new ForbiddenError('Not a member of this project');
      }

      const project = await projectsRepository.getProjectById(projectId);
      if (!project) {
        throw new NotFoundError('Project not found');
      }

      res.json({ success: true, data: project });
    },
    { audit: { action: 'view', entityType: 'project', getEntityId: (req) => req.params.id } }
  )
);

/**
 * Create new project
 */
router.post(
  '/',
  isAuthenticated,
  requireOrganization,
  idempotencyMiddleware(),
  validateInput(createProjectSchema),
  secureHandler(
    async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const body = req.body as z.infer<typeof createProjectSchema>;
      const projectData = {
        ...body,
        targetCompletionDate: body.targetCompletionDate
          ? new Date(body.targetCompletionDate)
          : undefined,
        organizationId,
        createdBy: userId,
      };

      const newProject = await projectsRepository.createProject(projectData);

      // Add creator as owner
      await projectsRepository.addProjectMember(newProject.id, userId, 'owner');

      res.locals.auditEntityId = newProject.id;
      logger.info('Project created', { projectId: newProject.id, createdBy: userId, organizationId });
      res.status(201).json({ success: true, data: newProject });
    },
    { audit: { action: 'create', entityType: 'project' } }
  )
);

/**
 * Update project
 */
router.patch(
  '/:id',
  isAuthenticated,
  validateInput(updateProjectSchema),
  secureHandler(
    async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const userId = getRequiredUserId(req);
      const projectId = req.params.id;

      const membership = await projectsRepository.getProjectMembership(projectId, userId);

      if (!membership || membership.role === 'viewer') {
        throw new ForbiddenError('Edit access required');
      }

      const { name, description, status, framework, targetCompletionDate } = req.body;
      const updates: Record<string, unknown> = { updatedAt: new Date() };

      if (name !== undefined) updates.name = name;
      if (description !== undefined) updates.description = description;
      if (status !== undefined) updates.status = status;
      if (framework !== undefined) updates.framework = framework;
      if (targetCompletionDate !== undefined) updates.targetCompletionDate = new Date(targetCompletionDate);

      const updated = await projectsRepository.updateProject(projectId, updates);

      if (!updated) {
        throw new NotFoundError('Project not found');
      }
      res.json({ success: true, data: updated });
    },
    { audit: { action: 'update', entityType: 'project', getEntityId: (req) => req.params.id } }
  )
);

/**
 * Delete project
 */
router.delete(
  '/:id',
  isAuthenticated,
  secureHandler(
    async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const userId = getRequiredUserId(req);
      const projectId = req.params.id;

      const membership = await projectsRepository.getProjectMembership(projectId, userId);

      if (!membership || membership.role !== 'owner') {
        throw new ForbiddenError('Owner access required');
      }

      await projectsRepository.deleteProject(projectId);
      logger.info('Project deleted', { projectId, deletedBy: userId });
      res.json({ success: true, message: 'Project deleted' });
    },
    { audit: { action: 'delete', entityType: 'project', getEntityId: (req) => req.params.id } }
  )
);

/**
 * Get project members
 */
router.get(
  '/:id/members',
  isAuthenticated,
  secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const userId = getRequiredUserId(req);
    const projectId = req.params.id;

    const membership = await projectsRepository.getProjectMembership(projectId, userId);

    if (!membership) {
      throw new ForbiddenError('Not a member of this project');
    }

    const members = await projectsRepository.listProjectMembers(projectId);

    res.json({ success: true, data: members });
  })
);

/**
 * Add project member
 */
router.post(
  '/:id/members',
  isAuthenticated,
  validateInput(addMemberSchema),
  secureHandler(
    async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const currentUserId = getRequiredUserId(req);
      const projectId = req.params.id;
      const { userId: targetUserId, role } = req.body;

      // Check current user is owner
      const currentMembership = await projectsRepository.getProjectMembership(
        projectId,
        currentUserId
      );

      if (!currentMembership || currentMembership.role !== 'owner') {
        throw new ForbiddenError('Owner access required to add members');
      }

      // Get project to check org
      const project = await projectsRepository.getProjectById(projectId);
      if (!project) {
        throw new NotFoundError('Project not found');
      }

      // Verify target user is in org
      const targetOrgMembership = await projectsRepository.getOrgMembership(
        targetUserId,
        project.organizationId
      );

      if (!targetOrgMembership) {
        throw new ForbiddenError('User must be a member of the organization');
      }

      // Check for existing membership
      const existing = await projectsRepository.getProjectMembership(projectId, targetUserId);

      if (existing) {
        throw new ConflictError('User is already a member');
      }

      const newMember = await projectsRepository.addProjectMember(projectId, targetUserId, role);

      logger.info('Project member added', { projectId, userId: targetUserId, role, addedBy: currentUserId });
      res.status(201).json({ success: true, data: newMember });
    },
    { audit: { action: 'create', entityType: 'projectMembership' } }
  )
);

/**
 * Update member role (SEC-H02: scope predicate strictly by BOTH memberId AND projectId!)
 */
router.patch(
  '/:id/members/:memberId',
  isAuthenticated,
  validateInput(updateMemberSchema),
  secureHandler(
    async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const currentUserId = getRequiredUserId(req);
      const { id: projectId, memberId } = req.params;
      const { role } = req.body;

      const currentMembership = await projectsRepository.getProjectMembership(
        projectId,
        currentUserId
      );

      if (!currentMembership || currentMembership.role !== 'owner') {
        throw new ForbiddenError('Owner access required');
      }

      const updated = await projectsRepository.updateProjectMemberRole(memberId, projectId, role);

      if (!updated) {
        throw new NotFoundError('Member not found');
      }
      res.json({ success: true, data: updated });
    },
    { audit: { action: 'update', entityType: 'projectMembership' } }
  )
);

/**
 * Remove project member
 */
router.delete(
  '/:id/members/:memberId',
  isAuthenticated,
  secureHandler(
    async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const currentUserId = getRequiredUserId(req);
      const { id: projectId, memberId } = req.params;

      const currentMembership = await projectsRepository.getProjectMembership(
        projectId,
        currentUserId
      );

      if (!currentMembership || currentMembership.role !== 'owner') {
        throw new ForbiddenError('Owner access required to remove members');
      }

      const targetMembership = await projectsRepository.getProjectMembershipById(
        memberId,
        projectId
      );

      if (!targetMembership) {
        throw new NotFoundError('Member not found');
      }
      if (targetMembership.userId === currentUserId) {
        throw new ForbiddenError('Cannot remove yourself from the project');
      }

      await projectsRepository.deleteProjectMember(memberId, projectId);
      logger.info('Project member removed', { projectId, memberId, removedBy: currentUserId });
      res.json({ success: true, message: 'Member removed' });
    },
    { audit: { action: 'delete', entityType: 'projectMembership' } }
  )
);

export default router;
