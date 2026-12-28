import crypto from "crypto";
import { logger } from "../utils/logger";
import { aiOrchestrator } from "./aiOrchestrator";
import { safeFetch } from "../middleware/egressControl";
import { aiGuardrailsService } from "./aiGuardrailsService";

const WEBSITE_FETCH_TIMEOUT_MS = 15_000;
const MAX_WEBSITE_BODY_BYTES = 2 * 1024 * 1024; // 2 MB

export interface ExtractedCompanyData {
  companyName?: string;
  industry?: string;
  headquarters?: string;
  websiteUrl?: string;
  organizationStructure?: {
    legalEntityType?: string;
    totalEmployees?: number;
    departments?: { name: string; head?: string }[];
  };
  keyPersonnel?: {
    ceo?: { name: string; email?: string };
    cfo?: { name: string; email?: string };
    cto?: { name: string; email?: string };
    ciso?: { name: string; email?: string };
    [key: string]: any;
  };
  productsAndServices?: {
    primaryProducts?: { name: string; description?: string }[];
    primaryServices?: { name: string; description?: string }[];
    customerSegments?: string[];
  };
  geographicOperations?: {
    countriesOfOperation?: string[];
    officeLocations?: { address: string; type: string }[];
  };
  securityInfrastructure?: {
    firewallVendor?: string;
    siemSolution?: string;
    identityProvider?: string;
  };
  contactInfo?: {
    primaryContact?: string;
    email?: string;
    phone?: string;
    address?: string;
  };
  confidence: number;
  source: "document" | "website" | "research";
  extractedAt: string;
}

export interface DocumentExtractionRequest {
  documentContent: string;
  documentType: "incorporation" | "registration" | "profile" | "org_chart" | "policy";
  filename: string;
  organizationId?: string;
  userId?: string;
}

export interface WebsiteExtractionRequest {
  url: string;
  htmlContent?: string;
  organizationId?: string;
  userId?: string;
}

export interface ResearchRequest {
  companyName: string;
  industry?: string;
  headquarters?: string;
}

