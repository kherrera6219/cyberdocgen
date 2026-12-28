/**
 * OpenAPI 3.1 Specification Configuration
 *
 * Supports pre-built OpenAPI JSON artifacts in production CJS bundles,
 * falling back to swagger-jsdoc in source/development environments with
 * an isolated (non-persistent) YAML compatibility shim.
 */

import fs from 'fs';
import path from 'path';
import swaggerJsdoc from 'swagger-jsdoc';
import YAML from 'yaml';
import { getRuntimeConfig } from './runtime';
import { logger } from '../utils/logger';

const actualDirname = typeof __dirname !== 'undefined'
  ? __dirname
  : path.join(process.cwd(), 'server', 'config');

function resolveServerUrl(): string {
  try {
    const runtimeBase = getRuntimeConfig().server.baseUrl?.trim();
    if (runtimeBase) {
      return runtimeBase;
    }
  } catch {
    // Fallback below if runtime config is unavailable during isolated build/import
  }
  const port = process.env.PORT || '5000';
  return process.env.BASE_URL?.trim() || `http://localhost:${port}`;
}

const baseDefinition: NonNullable<swaggerJsdoc.Options['definition']> = {
  openapi: '3.1.0',
  info: {
    title: 'CyberDocGen API',
    version: process.env.npm_package_version || '2.4.0',
    description: `
Enterprise Compliance Management System API

CyberDocGen provides a comprehensive API for managing compliance documents,
gap analysis, AI-powered document generation, and enterprise security features.

## Authentication

Most endpoints require authentication. Use the \`/api/auth\` endpoints to obtain
a session cookie, then include it in subsequent requests along with the \`X-CSRF-Token\`
header for state-changing requests.

## Error Responses

All errors follow a consistent format:

\`\`\`json
{
  "success": false,
  "error": {
    "code": "ERROR_CODE",
    "message": "Human-readable error description",
    "requestId": "uuid"
  }
}
\`\`\`
    `.trim(),
    contact: {
      name: 'CyberDocGen Support',
      email: 'support@cyberdocgen.com',
    },
    license: {
      name: 'Proprietary',
    },
  },
  servers: [
    {
      url: resolveServerUrl(),
      description: process.env.NODE_ENV === 'production' ? 'Production' : 'Development',
    },
  ],
  tags: [
    { name: 'Authentication', description: 'User authentication and session management' },
    { name: 'MFA', description: 'Multi-factor authentication setup and verification' },
    { name: 'Enterprise Auth', description: 'Enterprise SSO and SAML authentication' },
    { name: 'Organizations', description: 'Organization and team management' },
    { name: 'Company Profiles', description: 'Company profile information and settings' },
    { name: 'Documents', description: 'Document creation, management, and versioning' },
    { name: 'AI', description: 'AI-powered document generation and analysis' },
    { name: 'Gap Analysis', description: 'Compliance gap analysis and remediation tracking' },
    { name: 'Templates', description: 'Document templates and frameworks' },
    { name: 'Generation Jobs', description: 'Background document generation jobs' },
    { name: 'Approvals', description: 'Document approval workflows' },
    { name: 'Export', description: 'Document export in various formats' },
    { name: 'Analytics', description: 'Usage analytics and reporting' },
    { name: 'Audit Trail', description: 'Comprehensive audit logging' },
    { name: 'Storage', description: 'File storage and retrieval' },
    { name: 'Cloud Integration', description: 'Google Drive and OneDrive integration' },
    { name: 'Admin', description: 'Administrative operations (admin only)' },
    { name: 'Health', description: 'System health and monitoring' },
  ],
  components: {
    securitySchemes: {
      cookieAuth: {
        type: 'apiKey',
        in: 'cookie',
        name: 'connect.sid',
        description: 'Session cookie obtained from /api/login or /api/auth/enterprise/login',
      },
      // Alias retained so legacy @openapi annotations referencing sessionAuth remain valid
      sessionAuth: {
        type: 'apiKey',
        in: 'cookie',
        name: 'connect.sid',
        description: 'Alias for cookieAuth session cookie',
      },
      csrfToken: {
        type: 'apiKey',
        in: 'header',
        name: 'X-CSRF-Token',
        description: 'CSRF token obtained from /api/csrf-token',
      },
    },
    schemas: {
      Error: {
        type: 'object',
        properties: {
          success: { type: 'boolean', example: false },
          error: {
            type: 'object',
            properties: {
              code: { type: 'string', description: 'Machine-readable error code' },
              message: { type: 'string', description: 'Human-readable error message' },
              requestId: { type: 'string', description: 'Correlation request ID' },
              details: { type: 'object', description: 'Optional structured details' },
            },
            required: ['code', 'message'],
          },
        },
      },
      User: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          email: { type: 'string', format: 'email' },
          name: { type: 'string' },
          role: { type: 'string', enum: ['admin', 'user', 'viewer', 'auditor'] },
          mfaEnabled: { type: 'boolean' },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
      Document: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          title: { type: 'string' },
          content: { type: 'string' },
          type: { type: 'string', enum: ['policy', 'procedure', 'guideline', 'standard', 'other'] },
          framework: { type: 'string' },
          status: { type: 'string', enum: ['draft', 'review', 'approved', 'published', 'archived'] },
          version: { type: 'integer' },
          organizationId: { type: 'string', format: 'uuid' },
          createdBy: { type: 'string', format: 'uuid' },
          createdAt: { type: 'string', format: 'date-time' },
          updatedAt: { type: 'string', format: 'date-time' },
        },
      },
      GapAnalysisResult: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          framework: { type: 'string' },
          overallScore: { type: 'number', minimum: 0, maximum: 100 },
          gaps: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                controlId: { type: 'string' },
                description: { type: 'string' },
                severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
                recommendation: { type: 'string' },
              },
            },
          },
          createdAt: { type: 'string', format: 'date-time' },
        },
      },
      HealthCheck: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: ['healthy', 'degraded', 'unhealthy'] },
          timestamp: { type: 'string', format: 'date-time' },
          uptime: { type: 'number', description: 'Uptime in milliseconds' },
          version: { type: 'string' },
          checks: { type: 'object' },
        },
      },
    },
    responses: {
      UnauthorizedError: {
        description: 'Authentication required',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' },
          },
        },
      },
      ForbiddenError: {
        description: 'Insufficient permissions',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' },
          },
        },
      },
      NotFoundError: {
        description: 'Resource not found',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' },
          },
        },
      },
      ValidationError: {
        description: 'Validation error',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' },
          },
        },
      },
      RateLimitError: {
        description: 'Rate limit exceeded',
        content: {
          'application/json': {
            schema: { $ref: '#/components/schemas/Error' },
          },
        },
      },
    },
  },
  security: [
    {
      cookieAuth: [],
      csrfToken: [],
    },
  ],
};

