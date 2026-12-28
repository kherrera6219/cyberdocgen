import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';
import { GoogleGenAI } from '@google/genai';

let openaiClient: OpenAI | null = null;
let anthropicClient: Anthropic | null = null;
let geminiClient: GoogleGenAI | null = null;

const AI_CLIENT_TIMEOUT_MS = (() => {
  const parsed = Number(process.env.AI_CLIENT_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 60_000;
})();

const AI_CLIENT_MAX_RETRIES = 2;

function getGeminiApiKey(): string | null {
  return process.env.GOOGLE_GENERATIVE_AI_KEY || process.env.GEMINI_API_KEY || null;
}

export function getOpenAIClient(): OpenAI {
  if (!openaiClient) {
    if (!process.env.OPENAI_API_KEY) {
      throw new Error('OPENAI_API_KEY environment variable is not set');
    }
    openaiClient = new OpenAI({
      apiKey: process.env.OPENAI_API_KEY,
      timeout: AI_CLIENT_TIMEOUT_MS,
      maxRetries: AI_CLIENT_MAX_RETRIES,
    });
  }
  return openaiClient;
}

export function getAnthropicClient(): Anthropic {
  if (!anthropicClient) {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error('ANTHROPIC_API_KEY environment variable is not set');
    }
    anthropicClient = new Anthropic({
      apiKey: process.env.ANTHROPIC_API_KEY,
      timeout: AI_CLIENT_TIMEOUT_MS,
      maxRetries: AI_CLIENT_MAX_RETRIES,
    });
  }
  return anthropicClient;
}

export function getGeminiClient(): GoogleGenAI {
  if (!geminiClient) {
    const apiKey = getGeminiApiKey();
    if (!apiKey) {
      throw new Error('GOOGLE_GENERATIVE_AI_KEY or GEMINI_API_KEY environment variable is not set');
    }
    geminiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        timeout: AI_CLIENT_TIMEOUT_MS,
      },
    });
  }
  return geminiClient;
}

export function hasOpenAIKey(): boolean {
  return !!process.env.OPENAI_API_KEY;
}

export function hasAnthropicKey(): boolean {
  return !!process.env.ANTHROPIC_API_KEY;
}

export function hasGeminiKey(): boolean {
  return !!getGeminiApiKey();
}

export function resetAIClients(): void {
  openaiClient = null;
  anthropicClient = null;
  geminiClient = null;
}
