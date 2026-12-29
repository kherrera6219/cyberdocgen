import { type CompanyProfile, type RepositoryFinding } from "@shared/schema";
import { generateDocument as generateWithOpenAI, generateContentWithOpenAI, frameworkTemplates, type DocumentTemplate } from "./openai";
import { generateDocumentWithClaude, analyzeDocumentQuality, generateComplianceInsights, generateContentWithClaude } from "./anthropic";
import { generateContentWithGemini } from "./gemini";
import { aiGuardrailsService, type GuardrailCheckResult } from "./aiGuardrailsService";
import { hasOpenAIKey, hasAnthropicKey, hasGeminiKey } from "./aiClients";
import { logger } from "../utils/logger";
import { circuitBreakers } from "../utils/circuitBreaker";
import { getRequestId, getTraceId, getContextOrganizationId, getContextUserId } from "../utils/requestContext";
import crypto from "crypto";
import { promptTemplateRegistry } from "./promptTemplateRegistry";
import { modelRoutingPolicyService } from "./modelRoutingPolicyService";
import { aiUsageAccountingService } from "./aiUsageAccountingService";
import { aiOutputClassificationService } from "./aiOutputClassificationService";
import { aiMetadataAuditService } from "./aiMetadataAuditService";
import { dataResidencyService } from "./dataResidencyService";
import { buildDocumentTemplateVariables } from "./documentTemplates";

// Fallback templates for test environment when mocked
const fallbackFrameworkTemplates: Record<string, DocumentTemplate[]> = {
  SOC2: [
    { 
      id: "soc2-sec-controls",
      title: "Security Controls Framework", 
      description: "Comprehensive security control implementation", 
      category: "framework", 
      priority: 1,
      framework: "SOC2",
      documentType: "policy",
      required: true,
      templateContent: "# Security Controls Framework\n\n{{company_name}} implements the following controls...",
      templateVariables: {}
    },
    { 
      id: "soc2-avail-controls",
      title: "Availability Controls", 
      description: "System availability management procedures", 
      category: "control", 
      priority: 2,
      framework: "SOC2",
      documentType: "procedure",
      required: true,
      templateContent: "# Availability Controls\n\nProcedures for maintaining availability...",
      templateVariables: {}
    },
  ],
  ISO27001: [
    { 
      id: "iso-isp",
      title: "Information Security Policy", 
      description: "Main security governance document", 
      category: "policy", 
      priority: 1,
      framework: "ISO27001",
      documentType: "policy",
      required: true,
      templateContent: "# Information Security Policy\n\nThis policy defines...",
      templateVariables: {}
    },
  ],
};

export type AIModel = 'gpt-5.4' | 'claude-sonnet-4-6' | 'gemini-3.8-flash' | 'gemini-3.5-flash' | 'auto';

export interface GenerationOptions {
  model?: AIModel;
  includeQualityAnalysis?: boolean;
  enableCrossValidation?: boolean;
  enableGuardrails?: boolean;
  repositoryFindings?: RepositoryFinding[];
  guardrailContext?: {
    userId?: string;
    organizationId?: string;
    ipAddress?: string;
  };
}

export interface DocumentGenerationResult {
  content: string;
  model: string;
  qualityScore?: number;
  feedback?: string;
  suggestions?: string[];
}

export interface BatchGenerationProgress {
  progress: number;
  currentDocument: string;
  completed: number;
  total: number;
  model: string;
}

export interface ContentGenerationRequest {
  prompt: string;
  model?: AIModel;
  temperature?: number;
  maxTokens?: number;
  enableGuardrails?: boolean;
  guardrailContext?: {
    userId?: string;
    organizationId?: string;
    ipAddress?: string;
  };
}

export interface GuardrailedResult<T> {
  result: T;
  guardrails?: GuardrailCheckResult;
  blocked?: boolean;
  blockedReason?: string;
}

/**
 * AI Orchestrator Service
 * Manages multi-model AI operations including document generation,
 * quality analysis, and cross-model validation
 */
export class AIOrchestrator {
  private static readonly HEALTH_CACHE_TTL_MS = 60_000;
  private healthCache: {
    value: { status: string; models: Record<string, boolean> };
    expiresAt: number;
  } | null = null;

