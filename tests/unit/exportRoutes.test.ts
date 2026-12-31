import express from 'express';
import request from 'supertest';
import { PDFDocument } from 'pdf-lib';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const storageMock = vi.hoisted(() => ({
  createCompanyProfile: vi.fn(),
  createDocument: vi.fn(),
}));

const getCompanyProfileWithOrgCheckMock = vi.hoisted(() => vi.fn());
const documentTemplateGenerateMock = vi.hoisted(() => vi.fn());
const documentTemplateLogUsageMock = vi.hoisted(() => vi.fn());
const modelRouteMock = vi.hoisted(() => vi.fn());
const promptRenderMock = vi.hoisted(() => vi.fn());
const checkBudgetMock = vi.hoisted(() => vi.fn());
const recordUsageMock = vi.hoisted(() => vi.fn());
const classifyOutputMock = vi.hoisted(() => vi.fn());
const metadataAuditRecordMock = vi.hoisted(() => vi.fn());
const checkGuardrailsMock = vi.hoisted(() => vi.fn());
const openAICreateMock = vi.hoisted(() => vi.fn());
const anthropicCreateMock = vi.hoisted(() => vi.fn());
const generateWithGeminiMock = vi.hoisted(() => vi.fn());
const auditLogActionMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock('../../server/storage', () => ({
  storage: storageMock,
}));

vi.mock('../../server/replitAuth', () => ({
  isAuthenticated: (_req: any, _res: any, next: any) => next(),
  getRequiredUserId: () => 'user-export-1',
  getUserId: () => 'user-export-1',
}));

vi.mock('../../server/middleware/multiTenant', () => ({
  requireOrganization: (req: any, _res: any, next: any) => {
    req.organizationId = req.organizationId ?? 'org-export-1';
    next();
  },
  getCompanyProfileWithOrgCheck: getCompanyProfileWithOrgCheckMock,
}));

vi.mock('../../server/services/documentTemplates', () => ({
  DocumentTemplateService: {
    generateDocument: documentTemplateGenerateMock,
    logTemplateUsage: documentTemplateLogUsageMock,
  },
}));

vi.mock('../../server/services/modelRoutingPolicyService', () => ({
  modelRoutingPolicyService: {
    route: modelRouteMock,
  },
}));

vi.mock('../../server/services/promptTemplateRegistry', () => ({
  promptTemplateRegistry: {
    renderTemplate: promptRenderMock,
  },
}));

vi.mock('../../server/services/aiUsageAccountingService', () => ({
  aiUsageAccountingService: {
    checkBudget: checkBudgetMock,
    recordUsage: recordUsageMock,
  },
}));

vi.mock('../../server/services/aiOutputClassificationService', () => ({
  aiOutputClassificationService: {
    classify: classifyOutputMock,
  },
}));

vi.mock('../../server/services/aiMetadataAuditService', () => ({
  aiMetadataAuditService: {
    record: metadataAuditRecordMock,
  },
}));

vi.mock('../../server/services/aiGuardrailsService', () => ({
  aiGuardrailsService: {
    checkGuardrails: checkGuardrailsMock,
  },
}));

vi.mock('../../server/services/aiClients', () => ({
  getOpenAIClient: () => ({
    chat: {
      completions: {
        create: openAICreateMock,
      },
    },
  }),
  getAnthropicClient: () => ({
    messages: {
      create: anthropicCreateMock,
    },
  }),
}));

vi.mock('../../server/services/gemini', () => ({
  generateContentWithGemini: generateWithGeminiMock,
}));

