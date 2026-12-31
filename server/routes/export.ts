import { Router, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { Document as DocxDocument, HeadingLevel, Packer, Paragraph, TextRun } from 'docx';
import { storage } from '../storage';
import { isAuthenticated, getRequiredUserId } from '../replitAuth';
import {
  exportDocumentRequestSchema,
  saveDocumentRequestSchema,
  generateDocumentRequestSchema,
} from '../validation/requestSchemas';
import {
  secureHandler,
  validateInput,
  ValidationError,
  AppError,
  NotFoundError,
  getClientIp,
} from '../utils/errorHandling';
import {
  type MultiTenantRequest,
  requireOrganization,
  getCompanyProfileWithOrgCheck,
} from '../middleware/multiTenant';
import { promptTemplateRegistry } from '../services/promptTemplateRegistry';
import { aiUsageAccountingService } from '../services/aiUsageAccountingService';
import { aiOutputClassificationService } from '../services/aiOutputClassificationService';
import { aiMetadataAuditService } from '../services/aiMetadataAuditService';
import { modelRoutingPolicyService } from '../services/modelRoutingPolicyService';
import { AI_MODELS } from '../services/aiModels';
import { aiGuardrailsService } from '../services/aiGuardrailsService';

const CONTENT_TYPES = new Map<string, string>([
  ['pdf', 'application/pdf'],
  ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['txt', 'text/plain; charset=utf-8'],
  ['html', 'text/html; charset=utf-8'],
  ['json', 'application/json; charset=utf-8'],
  ['md', 'text/markdown; charset=utf-8'],
  ['markdown', 'text/markdown; charset=utf-8'],
]);

const ALLOWED_GENERATION_MODELS: ReadonlySet<string> = new Set([
  'auto',
  AI_MODELS.OPENAI.primary,
  AI_MODELS.OPENAI.fallback,
  AI_MODELS.ANTHROPIC.primary,
  AI_MODELS.ANTHROPIC.fallback,
  AI_MODELS.GOOGLE.primary,
  AI_MODELS.GOOGLE.fallback,
]);

function getContentType(format: string): string {
  return CONTENT_TYPES.get(format.toLowerCase()) || 'application/octet-stream';
}

function getProviderForModel(model: string): 'openai' | 'anthropic' | 'gemini' {
  if (
    model.startsWith('claude-') ||
    model === AI_MODELS.ANTHROPIC.primary ||
    model === AI_MODELS.ANTHROPIC.fallback
  ) {
    return 'anthropic';
  }
  if (
    model.startsWith('gemini-') ||
    model === AI_MODELS.GOOGLE.primary ||
    model === AI_MODELS.GOOGLE.fallback
  ) {
    return 'gemini';
  }
  return 'openai';
}

/**
 * Strip characters outside WinAnsi encoding so pdf-lib standard fonts never throw.
 */
function toWinAnsiSafeText(raw: string): string {
  return raw
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2022/g, '*')
    .replace(/\u00A0/g, ' ')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
}

function wrapTextToWidth(
  text: string,
  maxWidth: number,
  measureWidth: (str: string) => number
): string[] {
  const safe = toWinAnsiSafeText(text);
  if (safe.length === 0) return [''];
  if (measureWidth(safe) <= maxWidth) return [safe];

  const words = safe.split(/\s+/);
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (measureWidth(candidate) <= maxWidth) {
      current = candidate;
      continue;
    }

    if (current) {
      lines.push(current);
      current = '';
    }

    if (measureWidth(word) <= maxWidth) {
      current = word;
    } else {
      // Break overly long unspaced tokens cleanly
      let chunk = '';
      for (const ch of word) {
        if (measureWidth(chunk + ch) > maxWidth && chunk.length > 0) {
          lines.push(chunk);
          chunk = ch;
        } else {
          chunk += ch;
        }
      }
      current = chunk;
    }
  }

  if (current) {
    lines.push(current);
  }
  return lines.length > 0 ? lines : [''];
}

/**
 * Generate a real binary PDF document from markdown/plain text content using pdf-lib (BE-M05).
 */