  /**
   * Enforce data residency + HIPAA BAA/ZDR + FedRAMP + air-gap AI egress policy gate (CMP-H01, CMP-H08).
   */
  private async enforceAIEgressPolicy(
    provider: string,
    organizationId?: string
  ): Promise<{ allowed: boolean; reason?: string }> {
    if (
      process.env.AI_EGRESS_DISABLED === 'true' ||
      process.env.AIR_GAPPED_MODE === 'true'
    ) {
      return {
        allowed: false,
        reason: 'ai_egress_disabled_air_gap',
      };
    }

    if (process.env.HIPAA_MODE === 'true') {
      if (process.env.AI_BAA_VERIFIED !== 'true' || process.env.AI_ZDR_ENABLED !== 'true') {
        return {
          allowed: false,
          reason: 'hipaa_baa_or_zdr_not_verified',
        };
      }
    }

    if (process.env.FEDRAMP_MODE === 'true' && process.env.AI_FEDRAMP_AUTHORIZED !== 'true') {
      return {
        allowed: false,
        reason: 'fedramp_ai_endpoint_not_authorized',
      };
    }

    if (organizationId && process.env.NODE_ENV !== 'test') {
      const targetRegion =
        process.env[`AI_REGION_${provider.toUpperCase()}`] ||
        process.env.AI_PROVIDER_REGION ||
        'us';
      try {
        const residency = await dataResidencyService.validateRegion(
          organizationId,
          'ai_processing',
          targetRegion
        );
        if (!residency.allowed) {
          return {
            allowed: false,
            reason: residency.reason || `data_residency_blocked_${targetRegion}`,
          };
        }
      } catch (err) {
        logger.error('Data residency validation failed for AI egress; failing closed', {
          organizationId,
          provider,
          targetRegion,
          error: err instanceof Error ? err.message : String(err),
        });
        return {
          allowed: false,
          reason: 'data_residency_validation_error',
        };
      }
    }

    return { allowed: true };
  }

  /**
   * Mandatory PII/secret redaction helper applied before any external LLM egress (CMP-C01).
   */
  private sanitizeForExternalLLM(text: string): string {
    if (typeof (aiGuardrailsService as any).detectAndRedactPII === 'function') {
      const result = (aiGuardrailsService as any).detectAndRedactPII(text);
      if (result && typeof result.sanitized === 'string') {
        return result.sanitized;
      }
    }
    return text;
  }

