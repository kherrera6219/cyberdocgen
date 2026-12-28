import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { isAuthenticated, getRequiredUserId } from '../replitAuth';
import {
  secureHandler,
  validateInput,
  validateQuery,
  ValidationError,
  NotFoundError,
} from '../utils/errorHandling';
import {
  type MultiTenantRequest,
  requireOrganization,
  getCompanyProfileWithOrgCheck,
} from '../middleware/multiTenant';
import { frameworkSpreadsheetService } from '../services/frameworkSpreadsheetService';
import type { CompanyProfile } from '@shared/schema';

// Validation schemas for control status updates
const controlStatusSchema = z.enum(['not_started', 'in_progress', 'implemented', 'not_applicable']);
const evidenceStatusSchema = z.enum(['none', 'partial', 'complete']);

type DbFrameworkEnum = 'fedramp' | 'iso27001' | 'soc2' | 'nist';

const DB_FRAMEWORK_ALIASES = new Map<string, DbFrameworkEnum>([
  ['soc2', 'soc2'],
  ['soc-2', 'soc2'],
  ['soc_2', 'soc2'],
  ['iso27001', 'iso27001'],
  ['iso-27001', 'iso27001'],
  ['iso_27001', 'iso27001'],
  ['nist', 'nist'],
  ['nist-800-53', 'nist'],
  ['nist_800_53', 'nist'],
  ['nist-csf', 'nist'],
  ['fedramp', 'fedramp'],
  ['fedramp-low', 'fedramp'],
  ['fedramp-moderate', 'fedramp'],
  ['fedramp-high', 'fedramp'],
]);

const SPREADSHEET_FRAMEWORK_ALIASES = new Map<string, string>([
  ['iso27001', 'ISO27001'],
  ['iso-27001', 'ISO27001'],
  ['iso_27001', 'ISO27001'],
  ['soc2', 'SOC2'],
  ['soc-2', 'SOC2'],
  ['soc_2', 'SOC2'],
  ['fedramp', 'FedRAMP'],
  ['fedramp-low', 'FedRAMP-Low'],
  ['fedramp-moderate', 'FedRAMP-Moderate'],
  ['fedramp-high', 'FedRAMP-High'],
  ['nist', 'NIST'],
  ['nist-800-53', 'NIST-800-53'],
  ['nist_800_53', 'NIST-800-53'],
]);

/**
 * Normalize uppercase/mixed-case framework names to lowercase DB enum values so PG 22P02 never occurs (BE-H09).
 */
export function normalizeDbFrameworkParam(raw: unknown): DbFrameworkEnum {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ValidationError('Framework parameter is required');
  }
  const normalized = DB_FRAMEWORK_ALIASES.get(raw.trim().toLowerCase());
  if (!normalized) {
    throw new ValidationError(
      `Unsupported framework '${raw}'. Supported frameworks: soc2, iso27001, nist, fedramp`
    );
  }
  return normalized;
}

function normalizeSpreadsheetFrameworkParam(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new ValidationError('Framework parameter is required');
  }
  const canonical = SPREADSHEET_FRAMEWORK_ALIASES.get(raw.trim().toLowerCase());
  if (!canonical) {
    throw new ValidationError(
      `Unsupported framework '${raw}'. Supported frameworks: ISO27001, SOC2, FedRAMP, FedRAMP-Low, FedRAMP-Moderate, FedRAMP-High, NIST, NIST-800-53`
    );
  }
  return canonical;
}

const controlStatusListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
  page: z.coerce.number().int().min(1).optional(),
});

const updateControlStatusSchema = z
  .object({
    status: controlStatusSchema.optional(),
    evidenceStatus: evidenceStatusSchema.optional(),
    notes: z.string().nullable().optional(),
  })
  .refine(
    (data) => data.status !== undefined || data.evidenceStatus !== undefined || data.notes !== undefined,
    { message: 'At least one field (status, evidenceStatus, or notes) must be provided' }
  );

const bulkUpdateSchema = z.object({
  updates: z
    .array(
      z
        .object({
          controlId: z.string().min(1),
          status: controlStatusSchema.optional(),
          evidenceStatus: evidenceStatusSchema.optional(),
          notes: z.string().nullable().optional(),
        })
        .refine(
          (data) =>
            data.status !== undefined || data.evidenceStatus !== undefined || data.notes !== undefined,
          { message: 'At least one field (status, evidenceStatus, or notes) must be provided for each update' }
        )
    )
    .min(1, { message: 'At least one update must be provided' }),
});

