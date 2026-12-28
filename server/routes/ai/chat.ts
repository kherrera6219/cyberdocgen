// AI Chat Routes
// Interactive chat and multimodal support
import { Router, Response, NextFunction } from 'express';
import { complianceChatbot } from '../../services/chatbot';
import { analyzeImage } from '../../services/geminiVision';
import {
  isAuthenticated,
  getRequiredUserId,
  secureHandler,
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
  NotFoundError,
  ForbiddenError,
} from './shared';
import { chatMessageSchema, multimodalChatSchema } from '../../validation/requestSchemas';
import { getClientIp } from '../../utils/errorHandling';
import { db } from '../../db';
import { aiSessions } from '@shared/schema';
import { and, eq } from 'drizzle-orm';

// 500 KB limit on base64-encoded data URL payloads to prevent memory DoS
const MAX_DATA_URL_BYTES = 500 * 1024;

function decodeDataUrlContent(content: string): string {
  if (!content.startsWith('data:')) {
    return content;
  }

  if (content.length > MAX_DATA_URL_BYTES) {
    return '';
  }

  const parts = content.split(',', 2);
  if (parts.length < 2) {
    return '';
  }

  try {
    return Buffer.from(parts[1], 'base64').toString('utf8');
  } catch {
    return '';
  }
}