vi.mock('../../server/services/auditService', () => ({
  auditService: {
    logAction: auditLogActionMock,
    logAuditEvent: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../../server/utils/logger', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { registerExportRoutes } from '../../server/routes/export';
import { AI_MODELS } from '../../server/services/aiModels';

function createExportApp() {
  const app = express();
  app.use(express.json());
  const router = express.Router();
  registerExportRoutes(router);
  app.use('/api', router);
  return app;
}

describe('Export Routes (server/routes/export.ts)', () => {
  const app = createExportApp();

  beforeEach(() => {
    vi.clearAllMocks();

    storageMock.createCompanyProfile.mockResolvedValue({ id: 'profile-auto-1' });
    storageMock.createDocument.mockImplementation(async (doc: any) => ({
      id: 'doc-saved-1',
      ...doc,
    }));
    getCompanyProfileWithOrgCheckMock.mockResolvedValue({ authorized: true });

    modelRouteMock.mockReturnValue({ selectedModel: AI_MODELS.OPENAI.primary });
    promptRenderMock.mockReturnValue({
      key: 'export_generation',
      version: '1.0.0',
      prompt: 'Rendered prompt',
    });
    checkBudgetMock.mockResolvedValue({ allowed: true });
    checkGuardrailsMock.mockResolvedValue({ allowed: true });
    classifyOutputMock.mockReturnValue({ sensitivity: 'internal' });
    recordUsageMock.mockResolvedValue({ totalTokens: 450, estimatedCostUsd: 0.01 });
    metadataAuditRecordMock.mockResolvedValue(undefined);

    openAICreateMock.mockResolvedValue({
      choices: [{ message: { content: '# OpenAI Policy\nGenerated content' } }],
      usage: { prompt_tokens: 100, completion_tokens: 200 },
    });
    anthropicCreateMock.mockResolvedValue({
      content: [{ type: 'text', text: '# Anthropic Policy\nClaude content' }],
      usage: { input_tokens: 90, output_tokens: 180 },
    });
    generateWithGeminiMock.mockResolvedValue('# Gemini Policy\nGemini content');
  });

  describe('POST /api/export-document', () => {
    it('generates a valid binary PDF with pdf-lib supporting headings, unicode, wrapping, and multi-page pagination', async () => {
      const longUnspacedToken = 'A'.repeat(140);
      const repeatedBody = Array.from(
        { length: 65 },
        (_, i) =>
          `Line ${i + 1}: \u201CSecurity\u201D \u2014 \u2022 policy item with emoji \u{1F680} and details about compliance controls.`
      ).join('\n');
      const content = [
        '# Top Heading',
        '',
        '## Section Two',
        '### Subsection Three',
        longUnspacedToken,
        repeatedBody,
      ].join('\n');

      const res = await request(app)
        .post('/api/export-document')
        .send({
          content,
          format: 'pdf',
          filename: 'iso-27001-policy.pdf',
        })
        .buffer(true)
        .parse((resStream, cb) => {
          const chunks: Buffer[] = [];
          resStream.on('data', (chunk: Buffer) => chunks.push(chunk));
          resStream.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .expect(200);

      expect(res.headers['content-type']).toContain('application/pdf');
      expect(res.headers['content-disposition']).toBe('attachment; filename="iso-27001-policy.pdf"');
      expect(res.headers['x-content-type-options']).toBe('nosniff');

      const pdfBuffer = res.body as Buffer;
      expect(Buffer.isBuffer(pdfBuffer)).toBe(true);
      expect(pdfBuffer.subarray(0, 5).toString('ascii')).toBe('%PDF-');

      const loaded = await PDFDocument.load(pdfBuffer);
      expect(loaded.getPageCount()).toBeGreaterThanOrEqual(2);
      expect(loaded.getTitle()).toBe('iso-27001-policy');
    });

    it('exports markdown, txt, json, and XSS-escaped HTML with sanitized filenames', async () => {
      const mdRes = await request(app)
        .post('/api/export-document')
        .send({ content: '# Hello\nBody text', format: 'markdown' })
        .expect(200);
      expect(mdRes.headers['content-type']).toContain('text/markdown');
      expect(mdRes.headers['content-disposition']).toMatch(/attachment; filename="document-.*\.md"/);
      expect(mdRes.text).toBe('# Hello\nBody text');

      const txtRes = await request(app)
        .post('/api/export-document')
        .send({ content: 'Plain text export', format: 'txt', filename: 'notes.txt' })
        .expect(200);
      expect(txtRes.headers['content-type']).toContain('text/plain');
      expect(txtRes.text).toBe('Plain text export');

      const jsonRes = await request(app)
        .post('/api/export-document')
        .send({ content: 'Structured body', format: 'json', filename: 'report.json' })
        .expect(200);
      expect(jsonRes.headers['content-type']).toContain('application/json');
      const parsed = JSON.parse(jsonRes.text);
      expect(parsed.title).toBe('report.json');
      expect(parsed.content).toBe('Structured body');
      expect(typeof parsed.exportedAt).toBe('string');

      const htmlRes = await request(app)
        .post('/api/export-document')
        .send({
          content: '# Safe Title\n<script>alert("xss")</script>',
          format: 'html',
          filename: '../../<evil>"report.html',
        })
        .expect(200);
      expect(htmlRes.headers['content-type']).toContain('text/html');
      expect(htmlRes.headers['content-disposition']).toBe('attachment; filename="_evil__report.html"');
      expect(htmlRes.text).toContain("default-src 'none'; style-src 'unsafe-inline';");
      expect(htmlRes.text).toContain('<h3>Safe Title</h3>');
      expect(htmlRes.text).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
      expect(htmlRes.text).not.toContain('<script>alert');
    });

    it('generates a valid binary Office Open XML .docx document with ZIP PK magic bytes', async () => {
      const content = [
        '# Access Control Policy',
        '',
        '## Scope',
        '- Applies to all production environments',
        '* Reviewed annually by InfoSec',
        '### Enforcement',
        'All personnel must follow least-privilege access standards.',
      ].join('\n');

      const res = await request(app)
        .post('/api/export-document')
        .send({
          content,
          format: 'docx',
          filename: 'soc2-access-policy.docx',
        })
        .buffer(true)
        .parse((resStream, cb) => {
          const chunks: Buffer[] = [];
          resStream.on('data', (chunk: Buffer) => chunks.push(chunk));
          resStream.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .expect(200);

      expect(res.headers['content-type']).toContain(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      );
      expect(res.headers['content-disposition']).toBe(
        'attachment; filename="soc2-access-policy.docx"'
      );
      expect(res.headers['x-content-type-options']).toBe('nosniff');

      const docxBuffer = res.body as Buffer;
      expect(Buffer.isBuffer(docxBuffer)).toBe(true);
      expect(docxBuffer.length).toBeGreaterThan(500);
      expect(docxBuffer.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))).toBe(true);
    });

    it('returns 400 VALIDATION_ERROR for unsupported formats and invalid schema payloads', async () => {
      const rtfRes = await request(app)
        .post('/api/export-document')
        .send({ content: 'Policy content', format: 'rtf' })
        .expect(400);
      expect(rtfRes.body.success).toBe(false);
      expect(rtfRes.body.error.code).toBe('VALIDATION_ERROR');

      const exeRes = await request(app)
        .post('/api/export-document')
        .send({ content: 'Policy content', format: 'exe' })
        .expect(400);
      expect(exeRes.body.success).toBe(false);
      expect(exeRes.body.error.code).toBe('VALIDATION_ERROR');
    });
  });

  describe('POST /api/save-document', () => {
    it('auto-creates a company profile when companyProfileId is omitted and saves the document', async () => {
      const res = await request(app)
        .post('/api/save-document')
        .send({
          title: 'Access Control Policy',
          content: '# Access Control',
          framework: 'ISO27001',
        })
        .expect(200);

      expect(res.body.success).toBe(true);
      expect(storageMock.createCompanyProfile).toHaveBeenCalledWith(
        expect.objectContaining({
          organizationId: 'org-export-1',
          createdBy: 'user-export-1',
        })
      );
      expect(storageMock.createDocument).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Access Control Policy',
          framework: 'ISO27001',
          category: 'general',
          status: 'draft',
          companyProfileId: 'profile-auto-1',
          organizationId: 'org-export-1',
        })
      );
    });

    it('validates existing companyProfileId organization ownership and returns 404 when unauthorized', async () => {
      getCompanyProfileWithOrgCheckMock.mockResolvedValueOnce({ authorized: true });
      await request(app)
        .post('/api/save-document')
        .send({
          title: 'SOC 2 Policy',
          content: 'Body',
          framework: 'SOC2',
          category: 'security',
          companyProfileId: 'profile-existing-1',
        })
        .expect(200);
      expect(storageMock.createCompanyProfile).not.toHaveBeenCalled();

      getCompanyProfileWithOrgCheckMock.mockResolvedValueOnce({ authorized: false });
      const forbiddenRes = await request(app)
        .post('/api/save-document')
        .send({
          title: 'SOC 2 Policy',
          content: 'Body',
          framework: 'SOC2',
          companyProfileId: 'profile-other-org',
        })
        .expect(404);
      expect(forbiddenRes.body.error.code).toBe('NOT_FOUND');
    });
  });

  describe('POST /api/generate-document', () => {
    const basePayload = {
      framework: 'SOC2',
      documentType: 'Information Security Policy',
      companyProfile: {
        name: 'Acme Security Inc.',
        industry: 'FinTech',
        size: 'Mid-Market',
      },
    };

    it('handles deterministic template generation and surfaces template validation errors', async () => {
      documentTemplateGenerateMock.mockReturnValueOnce({
        success: true,
        content: '# Rendered Template Content',
      });

      const okRes = await request(app)
        .post('/api/generate-document')
        .send({
          ...basePayload,
          templateId: 'tpl-soc2-isp',
          variables: { companyName: 'Acme Security Inc.' },
        })
        .expect(200);

      expect(okRes.body.success).toBe(true);
      expect(okRes.body.data.templateBased).toBe(true);
      expect(okRes.body.data.content).toBe('# Rendered Template Content');
      expect(documentTemplateLogUsageMock).toHaveBeenCalledWith('tpl-soc2-isp', 'SOC2');

      documentTemplateGenerateMock.mockReturnValueOnce({
        success: false,
        errors: ['Missing required variable: owner'],
      });

      const errRes = await request(app)
        .post('/api/generate-document')
        .send({
          ...basePayload,
          templateId: 'tpl-soc2-isp',
          variables: {},
        })
        .expect(400);
      expect(errRes.body.error.code).toBe('TEMPLATE_ERROR');
    });

    it('rejects unsupported selectedModel values with 400 VALIDATION_ERROR', async () => {
      const res = await request(app)
        .post('/api/generate-document')
        .send({
          ...basePayload,
          selectedModel: 'unsupported-model-v9',
        })
        .expect(400);

      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(res.body.error.message).toContain("Unsupported model 'unsupported-model-v9'");
    });

    it('routes auto model through modelRoutingPolicyService to OpenAI and records governance metadata', async () => {
      const res = await request(app)
        .post('/api/generate-document')
        .send(basePayload)
        .expect(200);

      expect(modelRouteMock).toHaveBeenCalledWith(
        expect.objectContaining({
          requestedModel: 'auto',
          operation: 'export_generation',
          framework: 'SOC2',
        })
      );
      expect(openAICreateMock).toHaveBeenCalledWith(
        expect.objectContaining({ model: AI_MODELS.OPENAI.primary })
      );
      expect(recordUsageMock).toHaveBeenCalledTimes(1);
      expect(metadataAuditRecordMock).toHaveBeenCalledTimes(1);
      expect(res.body.data.model).toBe(AI_MODELS.OPENAI.primary);
      expect(res.body.data.content).toContain('# OpenAI Policy');
    });

    it('dispatches explicit Anthropic and Google selectedModel requests to the matching provider', async () => {
      const claudeRes = await request(app)
        .post('/api/generate-document')
        .send({
          ...basePayload,
          selectedModel: AI_MODELS.ANTHROPIC.primary,
        })
        .expect(200);
      expect(anthropicCreateMock).toHaveBeenCalledWith(
        expect.objectContaining({ model: AI_MODELS.ANTHROPIC.primary })
      );
      expect(claudeRes.body.data.model).toBe(AI_MODELS.ANTHROPIC.primary);
      expect(claudeRes.body.data.content).toContain('Claude content');

      const geminiRes = await request(app)
        .post('/api/generate-document')
        .send({
          ...basePayload,
          model: AI_MODELS.GOOGLE.primary,
        })
        .expect(200);
      expect(generateWithGeminiMock).toHaveBeenCalledWith(
        expect.any(String),
        { model: AI_MODELS.GOOGLE.primary }
      );
      expect(geminiRes.body.data.model).toBe(AI_MODELS.GOOGLE.primary);
      expect(geminiRes.body.data.content).toContain('Gemini content');
    });

    it('enforces AI usage budget (429) and pre/post-generation guardrails (422)', async () => {
      checkBudgetMock.mockResolvedValueOnce({ allowed: false, reason: 'Monthly cap reached' });
      const budgetRes = await request(app)
        .post('/api/generate-document')
        .send(basePayload)
        .expect(429);
      expect(budgetRes.body.error.code).toBe('AI_BUDGET_EXCEEDED');

      checkGuardrailsMock.mockResolvedValueOnce({
        allowed: false,
        severity: 'high',
        contentCategories: ['prompt_injection'],
      });
      const preBlocked = await request(app)
        .post('/api/generate-document')
        .send(basePayload)
        .expect(422);
      expect(preBlocked.body.error.code).toBe('AI_GUARDRAIL_BLOCKED');

      checkGuardrailsMock
        .mockResolvedValueOnce({ allowed: true, sanitizedPrompt: 'safe system' })
        .mockResolvedValueOnce({ allowed: true, sanitizedPrompt: 'safe user' })
        .mockResolvedValueOnce({
          allowed: false,
          severity: 'high',
          contentCategories: ['secret_leak'],
        });
      const postBlocked = await request(app)
        .post('/api/generate-document')
        .send(basePayload)
        .expect(422);
      expect(postBlocked.body.error.code).toBe('AI_OUTPUT_BLOCKED');
    });
  });
});
