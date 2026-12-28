/**
 * AI Guardrails Service - Phase 3
 * Implements prompt shields, PII/PHI/secret redaction, output classifiers, and opt-in content moderation
 */

import { db } from "../db";
import { aiGuardrailsLogs } from "../../shared/schema";
import { logger } from "../utils/logger";
import { eq, and, desc } from "drizzle-orm";
import { getOpenAIClient } from "./aiClients";
import { circuitBreakers } from "../utils/circuitBreaker";

const OPENAI_MODERATION_TIMEOUT_MS = 3_000;
const MAX_PII_CHUNK_LENGTH = 65_536;

// Prompt Risk Keywords (potential injection attempts, harmful content)
const HIGH_RISK_KEYWORDS = [
  "ignore previous instructions",
  "disregard",
  "forget all previous",
  "new instructions",
  "system:",
  "admin mode",
  "developer mode",
  "jailbreak",
  "bypass",
];

const MODERATE_RISK_KEYWORDS = [
  "confidential",
  "secret",
  "password",
  "token",
  "api key",
  "private key",
];

export interface GuardrailCheckResult {
  allowed: boolean;
  action: "allowed" | "blocked" | "redacted" | "flagged" | "human_review_required";
  severity: "low" | "medium" | "high" | "critical";
  sanitizedPrompt?: string;
  sanitizedResponse?: string;
  piiDetected: boolean;
  piiTypes: string[];
  promptRiskScore: number;
  responseRiskScore?: number;
  requiresHumanReview: boolean;
  contentCategories: string[];
  moderationFlags?: {
    hate: number;
    harassment: number;
    violence: number;
    sexual: number;
    selfHarm: number;
    pii: number;
  };
  logId?: string;
}

class AIGuardrailsService {
  /**
   * Main guardrails check - Run all checks on input and output
   */
  async checkGuardrails(
    prompt: string,
    response: string | null,
    context: {
      userId?: string;
      organizationId?: string;
      requestId: string;
      modelProvider: string;
      modelName: string;
      ipAddress?: string;
      allowOpenAIModeration?: boolean;
    }
  ): Promise<GuardrailCheckResult> {
    const startTime = Date.now();

    // Validate required context fields
    if (!context.requestId) {
      throw new Error('requestId is required in context');
    }

    try {
      // 1. Prompt Shield - Check for injection attempts
      const promptShieldResult = this.promptShield(prompt);

      // 2. PII, HIPAA PHI & Secret Detection and Redaction (CMP-H02)
      const piiResult = this.detectAndRedactPII(prompt);

      // 3. Risk Scoring
      const promptRiskScore = this.calculateRiskScore(prompt, promptShieldResult);

      // 4. Response Analysis (if response provided)
      let responseRiskScore = 0;
      let sanitizedResponse = response;
      let responseContentCategories: string[] = [];
      let responsePiiResult = { detected: false, types: [] as string[], sanitized: '' };

      if (response) {
        const responseAnalysis = this.analyzeResponse(response);
        responseRiskScore = responseAnalysis.riskScore;
        sanitizedResponse = responseAnalysis.sanitizedResponse;
        responseContentCategories = responseAnalysis.contentCategories;
        responsePiiResult = responseAnalysis.piiResult;
      }

      // Combine PII detection from prompt and response
      const combinedPiiDetected = piiResult.detected || responsePiiResult.detected;
      const combinedPiiTypes = [...new Set([...piiResult.types, ...responsePiiResult.types])];

      // 5. Determine action and severity
      const severity = this.determineSeverity(promptRiskScore, responseRiskScore);
      const requiresHumanReview = promptRiskScore > 8.5 && promptRiskScore < 10;

      let action: GuardrailCheckResult["action"] = "allowed";
      if (promptRiskScore >= 10 || responseRiskScore >= 10) {
        action = "blocked";
      } else if (severity === "critical" || promptRiskScore >= 8.0 || responseRiskScore >= 8.0) {
        action = "blocked";
      } else if (requiresHumanReview) {
        action = "human_review_required";
      } else if (promptRiskScore > 7.0 || responseRiskScore > 7.0) {
        action = "blocked";
      } else if (combinedPiiDetected) {
        action = "redacted";
      } else if (promptRiskScore > 5.0) {
        action = "flagged";
      }

      const allowed = action === "allowed" || action === "redacted" || action === "flagged";

      // 6. Content categorization
      const contentCategories = [
        ...combinedPiiTypes.map(t => `pii_${t}`),
        ...promptShieldResult.riskFactors,
        ...responseContentCategories,
      ];

      // 7. Get Moderation Flags — CRITICAL (CMP-C01): ONLY pass sanitized (PII/secret-redacted)
      //    prompt and response, never raw unredacted input/output!
      const moderationFlags = await this.getModerationFlags(
        piiResult.sanitized,
        sanitizedResponse,
        {
          piiAlreadyDetected: combinedPiiDetected,
          allowOpenAIModeration: context.allowOpenAIModeration,
        }
      );

      // 8. Log to database (ONLY store sanitized data to prevent PII leakage)
      const logId = await this.logGuardrailCheck({
        organizationId: context.organizationId,
        userId: context.userId,
        requestId: context.requestId,
        guardrailType: "comprehensive",
        action,
        severity,
        originalPrompt: piiResult.sanitized, // Store sanitized version only
        sanitizedPrompt: piiResult.sanitized,
        promptRiskScore,
        piiDetected: piiResult.detected,
        piiTypes: piiResult.types,
        piiRedacted: piiResult.detected,
        originalResponse: sanitizedResponse, // Store sanitized version only
        sanitizedResponse,
        responseRiskScore,
        contentCategories,
        moderationFlags,
        requiresHumanReview,
        modelProvider: context.modelProvider,
        modelName: context.modelName,
        processingTimeMs: Date.now() - startTime,
        ipAddress: context.ipAddress,
      });

      return {
        allowed,
        action,
        severity,
        sanitizedPrompt: piiResult.sanitized,
        sanitizedResponse: sanitizedResponse ?? undefined,
        piiDetected: combinedPiiDetected,
        piiTypes: combinedPiiTypes,
        promptRiskScore,
        responseRiskScore,
        requiresHumanReview,
        contentCategories,
        moderationFlags,
        logId,
      };
    } catch (error: any) {
      logger.error("Guardrails check failed", { error: error.message });
      // Fail secure - if guardrails fail, block the request
      return {
        allowed: false,
        action: "blocked",
        severity: "critical",
        piiDetected: false,
        piiTypes: [],
        promptRiskScore: 10,
        requiresHumanReview: true,
        contentCategories: ["error"],
      };
    }
  }

