// AI Risk Assessment Routes
// Risk analysis and threat modeling
import { Router, Response, NextFunction } from 'express';
import { storage } from '../../storage';
import { riskAssessmentService } from '../../services/riskAssessment';
import {
  isAuthenticated,
  getRequiredUserId,
  secureHandler,
  AppError,
  ValidationError,
  ForbiddenError,
  validateInput,
  requireOrganization,
  type MultiTenantRequest,
  aiLimiter,
  validateAIRequestSize,
  auditService,
  aiGuardrailsService,
  crypto,
} from './shared';
import { riskAssessmentSchema, threatAnalysisSchema } from '../../validation/requestSchemas';
import { getClientIp } from '../../utils/errorHandling';
import { aiUsageAccountingService } from '../../services/aiUsageAccountingService';
import { aiOutputClassificationService } from '../../services/aiOutputClassificationService';
import { aiMetadataAuditService } from '../../services/aiMetadataAuditService';
import { promptTemplateRegistry } from '../../services/promptTemplateRegistry';

export function registerRiskRoutes(router: Router) {
  /**
   * POST /api/ai/risk-assessment
   * Assess organizational risk based on profile and docs
   */
  router.post(
    '/risk-assessment',
    isAuthenticated,
    requireOrganization,
    aiLimiter,
    validateAIRequestSize,
    validateInput(riskAssessmentSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { frameworks, includeDocuments } = req.body;
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;

      const profiles = await storage.getCompanyProfiles(organizationId, { limit: 1, page: 1 });
      const companyProfile = profiles[0];

      if (!companyProfile) {
        throw new ValidationError(
          'Company profile is required for risk assessment. Please create one first.'
        );
      }

      const requestId = req.requestId || crypto.randomUUID();
      const promptPayload = JSON.stringify({ companyProfile, frameworks, includeDocuments }).slice(
        0,
        6000
      );

      // CMP-C01 & CMP-H04: Enforce AI guardrails with top-level organizationId
      const guardrailResult = await aiGuardrailsService.checkGuardrails(promptPayload, null, {
        userId,
        organizationId,
        requestId,
        modelProvider: 'anthropic',
        modelName: 'claude-sonnet-4-6',
        ipAddress: getClientIp(req),
      });
      if (!guardrailResult.allowed) {
        throw new ForbiddenError('Request blocked for security reasons', {
          action: guardrailResult.action,
        });
      }

      const promptTemplate = promptTemplateRegistry.renderTemplate('content_generation', {
        taskSummary: 'Assess organizational compliance risk',
      });
      const budgetCheck = await aiUsageAccountingService.checkBudget({
        userId,
        organizationId,
        actionType: 'risk_assessment',
        model: 'claude-sonnet-4-6',
        prompt: guardrailResult.sanitizedPrompt || promptPayload,
        expectedResponseTokens: 1200,
      });
      if (!budgetCheck.allowed) {
        throw new AppError('AI usage budget exceeded for this organization', 429, 'AI_BUDGET_EXCEEDED', {
          reason: budgetCheck.reason,
        });
      }

      let existingDocuments: string[] = [];
      if (includeDocuments) {
        const documents = await storage.getDocumentsSummary(organizationId, { limit: 100, page: 1 });
        existingDocuments = documents.map((doc) => doc.title);
      }

      const assessment = await riskAssessmentService.assessOrganizationalRisk(
        companyProfile,
        frameworks,
        existingDocuments
      );
      const usage = await aiUsageAccountingService.recordUsage({
        userId,
        organizationId,
        actionType: 'risk_assessment',
        model: 'claude-sonnet-4-6',
        prompt: guardrailResult.sanitizedPrompt || promptPayload,
        response: JSON.stringify(assessment),
        purposeDescription: 'Assess organizational compliance risk',
        dataUsed: ['company_profile', 'existing_documents', 'frameworks'],
        aiContribution: 'assisted',
        humanOversight: true,
      });
      await aiMetadataAuditService.record({
        actionType: 'risk_assessment',
        model: 'claude-sonnet-4-6',
        userId,
        organizationId,
        requestId,
        promptTemplateKey: promptTemplate.key,
        promptTemplateVersion: promptTemplate.version,
        outputClassification: aiOutputClassificationService.classify(JSON.stringify(assessment)),
        usage,
      });

      // CMP-H04: Top-level organizationId on auditService.logAction
      await auditService.logAction({
        action: 'assess',
        entityType: 'risk_assessment',
        entityId: `risk_${crypto.randomUUID()}`,
        userId: userId.toString(),
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        metadata: { frameworks, includeDocuments, organizationId },
      });

      res.json({
        success: true,
        data: assessment,
      });
    })
  );

  /**
   * POST /api/ai/threat-analysis
   * Analyze threat landscape for industry
   */
  router.post(
    '/threat-analysis',
    isAuthenticated,
    requireOrganization,
    aiLimiter,
    validateAIRequestSize,
    validateInput(threatAnalysisSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { industry, companySize, frameworks } = req.body;
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const requestId = req.requestId || crypto.randomUUID();
      const promptPayload = JSON.stringify({ industry, companySize, frameworks });

      // CMP-C01 & CMP-H04: Enforce AI guardrails with top-level organizationId
      const guardrailResult = await aiGuardrailsService.checkGuardrails(promptPayload, null, {
        userId,
        organizationId,
        requestId,
        modelProvider: 'anthropic',
        modelName: 'claude-sonnet-4-6',
        ipAddress: getClientIp(req),
      });
      if (!guardrailResult.allowed) {
        throw new ForbiddenError('Request blocked for security reasons', {
          action: guardrailResult.action,
        });
      }

      const promptTemplate = promptTemplateRegistry.renderTemplate('content_generation', {
        taskSummary: `Analyze threat landscape for ${industry}`,
      });
      const budgetCheck = await aiUsageAccountingService.checkBudget({
        userId,
        organizationId,
        actionType: 'threat_analysis',
        model: 'claude-sonnet-4-6',
        prompt: guardrailResult.sanitizedPrompt || promptPayload,
        expectedResponseTokens: 1200,
      });
      if (!budgetCheck.allowed) {
        throw new AppError('AI usage budget exceeded for this organization', 429, 'AI_BUDGET_EXCEEDED', {
          reason: budgetCheck.reason,
        });
      }

      const threatAnalysis = await riskAssessmentService.analyzeThreatLandscape(
        industry,
        companySize,
        frameworks
      );
      const usage = await aiUsageAccountingService.recordUsage({
        userId,
        organizationId,
        actionType: 'threat_analysis',
        model: 'claude-sonnet-4-6',
        prompt: guardrailResult.sanitizedPrompt || promptPayload,
        response: JSON.stringify(threatAnalysis),
        purposeDescription: 'Analyze threat landscape for organization context',
        dataUsed: ['industry', 'company_size', 'frameworks'],
        aiContribution: 'assisted',
        humanOversight: true,
      });
      await aiMetadataAuditService.record({
        actionType: 'threat_analysis',
        model: 'claude-sonnet-4-6',
        userId,
        organizationId,
        requestId,
        promptTemplateKey: promptTemplate.key,
        promptTemplateVersion: promptTemplate.version,
        outputClassification: aiOutputClassificationService.classify(JSON.stringify(threatAnalysis)),
        usage,
      });

      // CMP-H04: Top-level organizationId on auditService.logAction
      await auditService.logAction({
        action: 'analyze',
        entityType: 'threat_landscape',
        entityId: `threat_${crypto.randomUUID()}`,
        userId: userId.toString(),
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        metadata: { industry, companySize, frameworks, organizationId },
      });

      res.json({
        success: true,
        data: threatAnalysis,
      });
    })
  );
}
