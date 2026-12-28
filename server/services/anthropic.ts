import Anthropic from '@anthropic-ai/sdk';
import { type CompanyProfile, type RepositoryFinding } from "@shared/schema";
import { logger } from "../utils/logger";
import { getAnthropicClient } from "./aiClients";
import { circuitBreakers } from "../utils/circuitBreaker";

/*
 * Anthropic model IDs.
 * Primary (default)  : claude-sonnet-4-6
 * Heavy / Fallback   : claude-opus-4-6
 */
const DEFAULT_MODEL_STR = process.env.ANTHROPIC_PRIMARY_MODEL || "claude-sonnet-4-6";
const OPUS_MODEL = process.env.ANTHROPIC_FALLBACK_MODEL || "claude-opus-4-6";

/**
 * Strip markdown code fences (```json ... ``` or ``` ... ```) and parse JSON cleanly (EHR-15).
 */
function parseClaudeJson<T>(rawText: string): T {
  let cleaned = rawText.trim();
  const fencedMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fencedMatch && fencedMatch[1]) {
    cleaned = fencedMatch[1].trim();
  }
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }
  return JSON.parse(cleaned) as T;
}

export interface DocumentTemplate {
  title: string;
  description: string;
  category: string;
  priority: number;
}

export async function generateDocumentWithClaude(
  template: DocumentTemplate,
  companyProfile: CompanyProfile,
  framework: string,
  repositoryFindings?: RepositoryFinding[],
  requestedModel?: string
): Promise<string> {
  const systemPrompt = `You are a cybersecurity compliance expert specializing in ${framework}. Generate comprehensive, professional compliance documentation that meets industry standards and regulatory requirements.

The document should be:
- Detailed and actionable with specific implementation steps
- Tailored to the company's profile, industry, and technical environment
- Fully compliant with ${framework} standards and latest 2024 requirements
- Professional in tone with executive-level clarity
- Include measurable objectives, controls, and success criteria
- Contain specific timelines and responsible parties
- Address modern cybersecurity challenges and cloud environments

The document must comply with ${framework} standards and include specific, actionable guidance that ${companyProfile.companyName} can implement immediately.
Ensure all variables are properly filled out, using markdown formatting for headers, lists, and tables.

${repositoryFindings && repositoryFindings.length > 0 ? `
CRITICAL CODEBASE TELEMETRY CONTEXT:
The following findings were extracted directly from the company's codebase. You MUST incorporate these specific technical realities into the document where relevant. Do not invent generic examples if actual telemetry is provided here:
${repositoryFindings.map(f => `- [${f.controlId}]: ${f.summary} (Confidence: ${f.confidenceLevel})\n  Details: ${f.details ? JSON.stringify(f.details) : 'None'}`).join('\n')}
` : ''}

Company Profile Context:
- Company: ${companyProfile.companyName}
- Industry: ${companyProfile.industry}
- Size: ${companyProfile.companySize} employees
- Headquarters: ${companyProfile.headquarters}
- Cloud Infrastructure: ${companyProfile.cloudInfrastructure.join(', ')}
- Data Classification: ${companyProfile.dataClassification}
- Business Applications: ${companyProfile.businessApplications}
- Security Posture: Standard
- Compliance Frameworks: ${companyProfile.complianceFrameworks.join(', ') || 'New to compliance'}

Document Requirements:
- Title: ${template.title}
- Category: ${template.category}
- Framework: ${framework}
- Target Audience: ${template.category.includes('Policy') ? 'All employees and stakeholders' : 'Technical and security teams'}

Generate a complete, professional document with the following structure:
1. Executive Summary (for leadership understanding)
2. Purpose and Scope (clear boundaries and applicability)
3. Policy/Procedure Statement (core requirements)
4. Roles and Responsibilities (specific job functions)
5. Implementation Guidelines (step-by-step procedures)
6. Technical Controls and Safeguards (security measures)
7. Compliance Requirements and Metrics (measurable outcomes)
8. Monitoring and Review Procedures (ongoing management)
9. Training and Awareness Requirements (human factors)
10. Related Documents and References (supporting materials)
11. Appendices (technical details, forms, checklists)

Format as a structured document with clear headings, numbered sections, and professional formatting suitable for enterprise use.`;

  const userPrompt = `Generate the ${template.title} document for ${companyProfile.companyName} based on ${framework} requirements. Ensure the content is specific to their ${companyProfile.industry} industry and ${companyProfile.companySize} company size. Include practical implementation guidance that considers their current use of ${companyProfile.cloudInfrastructure.join(' and ')} infrastructure.`;

  try {
    const selectedModel = requestedModel || DEFAULT_MODEL_STR;
    const message = await getAnthropicClient().messages.create({
      max_tokens: 4000,
      messages: [
        { 
          role: 'user', 
          content: [
            { type: 'text', text: systemPrompt },
            { type: 'text', text: userPrompt }
          ]
        }
      ],
      model: selectedModel,
    });

    const content = message.content[0];
    if (content.type === 'text') {
      return content.text;
    }
    
    throw new Error('Unexpected response format from Claude');
  } catch (error) {
    logger.error("Error generating document with Claude:", error);
    throw new Error(`Failed to generate document with Claude: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

export async function analyzeDocumentQuality(
  content: string,
  framework: string,
  requestedModel?: string
): Promise<{
  score: number;
  feedback: string;
  suggestions: string[];
}> {
  const systemPrompt = `You are a compliance quality assessor specializing in ${framework} documentation. Analyze the provided document and provide a quality score (1-100) along with specific feedback and improvement suggestions.

Evaluation Criteria:
- Completeness: All required sections and elements present
- Accuracy: Technically correct and framework-compliant
- Clarity: Clear, understandable language for target audience
- Actionability: Specific, implementable guidance
- Professional Quality: Enterprise-ready formatting and tone
- Risk Coverage: Comprehensive risk identification and mitigation
- Measurability: Clear metrics and success criteria

Respond in JSON format with:
{
  "score": number (1-100),
  "feedback": "detailed assessment explanation",
  "suggestions": ["specific improvement recommendation 1", "recommendation 2", ...]
}`;

  try {
    const selectedModel = requestedModel || DEFAULT_MODEL_STR;
    const message = await circuitBreakers.anthropic.execute(() =>
      getAnthropicClient().messages.create({
        max_tokens: 1000,
        messages: [
          { 
            role: 'user', 
            content: [
              { type: 'text', text: systemPrompt },
              { type: 'text', text: `Analyze this ${framework} document:\n\n${content}` }
            ]
          }
        ],
        model: selectedModel,
      })
    );

    const responseContent = message.content[0];
    if (responseContent.type === 'text') {
      const analysis = parseClaudeJson<{ score?: number; feedback?: string; suggestions?: string[] }>(
        responseContent.text
      );
      const parsedScore = typeof analysis.score === 'number' && Number.isFinite(analysis.score)
        ? analysis.score
        : 75;
      return {
        score: Math.max(1, Math.min(100, parsedScore)),
        feedback: analysis.feedback || 'Quality assessment completed.',
        suggestions: Array.isArray(analysis.suggestions) ? analysis.suggestions : []
      };
    }
    
    throw new Error('Unexpected response format from Claude');
  } catch (error) {
    logger.error("Error analyzing document quality:", error);
    return {
      score: 75,
      feedback: "Quality analysis unavailable due to service error.",
      suggestions: ["Manual review recommended"]
    };
  }
}

export async function generateComplianceInsights(
  companyProfile: CompanyProfile,
  framework: string,
  requestedModel?: string
): Promise<{
  riskScore: number;
  keyRisks: string[];
  recommendations: string[];
  priorityActions: string[];
}> {
  const systemPrompt = `You are a cybersecurity risk analyst specializing in ${framework} compliance. Analyze the company profile and provide risk assessment and strategic recommendations.

Company Analysis Context:
- Industry: ${companyProfile.industry}
- Size: ${companyProfile.companySize}
- Infrastructure: ${companyProfile.cloudInfrastructure.join(', ')}
- Data Classification: ${companyProfile.dataClassification}
- Current Frameworks: ${companyProfile.complianceFrameworks.join(', ') || 'None'}

Provide analysis in JSON format:
{
  "riskScore": number (1-100, higher = more risk),
  "keyRisks": ["risk 1", "risk 2", ...],
  "recommendations": ["recommendation 1", "recommendation 2", ...],
  "priorityActions": ["action 1", "action 2", ...]
}`;

  try {
    const selectedModel = requestedModel || DEFAULT_MODEL_STR;
    const message = await circuitBreakers.anthropic.execute(() =>
      getAnthropicClient().messages.create({
        max_tokens: 1000,
        messages: [
          {
            role: 'user',
            content: systemPrompt
          }
        ],
        model: selectedModel,
      })
    );

    const responseContent = message.content[0];
    if (responseContent.type === 'text') {
      const insights = parseClaudeJson<{
        riskScore?: number;
        keyRisks?: string[];
        recommendations?: string[];
        priorityActions?: string[];
      }>(responseContent.text);
      const parsedRisk = typeof insights.riskScore === 'number' && Number.isFinite(insights.riskScore)
        ? insights.riskScore
        : 50;
      return {
        riskScore: Math.max(1, Math.min(100, parsedRisk)),
        keyRisks: Array.isArray(insights.keyRisks) ? insights.keyRisks : [],
        recommendations: Array.isArray(insights.recommendations) ? insights.recommendations : [],
        priorityActions: Array.isArray(insights.priorityActions) ? insights.priorityActions : []
      };
    }

    throw new Error('Unexpected response format from Claude');
  } catch (error) {
    logger.error("Error generating compliance insights:", error);
    return {
      riskScore: 50,
      keyRisks: ["Analysis unavailable"],
      recommendations: ["Manual assessment recommended"],
      priorityActions: ["Contact compliance expert"]
    };
  }
}

export async function generateContentWithClaude(
  prompt: string,
  requestedModel?: string
): Promise<string> {
  try {
    const selectedModel = requestedModel || DEFAULT_MODEL_STR;
    const message = await getAnthropicClient().messages.create({
      max_tokens: 2000,
      messages: [
        {
          role: 'user',
          content: prompt
        }
      ],
      model: selectedModel,
    });

    const content = message.content[0];
    if (content.type === 'text') {
      return content.text;
    }

    throw new Error('Unexpected response format from Claude');
  } catch (error) {
    logger.error("Error generating content with Claude:", error);
    throw new Error(`Failed to generate content with Claude: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

export { DEFAULT_MODEL_STR, OPUS_MODEL };