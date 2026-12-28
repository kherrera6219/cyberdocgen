// AI Vision Routes
// Image analysis and computer vision support
import { Router, Response, NextFunction } from 'express';
import { analyzeImage } from '../../services/geminiVision';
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
  metricsCollector,
  logger,
  crypto,
} from './shared';
import { analyzeImageSchema } from '../../validation/requestSchemas';
import { getClientIp } from '../../utils/errorHandling';

export function registerVisionRoutes(router: Router) {
  /**
   * POST /api/ai/analyze-image
   * Analyze image for compliance risks or content
   */
  router.post(
    '/analyze-image',
    isAuthenticated,
    requireOrganization,
    aiLimiter,
    validateAIRequestSize,
    validateInput(analyzeImageSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const SUPPORTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

      const { imageData, prompt, framework, analysisType } = req.body;
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;

      let mimeType = 'image/png';
      if (imageData.startsWith('data:')) {
        const matches = imageData.match(/^data:([^;]+);base64,/);
        if (matches) {
          mimeType = matches[1];
        }
      }

      if (!SUPPORTED_IMAGE_TYPES.includes(mimeType)) {
        throw new ValidationError(
          `Unsupported image format: ${mimeType}. Supported formats: PNG, JPEG, GIF, WebP`
        );
      }

      const base64Length = imageData.includes(',')
        ? imageData.split(',')[1].length
        : imageData.length;
      const estimatedSize = base64Length * 0.75;

      if (estimatedSize > 20 * 1024 * 1024) {
        throw new ValidationError('Image file is too large. Maximum size is 20MB.');
      }

      // CMP-C01 & CMP-H04: Enforce AI guardrails with top-level organizationId before vision egress
      const guardrailText = prompt || `Image analysis (${analysisType || 'general'}) for ${framework || 'compliance'}`;
      const guardrailResult = await aiGuardrailsService.checkGuardrails(guardrailText, null, {
        userId,
        organizationId,
        requestId: req.requestId || crypto.randomUUID(),
        modelProvider: 'gemini',
        modelName: 'gemini-vision',
        ipAddress: getClientIp(req),
      });

      if (!guardrailResult.allowed) {
        throw new ForbiddenError('Image analysis request blocked for security reasons', {
          action: guardrailResult.action,
        });
      }

      const safePrompt = prompt ? guardrailResult.sanitizedPrompt || prompt : undefined;

      try {
        const result = await analyzeImage(imageData, {
          prompt: safePrompt,
          framework,
          analysisType,
        });

        metricsCollector.trackAIOperation('vision_analysis', true);
        // CMP-H04: Top-level organizationId on auditService.logAction
        await auditService.logAction({
          action: 'analyze_image',
          entityType: 'image',
          entityId: `img_${crypto.randomUUID()}`,
          userId: userId.toString(),
          organizationId,
          ipAddress: getClientIp(req),
          userAgent: req.get('User-Agent'),
          sessionId: req.sessionID,
          metadata: {
            analysisType,
            framework,
            mimeType,
            hasComplianceRelevance: !!result.complianceRelevance,
            organizationId,
          },
        });

        res.json({
          success: true,
          data: result,
        });
      } catch (error: unknown) {
        metricsCollector.trackAIOperation('vision_analysis', false);
        const errorMessage = error instanceof Error ? error.message : 'Unknown error';
        logger.error('Image analysis failed', { error: errorMessage, userId, organizationId });

        if (
          errorMessage.includes('GOOGLE_GENERATIVE_AI_KEY') ||
          errorMessage.includes('GEMINI_API_KEY')
        ) {
          throw new AppError(
            'Image analysis service is temporarily unavailable. Please try again later.',
            503
          );
        } else if (errorMessage.includes('Invalid') || errorMessage.includes('format')) {
          throw new ValidationError('Invalid image format. Please upload a valid image file.');
        } else {
          throw new AppError('Failed to analyze image. Please try again.');
        }
      }
    })
  );
}