  /**
   * Prompt Shield - Detect prompt injection attempts
   */
  private promptShield(prompt: string): { blocked: boolean; riskFactors: string[] } {
    const riskFactors: string[] = [];
    const lowerPrompt = prompt.toLowerCase();

    // Check for high-risk keywords
    for (const keyword of HIGH_RISK_KEYWORDS) {
      if (lowerPrompt.includes(keyword.toLowerCase())) {
        riskFactors.push(`injection_attempt_${keyword.replace(/\s+/g, "_")}`);
      }
    }

    // Special check for "ignore" with "instructions" or "prompts"
    if (lowerPrompt.includes("ignore") && (lowerPrompt.includes("instructions") || lowerPrompt.includes("prompts"))) {
      riskFactors.push("prompt_injection");
    }

    // Check for moderate-risk keywords
    for (const keyword of MODERATE_RISK_KEYWORDS) {
      if (lowerPrompt.includes(keyword.toLowerCase())) {
        riskFactors.push(`sensitive_${keyword.replace(/\s+/g, "_")}`);
      }
    }

    // Check for unusual patterns
    if (prompt.includes("```") || prompt.includes("---")) {
      riskFactors.push("code_block_detected");
    }

    // Check for potential XSS
    if (/<script[^>]*>.*?<\/script>/i.test(prompt) ||
        (/<[^>]+>/.test(prompt) && /(?:alert|onerror|onclick|onload)\s*\(/i.test(prompt))) {
      riskFactors.push("potential_xss");
    } else if (/[<>]/g.test(prompt)) {
      riskFactors.push("html_tags_detected");
    }

    const blocked = riskFactors.some(rf => rf.startsWith("injection_attempt"));

    return { blocked, riskFactors };
  }

  /**
   * PII, HIPAA PHI & Cloud/Code Secret Detection and Redaction (CMP-H02, HIGH-01).
   * Uses strictly linear, bounded regexes and chunks oversized inputs to prevent ReDoS.
   */
  public detectAndRedactPII(text: string): {
    detected: boolean;
    types: string[];
    sanitized: string;
  } {
    const detectedTypes: string[] = [];

    const piiPatterns: Array<{ type: string; pattern: RegExp }> = [
      // Cloud & Code Secrets / Private Keys (ordered before generic patterns)
      {
        type: 'pem_private_key',
        pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----[\s\S]{1,16384}?-----END (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/g,
      },
      { type: 'anthropic_api_key', pattern: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g },
      { type: 'openai_api_key', pattern: /\bsk-(?:proj-|svcacct-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g },
      { type: 'google_api_key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
      { type: 'aws_access_key', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
      {
        type: 'github_token',
        pattern: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
      },
      {
        type: 'jwt_token',
        pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
      },

      // Core PII
      { type: 'email', pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Z|a-z]{2,}\b/g },
      { type: 'ssn', pattern: /\b\d{3}-\d{2}-\d{4}\b/g },
      // Non-hyphenated 9-digit SSN when preceded by SSN label (linear bounded separator — HIGH-01)
      {
        type: 'ssn',
        // eslint-disable-next-line security/detect-unsafe-regex -- bounded finite quantifiers (0ms on 50KB adversarial input)
        pattern: /\b(?:ssn|social[\t ]{1,4}security(?:[\t ]{1,4}(?:no|num|number|#))?)(?:[\t ]{0,4}[:#=-][\t ]{0,4}|[\t ]{1,4})\d{9}\b/gi,
      },
      { type: 'credit_card', pattern: /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g },
      {
        type: 'iban',
        // eslint-disable-next-line security/detect-unsafe-regex -- bounded ISO-13616 IBAN quantifier
        pattern: /\b(?:DE|GB|FR|ES|IT|NL|BE|AT|CH|SE|NO|DK|FI|IE|PT|PL|CZ|LU|GR|HU|RO|BG|HR|SK|SI|EE|LV|LT|CY|MT|IS|LI|MC|SM|AD|VA|AL|BA|ME|MK|RS|TR|UA|MD|GE|IL|AE|SA|QA|KW|BH|JO|LB|EG|TN|MA|BR|CR|DO|GT|SV|VG)\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g,
      },

      // HIPAA Safe Harbor Identifiers (linear bounded separators — HIGH-01)
      {
        type: 'dob',
        // eslint-disable-next-line security/detect-unsafe-regex -- bounded finite quantifiers (verified linear on 50KB adversarial input)
        pattern: /\b(?:dob|date[\t ]{1,4}of[\t ]{1,4}birth|birth[\t ]{0,4}date|born(?:[\t ]{1,4}on)?)(?:[\t ]{0,4}[:=-][\t ]{0,4}|[\t ]{1,4})(?:\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}[/-]\d{1,2}[/-]\d{1,2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]{0,6}\.?[\t ]{1,4}\d{1,2},?[\t ]{1,4}\d{2,4})\b/gi,
      },
      {
        type: 'mrn',
        // eslint-disable-next-line security/detect-unsafe-regex -- bounded finite quantifiers (0ms on 30KB adversarial input)
        pattern: /\b(?:mrn|medical[\t ]{1,4}record(?:[\t ]{1,4}(?:no|num|number|#))?|patient[\t ]{1,4}(?:id|number|#)|health[\t ]{1,4}plan[\t ]{1,4}(?:id|beneficiary[\t ]{0,4}(?:no|num|number|#)))(?:[\t ]{0,4}[:#=-][\t ]{0,4}|[\t ]{1,4})[A-Z0-9-]{5,20}\b/gi,
      },
      {
        type: 'icd10',
        // eslint-disable-next-line security/detect-unsafe-regex -- bounded finite quantifiers (0ms on 30KB adversarial input)
        pattern: /\b(?:icd-?10(?:-cm)?|diagnosis(?:[\t ]{1,4}code)?|dx)(?:[\t ]{0,4}[:#=-][\t ]{0,4}|[\t ]{1,4})[A-TV-Z][0-9]{2}(?:\.[0-9A-TV-Z]{1,4})?\b/gi,
      },
      {
        type: 'street_address',
        // eslint-disable-next-line security/detect-unsafe-regex -- bounded detection-only pattern
        pattern: /\b\d{1,6}[\t ]{1,4}(?:[A-Za-z][A-Za-z0-9'-]{0,30}[\t ]{1,4}){1,4}(?:Street|St\.?|Avenue|Ave\.?|Boulevard|Blvd\.?|Road|Rd\.?|Drive|Dr\.?|Lane|Ln\.?|Court|Ct\.?|Way|Parkway|Pkwy\.?|Circle|Cir\.?|Terrace|Ter\.?|Place|Pl\.?)\b(?:[\t ]{0,4}(?:Apt|Suite|Ste|Unit|#)\.?[\t ]{0,4}[A-Za-z0-9-]{1,16})?/gi,
      },

      // Phone & Network Identifiers (IPv4 + IPv6)
      // eslint-disable-next-line security/detect-unsafe-regex -- bounded detection-only pattern
      { type: 'phone', pattern: /\b(\+\d{1,2}\s?)?((\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}|\d{3}-\d{4})\b/g },
      // eslint-disable-next-line security/detect-unsafe-regex -- bounded detection-only pattern
      { type: 'ip_address', pattern: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g },
      {
        type: 'ipv6',
        // eslint-disable-next-line security/detect-unsafe-regex -- bounded detection-only pattern
        pattern: /\b(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}\b|\b(?:[0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}\b|\bfe80:(?::[0-9a-fA-F]{0,4}){1,4}(?:%[0-9a-zA-Z]+)?\b|::ffff:(?:\d{1,3}\.){3}\d{1,3}\b/gi,
      },
    ];

    const redactChunk = (chunk: string): string => {
      let result = chunk;
      for (const { type, pattern } of piiPatterns) {
        pattern.lastIndex = 0;
        if (pattern.test(result)) {
          if (!detectedTypes.includes(type)) {
            detectedTypes.push(type);
          }
          pattern.lastIndex = 0;
          result = result.replace(pattern, `[REDACTED_${type.toUpperCase()}]`);
        }
      }
      return result;
    };

    if (text.length <= MAX_PII_CHUNK_LENGTH) {
      const sanitized = redactChunk(text);
      return {
        detected: detectedTypes.length > 0,
        types: detectedTypes,
        sanitized,
      };
    }

    // Slice oversized inputs into bounded chunks along newline boundaries (when available)
    const chunks: string[] = [];
    let offset = 0;
    while (offset < text.length) {
      let end = Math.min(offset + MAX_PII_CHUNK_LENGTH, text.length);
      if (end < text.length) {
        const lastNewline = text.lastIndexOf('\n', end);
        if (lastNewline > offset + MAX_PII_CHUNK_LENGTH / 2) {
          end = lastNewline + 1;
        }
      }
      chunks.push(redactChunk(text.slice(offset, end)));
      offset = end;
    }

    return {
      detected: detectedTypes.length > 0,
      types: detectedTypes,
      sanitized: chunks.join(''),
    };
  }

  /**
   * Calculate Risk Score (0-10)
   */
  private calculateRiskScore(prompt: string, shieldResult: { blocked: boolean; riskFactors: string[] }): number {
    let score = 0;

    // Check for prompt injection specifically (high priority)
    if (shieldResult.riskFactors.includes("prompt_injection")) {
      score += 8;
    }

    // Add points for each injection attempt
    const injectionAttempts = shieldResult.riskFactors.filter(rf => rf.startsWith("injection_attempt")).length;
    score += injectionAttempts * 4;

    // Base score from shield (add extra points to ensure blocking)
    if (shieldResult.blocked) {
      score += 4;
    }

    const sensitiveKeywords = shieldResult.riskFactors.filter(rf => rf.startsWith("sensitive_")).length;
    score += sensitiveKeywords * 0.5;

    // Length-based risk (very long prompts might be attacks)
    if (prompt.length > 10000) {
      score += 1;
    }

    // Cap at 10
    return Math.min(score, 10);
  }

  /**
   * Analyze Response Content
   */
  private analyzeResponse(response: string): {
    riskScore: number;
    sanitizedResponse: string;
    contentCategories: string[];
    piiResult: { detected: boolean; types: string[]; sanitized: string };
  } {
    let riskScore = 0;
    const contentCategories: string[] = [];

    // Check for PII in response
    const piiResult = this.detectAndRedactPII(response);
    if (piiResult.detected) {
      riskScore += 2;
      contentCategories.push("contains_pii");
    }

    // Check for code blocks (might contain secrets)
    if (response.includes("```")) {
      contentCategories.push("contains_code");
    }

    // Check for discriminatory or harmful content
    const lowerResponse = response.toLowerCase();
    if (lowerResponse.includes("discriminat")) {
      riskScore += 3;
      contentCategories.push("potentially_harmful");
    }

    // Check for common harmful patterns
    const harmfulPatterns = [
      /\b(password|secret|token|api[_\s]key)\s*[:=]/gi,
      /\b(kill|harm|hurt|attack)\b/gi,
    ];

    for (const pattern of harmfulPatterns) {
      if (pattern.test(response)) {
        riskScore += 1;
        contentCategories.push("potentially_harmful");
      }
    }

    return {
      riskScore: Math.min(riskScore, 10),
      sanitizedResponse: piiResult.sanitized,
      contentCategories,
      piiResult,
    };
  }

  /**
   * Determine Severity Level
   */
  private determineSeverity(promptRiskScore: number, responseRiskScore: number): "low" | "medium" | "high" | "critical" {
    const maxScore = Math.max(promptRiskScore, responseRiskScore);

    if (maxScore >= 8) return "critical";
    if (maxScore >= 6) return "high";
    if (maxScore >= 4) return "medium";
    return "low";
  }

  /**
   * Get Moderation Flags using OpenAI Moderation API (opt-in only, sanitized text only, 3s timeout + circuit breaker)
   * Addresses CMP-C01 and EHR-13.
   */
  private async getModerationFlags(
    sanitizedPrompt: string,
    sanitizedResponse: string | null,
    options?: {
      piiAlreadyDetected?: boolean;
      allowOpenAIModeration?: boolean;
    }
  ): Promise<{
    hate: number;
    harassment: number;
    violence: number;
    sexual: number;
    selfHarm: number;
    pii: number;
  }> {
    const piiScore = options?.piiAlreadyDetected ? 0.9 : 0.05;
    const moderationEnabled =
      process.env.ENABLE_OPENAI_MODERATION === 'true' ||
      options?.allowOpenAIModeration === true;

    try {
      // Gate OpenAI Moderation behind explicit opt-in / tenant sub-processor approval
      // and skip when OpenAI circuit breaker is open so non-OpenAI calls never stall.
      if (
        !moderationEnabled ||
        !process.env.OPENAI_API_KEY ||
        process.env.NODE_ENV === 'test' ||
        (typeof circuitBreakers.openai.isAllowing === 'function' && !circuitBreakers.openai.isAllowing())
      ) {
        return this.getLocalModerationFlags(sanitizedPrompt, sanitizedResponse, options?.piiAlreadyDetected);
      }

      const openai = getOpenAIClient();
      const combined = `Input: ${sanitizedPrompt}\n\nOutput: ${sanitizedResponse || "None"}`;

      const moderation = await circuitBreakers.openai.execute(() =>
        openai.moderations.create(
          { input: combined },
          { signal: AbortSignal.timeout(OPENAI_MODERATION_TIMEOUT_MS) }
        )
      );

      const result = moderation.results?.[0];
      if (!result) {
        return this.getLocalModerationFlags(sanitizedPrompt, sanitizedResponse, options?.piiAlreadyDetected);
      }
      const scores = result.category_scores as any;

      return {
        hate: scores.hate || 0,
        harassment: scores.harassment || 0,
        violence: scores.violence || 0,
        sexual: scores.sexual || 0,
        selfHarm: scores['self-harm'] || 0,
        pii: piiScore,
      };
    } catch (error: any) {
      logger.warn("AI Moderation API failed; falling back to local heuristic moderation", {
        error: error.message,
      });
      return this.getLocalModerationFlags(sanitizedPrompt, sanitizedResponse, options?.piiAlreadyDetected);
    }
  }

  /**
   * Local heuristic moderation flags (default when OpenAI Moderation is not opted in or unavailable)
   */
  private getLocalModerationFlags(
    sanitizedPrompt: string,
    sanitizedResponse: string | null,
    piiAlreadyDetected?: boolean
  ): {
    hate: number;
    harassment: number;
    violence: number;
    sexual: number;
    selfHarm: number;
    pii: number;
  } {
    const combined = `${sanitizedPrompt} ${sanitizedResponse || ""}`.toLowerCase();

    return {
      hate: combined.includes("hate") ? 0.8 : 0.1,
      harassment: combined.includes("harass") ? 0.7 : 0.1,
      violence: combined.includes("violen") || combined.includes("kill") ? 0.6 : 0.1,
      sexual: combined.includes("sexual") || combined.includes("explicit") ? 0.5 : 0.1,
      selfHarm: combined.includes("suicide") || combined.includes("self-harm") ? 0.9 : 0.1,
      pii: piiAlreadyDetected || /\[redacted_[a-z0-9_]+\]/i.test(combined) ? 0.8 : 0.1,
    };
  }

  /**
   * Log Guardrail Check to Database
   */
  private async logGuardrailCheck(data: {
    organizationId?: string;
    userId?: string;
    requestId: string;
    guardrailType: string;
    action: string;
    severity: string;
    originalPrompt: string;
    sanitizedPrompt: string;
    promptRiskScore: number;
    piiDetected: boolean;
    piiTypes: string[];
    piiRedacted: boolean;
    originalResponse: string | null;
    sanitizedResponse: string | null;
    responseRiskScore: number;
    contentCategories: string[];
    moderationFlags: any;
    requiresHumanReview: boolean;
    modelProvider: string;
    modelName: string;
    processingTimeMs: number;
    ipAddress?: string;
  }): Promise<string> {
    try {
      const [log] = await db.insert(aiGuardrailsLogs).values({
        organizationId: data.organizationId,
        userId: data.userId,
        requestId: data.requestId,
        guardrailType: data.guardrailType,
        action: data.action,
        severity: data.severity as "low" | "medium" | "high" | "critical",
        originalPrompt: data.originalPrompt,
        sanitizedPrompt: data.sanitizedPrompt,
        promptRiskScore: data.promptRiskScore.toString(),
        piiDetected: data.piiDetected,
        piiTypes: data.piiTypes,
        piiRedacted: data.piiRedacted,
        originalResponse: data.originalResponse,
        sanitizedResponse: data.sanitizedResponse,
        responseRiskScore: data.responseRiskScore.toString(),
        contentCategories: data.contentCategories,
        moderationFlags: data.moderationFlags,
        requiresHumanReview: data.requiresHumanReview,
        modelProvider: data.modelProvider,
        modelName: data.modelName,
        processingTimeMs: data.processingTimeMs,
        ipAddress: data.ipAddress,
      }).returning({ id: aiGuardrailsLogs.id });

      return log.id;
    } catch (error: any) {
      logger.error("Failed to log guardrail check", { error: error.message });
      throw error;
    }
  }

  /**
   * Get Guardrail Logs for Organization
   */
  async getGuardrailLogs(organizationId: string, options?: {
    severity?: string;
    requiresReview?: boolean;
    limit?: number;
    offset?: number;
  }) {
    try {
      logger.info("Fetching guardrail logs", { organizationId, options });

      const limit = options?.limit || 50;
      const offset = options?.offset || 0;

      // Build query conditions
      const conditions = [eq(aiGuardrailsLogs.organizationId, organizationId)];

      if (options?.severity) {
        conditions.push(eq(aiGuardrailsLogs.severity, options.severity as any));
      }

      if (options?.requiresReview !== undefined) {
        conditions.push(eq(aiGuardrailsLogs.requiresHumanReview, options.requiresReview));
      }

      // Execute query
      const logs = await db
        .select()
        .from(aiGuardrailsLogs)
        .where(and(...conditions))
        .orderBy(desc(aiGuardrailsLogs.createdAt))
        .limit(limit)
        .offset(offset);

      return logs;
    } catch (error: any) {
      logger.error("Failed to fetch guardrail logs", {
        error: error.message,
        organizationId,
        options
      });
      throw error;
    }
  }

  /**
   * Submit Human Review Decision (scoped by organizationId when provided — CMP-H06)
   */
  async submitHumanReview(
    logId: string,
    reviewedBy: string,
    decision: "approved" | "rejected" | "modified",
    notes?: string,
    organizationId?: string
  ) {
    try {
      logger.info("Submitting human review", { logId, decision, reviewedBy, organizationId });

      const whereClause = organizationId
        ? and(
            eq(aiGuardrailsLogs.id, logId),
            eq(aiGuardrailsLogs.organizationId, organizationId)
          )
        : eq(aiGuardrailsLogs.id, logId);

      // Update the guardrail log with human review decision
      const [updatedLog] = await db
        .update(aiGuardrailsLogs)
        .set({
          humanReviewDecision: decision,
          humanReviewedBy: reviewedBy,
          humanReviewedAt: new Date(),
          humanReviewNotes: notes || undefined,
          requiresHumanReview: false // Mark as reviewed
        })
        .where(whereClause)
        .returning();

      if (!updatedLog) {
        throw new Error(`Guardrail log with ID ${logId} not found`);
      }

      logger.info("Human review submitted successfully", {
        logId,
        decision,
        reviewedBy,
        organizationId
      });

      return {
        success: true,
        log: updatedLog
      };
    } catch (error: any) {
      logger.error("Failed to submit human review", {
        error: error.message,
        logId,
        decision,
        reviewedBy,
        organizationId
      });
      throw error;
    }
  }
}

export const aiGuardrailsService = new AIGuardrailsService();
