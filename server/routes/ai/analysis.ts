// AI Analysis Routes
// Quality analysis, document analysis, and insights generation
import { Router, Response, NextFunction } from 'express';
import { aiOrchestrator } from '../../services/aiOrchestrator';
import { documentAnalysisService } from '../../services/documentAnalysis';
import {
  isAuthenticated,
  getRequiredUserId,
  secureHandler,
  NotFoundError,
  ForbiddenError,
  AppError,
  validateInput,
  requireOrganization,
  type MultiTenantRequest,
  aiLimiter,
  validateAIRequestSize,
  auditService,
  metricsCollector,
  aiGuardrailsService,
  crypto,
} from './shared';
import {
  analyzeQualitySchema,
  generateInsightsSchema,
  analyzeDocumentSchema,
  extractProfileSchema,
} from '../../validation/requestSchemas';
import { getClientIp } from '../../utils/errorHandling';
import { logger } from '../../utils/logger';
import { getCompanyProfileWithOrgCheck } from '../../middleware/multiTenant';
import { aiUsageAccountingService } from '../../services/aiUsageAccountingService';
import { aiOutputClassificationService } from '../../services/aiOutputClassificationService';
import { aiMetadataAuditService } from '../../services/aiMetadataAuditService';
import { promptTemplateRegistry } from '../../services/promptTemplateRegistry';