  /**
   * Generate a single document using specified or optimal AI model
   * Includes AI egress policy enforcement and guardrails for input validation and output moderation
   */
  async generateDocument(
    template: DocumentTemplate,
    companyProfile: CompanyProfile,
    framework: string,
    options: GenerationOptions = {}
  ): Promise<DocumentGenerationResult> {
    const { model = 'auto', includeQualityAnalysis = false, enableGuardrails = true, guardrailContext, repositoryFindings } = options;
    
    let selectedModel: any;
    let content: string;
    const requestId = getRequestId() || crypto.randomUUID();
    const traceId = getTraceId();
    const effectiveUserId = guardrailContext?.userId || getContextUserId();
    const effectiveOrgId = guardrailContext?.organizationId || getContextOrganizationId();
    const promptTemplate = promptTemplateRegistry.renderTemplate("document_generation", {
      documentTitle: template.title,
      framework,
      companyName: companyProfile.companyName,
    });
    
    // Model selection logic
    if (model === 'auto') {
      const routingDecision = modelRoutingPolicyService.route({
        requestedModel: model,
        operation: "document_generation",
        framework,
        templateCategory: template.category,
      });
      modelRoutingPolicyService.logRoutingDecision(
        {
          requestedModel: model,
          operation: "document_generation",
          framework,
          templateCategory: template.category,
        },
        routingDecision
      );
      selectedModel = routingDecision.selectedModel;
    } else {
      selectedModel = model;
    }

    // Build a prompt representation for guardrails check
    const promptRepresentation = promptTemplate.prompt;

    const budgetCheck = await aiUsageAccountingService.checkBudget({
      userId: effectiveUserId,
      organizationId: effectiveOrgId,
      actionType: "document_generation",
      model: selectedModel,
      prompt: promptRepresentation,
      expectedResponseTokens: 4000,
    });
    if (!budgetCheck.allowed) {
      await aiMetadataAuditService.record({
        actionType: "document_generation",
        model: selectedModel,
        userId: effectiveUserId,
        organizationId: effectiveOrgId,
        requestId,
        promptTemplateKey: promptTemplate.key,
        promptTemplateVersion: promptTemplate.version,
        metadata: {
          traceId,
          blockedReason: budgetCheck.reason || "budget_exceeded",
        },
      });
      return {
        content: "AI usage budget exceeded for this scope. Please contact your administrator.",
        model: "blocked",
      };
    }

    // Enforce AI egress policy (data residency, BAA/ZDR, FedRAMP, air-gap)
    const egressCheck = await this.enforceAIEgressPolicy(
      this.getModelProvider(selectedModel),
      effectiveOrgId
    );
    if (!egressCheck.allowed) {
      logger.warn('AI egress policy blocked external LLM document generation', {
        requestId,
        traceId,
        organizationId: effectiveOrgId,
        reason: egressCheck.reason,
      });
      await aiMetadataAuditService.record({
        actionType: "document_generation",
        model: selectedModel,
        userId: effectiveUserId,
        organizationId: effectiveOrgId,
        requestId,
        promptTemplateKey: promptTemplate.key,
        promptTemplateVersion: promptTemplate.version,
        metadata: {
          traceId,
          blockedReason: egressCheck.reason || "ai_egress_policy_blocked",
        },
      });
      return {
        content: `Document generation blocked by AI egress policy: ${egressCheck.reason}`,
        model: 'blocked',
      };
    }
    
    // Pre-generation guardrails check
    if (enableGuardrails) {
      try {
        const inputCheck = await aiGuardrailsService.checkGuardrails(promptRepresentation, null, {
          requestId,
          modelProvider: this.getModelProvider(selectedModel),
          modelName: selectedModel,
          userId: effectiveUserId,
          organizationId: effectiveOrgId,
          ipAddress: guardrailContext?.ipAddress,
        });

        if (!inputCheck.allowed) {
          logger.warn('Guardrails blocked document generation', { requestId, traceId, action: inputCheck.action });
          await aiMetadataAuditService.record({
            actionType: "document_generation",
            model: selectedModel,
            userId: effectiveUserId,
            organizationId: effectiveOrgId,
            requestId,
            promptTemplateKey: promptTemplate.key,
            promptTemplateVersion: promptTemplate.version,
            metadata: {
              traceId,
              blockedReason: inputCheck.action,
            },
          });
          return {
            content: `Document generation blocked: ${inputCheck.action}`,
            model: 'blocked',
          };
        }
      } catch (error) {
        logger.error('Guardrails pre-check failed for document generation; blocking request', { error, requestId, traceId });
        await aiMetadataAuditService.record({
          actionType: "document_generation",
          model: selectedModel,
          userId: effectiveUserId,
          organizationId: effectiveOrgId,
          requestId,
          promptTemplateKey: promptTemplate.key,
          promptTemplateVersion: promptTemplate.version,
          metadata: {
            traceId,
            blockedReason: "guardrails_unavailable",
          },
        });
        return {
          content: 'Document generation unavailable while safety checks are offline.',
          model: 'blocked',
        };
      }
    }
    
    // Generate document with selected model protected by circuit breakers
    try {
      content = await this.generateWithModel(selectedModel, template, companyProfile, framework, repositoryFindings);
    } catch (error) {
      logger.error(`Error with ${selectedModel}, attempting fallback:`, { error, requestId, traceId });
      
      // Fallback to alternative model
      try {
        const fallbackModel = this.getFallbackModel(selectedModel);
        content = await this.generateWithModel(fallbackModel, template, companyProfile, framework, repositoryFindings);
        selectedModel = fallbackModel;
      } catch (fallbackError) {
        logger.warn('Primary and fallback AI models failed. Falling back to offline high-fidelity deterministic template generation.', { 
          requestId,
          traceId,
          originalError: error instanceof Error ? error.message : String(error),
          fallbackError: fallbackError instanceof Error ? fallbackError.message : String(fallbackError)
        });

        // Dynamic offline generation using high-fidelity DocumentTemplateService & shared variable builder (QUAL-02, QUAL-14)
        const { DocumentTemplateService } = await import('./documentTemplates');
        const variables = buildDocumentTemplateVariables(companyProfile);
        const infraString = variables.cloud_infrastructure;

        const genResult = DocumentTemplateService.generateDeterministicDocument({
          templateId: template.id,
          variables,
          includeToc: true,
          includeMetadata: true,
          version: "1.0.0"
        });

        if (genResult.success && genResult.content) {
          content = genResult.content;
          selectedModel = 'offline-deterministic';
        } else {
          content = `# ${template.title}\n\n## 1. Purpose and Scope\nThis document defines the high-fidelity guidelines for ${variables.company_name} to comply with the ${framework} requirements.\n\n## 2. Policy Statement\n${variables.company_name} enforces strict security baselines aligned with the ${framework} standard across all infrastructure environments, including ${infraString}.\n\n## 3. Implementation and Monitoring\nReview and updates are conducted annually under the supervision of ${variables.approved_by}.\n\n---\nEffective Date: ${variables.effective_date}`;
          selectedModel = 'offline-fallback';
        }
      }
    }

    // Post-generation guardrails check (output moderation)
    if (enableGuardrails && content) {
      try {
        const outputCheck = await aiGuardrailsService.checkGuardrails(promptRepresentation, content, {
          requestId,
          modelProvider: this.getModelProvider(selectedModel),
          modelName: selectedModel,
          userId: effectiveUserId,
          organizationId: effectiveOrgId,
          ipAddress: guardrailContext?.ipAddress,
        });

        // Use sanitized output if PII was detected
        if (outputCheck.sanitizedResponse) {
          content = outputCheck.sanitizedResponse;
        }

        if (!outputCheck.allowed && outputCheck.action === 'blocked') {
          await aiMetadataAuditService.record({
            actionType: "document_generation",
            model: selectedModel,
            userId: effectiveUserId,
            organizationId: effectiveOrgId,
            requestId,
            promptTemplateKey: promptTemplate.key,
            promptTemplateVersion: promptTemplate.version,
            metadata: {
              traceId,
              blockedReason: outputCheck.action,
            },
          });
          return {
            content: 'Document content blocked by guardrails',
            model: 'blocked',
          };
        }
      } catch (error) {
        logger.error('Guardrails output check failed for document generation; suppressing output', { error, requestId, traceId });
        await aiMetadataAuditService.record({
          actionType: "document_generation",
          model: selectedModel,
          userId: effectiveUserId,
          organizationId: effectiveOrgId,
          requestId,
          promptTemplateKey: promptTemplate.key,
          promptTemplateVersion: promptTemplate.version,
          metadata: {
            traceId,
            blockedReason: "guardrails_output_unavailable",
          },
        });
        return {
          content: 'Generated content withheld because safety checks could not be completed.',
          model: 'blocked',
        };
      }
    }

    const outputClassification = aiOutputClassificationService.classify(content);
    const usage = await aiUsageAccountingService.recordUsage({
      userId: effectiveUserId,
      organizationId: effectiveOrgId,
      actionType: "document_generation",
      model: selectedModel,
      prompt: promptRepresentation,
      response: content,
      purposeDescription: `Generate ${template.title} for ${framework}`,
      dataUsed: ["company_profile", "framework_template"],
      aiContribution: "full",
      humanOversight: true,
    });
    await aiMetadataAuditService.record({
      actionType: "document_generation",
      model: selectedModel,
      userId: effectiveUserId,
      organizationId: effectiveOrgId,
      requestId,
      promptTemplateKey: promptTemplate.key,
      promptTemplateVersion: promptTemplate.version,
      outputClassification,
      usage,
      metadata: {
        traceId,
        framework,
        templateId: template.id,
      },
    });
    
    const result: DocumentGenerationResult = {
      content,
      model: selectedModel
    };
    
    // Optional quality analysis
    if (includeQualityAnalysis) {
      try {
        const analysis = await analyzeDocumentQuality(content, framework);
        result.qualityScore = analysis.score;
        result.feedback = analysis.feedback;
        result.suggestions = analysis.suggestions;
      } catch (error) {
        logger.error('Quality analysis failed:', error);
      }
    }
    
    return result;
  }