class CompanyDataExtractionService {
  async extractFromDocument(
    request: DocumentExtractionRequest
  ): Promise<ExtractedCompanyData> {
    const { documentContent, documentType, filename, organizationId, userId } =
      request;

    // Sanitize user-supplied values to prevent prompt injection
    const safeDocumentType = documentType.replace(/[^\w_-]/g, "");
    const safeFilename = filename.replace(/[\r\n\t`$]/g, " ").substring(0, 200);
    const truncatedContent = documentContent.substring(0, 15000);

    const guardrailCheck = await aiGuardrailsService.checkGuardrails(
      truncatedContent,
      null,
      {
        requestId: crypto.randomUUID(),
        organizationId,
        userId,
        modelProvider: "openai",
        modelName: "gpt-5.4",
      }
    );

    if (!guardrailCheck.allowed) {
      logger.warn("Document extraction blocked by AI guardrails", {
        filename: safeFilename,
        action: guardrailCheck.action,
        severity: guardrailCheck.severity,
        contentCategories: guardrailCheck.contentCategories,
      });
      return {
        confidence: 0,
        source: "document",
        extractedAt: new Date().toISOString(),
      };
    }

    const sanitizedDocumentContent =
      guardrailCheck.sanitizedPrompt ?? truncatedContent;

    const prompt = `You are an expert at extracting structured company information from documents.

Document Type: ${safeDocumentType}
Filename: ${safeFilename}

Extract the following information if present:
- Company name
- Industry/sector
- Headquarters location
- Legal entity type
- Key personnel (CEO, CFO, CTO, CISO, etc. with names and emails if available)
- Department structure
- Total employees
- Products and services
- Geographic operations (countries, offices)
- Contact information

Document Content:
${sanitizedDocumentContent}

Respond with a JSON object containing the extracted data. Use null for fields not found.
Only include fields where data was actually found in the document.

JSON Response:`;

    try {
      const response = await aiOrchestrator.generateContent({
        prompt,
        model: "gpt-5.4",
        temperature: 0.2,
        maxTokens: 2000,
      });

      if (response.result.content) {
        const cleanedContent = response.result.content
          .replace(/```json\n?/g, "")
          .replace(/```\n?/g, "")
          .trim();

        const parsed = JSON.parse(cleanedContent);

        return {
          ...parsed,
          confidence: 0.8,
          source: "document",
          extractedAt: new Date().toISOString(),
        };
      }
    } catch (error) {
      logger.error("Document extraction failed:", error);
    }

    return {
      confidence: 0,
      source: "document",
      extractedAt: new Date().toISOString(),
    };
  }

  async extractFromWebsite(
    request: WebsiteExtractionRequest
  ): Promise<ExtractedCompanyData> {
    const { url, htmlContent, organizationId, userId } = request;

    let contentToAnalyze = htmlContent;

    if (!contentToAnalyze) {
      try {
        contentToAnalyze = await this.fetchWebsiteHtml(url);
      } catch (error) {
        logger.error("Failed to fetch website content:", error);
        return {
          websiteUrl: url,
          confidence: 0,
          source: "website",
          extractedAt: new Date().toISOString(),
        };
      }
    }

    const textContent = this.extractTextFromHtml(contentToAnalyze);
    const truncatedText = textContent.substring(0, 20000);

    const guardrailCheck = await aiGuardrailsService.checkGuardrails(
      truncatedText,
      null,
      {
        requestId: crypto.randomUUID(),
        organizationId,
        userId,
        modelProvider: "openai",
        modelName: "gpt-5.4",
      }
    );

    if (!guardrailCheck.allowed) {
      logger.warn("Website extraction blocked by AI guardrails", {
        url,
        action: guardrailCheck.action,
        severity: guardrailCheck.severity,
        contentCategories: guardrailCheck.contentCategories,
      });
      return {
        websiteUrl: url,
        confidence: 0,
        source: "website",
        extractedAt: new Date().toISOString(),
      };
    }

    const sanitizedWebsiteContent =
      guardrailCheck.sanitizedPrompt ?? truncatedText;

    const prompt = `You are an expert at extracting company information from website content.

Website URL: ${url}

Extract the following information if present:
- Company name
- Industry/sector
- Headquarters location
- Key personnel (executives, leadership team)
- Products and services offered
- Customer segments (B2B, B2C, Government, Enterprise, SMB)
- Geographic operations (countries, offices)
- Contact information
- Any security or compliance certifications mentioned

Website Content:
${sanitizedWebsiteContent}

Respond with a JSON object containing the extracted data. Use null for fields not found.
Only include fields where data was actually found on the website.

JSON Response:`;

    try {
      const response = await aiOrchestrator.generateContent({
        prompt,
        model: "gpt-5.4",
        temperature: 0.2,
        maxTokens: 2000,
      });

      if (response.result.content) {
        const cleanedContent = response.result.content
          .replace(/```json\n?/g, "")
          .replace(/```\n?/g, "")
          .trim();

        const parsed = JSON.parse(cleanedContent);

        return {
          ...parsed,
          websiteUrl: url,
          confidence: 0.7,
          source: "website",
          extractedAt: new Date().toISOString(),
        };
      }
    } catch (error) {
      logger.error("Website extraction failed:", error);
    }

    return {
      websiteUrl: url,
      confidence: 0,
      source: "website",
      extractedAt: new Date().toISOString(),
    };
  }

  private async fetchWebsiteHtml(url: string): Promise<string> {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      WEBSITE_FETCH_TIMEOUT_MS
    );

    try {
      const response = await safeFetch(
        url,
        {
          headers: {
            "User-Agent": "Mozilla/5.0 (compatible; ComplianceBot/1.0)",
          },
          signal: controller.signal,
        },
        { strictMode: false }
      );

      if (response.ok === false) {
        await response.body?.cancel?.().catch(() => undefined);
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }

      const contentLengthHeader = response.headers?.get?.("content-length");
      if (contentLengthHeader) {
        const declaredSize = Number(contentLengthHeader);
        if (
          Number.isFinite(declaredSize) &&
          declaredSize > MAX_WEBSITE_BODY_BYTES
        ) {
          controller.abort();
          await response.body?.cancel?.().catch(() => undefined);
          throw new Error(
            `Website response exceeds maximum allowed size of ${MAX_WEBSITE_BODY_BYTES} bytes`
          );
        }
      }

      if (response.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;

            totalBytes += value.byteLength;
            if (totalBytes > MAX_WEBSITE_BODY_BYTES) {
              controller.abort();
              await reader.cancel().catch(() => undefined);
              throw new Error(
                `Website response exceeded maximum allowed size of ${MAX_WEBSITE_BODY_BYTES} bytes`
              );
            }
            chunks.push(value);
          }
        } finally {
          reader.releaseLock();
        }

        return Buffer.concat(chunks).toString("utf8");
      }

      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > MAX_WEBSITE_BODY_BYTES) {
        throw new Error(
          `Website response exceeded maximum allowed size of ${MAX_WEBSITE_BODY_BYTES} bytes`
        );
      }
      return text;
    } catch (error: any) {
      if (error?.name === "AbortError") {
        throw new Error(
          `Website request timed out after ${WEBSITE_FETCH_TIMEOUT_MS / 1000}s`
        );
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }

  async researchCompany(request: ResearchRequest): Promise<ExtractedCompanyData> {
    const { companyName, industry, headquarters } = request;

    const prompt = `You are a business intelligence expert. Based on your knowledge, provide information about this company.

Company Name: ${companyName}
${industry ? `Industry: ${industry}` : ""}
${headquarters ? `Known Location: ${headquarters}` : ""}

Provide the following information based on what you know about this company:
- Full company name and any parent/subsidiary relationships
- Industry classification
- Headquarters and key office locations
- Known leadership/executives (CEO, CTO, CISO if public company or well-known)
- Main products and services
- Customer segments
- Geographic operations
- Any known compliance certifications (SOC 2, ISO 27001, FedRAMP, etc.)
- Company size estimate if known

IMPORTANT: Only provide information you are confident about. Mark uncertain information as such.
If this is a small/unknown company, acknowledge that and provide minimal data.

Respond with a JSON object containing the data. Include a "dataQuality" field indicating:
- "high" for well-known public companies with verified information
- "medium" for known companies with some public information  
- "low" for less known companies where data may be limited
- "unknown" if you have no reliable information about this company

JSON Response:`;

    try {
      const response = await aiOrchestrator.generateContent({
        prompt,
        model: "gpt-5.4",
        temperature: 0.3,
        maxTokens: 2000,
      });

      if (response.result.content) {
        const cleanedContent = response.result.content
          .replace(/```json\n?/g, "")
          .replace(/```\n?/g, "")
          .trim();

        const parsed = JSON.parse(cleanedContent);
        const dataQuality = parsed.dataQuality || "unknown";

        const confidenceMap = new Map<string, number>([
          ["high", 0.9],
          ["medium", 0.6],
          ["low", 0.4],
          ["unknown", 0.2],
        ]);

        return {
          ...parsed,
          confidence: confidenceMap.get(String(dataQuality)) || 0.3,
          source: "research",
          extractedAt: new Date().toISOString(),
        };
      }
    } catch (error) {
      logger.error("Company research failed:", error);
    }

    return {
      companyName,
      confidence: 0,
      source: "research",
      extractedAt: new Date().toISOString(),
    };
  }

  mergeExtractedData(
    existing: Partial<ExtractedCompanyData>,
    newData: ExtractedCompanyData
  ): ExtractedCompanyData {
    const mergedBase: Partial<ExtractedCompanyData> = {
      ...existing,
      confidence: Math.max(existing.confidence || 0, newData.confidence),
      source: newData.source,
      extractedAt: newData.extractedAt,
    };
    const mergedMap = new Map<string, unknown>(Object.entries(mergedBase));

    for (const [key, value] of Object.entries(newData)) {
      if (value !== null && value !== undefined) {
        const existingValue = mergedMap.get(key);

        if (!existingValue) {
          mergedMap.set(key, value);
        } else if (
          typeof value === "object" &&
          value !== null &&
          !Array.isArray(value) &&
          typeof existingValue === "object" &&
          existingValue !== null &&
          !Array.isArray(existingValue)
        ) {
          mergedMap.set(key, {
            ...(existingValue as Record<string, unknown>),
            ...(value as Record<string, unknown>),
          });
        } else if (Array.isArray(value) && Array.isArray(existingValue)) {
          const uniqueItems = new Map();
          [...existingValue, ...value].forEach((item) => {
            const itemKey = typeof item === "object" ? JSON.stringify(item) : item;
            uniqueItems.set(itemKey, item);
          });
          mergedMap.set(key, Array.from(uniqueItems.values()));
        }
      }
    }

    return Object.fromEntries(mergedMap) as unknown as ExtractedCompanyData;
  }

  private extractTextFromHtml(html: string): string {
    const text = html
      .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<nav[^>]*>[\s\S]*?<\/nav>/gi, "")
      .replace(/<footer[^>]*>[\s\S]*?<\/footer>/gi, "")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, " ")
      .trim();

    return text;
  }
}

export const companyDataExtractionService = new CompanyDataExtractionService();
