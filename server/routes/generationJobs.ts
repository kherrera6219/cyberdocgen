import { Router, Response, NextFunction } from 'express';
import { z } from 'zod';
import { storage } from '../storage';
import { isAuthenticated, getRequiredUserId } from '../replitAuth';
import { logger } from '../utils/logger';
import { aiOrchestrator, type AIModel, type GenerationOptions } from '../services/aiOrchestrator';
import { frameworkTemplates } from '../services/openai';
import { auditService, AuditAction, RiskLevel } from '../services/auditService';
import { generationLimiter } from '../middleware/security';
import { idempotencyMiddleware } from '../middleware/idempotency';
import {
  secureHandler,
  validateInput,
  validateQuery,
  ValidationError,
  NotFoundError,
  getClientIp,
} from '../utils/errorHandling';
import {
  type MultiTenantRequest,
  requireOrganization,
  getCompanyProfileWithOrgCheck,
} from '../middleware/multiTenant';
import {
  generationJobCreateSchema,
  paginationQuerySchema,
} from '../validation/requestSchemas';

/**
 * Active per-job AbortControllers so POST /:id/cancel stops in-flight generation & LLM spend (UX-H2).
 */
const activeJobControllers = new Map<string, AbortController>();

const listGenerationJobsQuerySchema = paginationQuerySchema.extend({
  companyProfileId: z.string().min(1).optional(),
});

async function getAuthorizedGenerationJob(jobId: string, organizationId: string) {
  const job = await storage.getGenerationJob(jobId);
  if (!job) {
    return null;
  }

  if (job.organizationId) {
    return job.organizationId === organizationId ? job : null;
  }

  const profile = await storage.getCompanyProfile(job.companyProfileId);
  if (!profile || profile.organizationId !== organizationId) {
    return null;
  }
  return job;
}

export function registerGenerationJobsRoutes(router: Router) {
  /**
   * Get all generation jobs (paginated, optionally filtered by company profile)
   */
  router.get(
    '/',
    isAuthenticated,
    requireOrganization,
    validateQuery(listGenerationJobsQuerySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const query = (req.validatedQuery ?? listGenerationJobsQuerySchema.parse(req.query)) as z.infer<
        typeof listGenerationJobsQuerySchema
      >;
      const organizationId = req.organizationId!;
      const page = query.page ?? Math.floor(query.offset / query.limit) + 1;
      const offset = (page - 1) * query.limit;
      const pagination = { limit: query.limit, page };

      let jobs;
      if (query.companyProfileId) {
        const { authorized } = await getCompanyProfileWithOrgCheck(
          query.companyProfileId,
          organizationId
        );
        if (!authorized) {
          throw new NotFoundError('Company profile not found');
        }
        jobs = await storage.getGenerationJobsByCompanyProfile(query.companyProfileId, pagination);
      } else {
        jobs = await storage.getGenerationJobs(organizationId, pagination);
      }

      res.json({
        success: true,
        data: jobs,
        pagination: { limit: query.limit, offset },
      });
    })
  );

  /**
   * Get single generation job by ID
   */
  router.get(
    '/:id',
    isAuthenticated,
    requireOrganization,
    secureHandler(
      async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
        const organizationId = req.organizationId!;
        const job = await getAuthorizedGenerationJob(req.params.id, organizationId);

        if (!job) {
          throw new NotFoundError('Generation job not found');
        }

        res.json({ success: true, data: job });
      },
      { audit: { action: 'view', entityType: 'generationJob', getEntityId: (req) => req.params.id } }
    )
  );

  /**
   * Cancel an active generation job (UX-H2: aborts active AbortController & marks DB status 'cancelled')
   */
  router.post(
    '/:id/cancel',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const organizationId = req.organizationId!;
      const userId = getRequiredUserId(req);
      const job = await getAuthorizedGenerationJob(req.params.id, organizationId);

      if (!job) {
        throw new NotFoundError('Generation job not found');
      }

      if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
        res.json({
          success: true,
          data: job,
          message: `Generation job is already ${job.status}`,
        });
        return;
      }

      const controller = activeJobControllers.get(job.id);
      if (controller && !controller.signal.aborted) {
        controller.abort(new Error('Cancelled by user'));
      }

      const updatedJob = await storage.updateGenerationJob(job.id, {
        status: 'cancelled',
        errorMessage: 'Cancelled by user',
      });

      await auditService.logAction({
        action: AuditAction.UPDATE,
        resourceType: 'generationJob',
        resourceId: job.id,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        riskLevel: RiskLevel.LOW,
        oldValues: { status: job.status },
        newValues: { status: 'cancelled' },
      });

      logger.info('Document generation job cancelled', { jobId: job.id, userId, organizationId });
      res.json({
        success: true,
        data: updatedJob ?? { ...job, status: 'cancelled' },
        message: 'Generation job cancelled',
      });
    })
  );
}