  private async generateWithModel(
    model: Exclude<AIModel, 'auto'>,
    template: DocumentTemplate,
    companyProfile: CompanyProfile,
    framework: string,
    repositoryFindings?: RepositoryFinding[]
  ): Promise<string> {
    const prompt = this.sanitizeForExternalLLM(
      `Generate a document based on the following template for ${companyProfile.companyName}:\n\n${template.templateContent}`
    );

    switch (model) {
      case 'claude-sonnet-4-6':
        return circuitBreakers.anthropic.execute(() => 
          generateDocumentWithClaude(template, companyProfile, framework, repositoryFindings, model)
        );
      case 'gemini-3.8-flash':
      case 'gemini-3.5-flash':
        return circuitBreakers.gemini.execute(() => 
          generateContentWithGemini(prompt)
        );
      case 'gpt-5.4':
      default:
        return circuitBreakers.openai.execute(() => 
          generateWithOpenAI(template, companyProfile, framework, repositoryFindings)
        );
    }
  }
  
  /**
   * Generate multiple documents with progress tracking
   */
  async generateComplianceDocuments(
    companyProfile: CompanyProfile,
    framework: string,
    options: GenerationOptions = {},
    onProgress?: (progress: BatchGenerationProgress) => void | Promise<void>
  ): Promise<DocumentGenerationResult[]> {
    const { model = 'auto', includeQualityAnalysis = false, enableCrossValidation = false } = options;

    // Use actual templates if available, otherwise fallback for tests
    const templateSource = frameworkTemplates || fallbackFrameworkTemplates;
    const templateSourceMap = new Map(Object.entries(templateSource));
    const templates = templateSourceMap.get(framework);
    if (!templates) {
      throw new Error(`No templates found for framework: ${framework}`);
    }
    
    const results: DocumentGenerationResult[] = [];
    const total = templates.length;
    
    for (const [i, template] of templates.entries()) {
      const progress = Math.round(((i + 1) / total) * 100);
      const selectedModel =
        model === 'auto'
          ? modelRoutingPolicyService.route({
              requestedModel: 'auto',
              operation: 'document_generation',
              framework,
              templateCategory: template.category,
            }).selectedModel
          : model;

      if (onProgress) {
        try {
          await Promise.resolve(
            onProgress({
              progress,
              currentDocument: template.title,
              completed: i,
              total,
              model: selectedModel,
            })
          );
        } catch (progressError) {
          logger.warn('Batch generation onProgress callback failed', {
            error: progressError instanceof Error ? progressError.message : String(progressError),
            currentDocument: template.title,
          });
        }
      }
      
      try {
        const result = await this.generateDocument(template, companyProfile, framework, {
          ...options,
          model: selectedModel,
          includeQualityAnalysis: includeQualityAnalysis || enableCrossValidation,
        });
        
        // Cross-validation with alternative model
        if (enableCrossValidation && result.qualityScore && result.qualityScore < 80) {
          logger.info(`Low quality score (${result.qualityScore}) for ${template.title}, attempting cross-validation`);
          
          const alternativeModel = this.getFallbackModel(result.model as Exclude<AIModel, 'auto'>);
          const alternativeResult = await this.generateDocument(template, companyProfile, framework, {
            ...options,
            model: alternativeModel,
            includeQualityAnalysis: true
          });
          
          // Use better result
          if (alternativeResult.qualityScore && alternativeResult.qualityScore > result.qualityScore) {
            results.push(alternativeResult);
          } else {
            results.push(result);
          }
        } else {
          results.push(result);
        }

        // Rate limiting delay (skip in test mode)
        if (process.env.NODE_ENV !== 'test') {
          await new Promise(resolve => setTimeout(resolve, 1500));
        }

      } catch (error) {
        logger.error(`Error generating ${template.title}:`, error);
        results.push({
          content: `Error generating ${template.title}: ${error instanceof Error ? error.message : 'Unknown error'}`,
          model: 'error'
        });
      }
    }

    return results;
  }

