/**
 * OSCAL 1.1 Machine-Readable Export Engine
 *
 * Provides NIST SP 800-53 Rev 5 and FedRAMP Moderate/High compliant
 * System Security Plan (SSP) generation in official OSCAL 1.1 JSON format
 * with Ajv structural schema validation.
 */

import crypto from "crypto";
import Ajv, { type ValidateFunction } from "ajv";
import { logger } from "../utils/logger";

export interface OscalMetadata {
  title: string;
  published?: string;
  "last-modified": string;
  version: string;
  "oscal-version": "1.1.0" | "1.1.1" | "1.1.2";
  roles?: Array<{ id: string; title: string }>;
  parties?: Array<{
    uuid: string;
    type: "person" | "organization";
    name: string;
    "email-addresses"?: string[];
  }>;
}

export interface OscalSystemCharacteristics {
  "system-name": string;
  "system-name-short"?: string;
  description: string;
  "security-sensitivity-level": "low" | "moderate" | "high";
  "system-information": {
    "information-types": Array<{
      uuid: string;
      title: string;
      description: string;
      categorization?: {
        system: string;
        "information-type-ids": string[];
      };
      "confidentiality-impact": { base: "fips-199-low" | "fips-199-moderate" | "fips-199-high" };
      "integrity-impact": { base: "fips-199-low" | "fips-199-moderate" | "fips-199-high" };
      "availability-impact": { base: "fips-199-low" | "fips-199-moderate" | "fips-199-high" };
    }>;
  };
  "security-impact-level": {
    "security-objective-confidentiality": "fips-199-low" | "fips-199-moderate" | "fips-199-high";
    "security-objective-integrity": "fips-199-low" | "fips-199-moderate" | "fips-199-high";
    "security-objective-availability": "fips-199-low" | "fips-199-moderate" | "fips-199-high";
  };
  status: { state: "operational" | "under-development" | "major-modification" };
  "authorization-boundary": {
    description: string;
    diagrams?: Array<{
      uuid: string;
      description: string;
      links?: Array<{ href: string; "media-type": string }>;
    }>;
  };
}

export interface OscalComponent {
  uuid: string;
  type: "software" | "hardware" | "service" | "policy" | "physical";
  title: string;
  description: string;
  purpose?: string;
  status: { state: "operational" | "under-development" };
}

export interface OscalImplementedRequirement {
  uuid: string;
  "control-id": string;
  description: string;
  "set-parameters"?: Array<{ "param-id": string; values: string[] }>;
  statements?: Array<{
    "statement-id": string;
    uuid: string;
    description: string;
    "by-components"?: Array<{
      "component-uuid": string;
      uuid: string;
      description: string;
      "implementation-status"?: { state: "implemented" | "partial" | "planned" | "not-applicable" };
    }>;
  }>;
}

export interface OscalSspDocument {
  "system-security-plan": {
    uuid: string;
    metadata: OscalMetadata;
    "import-profile": {
      href: string;
    };
    "system-characteristics": OscalSystemCharacteristics;
    "system-implementation": {
      users: Array<{ uuid: string; title: string; "role-ids": string[] }>;
      components: OscalComponent[];
    };
    "control-implementation": {
      description: string;
      "implemented-requirements": OscalImplementedRequirement[];
    };
  };
}

export interface BuildOscalSspInput {
  systemName: string;
  systemShortName?: string;
  description: string;
  securityLevel?: "low" | "moderate" | "high";
  framework: "NIST-SP-800-53-Rev5" | "FedRAMP-High" | "FedRAMP-Moderate" | "SOC2" | "ISO27001";
  version?: string;
  companyName: string;
  contactEmail?: string;
  components?: Array<{
    name: string;
    type: "software" | "hardware" | "service" | "policy" | "physical";
    description: string;
  }>;
  controls: Array<{
    controlId: string;
    title?: string;
    implementationNarrative: string;
    status?: "implemented" | "partial" | "planned" | "not-applicable";
  }>;
}

export interface OscalValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  summary: {
    controlCount: number;
    componentCount: number;
    schemaVersion: string;
  };
}

const UUID_V4_PATTERN =
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$";
const FIPS_IMPACT_ENUM = ["fips-199-low", "fips-199-moderate", "fips-199-high"];