const options: swaggerJsdoc.Options = {
  definition: baseDefinition,
  apis: [
    path.join(actualDirname, '../routes.ts'),
    path.join(actualDirname, '../routes/**/*.ts'),
  ],
};

function loadPrebuiltOpenApiSpec(): Record<string, unknown> | null {
  const candidates = [
    path.resolve(actualDirname, 'openapi.json'),
    path.resolve(actualDirname, '../openapi.json'),
    path.resolve(process.cwd(), 'dist', 'openapi.json'),
  ];

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        const raw = fs.readFileSync(candidate, 'utf8');
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        parsed.servers = [
          {
            url: resolveServerUrl(),
            description: process.env.NODE_ENV === 'production' ? 'Production' : 'Development',
          },
        ];
        return parsed;
      }
    } catch (err) {
      logger.warn('Failed to load prebuilt OpenAPI spec', { candidate, error: err });
    }
  }
  return null;
}

/**
 * Run swagger-jsdoc while temporarily scoping the YAML compatibility shim
 * so global YAML parsing (e.g. OSCAL YAML) is never left mutated (CFG-13, API-03).
 */
function generateSwaggerSpecSafely(): Record<string, unknown> {
  const prebuilt = loadPrebuiltOpenApiSpec();
  if (prebuilt) {
    return prebuilt;
  }

  const yamlAny = YAML as unknown as Record<string, unknown>;
  const hadDefaultOptions = Object.prototype.hasOwnProperty.call(yamlAny, 'defaultOptions');
  const prevDefaultOptions = yamlAny.defaultOptions;
  const originalParseDocument = YAML.parseDocument;

  try {
    if (!hadDefaultOptions || yamlAny.defaultOptions === undefined) {
      yamlAny.defaultOptions = {};
    }

    yamlAny.parseDocument = function (...args: Parameters<typeof YAML.parseDocument>) {
      const parsed = originalParseDocument.apply(YAML, args) as unknown as Record<string, unknown> | null;
      if (parsed) {
        if (!parsed.anchors) {
          parsed.anchors = { getNames: () => [] };
        } else if (typeof (parsed.anchors as Record<string, unknown>).getNames !== 'function') {
          (parsed.anchors as Record<string, unknown>).getNames = () => [];
        }
      }
      return parsed;
    };

    const generated = swaggerJsdoc(options) as Record<string, unknown>;
    return generated || { ...baseDefinition, paths: {} };
  } catch (err) {
    logger.warn('Failed to generate swaggerSpec via swagger-jsdoc; returning base OpenAPI definition', {
      error: err instanceof Error ? err.message : String(err),
    });
    return { ...baseDefinition, paths: {} };
  } finally {
    yamlAny.parseDocument = originalParseDocument;
    if (hadDefaultOptions) {
      yamlAny.defaultOptions = prevDefaultOptions;
    } else {
      delete yamlAny.defaultOptions;
    }
  }
}

export const swaggerSpec = generateSwaggerSpecSafely();