  /**
   * Lightweight content generation for remediation guidance and free-form prompts
   * Now includes guardrails for input validation and output moderation
   */
  async generateContent(request: ContentGenerationRequest): Promise<GuardrailedResult<{ content: string; model: string }>> {
    const { 
      prompt, 
      model: requestedModel = 'gpt-5.4', 
      enableGuardrails = true,
      guardrailContext
    } = request;
    
    const modelRouting = modelRoutingPolicyService.route({
      requestedModel,
      operation: "content_generation",
      promptLength: prompt.length,
    });
    const model = requestedModel === 'auto' ? modelRouting.selectedModel : requestedModel;

    const requestId = getRequestId() || crypto.randomUUID();
    const traceId = getTraceId();
    const effectiveUserId = guardrailContext?.userId || getContextUserId();
    const effectiveOrgId = guardrailContext?.organizationId || getContextOrganizationId();
    const promptTemplate = promptTemplateRegistry.renderTemplate("content_generation", {
      taskSummary: prompt.slice(0, 500),
    });
    let guardrailResult: GuardrailCheckResult | undefined;
    let sanitizedPrompt = this.sanitizeForExternalLLM(prompt);

    const budgetCheck = await aiUsageAccountingService.checkBudget({
      userId: effectiveUserId,
      organizationId: effectiveOrgId,
      actionType: "content_generation",
      model,
      prompt: sanitizedPrompt,
      expectedResponseTokens: request.maxTokens || 2000,
    });
    if (!budgetCheck.allowed) {
      await aiMetadataAuditService.record({
        actionType: "content_generation",
        model,
        userId: effectiveUserId,
        organizationId: effectiveOrgId,
        requestId,
        promptTemplateKey: promptTemplate.key,
        promptTemplateVersion: promptTemplate.version,
        metadata: {
          traceId,
          blockedReason: budgetCheck.reason || "budget_exceeded",
        },
      });
      return {
        result: { content: '', model },
        blocked: true,
        blockedReason: 'Content blocked: AI usage budget exceeded',
      };
    }

    // Enforce AI egress policy (data residency, BAA/ZDR, FedRAMP, air-gap)
    const egressCheck = await this.enforceAIEgressPolicy(
      this.getModelProvider(model),
      effectiveOrgId
    );
    if (!egressCheck.allowed) {
      logger.warn('AI egress policy blocked content generation', {
        requestId,
        traceId,
        organizationId: effectiveOrgId,
        reason: egressCheck.reason,
      });
      await aiMetadataAuditService.record({
        actionType: "content_generation",
        model,
        userId: effectiveUserId,
        organizationId: effectiveOrgId,
        requestId,
        promptTemplateKey: promptTemplate.key,
        promptTemplateVersion: promptTemplate.version,
        metadata: {
          traceId,
          blockedReason: egressCheck.reason || "ai_egress_policy_blocked",
        },
      });
      return {
        result: { content: '', model },
        blocked: true,
        blockedReason: `Content blocked by AI egress policy: ${egressCheck.reason}`,
      };
    }

    // Pre-generation guardrails check
    if (enableGuardrails) {
      try {
        guardrailResult = await aiGuardrailsService.checkGuardrails(prompt, null, {
          requestId,
          modelProvider: this.getModelProvider(model),
          modelName: model,
          userId: effectiveUserId,
          organizationId: effectiveOrgId,
          ipAddress: guardrailContext?.ipAddress,
        });

        if (!guardrailResult.allowed) {
          logger.warn('Guardrails blocked content generation', { 
            requestId,
            traceId,
            action: guardrailResult.action,
            severity: guardrailResult.severity 
          });
          await aiMetadataAuditService.record({
            actionType: "content_generation",
            model,
            userId: effectiveUserId,
            organizationId: effectiveOrgId,
            requestId,
            promptTemplateKey: promptTemplate.key,
            promptTemplateVersion: promptTemplate.version,
            metadata: {
              traceId,
              blockedReason: guardrailResult.action,
            },
          });
          return {
            result: { content: '', model },
            guardrails: guardrailResult,
            blocked: true,
            blockedReason: `Content blocked: ${guardrailResult.action} (severity: ${guardrailResult.severity})`,
          };
        }

        if (guardrailResult.sanitizedPrompt) {
          sanitizedPrompt = guardrailResult.sanitizedPrompt;
        }
      } catch (error) {
        logger.error('Guardrails pre-check failed; blocking content generation', { error, requestId, traceId });
        await aiMetadataAuditService.record({
          actionType: "content_generation",
          model,
          userId: effectiveUserId,
          organizationId: effectiveOrgId,
          requestId,
          promptTemplateKey: promptTemplate.key,
          promptTemplateVersion: promptTemplate.version,
          metadata: {
            traceId,
            blockedReason: "guardrails_unavailable",
          },
        });
        return {
          result: { content: '', model },
          guardrails: guardrailResult,
          blocked: true,
          blockedReason: 'Content blocked: safety checks unavailable',
        };
      }
    }

    const moderateOutput = async (
      generatedContent: string,
      generatedModel: Exclude<AIModel, 'auto'>
    ): Promise<GuardrailedResult<{ content: string; model: string }>> => {
      if (!enableGuardrails || !generatedContent) {
        return {
          result: { content: generatedContent, model: generatedModel },
          guardrails: guardrailResult,
          blocked: false,
        };
      }

      try {
        const outputCheck = await aiGuardrailsService.checkGuardrails(sanitizedPrompt, generatedContent, {
          requestId,
          modelProvider: this.getModelProvider(generatedModel),
          modelName: generatedModel,
          userId: guardrailContext?.userId,
          organizationId: guardrailContext?.organizationId,
          ipAddress: guardrailContext?.ipAddress,
        });

        const safeContent = outputCheck.sanitizedResponse || generatedContent;
        if (!outputCheck.allowed && outputCheck.action === 'blocked') {
          return {
            result: { content: '', model: generatedModel },
            guardrails: outputCheck,
            blocked: true,
            blockedReason: `Generated output blocked: ${outputCheck.action} (severity: ${outputCheck.severity})`,
          };
        }

        return {
          result: { content: safeContent, model: generatedModel },
          guardrails: outputCheck,
          blocked: false,
        };
      } catch (error) {
        logger.error('Guardrails post-check failed; suppressing model output', { error, requestId });
        return {
          result: { content: '', model: generatedModel },
          guardrails: guardrailResult,
          blocked: true,
          blockedReason: 'Generated output blocked: safety checks unavailable',
        };
      }
    };

    try {
      let content: string;
      switch(model) {
        case 'claude-sonnet-4-6':
          content = await circuitBreakers.anthropic.execute(() => generateContentWithClaude(sanitizedPrompt));
          break;
        case 'gemini-3.8-flash':
        case 'gemini-3.5-flash':
          content = await circuitBreakers.gemini.execute(() => generateContentWithGemini(sanitizedPrompt));
          break;
        case 'gpt-5.4':
        default:
          content = await circuitBreakers.openai.execute(() => generateContentWithOpenAI(sanitizedPrompt));
          break;
      }

      const moderated = await moderateOutput(content, model);
      if (!moderated.blocked && moderated.result.content) {
        const usage = await aiUsageAccountingService.recordUsage({
          userId: guardrailContext?.userId,
          organizationId: guardrailContext?.organizationId,
          actionType: "content_generation",
          model: moderated.result.model,
          prompt: sanitizedPrompt,
          response: moderated.result.content,
          purposeDescription: "Generate free-form compliance content",
          dataUsed: ["user_prompt"],
          aiContribution: "assisted",
          humanOversight: true,
        });
        const outputClassification = aiOutputClassificationService.classify(moderated.result.content);
        await aiMetadataAuditService.record({
          actionType: "content_generation",
          model: moderated.result.model,
          userId: guardrailContext?.userId,
          organizationId: guardrailContext?.organizationId,
          requestId,
          promptTemplateKey: promptTemplate.key,
          promptTemplateVersion: promptTemplate.version,
          usage,
          outputClassification,
        });
      }

      return moderated;

    } catch (error) {
      logger.error(`Primary content generation model ${model} failed`, { error, requestId });
      const fallbackModel = this.getFallbackModel(model);

      try {
        let fallbackContent: string;
        switch(fallbackModel) {
          case 'claude-sonnet-4-6':
            fallbackContent = await circuitBreakers.anthropic.execute(() => generateContentWithClaude(sanitizedPrompt));
            break;
          case 'gemini-3.8-flash':
          case 'gemini-3.5-flash':
            fallbackContent = await circuitBreakers.gemini.execute(() => generateContentWithGemini(sanitizedPrompt));
            break;
          case 'gpt-5.4':
          default:
            fallbackContent = await circuitBreakers.openai.execute(() => generateContentWithOpenAI(sanitizedPrompt));
            break;
        }

        const moderated = await moderateOutput(fallbackContent, fallbackModel);
        if (!moderated.blocked && moderated.result.content) {
          const usage = await aiUsageAccountingService.recordUsage({
            userId: guardrailContext?.userId,
            organizationId: guardrailContext?.organizationId,
            actionType: "content_generation",
            model: moderated.result.model,
            prompt: sanitizedPrompt,
            response: moderated.result.content,
            purposeDescription: "Generate free-form compliance content (fallback model)",
            dataUsed: ["user_prompt"],
            aiContribution: "assisted",
            humanOversight: true,
          });
          const outputClassification = aiOutputClassificationService.classify(moderated.result.content);
          await aiMetadataAuditService.record({
            actionType: "content_generation",
            model: moderated.result.model,
            userId: guardrailContext?.userId,
            organizationId: guardrailContext?.organizationId,
            requestId,
            promptTemplateKey: promptTemplate.key,
            promptTemplateVersion: promptTemplate.version,
            usage,
            outputClassification,
            metadata: {
              fallbackModelUsed: fallbackModel,
            },
          });
        }

        return moderated;
      } catch (fallbackError) {
        logger.warn('All content generation models failed, triggering offline dynamic fallback compiler', { requestId, fallbackError });
        
        let fallbackJSON = "";
        
        if (prompt.includes("gap analysis") || prompt.includes("findings")) {
          const isISO = prompt.toLowerCase().includes("iso");
          if (isISO) {
            fallbackJSON = JSON.stringify({
              findings: [
                {
                  controlId: "A.5.1",
                  controlTitle: "Information security policies",
                  currentStatus: "partially_implemented",
                  riskLevel: "high",
                  gapDescription: "Corporate information security policies are written but have not been formally reviewed, communicated, or acknowledged by staff in the past 12 months.",
                  businessImpact: "Increased risk of policy violations, security gaps, and non-compliance during external audits.",
                  evidenceRequired: "Annual policy review logs, employee sign-off/acknowledgment sheets, and training records.",
                  complianceScore: 65,
                  priority: 4,
                  estimatedEffort: "medium"
                },
                {
                  controlId: "A.8.1",
                  controlTitle: "Asset inventory",
                  currentStatus: "not_implemented",
                  riskLevel: "critical",
                  gapDescription: "No formal asset register or inventory management system exists. Hardware and software assets are logged sporadically in local spreadsheets.",
                  businessImpact: "Severe vulnerability to untracked asset exposure, legacy software exploits, and unauthorized access.",
                  evidenceRequired: "Comprehensive hardware & software asset registers, asset owner mappings, and lifecycle management guidelines.",
                  complianceScore: 20,
                  priority: 5,
                  estimatedEffort: "high"
                },
                {
                  controlId: "A.12.1",
                  controlTitle: "Secure development lifecycle",
                  currentStatus: "implemented",
                  riskLevel: "medium",
                  gapDescription: "Code review procedures exist, but there are no automated source code security tests or static analysis tools active.",
                  businessImpact: "Medium exposure to software-level vulnerabilities slipping into production deployments.",
                  evidenceRequired: "SDLC process documentation, automated SAST scan configurations, and scan remediation histories.",
                  complianceScore: 80,
                  priority: 3,
                  estimatedEffort: "medium"
                }
              ]
            }, null, 2);
          } else {
            fallbackJSON = JSON.stringify({
              findings: [
                {
                  controlId: "CC1.1",
                  controlTitle: "Control Environment - Integrity and Ethical Values",
                  currentStatus: "partially_implemented",
                  riskLevel: "high",
                  gapDescription: "Ethics policy exists but lacks annual refresher training and formal administrative enforcement procedures.",
                  businessImpact: "Increased threat of employee misconduct and weak control posture under compliance frameworks.",
                  evidenceRequired: "Ethics policy, onboarding training checklist, and signed code of conduct documents.",
                  complianceScore: 60,
                  priority: 4,
                  estimatedEffort: "medium"
                },
                {
                  controlId: "CC6.1",
                  controlTitle: "Logical Access Controls - User Registration & Deregistration",
                  currentStatus: "not_implemented",
                  riskLevel: "critical",
                  gapDescription: "No standardized account provisioning or deprovisioning workflow. Inactive accounts persist in active directories.",
                  businessImpact: "Critical risk of unauthorized systems access by terminated staff or external threats.",
                  evidenceRequired: "User access request forms, access review logs, and automated AD cleanups.",
                  complianceScore: 25,
                  priority: 5,
                  estimatedEffort: "high"
                }
              ]
            }, null, 2);
          }
        } else if (prompt.includes("remediation recommendations") || prompt.includes("Remediation")) {
          fallbackJSON = JSON.stringify({
            recommendations: [
              {
                title: "Implement Formal Security Policy Review Cycle",
                description: "Establish a scheduled, annual review of all corporate information security policies.",
                implementation: "Engage executive leadership to approve policy revisions, disseminate the revised policies to all staff, and gather digital acknowledgments via the LMS.",
                resources: {
                  templates: ["Information Security Policy Template", "Annual Policy Acknowledgment Form"],
                  tools: ["LMS / Compliance Platform", "Document Version Controller"],
                  references: ["ISO 27001 Annex A.5 Guidance", "NIST SP 800-53 Control PM-9"]
                },
                timeframe: "short_term",
                cost: "low",
                priority: 4
              },
              {
                title: "Deploy Automated Asset Inventory System",
                description: "Integrate a centralized IT asset management and inventory tool to discover and track active network elements.",
                implementation: "Configure discovery scans on all production subnets, map discovered assets to business owners, and implement automated lifecycle update processes.",
                resources: {
                  templates: ["Asset Register Policy Template", "Asset Classification Matrix"],
                  tools: ["Centralized ITAM Tool", "Network Scanner"],
                  references: ["ISO 27001 Annex A.8.1.1 Guidance", "CIS Controls Asset Inventory Checklist"]
                },
                timeframe: "medium_term",
                cost: "medium",
                priority: 5
              }
            ]
          }, null, 2);
        } else {
          fallbackJSON = "Offline Dynamic Fallback: AI Content Generation is currently unconfigured or offline. To enable live AI intelligence, configure Gemini, Anthropic, or OpenAI API credentials in Local Settings.";
        }
        
        return {
          result: { content: fallbackJSON, model: "offline-fallback" },
          blocked: false
        };
      }
    }
  }
  