async function generatePdfBuffer(title: string, content: string): Promise<Buffer> {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle(toWinAnsiSafeText(title));
  pdfDoc.setCreator('CyberDocGen Platform');
  pdfDoc.setCreationDate(new Date());

  const regularFont = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const pageWidth = 612; // US Letter
  const pageHeight = 792;
  const marginX = 50;
  const marginTop = 55;
  const marginBottom = 55;
  const maxWidth = pageWidth - marginX * 2;

  let page = pdfDoc.addPage([pageWidth, pageHeight]);
  let cursorY = pageHeight - marginTop;

  const ensureSpace = (neededHeight: number) => {
    if (cursorY - neededHeight < marginBottom) {
      page = pdfDoc.addPage([pageWidth, pageHeight]);
      cursorY = pageHeight - marginTop;
    }
  };

  // Document title header
  const titleLines = wrapTextToWidth(title, maxWidth, (s) => boldFont.widthOfTextAtSize(s, 18));
  for (const line of titleLines) {
    ensureSpace(24);
    page.drawText(line, {
      x: marginX,
      y: cursorY,
      size: 18,
      font: boldFont,
      color: rgb(0.1, 0.14, 0.22),
    });
    cursorY -= 24;
  }

  // Subtitle / generated date
  ensureSpace(22);
  page.drawText(toWinAnsiSafeText(`Generated by CyberDocGen on ${new Date().toISOString().split('T')[0]}`), {
    x: marginX,
    y: cursorY,
    size: 9,
    font: regularFont,
    color: rgb(0.4, 0.45, 0.5),
  });
  cursorY -= 20;

  // Render content line by line with markdown heading awareness
  const rawLines = String(content).split(/\r?\n/);
  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      cursorY -= 8;
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2];
      const fontSize = level === 1 ? 15 : level === 2 ? 13 : 11.5;
      const lineHeight = fontSize + 6;
      cursorY -= 6;
      const wrapped = wrapTextToWidth(headingText, maxWidth, (s) =>
        boldFont.widthOfTextAtSize(s, fontSize)
      );
      for (const line of wrapped) {
        ensureSpace(lineHeight);
        page.drawText(line, {
          x: marginX,
          y: cursorY,
          size: fontSize,
          font: boldFont,
          color: rgb(0.12, 0.16, 0.24),
        });
        cursorY -= lineHeight;
      }
      continue;
    }

    const bodyFontSize = 10.5;
    const bodyLineHeight = 15;
    const wrapped = wrapTextToWidth(rawLine, maxWidth, (s) =>
      regularFont.widthOfTextAtSize(s, bodyFontSize)
    );
    for (const line of wrapped) {
      ensureSpace(bodyLineHeight);
      page.drawText(line, {
        x: marginX,
        y: cursorY,
        size: bodyFontSize,
        font: regularFont,
        color: rgb(0.15, 0.15, 0.15),
      });
      cursorY -= bodyLineHeight;
    }
  }

  // Stamp page numbers in footer
  const pages = pdfDoc.getPages();
  pages.forEach((p, idx) => {
    const footerText = `Page ${idx + 1} of ${pages.length}`;
    const footerWidth = regularFont.widthOfTextAtSize(footerText, 8.5);
    p.drawText(footerText, {
      x: (pageWidth - footerWidth) / 2,
      y: 28,
      size: 8.5,
      font: regularFont,
      color: rgb(0.45, 0.45, 0.45),
    });
  });

  const pdfBytes = await pdfDoc.save();
  return Buffer.from(pdfBytes);
}

const DOCX_HEADING_LEVELS = new Map<number, (typeof HeadingLevel)[keyof typeof HeadingLevel]>([
  [1, HeadingLevel.HEADING_1],
  [2, HeadingLevel.HEADING_2],
  [3, HeadingLevel.HEADING_3],
  [4, HeadingLevel.HEADING_4],
  [5, HeadingLevel.HEADING_5],
  [6, HeadingLevel.HEADING_6],
]);

/**
 * Generate a native Office Open XML (.docx) binary buffer from markdown/plain text content.
 */