export function registerGenerateDocumentsRoutes(router: Router) {
  /**
   * Start async document generation job (API-05 idempotency, UX-H2 abortable, EHR-08 safe catch)
   */
  router.post(
    '/',
    generationLimiter,
    isAuthenticated,
    requireOrganization,
    idempotencyMiddleware(),
    validateInput(generationJobCreateSchema),
    secureHandler(
      async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
        const {
          companyProfileId,
          framework,
          model = 'auto',
          includeQualityAnalysis = false,
          enableCrossValidation = false,
        } = req.body;
        const organizationId = req.organizationId!;
        const userId = getRequiredUserId(req);

        const { profile: companyProfile, authorized } = await getCompanyProfileWithOrgCheck(
          companyProfileId,
          organizationId
        );
        if (!authorized || !companyProfile) {
          throw new NotFoundError('Company profile not found');
        }

        const frameworkTemplateMap = new Map(Object.entries(frameworkTemplates));
        const templates = frameworkTemplateMap.get(framework);
        if (!templates) {
          throw new ValidationError(`Invalid framework: ${framework}`);
        }

        const job = await storage.createGenerationJob({
          organizationId,
          companyProfileId,
          createdBy: userId,
          framework,
          status: 'running',
          progress: 0,
          documentsGenerated: 0,
          totalDocuments: templates.length,
        });

        res.locals.auditEntityId = job.id;

        const abortController = new AbortController();
        activeJobControllers.set(job.id, abortController);
        const clientIp = getClientIp(req);

        // Background processing with AbortController cancellation & guarded failure status update (EHR-08)
        void (async () => {
          try {
            if (abortController.signal.aborted) {
              return;
            }

            const options: GenerationOptions = {
              model: model as AIModel,
              includeQualityAnalysis,
              enableCrossValidation,
              guardrailContext: {
                userId,
                organizationId,
                ipAddress: clientIp,
              },
            };

            const documents = await aiOrchestrator.generateComplianceDocuments(
              companyProfile,
              framework,
              options,
              async (progress) => {
                if (abortController.signal.aborted) {
                  throw new Error('GENERATION_JOB_CANCELLED');
                }
                await storage.updateGenerationJob(job.id, {
                  progress: progress.progress,
                  documentsGenerated: progress.completed,
                  currentDocument: progress.currentDocument,
                });
              }
            );

            if (abortController.signal.aborted) {
              return;
            }

            const templateQueue = [...templates];
            for (const result of documents) {
              if (abortController.signal.aborted) {
                return;
              }
              const template = templateQueue.shift();
              if (!template) {
                break;
              }

              await storage.createDocument({
                organizationId,
                companyProfileId,
                createdBy: userId,
                title: template.title,
                description: template.description,
                framework,
                category: template.category,
                content: result.content,
                status: 'complete',
                aiGenerated: true,
                aiModel: result.model,
                generationPrompt: `Generated using ${result.model} with ${framework} framework`,
              });
            }

            if (abortController.signal.aborted) {
              return;
            }

            await storage.updateGenerationJob(job.id, {
              status: 'completed',
              progress: 100,
              documentsGenerated: templates.length,
              completedAt: new Date(),
            });

            logger.info('Document generation completed', {
              jobId: job.id,
              organizationId,
              totalDocuments: templates.length,
            });
          } catch (error) {
            if (
              abortController.signal.aborted ||
              (error instanceof Error && error.message === 'GENERATION_JOB_CANCELLED')
            ) {
              logger.info('Document generation halted after cancellation', {
                jobId: job.id,
                organizationId,
              });
              return;
            }

            logger.error('Document generation failed', {
              jobId: job.id,
              organizationId,
              error: error instanceof Error ? error.message : String(error),
            });

            // EHR-08: Inner try/catch so DB failures during error reporting never trigger unhandledRejection
            try {
              await storage.updateGenerationJob(job.id, {
                status: 'failed',
                errorMessage: 'Document generation failed',
              });
            } catch (updateErr) {
              logger.error('Failed to persist failed status for generation job', {
                jobId: job.id,
                organizationId,
                error: updateErr instanceof Error ? updateErr.message : String(updateErr),
              });
            }
          } finally {
            activeJobControllers.delete(job.id);
          }
        })();

        res.status(202).json({
          success: true,
          data: {
            jobId: job.id,
            message: 'Enhanced document generation started',
          },
        });
      },
      { audit: { action: 'create', entityType: 'generationJob' } }
    )
  );
}