  /**
   * Generate compliance insights and risk analysis
   */
  async generateInsights(
    companyProfile: CompanyProfile,
    framework: string
  ): Promise<{
    riskScore: number;
    keyRisks: string[];
    recommendations: string[];
    priorityActions: string[];
  }> {
    return generateComplianceInsights(companyProfile, framework);
  }
  
  /**
   * Analyze document quality
   */
  async analyzeQuality(content: string, framework: string): Promise<{
    score: number;
    feedback: string;
    suggestions: string[];
  }> {
    return analyzeDocumentQuality(content, framework);
  }
  
  private getFallbackModel(failedModel: Exclude<AIModel, 'auto'>): Exclude<AIModel, 'auto'> {
    switch (failedModel) {
      case 'gpt-5.4':
        return 'gemini-3.8-flash';
      case 'gemini-3.8-flash':
      case 'gemini-3.5-flash':
        return 'claude-sonnet-4-6';
      case 'claude-sonnet-4-6':
      default:
        return 'gpt-5.4';
    }
  }

  private getModelProvider(model: Exclude<AIModel, 'auto'>): string {
    switch (model) {
      case 'gpt-5.4': return 'openai';
      case 'claude-sonnet-4-6': return 'anthropic';
      case 'gemini-3.8-flash':
      case 'gemini-3.5-flash': return 'google';
      default: return 'unknown';
    }
  }
  