export function registerChatRoutes(router: Router) {
  /**
   * POST /api/ai/chat
   * Compliance chatbot interface
   */
  router.post(
    '/chat',
    isAuthenticated,
    requireOrganization,
    aiLimiter,
    validateAIRequestSize,
    validateInput(chatMessageSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { message } = req.body;
      const framework = req.body.framework || req.body.context?.framework;
      const sessionId = req.body.sessionId || req.body.conversationId;
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;

      // Verify session ownership if sessionId is provided
      if (sessionId) {
        const [session] = await db
          .select()
          .from(aiSessions)
          .where(and(eq(aiSessions.id, sessionId), eq(aiSessions.organizationId, organizationId)))
          .limit(1);

        if (!session) {
          throw new NotFoundError('Conversation session not found');
        }
      }

      const response = await complianceChatbot.processMessage(
        message,
        userId,
        sessionId,
        framework,
        organizationId
      );

      // CMP-H04: Always pass top-level organizationId on auditService.logAction
      await auditService.logAction({
        action: 'chat',
        entityType: 'ai_conversation',
        entityId: sessionId || `chat_${crypto.randomUUID()}`,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        metadata: { framework, messageLength: message.length, organizationId },
      });

      res.json({
        success: true,
        data: response,
      });
    })
  );

  /**
   * GET /api/ai/chat/suggestions
   * Get suggested questions for compliance implementation
   */
  router.get(
    '/chat/suggestions',
    isAuthenticated,
    requireOrganization,
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const framework = req.query.framework as string;
      const suggestions = complianceChatbot.getSuggestedQuestions(framework);

      res.json({
        success: true,
        data: suggestions,
      });
    })
  );

  /**
   * POST /api/ai/multimodal-chat
   * Chat with image/document attachments
   */
  router.post(
    '/multimodal-chat',
    isAuthenticated,
    requireOrganization,
    aiLimiter,
    validateAIRequestSize,
    validateInput(multimodalChatSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const SUPPORTED_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
      const MAX_ATTACHMENT_SIZE = 10 * 1024 * 1024; // 10MB

      const { message, framework, sessionId, attachments } = req.body;
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;

      // Verify session ownership if sessionId is provided
      if (sessionId) {
        const [session] = await db
          .select()
          .from(aiSessions)
          .where(and(eq(aiSessions.id, sessionId), eq(aiSessions.organizationId, organizationId)))
          .limit(1);

        if (!session) {
          throw new NotFoundError('Conversation session not found');
        }
      }

      // CMP-C01 & CMP-H04: Run AI guardrails with top-level organizationId before multimodal vision egress
      const guardrailCheck = await aiGuardrailsService.checkGuardrails(message, null, {
        userId,
        organizationId,
        requestId: req.requestId || crypto.randomUUID(),
        modelProvider: 'gemini',
        modelName: 'gemini-vision',
        ipAddress: getClientIp(req),
      });

      if (!guardrailCheck.allowed) {
        throw new ForbiddenError('Message blocked for security reasons', {
          action: guardrailCheck.action,
        });
      }

      const safeMessage = guardrailCheck.sanitizedPrompt || message;

      const imageAnalysisResults: {
        fileName: string;
        analysis: string;
        complianceRelevance?: {
          controls?: string[];
          risks?: string[];
          recommendations?: string[];
        };
      }[] = [];
      const unsupportedFiles: string[] = [];
      const documentContents: string[] = [];

      if (attachments && attachments.length > 0) {
        for (const attachment of attachments) {
          const { type, content, name } = attachment;
          const attachmentName = name || 'unnamed-file';

          if (SUPPORTED_IMAGE_TYPES.includes(type)) {
            if (!content) {
              unsupportedFiles.push(`${attachmentName} (missing image content)`);
              continue;
            }

            const estimatedSize = content.length * 0.75;
            if (estimatedSize > MAX_ATTACHMENT_SIZE) {
              unsupportedFiles.push(`${attachmentName} (file too large)`);
              continue;
            }

            try {
              const result = await analyzeImage(content, {
                framework,
                analysisType: 'compliance',
                prompt: `Analyze this image in the context of the user's message: "${safeMessage}"`,
              });
              imageAnalysisResults.push({
                fileName: attachmentName,
                ...result,
              });
            } catch (imgError) {
              logger.warn('Failed to analyze image attachment', {
                name: attachmentName,
                error: imgError instanceof Error ? imgError.message : String(imgError),
              });
              unsupportedFiles.push(`${attachmentName} (analysis failed)`);
            }
          } else if (type === 'text/plain' || type === 'application/json') {
            if (!content) {
              unsupportedFiles.push(`${attachmentName} (missing document content)`);
              continue;
            }

            const decoded = decodeDataUrlContent(content);
            const normalized = decoded.trim();
            if (!normalized) {
              unsupportedFiles.push(`${attachmentName} (empty document content)`);
              continue;
            }

            const truncated = normalized.length > 2000 ? `${normalized.slice(0, 2000)}...` : normalized;
            documentContents.push(`[Document "${attachmentName}" content]: ${truncated}`);
          } else if (type === 'application/pdf' || type?.includes('document') || type?.includes('word')) {
            documentContents.push(`[Document attached: ${attachmentName}]`);
          } else {
            unsupportedFiles.push(`${attachmentName} (unsupported type: ${type})`);
          }
        }
      }

      let enhancedMessage = safeMessage;

      if (imageAnalysisResults.length > 0) {
        enhancedMessage += '\n\n[Image Analysis Results]:\n';
        imageAnalysisResults.forEach((result) => {
          const truncatedAnalysis =
            result.analysis.length > 1000 ? result.analysis.substring(0, 1000) + '...' : result.analysis;
          enhancedMessage += `\nImage "${result.fileName}": ${truncatedAnalysis}`;

          if (result.complianceRelevance) {
            const { controls, risks, recommendations } = result.complianceRelevance;
            if (controls?.length) enhancedMessage += `\n  Controls: ${controls.join(', ')}`;
            if (risks?.length) enhancedMessage += `\n  Risks: ${risks.slice(0, 3).join('; ')}`;
            if (recommendations?.length)
              enhancedMessage += `\n  Recommendations: ${recommendations.slice(0, 3).join('; ')}`;
          }
        });
      }

      if (documentContents.length > 0) {
        enhancedMessage += '\n\n' + documentContents.join('\n');
      }

      const response = await complianceChatbot.processMessage(
        enhancedMessage,
        userId,
        sessionId,
        framework,
        organizationId
      );

      metricsCollector.trackAIOperation('multimodal_chat', true);
      // CMP-H04: Top-level organizationId on auditService.logAction
      await auditService.logAction({
        action: 'multimodal_chat',
        entityType: 'ai_conversation',
        entityId: sessionId || `chat_${crypto.randomUUID()}`,
        userId,
        organizationId,
        ipAddress: getClientIp(req),
        userAgent: req.get('User-Agent'),
        sessionId: req.sessionID,
        metadata: {
          framework,
          organizationId,
          messageLength: message.length,
          attachmentCount: attachments?.length || 0,
          imageAnalysisCount: imageAnalysisResults.length,
          unsupportedFiles: unsupportedFiles.length,
        },
      });

      res.json({
        success: true,
        data: {
          ...response,
          processingDetails: {
            processedImages: imageAnalysisResults.map((r) => r.fileName),
            unsupportedFiles,
            documents: documentContents.length,
          },
          imageAnalysis: imageAnalysisResults.length > 0 ? imageAnalysisResults : undefined,
          unsupportedFiles: unsupportedFiles.length > 0 ? unsupportedFiles : undefined,
        },
      });
    })
  );
}
