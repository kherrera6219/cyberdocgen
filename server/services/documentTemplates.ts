import { logger } from '../utils/logger';
import { z } from 'zod';
import type { CompanyProfile } from '@shared/schema';
import {
  createDynamicVariableSchema,
  generateFromTemplateSchema,
  templateListQuerySchema,
  extractTemplateVariables,
  validateTemplateStructure,
  type TemplateGenerationResult,
  type SimpleTemplateVariableConfig
} from '../validation/templateSchemas';
import type { DocumentTemplate, TemplateVariable } from './types';

// Import Modularized Templates
import { ISO27001Templates, AdditionalISO27001Templates, ExtendedISO27001Templates } from './documentTemplates/iso27001/index';
import { SOC2Templates, AdditionalSOC2OperationalTemplates, ExtendedSOC2Templates } from './documentTemplates/soc2/index';
import { FedRAMPLowTemplates, FedRAMPModerateTemplates, FedRAMPHighTemplates, FedRAMPCoreTemplates, FedRAMPAttachmentTemplates } from './documentTemplates/fedramp/index';
import { NISTTemplates } from './documentTemplates/nist/index';
import { OperationalTemplates, CertificationDocumentTemplates } from './documentTemplates/operational/index';

// Re-export types for backward compatibility or external use
export type { DocumentTemplate, TemplateVariable };
// Export individual template sets if needed (though usually accessed via service/AllDocumentTemplates)
export { ISO27001Templates, AdditionalISO27001Templates, ExtendedISO27001Templates };
export { SOC2Templates, AdditionalSOC2OperationalTemplates, ExtendedSOC2Templates };
export { FedRAMPLowTemplates, FedRAMPModerateTemplates, FedRAMPHighTemplates, FedRAMPCoreTemplates, FedRAMPAttachmentTemplates };
export { NISTTemplates };
export { OperationalTemplates, CertificationDocumentTemplates };

// Master template registry with complete template sets
export const AllDocumentTemplates: Record<string, DocumentTemplate[]> = {
  'ISO27001': [...ISO27001Templates, ...AdditionalISO27001Templates, ...ExtendedISO27001Templates],
  'SOC2': [...SOC2Templates, ...ExtendedSOC2Templates, ...AdditionalSOC2OperationalTemplates],
  'FedRAMP-Low': [...FedRAMPLowTemplates, ...FedRAMPCoreTemplates, ...FedRAMPAttachmentTemplates],
  'FedRAMP-Moderate': [...FedRAMPModerateTemplates, ...FedRAMPCoreTemplates, ...FedRAMPAttachmentTemplates],
  'FedRAMP-High': [...FedRAMPHighTemplates, ...FedRAMPCoreTemplates, ...FedRAMPAttachmentTemplates],
  'NIST-800-53': NISTTemplates,
  'General': OperationalTemplates,
  'Certification': CertificationDocumentTemplates
};

const TEMPLATE_PLACEHOLDER_OPEN = '{{';
const TEMPLATE_PLACEHOLDER_CLOSE = '}}';

const templateEntries = Object.entries(AllDocumentTemplates);

function getTemplatesForFramework(framework: string): DocumentTemplate[] {
  const match = templateEntries.find(([name]) => name === framework);
  return match ? match[1] : [];
}

function replaceTemplateToken(content: string, key: string, value: string): string {
  const token = `${TEMPLATE_PLACEHOLDER_OPEN}${key}${TEMPLATE_PLACEHOLDER_CLOSE}`;
  return content.split(token).join(value);
}

function formatListField(value: unknown): string {
  if (Array.isArray(value)) {
    const items = value.map((v) => String(v).trim()).filter(Boolean);
    return items.join(', ');
  }
  if (typeof value === 'string') {
    return value.trim();
  }
  return '';
}

/**
 * Shared company-profile to template-variable mapper (QUAL-02, QUAL-14).
 * Uses real CompanyProfile fields when present and emits explicit [TO BE COMPLETED]
 * placeholders instead of fabricated infrastructure/role assertions.
 */