const spreadsheetTemplatesQuerySchema = z.object({
  framework: z.string().trim().min(1).max(64).optional(),
  companyProfileId: z.string().trim().max(128).optional(),
});

const spreadsheetAutofillSchema = z.object({
  framework: z.string().trim().min(1).max(64).optional(),
  templateId: z.string().trim().min(1, 'templateId is required').max(128),
  companyProfileId: z.string().trim().min(1, 'companyProfileId is required').max(128),
  emptyFields: z
    .array(
      z.object({
        fieldId: z.string().min(1),
        variableKey: z.string().min(1),
        label: z.string().min(1),
        type: z.string().min(1),
      })
    )
    .min(1, 'At least one empty field is required')
    .max(200),
});

const spreadsheetTemplateDataSchema = z.object({
  framework: z.string().trim().min(1).max(64).optional(),
  companyProfileId: z.string().trim().min(1, 'companyProfileId is required').max(128),
  fieldUpdates: z
    .array(
      z.object({
        fieldId: z.string().min(1).max(256),
        value: z.string().max(10_000),
      })
    )
    .min(1, 'At least one field update is required')
    .max(500),
});

function parseOptionalProfileId(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'null' || trimmed === 'undefined') {
    return null;
  }
  return trimmed;
}

export function registerTemplatesRoutes(router: Router) {
  /**
   * Get all templates (public - no auth required)
   */
  router.get(
    '/',
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { DocumentTemplateService } = await import('../services/documentTemplates');
      const { framework } = req.query;

      if (framework) {
        const templates = DocumentTemplateService.getTemplatesByFramework(framework as string);
        res.json({ success: true, data: { templates } });
      } else {
        const stats = DocumentTemplateService.getTemplateStats();
        const allTemplates = DocumentTemplateService.getAllTemplates();
        res.json({ success: true, data: { ...stats, templates: allTemplates } });
      }
    })
  );

  /**
   * Get single template by ID (public - no auth required)
   */
  router.get(
    '/:templateId',
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { DocumentTemplateService } = await import('../services/documentTemplates');
      const { templateId } = req.params;

      const template = DocumentTemplateService.getTemplateById(templateId);
      if (!template) {
        throw new NotFoundError('Template not found');
      }

      res.json({ success: true, data: { template } });
    })
  );
}