const OSCAL_SSP_1_1_SCHEMA = {
  type: "object",
  required: ["system-security-plan"],
  additionalProperties: false,
  properties: {
    "system-security-plan": {
      type: "object",
      additionalProperties: false,
      required: [
        "uuid",
        "metadata",
        "import-profile",
        "system-characteristics",
        "system-implementation",
        "control-implementation",
      ],
      properties: {
        uuid: { type: "string", pattern: UUID_V4_PATTERN },
        metadata: {
          type: "object",
          required: ["title", "last-modified", "version", "oscal-version"],
          additionalProperties: true,
          properties: {
            title: { type: "string", minLength: 1 },
            published: { type: "string", minLength: 1 },
            "last-modified": { type: "string", minLength: 1 },
            version: { type: "string", minLength: 1 },
            "oscal-version": { type: "string", pattern: "^1\\.1\\.\\d+$" },
            roles: {
              type: "array",
              items: {
                type: "object",
                required: ["id", "title"],
                properties: {
                  id: { type: "string", minLength: 1 },
                  title: { type: "string", minLength: 1 },
                },
              },
            },
            parties: {
              type: "array",
              items: {
                type: "object",
                required: ["uuid", "type", "name"],
                properties: {
                  uuid: { type: "string", pattern: UUID_V4_PATTERN },
                  type: { type: "string", enum: ["person", "organization"] },
                  name: { type: "string", minLength: 1 },
                  "email-addresses": {
                    type: "array",
                    items: { type: "string", minLength: 3 },
                  },
                },
              },
            },
          },
        },
        "import-profile": {
          type: "object",
          required: ["href"],
          additionalProperties: false,
          properties: {
            href: { type: "string", minLength: 1, pattern: "^https?://.+" },
          },
        },
        "system-characteristics": {
          type: "object",
          required: [
            "system-name",
            "description",
            "security-sensitivity-level",
            "system-information",
            "security-impact-level",
            "status",
            "authorization-boundary",
          ],
          additionalProperties: true,
          properties: {
            "system-name": { type: "string", minLength: 1 },
            "system-name-short": { type: "string", minLength: 1 },
            description: { type: "string", minLength: 1 },
            "security-sensitivity-level": { type: "string", enum: ["low", "moderate", "high"] },
            "system-information": {
              type: "object",
              required: ["information-types"],
              properties: {
                "information-types": {
                  type: "array",
                  minItems: 1,
                  items: {
                    type: "object",
                    required: [
                      "uuid",
                      "title",
                      "description",
                      "confidentiality-impact",
                      "integrity-impact",
                      "availability-impact",
                    ],
                    properties: {
                      uuid: { type: "string", pattern: UUID_V4_PATTERN },
                      title: { type: "string", minLength: 1 },
                      description: { type: "string", minLength: 1 },
                      "confidentiality-impact": {
                        type: "object",
                        required: ["base"],
                        properties: { base: { type: "string", enum: FIPS_IMPACT_ENUM } },
                      },
                      "integrity-impact": {
                        type: "object",
                        required: ["base"],
                        properties: { base: { type: "string", enum: FIPS_IMPACT_ENUM } },
                      },
                      "availability-impact": {
                        type: "object",
                        required: ["base"],
                        properties: { base: { type: "string", enum: FIPS_IMPACT_ENUM } },
                      },
                    },
                  },
                },
              },
            },
            "security-impact-level": {
              type: "object",
              required: [
                "security-objective-confidentiality",
                "security-objective-integrity",
                "security-objective-availability",
              ],
              properties: {
                "security-objective-confidentiality": { type: "string", enum: FIPS_IMPACT_ENUM },
                "security-objective-integrity": { type: "string", enum: FIPS_IMPACT_ENUM },
                "security-objective-availability": { type: "string", enum: FIPS_IMPACT_ENUM },
              },
            },
            status: {
              type: "object",
              required: ["state"],
              properties: {
                state: {
                  type: "string",
                  enum: ["operational", "under-development", "under-major-modification", "major-modification", "disposition", "other"],
                },
              },
            },
            "authorization-boundary": {
              type: "object",
              required: ["description"],
              properties: {
                description: { type: "string", minLength: 1 },
              },
            },
          },
        },
        "system-implementation": {
          type: "object",
          required: ["users", "components"],
          additionalProperties: true,
          properties: {
            users: {
              type: "array",
              items: {
                type: "object",
                required: ["uuid", "title"],
                properties: {
                  uuid: { type: "string", pattern: UUID_V4_PATTERN },
                  title: { type: "string", minLength: 1 },
                  "role-ids": { type: "array", items: { type: "string", minLength: 1 } },
                },
              },
            },
            components: {
              type: "array",
              items: {
                type: "object",
                required: ["uuid", "type", "title", "description", "status"],
                properties: {
                  uuid: { type: "string", pattern: UUID_V4_PATTERN },
                  type: { type: "string", minLength: 1 },
                  title: { type: "string", minLength: 1 },
                  description: { type: "string", minLength: 1 },
                  status: {
                    type: "object",
                    required: ["state"],
                    properties: { state: { type: "string", minLength: 1 } },
                  },
                },
              },
            },
          },
        },
        "control-implementation": {
          type: "object",
          required: ["description", "implemented-requirements"],
          additionalProperties: true,
          properties: {
            description: { type: "string", minLength: 1 },
            "implemented-requirements": {
              type: "array",
              items: {
                type: "object",
                required: ["uuid", "control-id"],
                properties: {
                  uuid: { type: "string", pattern: UUID_V4_PATTERN },
                  "control-id": { type: "string", minLength: 1 },
                  description: { type: "string" },
                  statements: {
                    type: "array",
                    items: {
                      type: "object",
                      required: ["statement-id", "uuid"],
                      properties: {
                        "statement-id": { type: "string", minLength: 1 },
                        uuid: { type: "string", pattern: UUID_V4_PATTERN },
                        description: { type: "string" },
                        "by-components": {
                          type: "array",
                          items: {
                            type: "object",
                            required: ["component-uuid", "uuid", "description"],
                            properties: {
                              "component-uuid": { type: "string", pattern: UUID_V4_PATTERN },
                              uuid: { type: "string", pattern: UUID_V4_PATTERN },
                              description: { type: "string" },
                              "implementation-status": {
                                type: "object",
                                required: ["state"],
                                properties: {
                                  state: {
                                    type: "string",
                                    enum: ["implemented", "partial", "planned", "alternative", "not-applicable"],
                                  },
                                },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        "back-matter": {
          type: "object",
        },
      },
    },
  },
} as const;

const ajv = new Ajv({ allErrors: true, strict: false });
const validateOscalSspSchema: ValidateFunction = ajv.compile(OSCAL_SSP_1_1_SCHEMA);

export class OscalService {
  /**
   * Builds a fully compliant OSCAL 1.1 System Security Plan document
   */
  generateSsp(input: BuildOscalSspInput): OscalSspDocument {
    const sspUuid = crypto.randomUUID();
    const systemOrgUuid = crypto.randomUUID();
    const now = new Date().toISOString();
    const sensitivity = input.securityLevel || "moderate";
    const fipsLevel = `fips-199-${sensitivity}` as const;
    const nistBaseline = sensitivity.toUpperCase();

    // Canonical NIST OSCAL raw/official profile URIs (no .local or GitHub HTML /blob/ URLs)
    const profileHrefs: Record<string, string> = {
      "NIST-SP-800-53-Rev5": `https://raw.githubusercontent.com/usnistgov/oscal-content/main/nist.gov/SP800-53/rev5/json/NIST_SP-800-53_rev5_${nistBaseline}-baseline_profile.json`,
      "FedRAMP-High": "https://raw.githubusercontent.com/GSA/fedramp-automation/master/dist/content/rev5/baselines/json/FedRAMP_rev5_HIGH-baseline_profile.json",
      "FedRAMP-Moderate": "https://raw.githubusercontent.com/GSA/fedramp-automation/master/dist/content/rev5/baselines/json/FedRAMP_rev5_MODERATE-baseline_profile.json",
      "SOC2": "https://raw.githubusercontent.com/usnistgov/oscal-content/main/nist.gov/SP800-53/rev5/json/NIST_SP-800-53_rev5_MODERATE-baseline_profile.json",
      "ISO27001": "https://raw.githubusercontent.com/usnistgov/oscal-content/main/nist.gov/SP800-53/rev5/json/NIST_SP-800-53_rev5_MODERATE-baseline_profile.json",
    };

    // Default system software component
    const defaultComponents: OscalComponent[] = [
      {
        uuid: crypto.randomUUID(),
        type: "software",
        title: `${input.systemName} Platform`,
        description: `Primary software stack and application layer for ${input.systemName}.`,
        status: { state: "operational" },
      },
      ...(input.components || []).map((c) => ({
        uuid: crypto.randomUUID(),
        type: c.type,
        title: c.name,
        description: c.description,
        status: { state: "operational" as const },
      })),
    ];

    const primaryComponentUuid = defaultComponents[0].uuid;

    // Build implemented requirements
    const implementedRequirements: OscalImplementedRequirement[] = input.controls.map((ctrl) => {
      const normalizedControlId = ctrl.controlId.toLowerCase().replace(/[^a-z0-9.-]/g, "-");
      const reqUuid = crypto.randomUUID();
      const statementUuid = crypto.randomUUID();
      const byComponentUuid = crypto.randomUUID();

      return {
        uuid: reqUuid,
        "control-id": normalizedControlId,
        description: ctrl.title || `Implementation for ${ctrl.controlId}`,
        statements: [
          {
            "statement-id": `${normalizedControlId}_smt`,
            uuid: statementUuid,
            description: ctrl.implementationNarrative,
            "by-components": [
              {
                "component-uuid": primaryComponentUuid,
                uuid: byComponentUuid,
                description: ctrl.implementationNarrative,
                "implementation-status": {
                  state: ctrl.status || "implemented",
                },
              },
            ],
          },
        ],
      };
    });

    const orgParty: NonNullable<OscalMetadata["parties"]>[number] = {
      uuid: systemOrgUuid,
      type: "organization",
      name: input.companyName,
      ...(input.contactEmail ? { "email-addresses": [input.contactEmail] } : {}),
    };

    const ssp: OscalSspDocument = {
      "system-security-plan": {
        uuid: sspUuid,
        metadata: {
          title: `${input.systemName} - System Security Plan (SSP)`,
          "last-modified": now,
          published: now,
          version: input.version || "1.0.0",
          "oscal-version": "1.1.0",
          roles: [
            { id: "author", title: "Document Author / System Owner" },
            { id: "ciso", title: "Chief Information Security Officer" },
          ],
          parties: [orgParty],
        },
        "import-profile": {
          href: profileHrefs[input.framework] || profileHrefs["NIST-SP-800-53-Rev5"],
        },
        "system-characteristics": {
          "system-name": input.systemName,
          "system-name-short": input.systemShortName || input.systemName.substring(0, 10).toUpperCase(),
          description: input.description,
          "security-sensitivity-level": sensitivity,
          "system-information": {
            "information-types": [
              {
                uuid: crypto.randomUUID(),
                title: "Proprietary & Customer Business Data",
                description: "Customer sensitive records, credentials, and telemetry managed within the boundary.",
                "confidentiality-impact": { base: fipsLevel },
                "integrity-impact": { base: fipsLevel },
                "availability-impact": { base: fipsLevel },
              },
            ],
          },
          "security-impact-level": {
            "security-objective-confidentiality": fipsLevel,
            "security-objective-integrity": fipsLevel,
            "security-objective-availability": fipsLevel,
          },
          status: { state: "operational" },
          "authorization-boundary": {
            description: `The authorization boundary for ${input.systemName} encapsulates all compute instances, serverless functions, databases, and microservices supporting application runtime.`,
          },
        },
        "system-implementation": {
          users: [
            {
              uuid: crypto.randomUUID(),
              title: "Security Administrator",
              "role-ids": ["ciso", "author"],
            },
          ],
          components: defaultComponents,
        },
        "control-implementation": {
          description: `Controls implemented for ${input.systemName} aligned with ${input.framework}.`,
          "implemented-requirements": implementedRequirements,
        },
      },
    };

    logger.info(`[OscalService] Successfully generated OSCAL 1.1 SSP: ${ssp["system-security-plan"].uuid}`, {
      controlCount: implementedRequirements.length,
      componentCount: defaultComponents.length,
    });

    return ssp;
  }

  /**
   * Validates an OSCAL 1.1.x SSP document using Ajv structural JSON schema validation
   */
  validateSsp(ssp: any): OscalValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!ssp || typeof ssp !== "object" || Array.isArray(ssp)) {
      return {
        valid: false,
        errors: ["Invalid root payload: expected JSON object."],
        warnings: [],
        summary: { controlCount: 0, componentCount: 0, schemaVersion: "unknown" },
      };
    }

    const isSchemaValid = validateOscalSspSchema(ssp);
    if (!isSchemaValid && validateOscalSspSchema.errors) {
      for (const err of validateOscalSspSchema.errors) {
        const path = err.instancePath || "/";
        const extraProp =
          err.keyword === "additionalProperties" && (err.params as any)?.additionalProperty
            ? ` ('${(err.params as any).additionalProperty}')`
            : "";
        errors.push(`${path}: ${err.message || "schema validation failed"}${extraProp}`);
      }
    }

    const plan = ssp["system-security-plan"];
    const reqs = plan?.["control-implementation"]?.["implemented-requirements"];
    const controlCount = Array.isArray(reqs) ? reqs.length : 0;
    const componentCount = Array.isArray(plan?.["system-implementation"]?.components)
      ? plan["system-implementation"].components.length
      : 0;

    if (plan) {
      if (controlCount === 0 && Array.isArray(reqs)) {
        warnings.push("SSP has 0 implemented requirements.");
      }

      const profileHref = plan["import-profile"]?.href;
      if (typeof profileHref === "string") {
        if (profileHref.includes(".local/") || profileHref.includes("/blob/")) {
          warnings.push(`Non-canonical OSCAL profile href detected: '${profileHref}'`);
        }
      }
    }

    return {
      valid: errors.length === 0,
      errors,
      warnings,
      summary: {
        controlCount,
        componentCount,
        schemaVersion: plan?.metadata?.["oscal-version"] || "unknown",
      },
    };
  }
}

export const oscalService = new OscalService();