export function buildDocumentTemplateVariables(
  companyProfile: Partial<CompanyProfile> & Record<string, any>
): Record<string, any> {
  const placeholder = '[TO BE COMPLETED]';
  const today = new Date().toISOString().split('T')[0];
  const nextReview = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

  const infraString = formatListField(companyProfile.cloudInfrastructure);
  const appsString = formatListField(companyProfile.businessApplications);
  const frameworksString = formatListField(companyProfile.complianceFrameworks);
  const regionsString = formatListField(
    companyProfile.dataResidencyRegions || companyProfile.operatingRegions || companyProfile.locations
  );

  const companyName = (companyProfile.companyName || '').trim() || placeholder;
  const industry = (companyProfile.industry || '').trim() || placeholder;
  const companySize = (companyProfile.companySize || '').trim() || placeholder;
  const headquarters = (companyProfile.headquarters || '').trim() || placeholder;
  const dataClassification = (companyProfile.dataClassification || '').trim() || placeholder;

  const approvedBy =
    (companyProfile.executiveSponsor ||
      companyProfile.securityOfficer ||
      companyProfile.cisoName ||
      '').trim() || placeholder;
  const documentOwner =
    (companyProfile.complianceOwner ||
      companyProfile.documentOwner ||
      companyProfile.securityContact ||
      '').trim() || placeholder;
  const dataCenters =
    regionsString ||
    (infraString ? `${infraString} (${placeholder} — specify regions)` : placeholder);
  const remoteLocations =
    (companyProfile.remoteWorkPolicy || companyProfile.remoteLocations || '').trim() || placeholder;
  const businessUnits =
    formatListField(companyProfile.businessUnits) || placeholder;
  const departments =
    formatListField(companyProfile.departments) || placeholder;
  const thirdPartyServices =
    formatListField(companyProfile.thirdPartyVendors || companyProfile.subProcessors) || placeholder;
  const informationSystems = appsString || placeholder;
  const networks =
    formatListField(companyProfile.networkArchitecture || companyProfile.networks) || placeholder;
  const mobileDevices =
    (companyProfile.endpointManagement || companyProfile.mobileDevices || '').trim() || placeholder;
  const exclusions =
    (companyProfile.scopeExclusions || companyProfile.exclusions || '').trim() || placeholder;
  const legalRequirements =
    frameworksString ||
    formatListField(companyProfile.regulatoryRequirements) ||
    placeholder;

  return {
    company_name: companyName,
    companyName,
    industry,
    company_size: companySize,
    companySize,
    primary_locations: headquarters,
    headquarters,
    cloud_infrastructure: infraString || placeholder,
    cloudInfrastructure: infraString || placeholder,
    data_classification: dataClassification,
    dataClassification,
    business_applications: appsString || placeholder,
    businessApplications: appsString || placeholder,

    approval_date: today,
    approvalDate: today,
    effective_date: today,
    effectiveDate: today,
    next_review_date: nextReview,
    nextReviewDate: nextReview,

    approved_by: approvedBy,
    approvedBy,
    document_owner: documentOwner,
    documentOwner,
    version: '1.0.0',

    data_centers: dataCenters,
    dataCenters,
    remote_locations: remoteLocations,
    remoteLocations,
    business_units: businessUnits,
    businessUnits,
    departments,
    third_party_services: thirdPartyServices,
    thirdPartyServices,
    information_systems: informationSystems,
    informationSystems,
    networks,
    cloud_services: infraString || placeholder,
    cloudServices: infraString || placeholder,
    mobile_devices: mobileDevices,
    mobileDevices,
    exclusions,
    legal_requirements: legalRequirements,
    legalRequirements,
  };
}

// Template management functions
export class DocumentTemplateService {
  static buildDocumentTemplateVariables(
    companyProfile: Partial<CompanyProfile> & Record<string, any>
  ): Record<string, any> {
    return buildDocumentTemplateVariables(companyProfile);
  }
  
