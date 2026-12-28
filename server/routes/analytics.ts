import { Router, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { logger } from '../utils/logger';
import { isAuthenticated, getRequiredUserId } from '../replitAuth';
import {
  secureHandler,
  validateInput,
  ForbiddenError,
  ValidationError,
  getClientIp,
} from '../utils/errorHandling';
import { requireOrganization, type MultiTenantRequest } from '../middleware/multiTenant';
import { aiGuardrailsService } from '../services/aiGuardrailsService';
import { auditService, AuditAction } from '../services/auditService';
import { getAnthropicClient, getGeminiClient } from '../services/aiClients';
import {
  riskAssessmentRequestSchema,
  complianceAnalysisRequestSchema,
  documentQualityAnalysisSchema,
  complianceChatRequestSchema,
} from '../validation/requestSchemas';

function extractAnthropicText(
  contentBlocks: Array<{ type?: string; text?: string }> | undefined | null,
  fallback: string
): string {
  if (!Array.isArray(contentBlocks) || contentBlocks.length === 0) {
    return fallback;
  }
  const textBlock = contentBlocks.find(
    (block): block is { type: 'text'; text: string } =>
      block?.type === 'text' && typeof block.text === 'string'
  );
  return textBlock?.text ?? fallback;
}

export function registerAnalyticsRoutes(router: Router) {
  router.post(
    '/risk-assessment',
    isAuthenticated,
    requireOrganization,
    validateInput(riskAssessmentRequestSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { companyProfile } = req.body;
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const requestId = req.requestId || crypto.randomUUID();

      const promptContent = `Company: ${companyProfile.name}, Industry: ${companyProfile.industry}, Assets: ${companyProfile.assets?.join(', ')}, Threats: ${companyProfile.threats?.join(', ')}`;

      // CMP-H04: Top-level organizationId on checkGuardrails
      const guardrailResult = await aiGuardrailsService.checkGuardrails(promptContent, null, {
        userId,
        organizationId,
        requestId,
        modelProvider: 'anthropic',
        modelName: 'claude-sonnet-4-6',
        ipAddress: getClientIp(req),
      });

      if (!guardrailResult.allowed) {
        logger.warn('Risk assessment blocked by guardrails', {
          userId,
          organizationId,
          action: guardrailResult.action,
          severity: guardrailResult.severity,
        });
        throw new ForbiddenError('Content blocked for security reasons');
      }

      const sanitizedContent = guardrailResult.sanitizedPrompt || promptContent;

      const anthropic = getAnthropicClient();

      const systemPrompt =
        'You are a cybersecurity risk analyst. Analyze the company profile and provide a comprehensive risk assessment with specific recommendations.';

      const response = await anthropic.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 2000,
        system: systemPrompt,
        messages: [
          {
            role: 'user',
            content: `Analyze cybersecurity risks for: ${sanitizedContent}`,
          },
        ],
      });

      const analysisText = extractAnthropicText(response.content, 'Risk analysis completed');

      await auditService.logAction({
        action: AuditAction.ASSESS,
        resourceType: 'risk_assessment',
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        metadata: { model: 'claude-sonnet-4-6' },
      });

      res.json({
        success: true,
        data: {
          riskAssessment: analysisText,
          model: 'claude-sonnet-4-6',
          usage: response.usage,
        },
      });
    })
  );

  router.post(
    '/compliance-analysis',
    isAuthenticated,
    requireOrganization,
    validateInput(complianceAnalysisRequestSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { framework, currentControls, requirements } = req.body;
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const requestId = req.requestId || crypto.randomUUID();

      const prompt = `Analyze compliance gaps for ${framework}. Current controls: ${currentControls.join(', ')}. Requirements: ${requirements.join(', ')}. Provide detailed gap analysis and recommendations.`;

      // CMP-H04: Top-level organizationId on checkGuardrails
      const guardrailResult = await aiGuardrailsService.checkGuardrails(prompt, null, {
        userId,
        organizationId,
        requestId,
        modelProvider: 'gemini',
        modelName: 'gemini-3.8-flash',
        ipAddress: getClientIp(req),
      });

      if (!guardrailResult.allowed) {
        logger.warn('Compliance analysis blocked by guardrails', {
          userId,
          organizationId,
          action: guardrailResult.action,
          severity: guardrailResult.severity,
        });
        throw new ForbiddenError('Content blocked for security reasons');
      }

      const sanitizedPrompt = guardrailResult.sanitizedPrompt || prompt;

      const gemini = getGeminiClient();
      const response = await gemini.models.generateContent({
        model: 'gemini-3.8-flash',
        contents: [
          {
            role: 'user',
            parts: [{ text: sanitizedPrompt }],
          },
        ],
        config: {
          maxOutputTokens: 2000,
        },
      });

      const analysisText = response.text || 'Compliance analysis completed';

      await auditService.logAction({
        action: AuditAction.ANALYZE,
        resourceType: 'compliance_analysis',
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        metadata: { framework, model: 'gemini-3.8-flash' },
      });

      res.json({
        success: true,
        data: {
          gapAnalysis: analysisText,
          model: 'gemini-3.8-flash',
        },
      });
    })
  );

  router.post(
    '/analyze-compliance-gaps',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { framework, currentControls, requirements } = req.body;

      if (!framework) {
        throw new ValidationError('Framework is required');
      }

      const controlsSet = new Set(currentControls || []);
      const requirementsArray = requirements || [];

      const gaps = requirementsArray.filter((r: string) => !controlsSet.has(r));
      const implemented = requirementsArray.filter((r: string) => controlsSet.has(r));

      const totalRequirements = requirementsArray.length;
      const implementedCount = implemented.length;
      const compliancePercentage =
        totalRequirements > 0 ? Math.round((implementedCount / totalRequirements) * 100) : 0;

      const criticalGaps = gaps.slice(0, Math.ceil(gaps.length * 0.2));
      const highGaps = gaps.slice(Math.ceil(gaps.length * 0.2), Math.ceil(gaps.length * 0.5));
      const mediumGaps = gaps.slice(Math.ceil(gaps.length * 0.5), Math.ceil(gaps.length * 0.8));
      const lowGaps = gaps.slice(Math.ceil(gaps.length * 0.8));

      res.json({
        success: true,
        data: {
          framework,
          gaps,
          summary: {
            totalRequirements,
            implementedControls: implementedCount,
            gaps: gaps.length,
            compliancePercentage,
          },
          gapsByPriority: {
            critical: criticalGaps,
            high: highGaps,
            medium: mediumGaps,
            low: lowGaps,
          },
          implementedControls: implemented,
          recommendations:
            gaps.length > 0
              ? [
                  `Address ${criticalGaps.length} critical gaps first to improve security posture`,
                  `Focus on high-priority gaps (${highGaps.length}) for quick compliance wins`,
                  'Plan medium and low priority implementations in phased approach',
                ]
              : ['All requirements are currently implemented - maintain regular reviews'],
        },
      });
    })
  );

  router.post(
    '/analyze-document-quality',
    isAuthenticated,
    requireOrganization,
    validateInput(documentQualityAnalysisSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { content, framework, documentType } = req.body;
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const requestId = req.requestId || crypto.randomUUID();

      // CMP-H04: Top-level organizationId on checkGuardrails
      const guardrailResult = await aiGuardrailsService.checkGuardrails(content, null, {
        userId,
        organizationId,
        requestId,
        modelProvider: 'anthropic',
        modelName: 'claude-sonnet-4-6',
        ipAddress: getClientIp(req),
      });

      if (!guardrailResult.allowed) {
        logger.warn('Document quality analysis blocked by guardrails', {
          userId,
          organizationId,
          action: guardrailResult.action,
          severity: guardrailResult.severity,
        });
        throw new ForbiddenError('Content blocked for security reasons');
      }

      const sanitizedContent = guardrailResult.sanitizedPrompt || content;

      const anthropic = getAnthropicClient();

      const response = await anthropic.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 1500,
        messages: [
          {
            role: 'user',
            content: `Analyze the quality and completeness of this ${documentType} for ${framework} compliance. Score it 1-100 and provide specific improvement suggestions.\n\nDocument:\n${sanitizedContent.substring(0, 4000)}`,
          },
        ],
      });

      const qualityText = extractAnthropicText(response.content, 'Quality analysis completed');

      await auditService.logAction({
        action: AuditAction.SCORE,
        resourceType: 'document_quality',
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        metadata: { framework, documentType, model: 'claude-sonnet-4-6' },
      });

      res.json({
        success: true,
        data: {
          qualityAnalysis: qualityText,
          model: 'claude-sonnet-4-6',
        },
      });
    })
  );

  router.post(
    '/compliance-chat',
    isAuthenticated,
    requireOrganization,
    validateInput(complianceChatRequestSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { message, context, framework } = req.body;
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const requestId = req.requestId || crypto.randomUUID();
      const ipAddress = getClientIp(req);

      // CMP-C01 & CMP-H04: Guardrail-check BOTH message AND context with top-level organizationId
      const messageGuardrail = await aiGuardrailsService.checkGuardrails(message, null, {
        userId,
        organizationId,
        requestId,
        modelProvider: 'anthropic',
        modelName: 'claude-sonnet-4-6',
        ipAddress,
      });

      if (!messageGuardrail.allowed) {
        logger.warn('Compliance chat message blocked by guardrails', {
          userId,
          organizationId,
          action: messageGuardrail.action,
          severity: messageGuardrail.severity,
        });
        throw new ForbiddenError('Message blocked for security reasons');
      }

      let sanitizedContext = 'General compliance inquiry';
      if (typeof context === 'string' && context.trim().length > 0) {
        const contextGuardrail = await aiGuardrailsService.checkGuardrails(context, null, {
          userId,
          organizationId,
          requestId,
          modelProvider: 'anthropic',
          modelName: 'claude-sonnet-4-6',
          ipAddress,
        });

        if (!contextGuardrail.allowed) {
          logger.warn('Compliance chat context blocked by guardrails', {
            userId,
            organizationId,
            action: contextGuardrail.action,
            severity: contextGuardrail.severity,
          });
          throw new ForbiddenError('Context blocked for security reasons');
        }

        sanitizedContext = contextGuardrail.sanitizedPrompt || context;
      }

      const sanitizedMessage = messageGuardrail.sanitizedPrompt || message;

      const anthropic = getAnthropicClient();

      const systemPrompt = `You are an expert ${framework || 'compliance'} compliance advisor. Answer questions clearly and provide actionable guidance. Context: ${sanitizedContext}`;

      const response = await anthropic.messages.create({
        model: 'claude-sonnet-4-6',
        max_tokens: 1000,
        system: systemPrompt,
        messages: [
          {
            role: 'user',
            content: sanitizedMessage,
          },
        ],
      });

      const replyText = extractAnthropicText(
        response.content,
        'I can help you with compliance questions.'
      );

      await auditService.logAction({
        action: AuditAction.CHAT,
        resourceType: 'ai_conversation',
        userId,
        organizationId,
        ipAddress,
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        metadata: { framework, model: 'claude-sonnet-4-6', hasContext: Boolean(context) },
      });

      res.json({
        success: true,
        data: {
          reply: replyText,
          model: 'claude-sonnet-4-6',
        },
      });
    })
  );
}