export function registerAnalysisRoutes(router: Router) {
  /**
   * POST /api/ai/analyze-quality
   * Analyze content quality for compliance frameworks
   */
  router.post(
    '/analyze-quality',
    isAuthenticated,
    requireOrganization,
    aiLimiter,
    validateAIRequestSize,
    validateInput(analyzeQualitySchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { content, framework } = req.body;
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const requestId = req.requestId || crypto.randomUUID();
      const promptTemplate = promptTemplateRegistry.renderTemplate('content_generation', {
        taskSummary: `Analyze quality for ${framework}`,
      });
      const budgetCheck = await aiUsageAccountingService.checkBudget({
        userId,
        organizationId,
        actionType: 'analysis_quality',
        model: 'claude-sonnet-4-6',
        prompt: content,
        expectedResponseTokens: 600,
      });
      if (!budgetCheck.allowed) {
        throw new AppError('AI usage budget exceeded for this organization', 429, 'AI_BUDGET_EXCEEDED', {
          reason: budgetCheck.reason,
        });
      }

      // CMP-H04: Pass top-level organizationId on checkGuardrails
      const guardrailResult = await aiGuardrailsService.checkGuardrails(content, null, {
        userId,
        organizationId,
        requestId,
        modelProvider: 'openai',
        modelName: 'gpt-5-mini',
        ipAddress: getClientIp(req),
      });

      if (!guardrailResult.allowed) {
        logger.warn('AI request blocked by guardrails', {
          userId,
          organizationId,
          action: guardrailResult.action,
          severity: guardrailResult.severity,
        });
        throw new ForbiddenError('Request blocked for security reasons', {
          action: guardrailResult.action,
        });
      }

      const sanitizedContent = guardrailResult.sanitizedPrompt || content;
      const analysis = await aiOrchestrator.analyzeQuality(sanitizedContent, framework);
      const usage = await aiUsageAccountingService.recordUsage({
        userId,
        organizationId,
        actionType: 'analysis_quality',
        model: 'claude-sonnet-4-6',
        prompt: sanitizedContent,
        response: JSON.stringify(analysis),
        purposeDescription: `Analyze document quality for ${framework}`,
        dataUsed: ['document_content', 'framework'],
        aiContribution: 'assisted',
        humanOversight: true,
      });
      await aiMetadataAuditService.record({
        actionType: 'analysis_quality',
        model: 'claude-sonnet-4-6',
        userId,
        organizationId,
        requestId,
        promptTemplateKey: promptTemplate.key,
        promptTemplateVersion: promptTemplate.version,
        outputClassification: aiOutputClassificationService.classify(analysis.feedback || ''),
        usage,
        metadata: { framework },
      });
      metricsCollector.trackAIOperation('analysis', true);

      res.json({
        success: true,
        data: analysis,
      });
    })
  );

  /**
   * POST /api/ai/generate-insights
   * Generate compliance insights from company profile (CMP-C01 guardrails, CMP-H04 top-level orgId)
   */
  router.post(
    '/generate-insights',
    isAuthenticated,
    requireOrganization,
    aiLimiter,
    validateAIRequestSize,
    validateInput(generateInsightsSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { companyProfileId, framework } = req.body;
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const requestId = req.requestId || crypto.randomUUID();

      const { profile: companyProfile, authorized } = await getCompanyProfileWithOrgCheck(
        companyProfileId,
        organizationId
      );

      if (!authorized || !companyProfile) {
        throw new NotFoundError('Company profile not found');
      }

      const serializedProfile = JSON.stringify(companyProfile).slice(0, 6000);

      // CMP-C01 & CMP-H04: Enforce AI guardrails with top-level organizationId before LLM egress
      const guardrailResult = await aiGuardrailsService.checkGuardrails(
        `Generate ${framework} compliance insights for company profile: ${serializedProfile}`,
        null,
        {
          userId,
          organizationId,
          requestId,
          modelProvider: 'anthropic',
          modelName: 'claude-sonnet-4-6',
          ipAddress: getClientIp(req),
        }
      );

      if (!guardrailResult.allowed) {
        logger.warn('Generate insights blocked by guardrails', {
          userId,
          organizationId,
          action: guardrailResult.action,
          severity: guardrailResult.severity,
        });
        throw new ForbiddenError('Request blocked for security reasons', {
          action: guardrailResult.action,
        });
      }

      const promptTemplate = promptTemplateRegistry.renderTemplate('content_generation', {
        taskSummary: `Generate compliance insights for ${framework}`,
      });
      const budgetCheck = await aiUsageAccountingService.checkBudget({
        userId,
        organizationId,
        actionType: 'analysis_insights',
        model: 'claude-sonnet-4-6',
        prompt: guardrailResult.sanitizedPrompt || serializedProfile,
        expectedResponseTokens: 800,
      });
      if (!budgetCheck.allowed) {
        throw new AppError('AI usage budget exceeded for this organization', 429, 'AI_BUDGET_EXCEEDED', {
          reason: budgetCheck.reason,
        });
      }

      const insights = await aiOrchestrator.generateInsights(companyProfile, framework);
      const usage = await aiUsageAccountingService.recordUsage({
        userId,
        organizationId,
        actionType: 'analysis_insights',
        model: 'claude-sonnet-4-6',
        prompt: guardrailResult.sanitizedPrompt || serializedProfile,
        response: JSON.stringify(insights),
        purposeDescription: `Generate compliance insights for ${framework}`,
        dataUsed: ['company_profile', 'framework'],
        aiContribution: 'assisted',
        humanOversight: true,
      });
      await aiMetadataAuditService.record({
        actionType: 'analysis_insights',
        model: 'claude-sonnet-4-6',
        userId,
        organizationId,
        requestId,
        promptTemplateKey: promptTemplate.key,
        promptTemplateVersion: promptTemplate.version,
        outputClassification: aiOutputClassificationService.classify(JSON.stringify(insights)),
        usage,
        metadata: { framework },
      });

      metricsCollector.trackAIOperation('analysis', true);
      // CMP-H04: Top-level organizationId on auditService.logAction
      await auditService.logAction({
        action: 'generate_insights',
        entityType: 'company_profile',
        entityId: companyProfileId,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        details: { framework, riskScore: insights.riskScore, organizationId },
      });

      res.json({
        success: true,
        data: insights,
      });
    })
  );

  /**
   * POST /api/ai/analyze-document
   * Analyze document content against compliance frameworks
   */
  router.post(
    '/analyze-document',
    isAuthenticated,
    requireOrganization,
    aiLimiter,
    validateAIRequestSize,
    validateInput(analyzeDocumentSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { content, filename, framework } = req.body;
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const requestId = req.requestId || crypto.randomUUID();
      const promptTemplate = promptTemplateRegistry.renderTemplate('content_generation', {
        taskSummary: `Analyze document ${filename || 'uploaded-file'}`,
      });
      const budgetCheck = await aiUsageAccountingService.checkBudget({
        userId,
        organizationId,
        actionType: 'analysis_document',
        model: 'gpt-5.4',
        prompt: content,
        expectedResponseTokens: 800,
      });
      if (!budgetCheck.allowed) {
        throw new AppError('AI usage budget exceeded for this organization', 429, 'AI_BUDGET_EXCEEDED', {
          reason: budgetCheck.reason,
        });
      }

      // CMP-H04: Top-level organizationId on checkGuardrails
      const guardrailResult = await aiGuardrailsService.checkGuardrails(content, null, {
        userId,
        organizationId,
        requestId,
        modelProvider: 'openai',
        modelName: 'gpt-5-mini',
        ipAddress: getClientIp(req),
      });

      if (!guardrailResult.allowed) {
        logger.warn('Document analysis blocked by guardrails', {
          userId,
          organizationId,
          action: guardrailResult.action,
          severity: guardrailResult.severity,
        });
        throw new ForbiddenError('Document content blocked for security reasons', {
          action: guardrailResult.action,
        });
      }

      const sanitizedContent = guardrailResult.sanitizedPrompt || content;
      const analysis = await documentAnalysisService.analyzeDocument(
        sanitizedContent,
        filename,
        framework
      );
      const usage = await aiUsageAccountingService.recordUsage({
        userId,
        organizationId,
        actionType: 'analysis_document',
        model: 'gpt-5.4',
        prompt: sanitizedContent,
        response: JSON.stringify(analysis),
        purposeDescription: `Analyze document for ${framework}`,
        dataUsed: ['document_content', 'framework'],
        aiContribution: 'assisted',
        humanOversight: true,
      });
      await aiMetadataAuditService.record({
        actionType: 'analysis_document',
        model: 'gpt-5.4',
        userId,
        organizationId,
        requestId,
        promptTemplateKey: promptTemplate.key,
        promptTemplateVersion: promptTemplate.version,
        outputClassification: aiOutputClassificationService.classify(JSON.stringify(analysis)),
        usage,
        metadata: { framework, filename },
      });

      // CMP-H04: Top-level organizationId on auditService.logAction
      await auditService.logAction({
        action: 'analyze',
        entityType: 'document',
        entityId: filename,
        userId: userId.toString(),
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        metadata: { framework, analysisType: 'document', organizationId },
      });

      res.json({
        success: true,
        data: analysis,
      });
    })
  );

  /**
   * POST /api/ai/extract-profile
   * Extract company profile information from text (CMP-C01 guardrails, CMP-H04 top-level orgId)
   */
  router.post(
    '/extract-profile',
    isAuthenticated,
    requireOrganization,
    aiLimiter,
    validateAIRequestSize,
    validateInput(extractProfileSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { content } = req.body;
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const requestId = req.requestId || crypto.randomUUID();

      // CMP-C01 & CMP-H04: Run AI guardrails with top-level organizationId before profile extraction egress
      const guardrailResult = await aiGuardrailsService.checkGuardrails(content, null, {
        userId,
        organizationId,
        requestId,
        modelProvider: 'openai',
        modelName: 'gpt-5.4',
        ipAddress: getClientIp(req),
      });

      if (!guardrailResult.allowed) {
        logger.warn('Profile extraction blocked by guardrails', {
          userId,
          organizationId,
          action: guardrailResult.action,
          severity: guardrailResult.severity,
        });
        throw new ForbiddenError('Content blocked for security reasons', {
          action: guardrailResult.action,
        });
      }

      const sanitizedContent = guardrailResult.sanitizedPrompt || content;

      const promptTemplate = promptTemplateRegistry.renderTemplate('content_generation', {
        taskSummary: 'Extract company profile details',
      });
      const budgetCheck = await aiUsageAccountingService.checkBudget({
        userId,
        organizationId,
        actionType: 'analysis_extract_profile',
        model: 'gpt-5.4',
        prompt: sanitizedContent,
        expectedResponseTokens: 800,
      });
      if (!budgetCheck.allowed) {
        throw new AppError('AI usage budget exceeded for this organization', 429, 'AI_BUDGET_EXCEEDED', {
          reason: budgetCheck.reason,
        });
      }

      const extractedProfile = await documentAnalysisService.extractCompanyProfile(sanitizedContent);
      const usage = await aiUsageAccountingService.recordUsage({
        userId,
        organizationId,
        actionType: 'analysis_extract_profile',
        model: 'gpt-5.4',
        prompt: sanitizedContent,
        response: JSON.stringify(extractedProfile),
        purposeDescription: 'Extract company profile from uploaded content',
        dataUsed: ['document_content'],
        aiContribution: 'assisted',
        humanOversight: true,
      });
      await aiMetadataAuditService.record({
        actionType: 'analysis_extract_profile',
        model: 'gpt-5.4',
        userId,
        organizationId,
        requestId,
        promptTemplateKey: promptTemplate.key,
        promptTemplateVersion: promptTemplate.version,
        outputClassification: aiOutputClassificationService.classify(
          JSON.stringify(extractedProfile)
        ),
        usage,
      });

      // CMP-H04: Top-level organizationId on auditService.logAction
      await auditService.logAction({
        action: 'extract',
        entityType: 'company_profile',
        entityId: `profile_${crypto.randomUUID()}`,
        userId: userId.toString(),
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        metadata: { extractionType: 'profile', organizationId },
      });

      res.json({
        success: true,
        data: extractedProfile,
      });
    })
  );
}
