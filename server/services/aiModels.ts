/**
 * AI Model Configurations
 *
 * OpenAI    : gpt-5.4            — primary frontier reasoning model (272K context)
 *             gpt-5-mini         — lower-latency fallback variant
 * Anthropic : claude-sonnet-4-6  — primary balanced policy/coding model (1M context)
 *             claude-opus-4-6    — high-capacity fallback model (1M context)
 * Google    : GEMINI_PRO_MODEL   — primary Pro model (default: gemini-2.5-pro, env-configurable)
 *             GEMINI_FLASH_MODEL — fast/fallback Flash model (default: gemini-2.5-flash, env-configurable)
 */

export const GEMINI_PRO_MODEL = process.env.GEMINI_PRO_MODEL || "gemini-2.5-pro";
export const GEMINI_FLASH_MODEL = process.env.GEMINI_FLASH_MODEL || "gemini-2.5-flash";

export const AI_MODELS = {
  // OpenAI — GPT-5.4: frontier model for complex professional work and reasoning
  OPENAI: {
    primary: process.env.OPENAI_PRIMARY_MODEL || "gpt-5.4",
    fallback: process.env.OPENAI_FALLBACK_MODEL || "gpt-5-mini",
    description: "GPT-5.4: frontier model with 272K context, configurable reasoning effort, computer use API",
    capabilities: ["advanced reasoning", "coding", "computer use", "272K context", "configurable reasoning effort"],
    maxTokens: 272_000,
    released: "2026-03-01",
  },

  // Anthropic — Claude Sonnet 4.6: primary long-context reasoning & policy generation model
  ANTHROPIC: {
    primary: process.env.ANTHROPIC_PRIMARY_MODEL || "claude-sonnet-4-6",
    fallback: process.env.ANTHROPIC_FALLBACK_MODEL || "claude-opus-4-6",
    description: "Claude Sonnet 4.6: 1M token context, advanced coding & long-context compliance reasoning",
    capabilities: ["1M token context (beta)", "advanced coding", "computer use", "agent planning", "long-context reasoning"],
    maxTokens: 1_000_000,
    released: "2026-02-17",
  },

  // Google — distinct Pro primary and Flash fallback models (ARCH-08, QUAL-05)
  GOOGLE: {
    primary: GEMINI_PRO_MODEL,
    fallback: GEMINI_FLASH_MODEL,
    description: `Google Gemini (${GEMINI_PRO_MODEL} primary / ${GEMINI_FLASH_MODEL} fallback): multimodal 1M context reasoning`,
    capabilities: ["multimodal input/output", "advanced reasoning", "1M token context", "custom tool use", "dynamic thinking"],
    maxTokens: 1_000_000,
    released: "2025-06-01",
  },
} as const;

export const MODEL_SELECTION_STRATEGY = {
  // Compliance document generation — GPT-5.4 for quality + configurable reasoning depth
  COMPLIANCE_GENERATION: {
    primary: AI_MODELS.OPENAI.primary,
    secondary: AI_MODELS.ANTHROPIC.primary,
    rationale: "GPT-5.4 for high-quality generation with configurable reasoning; Sonnet 4.6 for policy-heavy content with 1M context",
  },

  // Risk analysis — Claude Sonnet 4.6 excels at long-context reasoning and agent planning
  RISK_ANALYSIS: {
    primary: AI_MODELS.ANTHROPIC.primary,
    secondary: AI_MODELS.OPENAI.primary,
    rationale: "Claude Sonnet 4.6 for deep analytical reasoning over large compliance contexts",
  },

  // Large context processing — Gemini Pro primary with Flash fallback
  LARGE_CONTEXT: {
    primary: AI_MODELS.GOOGLE.primary,
    secondary: AI_MODELS.GOOGLE.fallback,
    rationale: `${AI_MODELS.GOOGLE.primary} with ${AI_MODELS.GOOGLE.fallback} fallback for 1M token multi-document context analysis`,
  },
} as const;

const modelStrategyMap = new Map(Object.entries(MODEL_SELECTION_STRATEGY));

export const getOptimalModel = (taskType: keyof typeof MODEL_SELECTION_STRATEGY) => {
  return modelStrategyMap.get(taskType);
};

export const getAllModels = () => AI_MODELS;
