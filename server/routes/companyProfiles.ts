import { Router, Response, NextFunction } from 'express';
import { storage } from '../storage';
import { isAuthenticated, getRequiredUserId } from '../replitAuth';
import { logger } from '../utils/logger';
import { insertCompanyProfileSchema } from '@shared/schema';
import { companyDataExtractionService } from '../services/companyDataExtractionService';
import { auditService, AuditAction, RiskLevel } from '../services/auditService';
import { cache } from '../middleware/production';
import { idempotencyMiddleware } from '../middleware/idempotency';
import { requireOrganization, getCompanyProfileWithOrgCheck, type MultiTenantRequest } from '../middleware/multiTenant';
import {
  secureHandler,
  NotFoundError,
  ValidationError,
  validateInput,
  validateQuery,
  getClientIp,
} from '../utils/errorHandling';
import { paginationQuerySchema, type PaginationQueryInput } from '../validation/requestSchemas';

// Strip immutable/privileged columns from company profile update payloads (SEC-H17)
const updateCompanyProfileSchema = insertCompanyProfileSchema
  .omit({
    organizationId: true,
    createdBy: true,
  } as any)
  .partial();

function stripProtectedProfileFields(body: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = { ...body };
  delete sanitized.id;
  delete sanitized.organizationId;
  delete sanitized.createdBy;
  delete sanitized.createdAt;
  delete sanitized.updatedAt;
  return sanitized;
}

function summarizeProfileForAudit(profile: Record<string, any>): Record<string, unknown> {
  return {
    companyName: profile.companyName,
    industry: profile.industry,
    companySize: profile.companySize,
    headquarters: profile.headquarters,
    dataClassification: profile.dataClassification,
    complianceFrameworks: profile.complianceFrameworks,
    cloudInfrastructure: profile.cloudInfrastructure,
    websiteUrl: profile.websiteUrl,
  };
}

export async function registerCompanyProfilesRoutes(router: Router) {
  const { requireMFA, enforceMFATimeout } = await import('../middleware/mfa');

  router.get(
    '/',
    isAuthenticated,
    requireOrganization,
    validateQuery(paginationQuerySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const query = (req.validatedQuery ?? paginationQuerySchema.parse(req.query)) as PaginationQueryInput;
      const page = query.page ?? Math.floor(query.offset / query.limit) + 1;
      const offset = (page - 1) * query.limit;

      const profiles = await storage.getCompanyProfiles(organizationId, {
        limit: query.limit,
        page,
      });
      res.json({
        success: true,
        data: profiles,
        pagination: { limit: query.limit, offset },
      });
    })
  );

  router.get(
    '/:id',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const { profile, authorized } = await getCompanyProfileWithOrgCheck(req.params.id, organizationId);

      if (!authorized || !profile) {
        logger.warn('Cross-tenant company profile access attempt', {
          profileId: req.params.id,
          organizationId,
          ip: req.ip,
        });
        throw new NotFoundError('Company profile not found');
      }

      res.json({
        success: true,
        data: profile,
      });
    })
  );

  router.post(
    '/',
    isAuthenticated,
    requireOrganization,
    requireMFA,
    enforceMFATimeout,
    idempotencyMiddleware(),
    validateInput(insertCompanyProfileSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const userId = getRequiredUserId(req);
      const sanitizedBody = stripProtectedProfileFields(req.body);
      const validatedData = {
        ...sanitizedBody,
        organizationId,
        createdBy: userId,
      };
      const profile = await storage.createCompanyProfile(validatedData as any);

      cache.invalidateByPattern('/api/company-profiles');

      await auditService.logAction({
        action: AuditAction.CREATE,
        resourceType: 'company_profile',
        resourceId: profile.id,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        riskLevel: RiskLevel.MEDIUM,
        newValues: summarizeProfileForAudit(profile),
      });

      res.status(201).json({
        success: true,
        data: profile,
      });
    })
  );

  const handleProfileUpdate = secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
    const organizationId = req.organizationId!;
    const userId = getRequiredUserId(req);
    const { profile: existingProfile, authorized } = await getCompanyProfileWithOrgCheck(
      req.params.id,
      organizationId
    );

    if (!authorized || !existingProfile) {
      logger.warn('Cross-tenant company profile update attempt', {
        profileId: req.params.id,
        organizationId,
        ip: req.ip,
      });
      throw new NotFoundError('Company profile not found');
    }

    const sanitizedUpdates = stripProtectedProfileFields(req.body);
    const profile = await storage.updateCompanyProfile(req.params.id, sanitizedUpdates as any);
    if (!profile) {
      throw new NotFoundError('Company profile not found');
    }

    cache.invalidateByPattern('/api/company-profiles');

    await auditService.logAction({
      action: AuditAction.UPDATE,
      resourceType: 'company_profile',
      resourceId: profile.id,
      userId,
      organizationId,
      ipAddress: getClientIp(req),
      userAgent: req.get('User-Agent'),
      sessionId: req.sessionID,
      riskLevel: RiskLevel.MEDIUM,
      oldValues: summarizeProfileForAudit(existingProfile),
      newValues: summarizeProfileForAudit(profile),
    });

    res.json({
      success: true,
      data: profile,
    });
  });

  router.put(
    '/:id',
    isAuthenticated,
    requireOrganization,
    requireMFA,
    enforceMFATimeout,
    validateInput(updateCompanyProfileSchema),
    handleProfileUpdate
  );

  // Enforce requireMFA + enforceMFATimeout on PATCH matching PUT (SEC-H17)
  router.patch(
    '/:id',
    isAuthenticated,
    requireOrganization,
    requireMFA,
    enforceMFATimeout,
    validateInput(updateCompanyProfileSchema),
    handleProfileUpdate
  );

  router.post(
    '/:id/extract-from-document',
    isAuthenticated,
    requireOrganization,
    requireMFA,
    enforceMFATimeout,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const { profile, authorized } = await getCompanyProfileWithOrgCheck(req.params.id, organizationId);

      if (!authorized || !profile) {
        throw new NotFoundError('Company profile not found');
      }

      const { documentContent, documentType, filename } = req.body;

      if (!documentContent || !documentType || !filename) {
        throw new ValidationError('Document content, type, and filename are required');
      }

      const extracted = await companyDataExtractionService.extractFromDocument({
        documentContent,
        documentType,
        filename,
      });

      res.json({
        success: true,
        data: extracted,
      });
    })
  );

  router.post(
    '/:id/extract-from-website',
    isAuthenticated,
    requireOrganization,
    requireMFA,
    enforceMFATimeout,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const { profile, authorized } = await getCompanyProfileWithOrgCheck(req.params.id, organizationId);

      if (!authorized || !profile) {
        throw new NotFoundError('Company profile not found');
      }

      const { url } = req.body;

      if (!url) {
        throw new ValidationError('Website URL is required');
      }

      const extracted = await companyDataExtractionService.extractFromWebsite({ url });
      res.json({
        success: true,
        data: extracted,
      });
    })
  );

  router.post(
    '/:id/research',
    isAuthenticated,
    requireOrganization,
    requireMFA,
    enforceMFATimeout,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const { profile, authorized } = await getCompanyProfileWithOrgCheck(req.params.id, organizationId);

      if (!authorized || !profile) {
        throw new NotFoundError('Company profile not found');
      }

      const extracted = await companyDataExtractionService.researchCompany({
        companyName: profile.companyName,
        industry: profile.industry,
        headquarters: profile.headquarters,
      });

      res.json({
        success: true,
        data: extracted,
      });
    })
  );
}
