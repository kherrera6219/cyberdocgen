import { logger } from "../utils/logger";
import { getGeminiClient as getSharedGeminiClient, resetAIClients } from "./aiClients";
import { GEMINI_PRO_MODEL, GEMINI_FLASH_MODEL } from "./aiModels";

export const getGeminiClient = () => getSharedGeminiClient();

/**
 * Determine whether a Gemini API error is a non-retryable client/auth error (400/401/403).
 */
function isNonRetryableGeminiError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const err = error as Record<string, any>;
  const status = Number(err.status ?? err.statusCode ?? err.code ?? err.response?.status);
  if (status === 400 || status === 401 || status === 403) {
    return true;
  }
  const message = String(err.message ?? "");
  return /\b(400|401|403)\b|INVALID_ARGUMENT|UNAUTHENTICATED|PERMISSION_DENIED|API_KEY_INVALID/i.test(message);
}

/**
 * Generate content using distinct GEMINI_PRO_MODEL (primary, default: gemini-2.5-pro)
 * with automatic fallback to GEMINI_FLASH_MODEL (default: gemini-2.5-flash) on transient errors.
 * Non-retryable 400/401/403 client errors are not retried (ARCH-08, EHR-05).
 */
export async function generateContentWithGemini(
  prompt: string,
  opts: { fast?: boolean; maxOutputTokens?: number; model?: string } = {}
): Promise<string> {
  const model = opts.model || (opts.fast ? GEMINI_FLASH_MODEL : GEMINI_PRO_MODEL);
  const maxOutputTokens = opts.maxOutputTokens ?? 2000;

  try {
    const client = getSharedGeminiClient();
    const response = await client.models.generateContent({
      model,
      contents: [
        {
          role: "user",
          parts: [{ text: prompt }],
        },
      ],
      config: { maxOutputTokens },
    });
    return response.text || "";
  } catch (error) {
    // Do not retry non-retryable 400/401/403 errors
    if (isNonRetryableGeminiError(error)) {
      logger.error(`Non-retryable Gemini client error on ${model}`, {
        model,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }

    // Graceful fallback to distinct Flash model if Pro fails transiently
    if (model === GEMINI_PRO_MODEL && GEMINI_FLASH_MODEL !== GEMINI_PRO_MODEL) {
      logger.warn(`${GEMINI_PRO_MODEL} failed, falling back to ${GEMINI_FLASH_MODEL}`, {
        primaryModel: GEMINI_PRO_MODEL,
        fallbackModel: GEMINI_FLASH_MODEL,
        error: error instanceof Error ? error.message : String(error),
      });
      try {
        const client = getSharedGeminiClient();
        const response = await client.models.generateContent({
          model: GEMINI_FLASH_MODEL,
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          config: { maxOutputTokens },
        });
        return response.text || "";
      } catch (fallbackError) {
        logger.error("Gemini fallback also failed", {
          fallbackModel: GEMINI_FLASH_MODEL,
          fallbackError: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
        });
        throw new Error(
          `Failed to generate content with Gemini (both ${GEMINI_PRO_MODEL} and ${GEMINI_FLASH_MODEL} unavailable)`
        );
      }
    }
    logger.error("Error generating content with Gemini:", error);
    throw new Error("Failed to generate content with Gemini");
  }
}

export { GEMINI_PRO_MODEL, GEMINI_FLASH_MODEL };

export function resetGeminiClient(): void {
  resetAIClients();
}