async function generateDocxBuffer(title: string, content: string): Promise<Buffer> {
  const children: Paragraph[] = [
    new Paragraph({
      heading: HeadingLevel.TITLE,
      spacing: { after: 120 },
      children: [new TextRun({ text: title, bold: true })],
    }),
    new Paragraph({
      spacing: { after: 240 },
      children: [
        new TextRun({
          text: `Generated by CyberDocGen on ${new Date().toISOString().split('T')[0]}`,
          italics: true,
          size: 18,
          color: '667085',
        }),
      ],
    }),
  ];

  const rawLines = String(content).split(/\r?\n/);
  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      children.push(new Paragraph({ text: '', spacing: { after: 80 } }));
      continue;
    }

    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2];
      children.push(
        new Paragraph({
          heading: DOCX_HEADING_LEVELS.get(level) ?? HeadingLevel.HEADING_3,
          spacing: { before: 160, after: 100 },
          children: [new TextRun({ text: headingText, bold: true })],
        })
      );
      continue;
    }

    const bulletMatch = trimmed.match(/^[-*]\s+(.+)$/);
    if (bulletMatch) {
      children.push(
        new Paragraph({
          bullet: { level: 0 },
          spacing: { after: 80 },
          children: [new TextRun({ text: bulletMatch[1] })],
        })
      );
      continue;
    }

    children.push(
      new Paragraph({
        spacing: { after: 120 },
        children: [new TextRun({ text: rawLine })],
      })
    );
  }

  const doc = new DocxDocument({
    creator: 'CyberDocGen Platform',
    title,
    sections: [
      {
        properties: {},
        children,
      },
    ],
  });

  return Packer.toBuffer(doc);
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeExportFilename(rawName: string, fallbackExt: string): string {
  const base = rawName.split('/').pop()?.split('\\').pop() || `document.${fallbackExt}`;
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '');
  return cleaned.slice(0, 180) || `document.${fallbackExt}`;
}