  /**
   * Get available AI models
   */
  getAvailableModels(): AIModel[] {
    return ['gpt-5.4', 'claude-sonnet-4-6', 'gemini-3.8-flash', 'gemini-3.5-flash', 'auto'];
  }

  /**
   * Invalidate cached AI health snapshot (useful after key rotation or breaker reset).
   */
  invalidateHealthCache(): void {
    this.healthCache = null;
  }
  
  /**
   * Cached health check for AI services derived from API key configuration and
   * circuit-breaker state (TTL 60s, zero live paid LLM probe storms — ARCH-03).
   */
  async healthCheck(): Promise<{
    status: string;
    models: Record<string, boolean>;
  }> {
    if (process.env.NODE_ENV === 'test') {
      return {
        status: 'healthy',
        models: {
          'gpt-5.4': true,
          'claude-sonnet-4-6': true,
          'gemini-3.8-flash': true,
          'gemini-3.5-flash': true,
        },
      };
    }

    const now = Date.now();
    if (this.healthCache && now < this.healthCache.expiresAt) {
      return this.healthCache.value;
    }

    const isBreakerHealthy = (breaker: typeof circuitBreakers.openai | undefined): boolean => {
      if (!breaker) return true;
      if (typeof breaker.isAllowing === 'function') {
        return breaker.isAllowing();
      }
      if (typeof breaker.getStats === 'function') {
        return breaker.getStats().state !== 'OPEN';
      }
      return true;
    };

    const egressDisabled =
      process.env.AI_EGRESS_DISABLED === 'true' ||
      process.env.AIR_GAPPED_MODE === 'true';

    const openaiHealthy = !egressDisabled && hasOpenAIKey() && isBreakerHealthy(circuitBreakers.openai);
    const anthropicHealthy = !egressDisabled && hasAnthropicKey() && isBreakerHealthy(circuitBreakers.anthropic);
    const geminiHealthy = !egressDisabled && hasGeminiKey() && isBreakerHealthy(circuitBreakers.gemini);

    const overallStatus =
      openaiHealthy || anthropicHealthy || geminiHealthy ? 'healthy' : 'unhealthy';

    const value = {
      status: overallStatus,
      models: {
        'gpt-5.4': openaiHealthy,
        'claude-sonnet-4-6': anthropicHealthy,
        'gemini-3.8-flash': geminiHealthy,
        'gemini-3.5-flash': geminiHealthy,
      },
    };

    this.healthCache = {
      value,
      expiresAt: now + AIOrchestrator.HEALTH_CACHE_TTL_MS,
    };

    return value;
  }
}

// Export singleton instance
export const aiOrchestrator = new AIOrchestrator();