  // Get templates by framework
  static getTemplatesByFramework(framework: string): DocumentTemplate[] {
    return getTemplatesForFramework(framework);
  }

  // Get template by ID
  static getTemplateById(templateId: string): DocumentTemplate | null {
    for (const [, templates] of templateEntries) {
      const template = templates.find(t => t.id === templateId);
      if (template) return template;
    }
    return null;
  }

  // Get required templates for a framework
  static getRequiredTemplates(framework: string): DocumentTemplate[] {
    const templates = this.getTemplatesByFramework(framework);
    return templates.filter(t => t.required);
  }

  // Get templates by category
  static getTemplatesByCategory(framework: string, category: string): DocumentTemplate[] {
    const templates = this.getTemplatesByFramework(framework);
    return templates.filter(t => t.category === category);
  }

  // Validate template variables
  static validateTemplateVariables(templateId: string, variables: Record<string, any>): {
    valid: boolean;
    errors: string[];
  } {
    const template = this.getTemplateById(templateId);
    if (!template) {
      return { valid: false, errors: ['Template not found'] };
    }

    const errors: string[] = [];
    const providedVariables = new Map(Object.entries(variables));
    
    // Check if templateVariables exists
    if (template.templateVariables) {
      for (const [key, config] of Object.entries(template.templateVariables)) {
        const providedValue = providedVariables.get(key);
        if (config.required && !providedValue) {
          errors.push(`Required variable '${config.label}' is missing`);
        }
        
        if (providedValue && config.type === 'select' && config.options) {
          if (!config.options.includes(String(providedValue))) {
            errors.push(`Invalid value for '${config.label}'. Must be one of: ${config.options.join(', ')}`);
          }
        }
      }
    }

    return {
      valid: errors.length === 0,
      errors
    };
  }

  // Generate document from template
  static generateDocument(templateId: string, variables: Record<string, any>): {
    success: boolean;
    content?: string;
    errors?: string[];
  } {
    const template = this.getTemplateById(templateId);
    if (!template) {
      return { success: false, errors: ['Template not found'] };
    }

    const validation = this.validateTemplateVariables(templateId, variables);
    if (!validation.valid) {
      return { success: false, errors: validation.errors };
    }

    let content = template.templateContent;
    
    // Replace variables in content
    for (const [key, value] of Object.entries(variables)) {
      content = replaceTemplateToken(content, key, String(value));
    }

    // Handle any remaining unfilled variables
    const remainingVars = content.match(/{{[\w_]+}}/g);
    if (remainingVars) {
      for (const remainingVar of remainingVars) {
        content = content.split(remainingVar).join('[TO BE COMPLETED]');
      }
    }

    return {
      success: true,
      content
    };
  }

  // Get template statistics
  static getTemplateStats(): {
    totalTemplates: number;
    byFramework: Record<string, number>;
    byCategory: Record<string, number>;
    requiredCount: number;
  } {
    let totalTemplates = 0;
    let requiredCount = 0;
    const byFramework = new Map<string, number>();
    const byCategory = new Map<string, number>();

    for (const [framework, templates] of Object.entries(AllDocumentTemplates)) {
      byFramework.set(framework, templates.length);
      totalTemplates += templates.length;

      templates.forEach(template => {
        if (template.required) requiredCount++;
        const categoryCount = byCategory.get(template.category) ?? 0;
        byCategory.set(template.category, categoryCount + 1);
      });
    }

    return {
      totalTemplates,
      byFramework: Object.fromEntries(byFramework),
      byCategory: Object.fromEntries(byCategory),
      requiredCount
    };
  }

  // Get certification-specific templates
  static getCertificationTemplates(): DocumentTemplate[] {
    return CertificationDocumentTemplates;
  }