export function registerFrameworksRoutes(router: Router) {
  /**
   * Shared handler for GET /spreadsheet-templates (query-param and path-param variants — FE-C08)
   */
  const handleGetSpreadsheetTemplates = secureHandler(
    async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const query = (req.validatedQuery ?? spreadsheetTemplatesQuerySchema.parse(req.query)) as z.infer<
        typeof spreadsheetTemplatesQuerySchema
      >;
      const rawFramework = req.params.framework || query.framework;
      const canonicalFramework = normalizeSpreadsheetFrameworkParam(rawFramework);
      const companyProfileId = parseOptionalProfileId(
        req.params.companyProfileId ?? query.companyProfileId
      );

      let companyProfile: CompanyProfile | null = null;
      if (companyProfileId) {
        const { profile, authorized } = await getCompanyProfileWithOrgCheck(
          companyProfileId,
          organizationId
        );
        if (!authorized || !profile) {
          throw new NotFoundError('Company profile not found');
        }
        companyProfile = profile;
      }

      const templates = await frameworkSpreadsheetService.getSpreadsheetTemplates(
        canonicalFramework,
        companyProfile
      );

      // Merge any previously saved manual edits for this framework + companyProfile
      if (companyProfileId) {
        const savedData = await frameworkSpreadsheetService.getSavedTemplateData(
          canonicalFramework,
          companyProfileId
        );
        const savedMap = new Map(Object.entries(savedData));
        if (savedMap.size > 0) {
          for (const template of templates) {
            for (const field of template.fields) {
              const savedVal = savedMap.get(field.id);
              if (savedVal !== undefined) {
                field.currentValue = savedVal;
                field.status = savedVal ? 'manual' : 'empty';
              }
            }
          }
        }
      }

      res.json({ success: true, data: templates });
    }
  );

  /**
   * Shared handler for POST /autofill and POST /:framework/autofill (FE-C08)
   */
  const handleAutofill = secureHandler(
    async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const body = req.body as z.infer<typeof spreadsheetAutofillSchema>;
      const canonicalFramework = normalizeSpreadsheetFrameworkParam(
        req.params.framework || body.framework
      );

      const { profile, authorized } = await getCompanyProfileWithOrgCheck(
        body.companyProfileId,
        organizationId
      );
      if (!authorized || !profile) {
        throw new NotFoundError('Company profile not found');
      }

      const results = await frameworkSpreadsheetService.autofillTemplateFields(
        canonicalFramework,
        body.templateId,
        body.emptyFields,
        profile
      );

      res.json({ success: true, data: results });
    }
  );

  /**
   * Shared handler for POST/PATCH /template-data and POST/PATCH /:framework/template-data (FE-C08)
   */
  const handleSaveTemplateData = secureHandler(
    async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const body = req.body as z.infer<typeof spreadsheetTemplateDataSchema>;
      const canonicalFramework = normalizeSpreadsheetFrameworkParam(
        req.params.framework || body.framework
      );

      const { authorized } = await getCompanyProfileWithOrgCheck(
        body.companyProfileId,
        organizationId
      );
      if (!authorized) {
        throw new NotFoundError('Company profile not found');
      }

      await frameworkSpreadsheetService.saveTemplateData(
        canonicalFramework,
        body.companyProfileId,
        body.fieldUpdates
      );

      res.json({
        success: true,
        data: {
          framework: canonicalFramework,
          companyProfileId: body.companyProfileId,
          savedCount: body.fieldUpdates.length,
          storageMode: frameworkSpreadsheetService.storageMode,
        },
      });
    },
    { audit: { action: 'update', entityType: 'frameworkTemplateData' } }
  );

  // Register static spreadsheet routes BEFORE /:framework wildcard routes
  router.get(
    '/spreadsheet-templates',
    isAuthenticated,
    requireOrganization,
    validateQuery(spreadsheetTemplatesQuerySchema),
    handleGetSpreadsheetTemplates
  );
  router.post(
    '/autofill',
    isAuthenticated,
    requireOrganization,
    validateInput(spreadsheetAutofillSchema),
    handleAutofill
  );
  router.post(
    '/template-data',
    isAuthenticated,
    requireOrganization,
    validateInput(spreadsheetTemplateDataSchema),
    handleSaveTemplateData
  );
  router.patch(
    '/template-data',
    isAuthenticated,
    requireOrganization,
    validateInput(spreadsheetTemplateDataSchema),
    handleSaveTemplateData
  );

  // Param-prefixed spreadsheet routes for FrameworkSpreadsheet.tsx compatibility
  router.get(
    '/:framework/spreadsheet-templates',
    isAuthenticated,
    requireOrganization,
    validateQuery(spreadsheetTemplatesQuerySchema),
    handleGetSpreadsheetTemplates
  );
  router.get(
    '/:framework/spreadsheet-templates/:companyProfileId',
    isAuthenticated,
    requireOrganization,
    validateQuery(spreadsheetTemplatesQuerySchema),
    handleGetSpreadsheetTemplates
  );
  router.post(
    '/:framework/autofill',
    isAuthenticated,
    requireOrganization,
    validateInput(spreadsheetAutofillSchema),
    handleAutofill
  );
  router.post(
    '/:framework/template-data',
    isAuthenticated,
    requireOrganization,
    validateInput(spreadsheetTemplateDataSchema),
    handleSaveTemplateData
  );
  router.patch(
    '/:framework/template-data',
    isAuthenticated,
    requireOrganization,
    validateInput(spreadsheetTemplateDataSchema),
    handleSaveTemplateData
  );

  /**
   * Get required templates for a framework
   */
  router.get(
    '/:framework/required-templates',
    isAuthenticated,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { DocumentTemplateService } = await import('../services/documentTemplates');
      const { framework } = req.params;

      const requiredTemplates = DocumentTemplateService.getRequiredTemplates(framework);

      res.json({
        success: true,
        data: {
          framework,
          count: requiredTemplates.length,
          templates: requiredTemplates,
        },
      });
    })
  );

  /**
   * Get framework statistics (enforces tenant ownership on companyProfileId)
   */
  router.get(
    '/:framework/stats',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { storage } = await import('../storage');
      const { frameworkTemplates } = await import('../services/openai');
      const { framework } = req.params;
      const { companyProfileId } = req.query;
      const organizationId = req.organizationId!;

      if (!companyProfileId || typeof companyProfileId !== 'string') {
        throw new ValidationError('Company profile ID is required');
      }

      const { authorized } = await getCompanyProfileWithOrgCheck(companyProfileId, organizationId);
      if (!authorized) {
        throw new NotFoundError('Company profile not found');
      }

      const documents = await storage.getDocumentsByCompanyProfile(companyProfileId, {
        limit: 100,
        page: 1,
      });
      const normalizedTarget = framework.trim().toLowerCase();
      const frameworkDocs = documents.filter(
        (doc) => doc.framework.trim().toLowerCase() === normalizedTarget
      );
      const templateMap = new Map<string, unknown[]>(
        Object.entries(frameworkTemplates as Record<string, unknown[]>)
      );
      const templates =
        templateMap.get(framework) ||
        templateMap.get(SPREADSHEET_FRAMEWORK_ALIASES.get(normalizedTarget) ?? '') ||
        [];

      const completedDocs = frameworkDocs.filter((doc) => doc.status === 'complete').length;
      const totalDocs = templates.length;
      const progress = totalDocs > 0 ? Math.round((completedDocs / totalDocs) * 100) : 0;

      res.json({
        success: true,
        data: {
          framework,
          completed: completedDocs,
          total: totalDocs,
          progress,
          documents: frameworkDocs,
        },
      });
    })
  );

  /**
   * Get control statuses for a framework (paginated up to 500, BE-H09 normalized enum)
   */
  router.get(
    '/:framework/control-statuses',
    isAuthenticated,
    requireOrganization,
    validateQuery(controlStatusListQuerySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { storage } = await import('../storage');
      const normalizedFramework = normalizeDbFrameworkParam(req.params.framework);
      const organizationId = req.organizationId!;
      const query = (req.validatedQuery ?? controlStatusListQuerySchema.parse(req.query)) as z.infer<
        typeof controlStatusListQuerySchema
      >;
      const page = query.page ?? Math.floor(query.offset / query.limit) + 1;

      const controlStatuses = await storage.getFrameworkControlStatuses(
        organizationId,
        normalizedFramework,
        {
          limit: query.limit,
          page,
        }
      );
      res.json({ success: true, data: controlStatuses });
    })
  );

  /**
   * Update a specific control status (BE-H09 normalized enum + atomic upsert)
   */
  router.put(
    '/:framework/control-statuses/:controlId',
    isAuthenticated,
    requireOrganization,
    validateInput(updateControlStatusSchema),
    secureHandler(
      async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
        const { storage } = await import('../storage');
        const normalizedFramework = normalizeDbFrameworkParam(req.params.framework);
        const { controlId } = req.params;
        const userId = getRequiredUserId(req);
        const organizationId = req.organizationId!;

        const { status, evidenceStatus, notes } = req.body;

        const updated = await storage.updateFrameworkControlStatus(
          organizationId,
          normalizedFramework,
          controlId,
          {
            status,
            evidenceStatus,
            notes,
            updatedBy: userId,
          }
        );
        res.json({ success: true, data: updated });
      },
      { audit: { action: 'update', entityType: 'controlStatus', getEntityId: (req) => req.params.controlId } }
    )
  );

  /**
   * Bulk update control statuses (BE-H09 normalized enum + atomic upsert)
   */
  router.post(
    '/:framework/control-statuses/bulk',
    isAuthenticated,
    requireOrganization,
    validateInput(bulkUpdateSchema),
    secureHandler(
      async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
        const { storage } = await import('../storage');
        const normalizedFramework = normalizeDbFrameworkParam(req.params.framework);
        const userId = getRequiredUserId(req);
        const organizationId = req.organizationId!;

        const { updates } = req.body;

        type UpdateItem = {
          controlId: string;
          status?: 'not_started' | 'in_progress' | 'implemented' | 'not_applicable';
          evidenceStatus?: 'none' | 'partial' | 'complete';
          notes?: string | null;
        };

        const results = await Promise.all(
          updates.map((update: UpdateItem) =>
            storage.updateFrameworkControlStatus(organizationId, normalizedFramework, update.controlId, {
              status: update.status,
              evidenceStatus: update.evidenceStatus,
              notes: update.notes,
              updatedBy: userId,
            })
          )
        );

        res.json({ success: true, data: { updated: results.length, statuses: results } });
      },
      { audit: { action: 'update', entityType: 'controlStatuses' } }
    )
  );
}