export function registerExportRoutes(router: Router) {
  /**
   * Export document (SEC-H09: requires authentication, HTML-escapes filename & content, sanitizes Content-Disposition)
   */
  router.post(
    '/export-document',
    isAuthenticated,
    validateInput(exportDocumentRequestSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { content, format, filename } = req.body;
      const normalizedFormat = String(format).toLowerCase();

      const fileExt = normalizedFormat === 'markdown' ? 'md' : normalizedFormat;
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const rawFilename = filename || `document-${timestamp}.${fileExt}`;
      const exportFilename = sanitizeExportFilename(rawFilename, fileExt);

      res.setHeader('Content-Type', getContentType(normalizedFormat));
      res.setHeader('Content-Disposition', `attachment; filename="${exportFilename}"`);
      res.setHeader('X-Content-Type-Options', 'nosniff');

      if (normalizedFormat === 'pdf') {
        const pdfTitle = filename ? filename.replace(/\.[^.]+$/, '') : 'Compliance Document';
        const pdfBuffer = await generatePdfBuffer(pdfTitle, content);
        res.send(pdfBuffer);
        return;
      }

      if (normalizedFormat === 'docx') {
        const docxTitle = filename ? filename.replace(/\.[^.]+$/, '') : 'Compliance Document';
        const docxBuffer = await generateDocxBuffer(docxTitle, content);
        res.send(docxBuffer);
        return;
      }

      if (normalizedFormat === 'json') {
        res.send(
          JSON.stringify(
            {
              title: filename || 'Compliance Document',
              exportedAt: new Date().toISOString(),
              content,
            },
            null,
            2
          )
        );
        return;
      }

      if (normalizedFormat === 'html') {
        const safeTitle = escapeHtml(filename || 'Compliance Document');
        const safeRenderedBody = escapeHtml(content)
          .split(/\r?\n/)
          .map((line) => {
            const headingMatch = line.match(/^#{1,6}\s+(.+)$/);
            if (headingMatch) {
              return `<h3>${headingMatch[1]}</h3>`;
            }
            return line;
          })
          .join('<br>\n');

        const htmlContent = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
    <title>${safeTitle}</title>
    <style>
        body { font-family: Arial, sans-serif; line-height: 1.6; margin: 40px; }
        h1, h2, h3 { color: #333; }
        h1 { border-bottom: 2px solid #333; padding-bottom: 10px; }
        .header { text-align: center; margin-bottom: 40px; }
        .footer { margin-top: 40px; font-size: 0.9em; color: #666; }
    </style>
</head>
<body>
    <div class="header">
        <h1>${safeTitle}</h1>
        <p>Generated on ${escapeHtml(new Date().toLocaleDateString())}</p>
    </div>
    <div class="content">
        ${safeRenderedBody}
    </div>
    <div class="footer">
        <p>Generated by CyberDocGen Platform</p>
    </div>
</body>
</html>`;
        res.send(htmlContent);
      } else {
        res.send(content);
      }
    })
  );

  /**
   * Save document to storage
   */
  router.post(
    '/save-document',
    isAuthenticated,
    requireOrganization,
    validateInput(saveDocumentRequestSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const { title, content, framework, category, companyProfileId } = req.body;
      const organizationId = req.organizationId!;
      const userId = getRequiredUserId(req);

      let finalCompanyProfileId = companyProfileId;

      if (!finalCompanyProfileId) {
        const systemProfile = await storage.createCompanyProfile({
          organizationId,
          companyName: 'Company Profile',
          industry: 'General',
          companySize: 'Small',
          headquarters: 'N/A',
          dataClassification: 'internal',
          businessApplications: 'Auto-generated profile for standalone documents',
          createdBy: userId,
        });
        finalCompanyProfileId = systemProfile.id;
      } else {
        const { authorized } = await getCompanyProfileWithOrgCheck(finalCompanyProfileId, organizationId);
        if (!authorized) {
          throw new NotFoundError('Company profile not found');
        }
      }

      const documentData = {
        title,
        content,
        framework,
        category: category || 'general',
        status: 'draft' as const,
        companyProfileId: finalCompanyProfileId,
        createdBy: userId,
        organizationId,
      };

      const savedDocument = await storage.createDocument(documentData);

      res.json({
        success: true,
        data: savedDocument,
      });
    }, { audit: { action: 'create', entityType: 'document' } })
  );

  /**
   * Generate document using AI (CMP-C01: enforces pre- and post-generation AI guardrails)
   */
  router.post(
    '/generate-document',
    isAuthenticated,
    requireOrganization,
    validateInput(generateDocumentRequestSchema),
    secureHandler(async (req: MultiTenantRequest, res: Response, _next: NextFunction) => {
      const {
        framework,
        companyProfile,
        documentType,
        templateId,
        variables,
        selectedModel: callerSelectedModel,
        model: callerModel,
      } = req.body;
      const userId = getRequiredUserId(req);
      const organizationId = req.organizationId!;
      const requestId = req.requestId || crypto.randomUUID();
      const ipAddress = getClientIp(req);

      const { DocumentTemplateService } = await import('../services/documentTemplates');

      if (templateId && variables) {
        const result = DocumentTemplateService.generateDocument(templateId, variables);

        if (!result.success) {
          throw new AppError('Template validation failed', 400, 'TEMPLATE_ERROR', result.errors);
        }

        DocumentTemplateService.logTemplateUsage(templateId, framework);

        res.json({
          success: true,
          data: {
            framework,
            documentType,
            content: result.content,
            templateBased: true,
            templateId,
          },
        });
        return;
      }

      const rawRequestedModel = callerSelectedModel ?? callerModel ?? 'auto';
      if (!ALLOWED_GENERATION_MODELS.has(rawRequestedModel)) {
        throw new ValidationError(
          `Unsupported model '${rawRequestedModel}'. Allowed models: ${Array.from(ALLOWED_GENERATION_MODELS).join(', ')}`
        );
      }

      const selectedModel =
        rawRequestedModel === 'auto'
          ? modelRoutingPolicyService.route({
              requestedModel: 'auto',
              operation: 'export_generation',
              framework,
              templateCategory: documentType,
            }).selectedModel
          : rawRequestedModel;
      const modelProvider = getProviderForModel(selectedModel);
      const promptTemplate = promptTemplateRegistry.renderTemplate('export_generation', {
        framework,
        documentType,
      });
      const budgetCheck = await aiUsageAccountingService.checkBudget({
        userId,
        organizationId,
        actionType: 'export_generation',
        model: selectedModel,
        prompt: promptTemplate.prompt,
        expectedResponseTokens: 3000,
      });
      if (!budgetCheck.allowed) {
        throw new AppError('AI usage budget exceeded for this organization', 429, 'AI_BUDGET_EXCEEDED', {
          reason: budgetCheck.reason,
        });
      }

      const systemPrompt = `You are a cybersecurity compliance expert. Generate a comprehensive ${documentType} document for ${framework} compliance framework for the company: ${companyProfile.name} (Industry: ${companyProfile.industry}, Size: ${companyProfile.size}).

Create a professional, enterprise-ready document that meets the latest 2025 compliance standards. Include:
1. Executive Summary
2. Purpose and Scope
3. Policy/Procedure Statements
4. Roles and Responsibilities
5. Implementation Guidelines
6. Technical Controls
7. Compliance Requirements
8. Monitoring and Review
9. Training Requirements
10. Related Documents

Format with clear headings, numbered sections, and actionable guidance.`;
      const userPrompt = `Generate a detailed ${documentType} document for ${framework} compliance.`;
      const combinedPrompt = `${systemPrompt}\n\n${userPrompt}`;

      // CMP-C01: Pre-generation AI guardrails (prompt shield + PII/PHI redaction)
      const [systemGuardrail, userGuardrail] = await Promise.all([
        aiGuardrailsService.checkGuardrails(systemPrompt, null, {
          userId,
          organizationId,
          requestId,
          modelProvider,
          modelName: selectedModel,
          ipAddress,
        }),
        aiGuardrailsService.checkGuardrails(userPrompt, null, {
          userId,
          organizationId,
          requestId,
          modelProvider,
          modelName: selectedModel,
          ipAddress,
        }),
      ]);
      if (!systemGuardrail.allowed || !userGuardrail.allowed) {
        const blocked = !systemGuardrail.allowed ? systemGuardrail : userGuardrail;
        throw new AppError(
          'Document generation request blocked by AI safety guardrails',
          422,
          'AI_GUARDRAIL_BLOCKED',
          { severity: blocked.severity, categories: blocked.contentCategories }
        );
      }

      const safeSystemPrompt = systemGuardrail.sanitizedPrompt ?? systemPrompt;
      const safeUserPrompt = userGuardrail.sanitizedPrompt ?? userPrompt;

      let rawGeneratedContent = '';
      let providerUsage: unknown;

      if (modelProvider === 'anthropic') {
        const { getAnthropicClient } = await import('../services/aiClients');
        const anthropic = getAnthropicClient();
        const response = await anthropic.messages.create({
          model: selectedModel,
          max_tokens: 3000,
          system: safeSystemPrompt,
          messages: [{ role: 'user', content: safeUserPrompt }],
        });
        const firstTextBlock = Array.isArray(response.content)
          ? response.content.find((block) => block.type === 'text')
          : undefined;
        rawGeneratedContent =
          firstTextBlock && firstTextBlock.type === 'text' ? firstTextBlock.text : '';
        providerUsage = response.usage;
      } else if (modelProvider === 'gemini') {
        const { generateContentWithGemini } = await import('../services/gemini');
        rawGeneratedContent = await generateContentWithGemini(
          `${safeSystemPrompt}\n\n${safeUserPrompt}`,
          { model: selectedModel }
        );
      } else {
        const { getOpenAIClient } = await import('../services/aiClients');
        const openai = getOpenAIClient();
        const response = await openai.chat.completions.create({
          model: selectedModel,
          messages: [
            { role: 'system', content: safeSystemPrompt },
            { role: 'user', content: safeUserPrompt },
          ],
          max_completion_tokens: 3000,
        });
        rawGeneratedContent = response.choices?.[0]?.message?.content ?? '';
        providerUsage = response.usage;
      }

      // CMP-C01: Post-generation AI guardrails check
      const postGuardrail = await aiGuardrailsService.checkGuardrails(
        combinedPrompt,
        rawGeneratedContent,
        {
          userId,
          organizationId,
          requestId,
          modelProvider,
          modelName: selectedModel,
          ipAddress,
        }
      );
      if (!postGuardrail.allowed) {
        throw new AppError(
          'Generated document output blocked by AI safety guardrails',
          422,
          'AI_OUTPUT_BLOCKED',
          { severity: postGuardrail.severity, categories: postGuardrail.contentCategories }
        );
      }

      const generatedContent = postGuardrail.sanitizedResponse ?? rawGeneratedContent;
      const outputClassification = aiOutputClassificationService.classify(generatedContent);
      const governanceUsage = await aiUsageAccountingService.recordUsage({
        userId,
        organizationId,
        actionType: 'export_generation',
        model: selectedModel,
        prompt: combinedPrompt,
        response: generatedContent,
        purposeDescription: `Generate export-ready ${documentType} for ${framework}`,
        dataUsed: ['company_profile', 'framework'],
        aiContribution: 'full',
        humanOversight: true,
      });
      await aiMetadataAuditService.record({
        actionType: 'export_generation',
        model: selectedModel,
        userId,
        organizationId,
        requestId,
        promptTemplateKey: promptTemplate.key,
        promptTemplateVersion: promptTemplate.version,
        outputClassification,
        usage: governanceUsage,
        metadata: {
          framework,
          documentType,
        },
      });

      res.json({
        success: true,
        data: {
          framework,
          documentType,
          content: generatedContent,
          templateBased: false,
          model: selectedModel,
          usage: providerUsage,
          governanceUsage,
        },
      });
    }, { audit: { action: 'create', entityType: 'generatedDocument' } })
  );
}