  // Get all templates with certification requirements
  static getTemplatesWithCertificationDocs(): DocumentTemplate[] {
    return Object.values(AllDocumentTemplates).flat();
  }

  // Get all templates across all frameworks
  static getAllTemplates(): DocumentTemplate[] {
    return Object.values(AllDocumentTemplates).flat();
  }

  // Get templates by category across all frameworks
  static getAllTemplatesByCategory(category: string): DocumentTemplate[] {
    const allTemplates = Object.values(AllDocumentTemplates).flat();
    return allTemplates.filter(template => template.category === category);
  }

  // Log template usage
  static logTemplateUsage(templateId: string, framework: string, userId?: string) {
    logger.info('Document template used', {
      templateId,
      framework,
      userId,
      timestamp: new Date().toISOString()
    });
  }

  // Zod-based deterministic document generation with full schema validation
  static generateDeterministicDocument(input: unknown): TemplateGenerationResult {
    // Step 1: Validate input structure with Zod
    const inputValidation = generateFromTemplateSchema.safeParse(input);
    if (!inputValidation.success) {
      return {
        success: false,
        templateId: (input as any)?.templateId || 'unknown',
        errors: inputValidation.error.issues.map(issue => ({
          field: issue.path.join('.'),
          message: issue.message,
          code: issue.code
        }))
      };
    }

    const { templateId, variables, outputFormat, includeToc, includeMetadata, version } = inputValidation.data;

    // Step 2: Find template
    const template = this.getTemplateById(templateId);
    if (!template) {
      return {
        success: false,
        templateId,
        errors: [{ field: 'templateId', message: `Template '${templateId}' not found` }]
      };
    }

    // Step 3: Create dynamic schema for template variables and validate
    // Cast to simple config for schema creation
    const variableSchema = createDynamicVariableSchema(
      (template.templateVariables || {}) as Record<string, SimpleTemplateVariableConfig>
    );
    const variableValidation = variableSchema.safeParse(variables);

    if (!variableValidation.success) {
      return {
        success: false,
        templateId,
        errors: variableValidation.error.issues.map(issue => ({
          field: `variables.${issue.path.join('.')}`,
          message: issue.message,
          code: issue.code
        }))
      };
    }

    // Step 4: Generate deterministic content
    let content = template.templateContent;
    const validatedVars = variableValidation.data as Record<string, unknown>;

    // Replace all variables with validated values
    for (const [key, value] of Object.entries(validatedVars)) {
      if (value !== undefined && value !== null) {
        content = replaceTemplateToken(content, key, String(value));
      }
    }

    // Check for any remaining unfilled variables
    const warnings: string[] = [];
    const remainingVars = extractTemplateVariables(content);
    const templateVariables = new Map(Object.entries(template.templateVariables ?? {}));
    if (remainingVars.length > 0) {
      for (const remainingVar of remainingVars) {
        // Safe access to templateVariables
        const config = templateVariables.get(remainingVar);
        if (config && !config.required) {
          warnings.push(`Optional variable '${remainingVar}' was not provided`);
          content = replaceTemplateToken(content, remainingVar, '[Not Specified]');
        } else {
          content = replaceTemplateToken(content, remainingVar, '[TO BE COMPLETED]');
        }
      }
    }

    // Step 5: Compute metadata & optional TOC before formatting output
    const wordCount = content.split(/\s+/).filter(w => w.length > 0).length;
    const sectionCount = (content.match(/^##?\s/gm) || []).length;

    if (includeToc) {
      const headings = content.match(/^#{1,3}\s.+$/gm) || [];
      if (headings.length > 0) {
        const toc = headings.map(h => {
          const level = (h.match(/^#+/) || [''])[0].length;
          const text = h.replace(/^#+\s*/, '');
          const indent = '  '.repeat(level - 1);
          const anchor = text.toLowerCase().replace(/[^a-z0-9]+/g, '-');
          return `${indent}- [${text}](#${anchor})`;
        }).join('\n');
        content = `## Table of Contents\n\n${toc}\n\n---\n\n${content}`;
      }
    }

    // Step 6: Respect requested outputFormat (MED-05)
    if (outputFormat === 'html') {
      const escapeHtmlText = (raw: string) =>
        raw
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      const renderedHtmlBody = escapeHtmlText(content)
        .split(/\r?\n/)
        .map((line) => {
          const h3 = line.match(/^###\s+(.+)$/);
          if (h3) return `<h3>${h3[1]}</h3>`;
          const h2 = line.match(/^##\s+(.+)$/);
          if (h2) return `<h2>${h2[1]}</h2>`;
          const h1 = line.match(/^#\s+(.+)$/);
          if (h1) return `<h1>${h1[1]}</h1>`;
          return line ? `<p>${line}</p>` : '';
        })
        .filter(Boolean)
        .join('\n');
      content = `<!DOCTYPE html>\n<html lang="en">\n<head><meta charset="UTF-8"><title>${escapeHtmlText(template.title)}</title></head>\n<body>\n${renderedHtmlBody}\n</body>\n</html>`;
    } else if (outputFormat === 'pdf') {
      warnings.push(
        "Requested outputFormat 'pdf' returns markdown source from template generation; use POST /api/export-document with format='pdf' to render binary PDF bytes."
      );
    }

    this.logTemplateUsage(templateId, template.framework);

    if (includeMetadata) {
      return {
        success: true,
        templateId,
        content,
        metadata: {
          generatedAt: new Date().toISOString(),
          version,
          framework: template.framework,
          documentType: template.documentType,
          wordCount,
          sectionCount
        },
        warnings: warnings.length > 0 ? warnings : undefined
      };
    }

    return {
      success: true,
      templateId,
      content,
      warnings: warnings.length > 0 ? warnings : undefined
    };
  }

  // Query templates with Zod-validated filters
  static queryTemplates(query: unknown): DocumentTemplate[] {
    const queryValidation = templateListQuerySchema.safeParse(query);
    if (!queryValidation.success) {
      logger.warn('Invalid template query', { errors: queryValidation.error.issues });
      return [];
    }

    const { framework, category, documentType, requiredOnly, sortBy, sortOrder } = queryValidation.data;

    let templates: DocumentTemplate[] = [];

    if (framework) {
      templates = this.getTemplatesByFramework(framework);
    } else {
      templates = this.getAllTemplates();
    }

    // Apply filters
    if (category) {
      templates = templates.filter(t => t.category === category);
    }
    if (documentType) {
      templates = templates.filter(t => t.documentType === documentType);
    }
    if (requiredOnly) {
      templates = templates.filter(t => t.required);
    }

    // Sort results
    templates.sort((a, b) => {
      let comparison = 0;
      switch (sortBy) {
        case 'title':
          comparison = a.title.localeCompare(b.title);
          break;
        case 'category':
          comparison = a.category.localeCompare(b.category);
          break;
        case 'priority':
        default:
          comparison = a.priority - b.priority;
      }
      return sortOrder === 'desc' ? -comparison : comparison;
    });

    return templates;
  }

  // Validate a template structure (for custom templates)
  static validateTemplate(template: unknown): {
    valid: boolean;
    errors: Array<{ path: string; message: string }>;
  } {
    return validateTemplateStructure(template);
  }

  // Get variable schema for a template (for frontend form generation)
  static getTemplateVariableSchema(templateId: string): {
    schema: z.ZodObject<any> | null;
    variables: Record<string, SimpleTemplateVariableConfig>;
  } {
    const template = this.getTemplateById(templateId);
    if (!template) {
      return { schema: null, variables: {} };
    }

    const schema = createDynamicVariableSchema(
      (template.templateVariables || {}) as Record<string, SimpleTemplateVariableConfig>
    );

    return {
      schema,
      variables: (template.templateVariables || {}) as Record<string, SimpleTemplateVariableConfig>
    };
  }
}
