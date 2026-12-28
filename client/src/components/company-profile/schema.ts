import { z } from "zod";
import type { InsertCompanyProfile } from "@shared/types/schema";

const personContactSchema = z.object({
  name: z.string(),
  email: z.string().optional(),
  phone: z.string().optional(),
});

const contactInfoSchema = z
  .object({
    primaryContact: z.string(),
    email: z.string(),
    phone: z.string().optional(),
    address: z.string().optional(),
  })
  .nullable()
  .optional();

const organizationStructureSchema = z
  .object({
    legalEntityType: z.string().optional(),
    parentCompany: z
      .object({ name: z.string(), relationship: z.string().optional() })
      .optional(),
    subsidiaries: z
      .array(z.object({ name: z.string(), location: z.string().optional() }))
      .optional(),
    departments: z
      .array(
        z.object({
          name: z.string(),
          head: z.string().optional(),
          employeeCount: z.number().optional(),
          responsibilities: z.string().optional(),
        })
      )
      .optional(),
    totalEmployees: z.number().optional(),
    employeesByDepartment: z
      .array(z.object({ department: z.string(), count: z.number() }))
      .optional(),
  })
  .nullable()
  .optional();

const keyPersonnelSchema = z
  .object({
    ceo: personContactSchema.optional(),
    cfo: personContactSchema.optional(),
    coo: personContactSchema.optional(),
    cto: personContactSchema.optional(),
    cio: personContactSchema.optional(),
    ciso: personContactSchema.optional(),
    dpo: personContactSchema.optional(),
    cpo: personContactSchema.optional(),
    securityOfficer: personContactSchema.optional(),
    complianceOfficer: personContactSchema.optional(),
    itManager: personContactSchema.optional(),
    hrDirector: personContactSchema.optional(),
    legalCounsel: personContactSchema.optional(),
    boardMembers: z
      .array(z.object({ name: z.string(), role: z.string(), email: z.string().optional() }))
      .optional(),
    securityTeam: z
      .array(z.object({ name: z.string(), role: z.string(), email: z.string().optional() }))
      .optional(),
    complianceTeam: z
      .array(z.object({ name: z.string(), role: z.string(), email: z.string().optional() }))
      .optional(),
    itTeamLeads: z
      .array(z.object({ name: z.string(), area: z.string(), email: z.string().optional() }))
      .optional(),
    keyStakeholders: z
      .array(
        z.object({
          name: z.string(),
          role: z.string(),
          department: z.string(),
          email: z.string().optional(),
        })
      )
      .optional(),
  })
  .nullable()
  .optional();

const productsAndServicesSchema = z
  .object({
    primaryProducts: z
      .array(z.object({ name: z.string(), description: z.string().optional() }))
      .optional(),
    primaryServices: z
      .array(z.object({ name: z.string(), description: z.string().optional() }))
      .optional(),
    customerSegments: z
      .array(z.enum(["B2B", "B2C", "Government", "Enterprise", "SMB"]))
      .optional(),
    slaCommitments: z
      .array(
        z.object({
          service: z.string(),
          availability: z.string(),
          responseTime: z.string().optional(),
        })
      )
      .optional(),
    serviceAvailabilityRequirements: z.string().optional(),
  })
  .nullable()
  .optional();

const geographicOperationsSchema = z
  .object({
    countriesOfOperation: z.array(z.string()).optional(),
    officeLocations: z
      .array(
        z.object({
          address: z.string(),
          type: z.enum(["headquarters", "regional", "satellite", "remote"]),
          employeeCount: z.number().optional(),
        })
      )
      .optional(),
    dataCenterLocations: z
      .array(
        z.object({
          location: z.string(),
          type: z.enum(["primary", "disaster_recovery", "backup"]),
          provider: z.string().optional(),
        })
      )
      .optional(),
    customerRegionsServed: z.array(z.string()).optional(),
    regulatoryJurisdictions: z.array(z.string()).optional(),
  })
  .nullable()
  .optional();

const securityInfrastructureSchema = z
  .object({
    networkArchitectureSummary: z.string().optional(),
    firewallVendor: z.string().optional(),
    idsIpsVendor: z.string().optional(),
    siemSolution: z.string().optional(),
    endpointProtection: z.string().optional(),
    encryptionStandards: z
      .array(
        z.object({
          type: z.string(),
          algorithm: z.string(),
          keyLength: z.number().optional(),
        })
      )
      .optional(),
    backupSolutions: z
      .array(
        z.object({
          type: z.string(),
          frequency: z.string(),
          retention: z.string().optional(),
        })
      )
      .optional(),
    disasterRecoverySites: z
      .array(
        z.object({
          location: z.string(),
          type: z.string(),
          rtoHours: z.number().optional(),
        })
      )
      .optional(),
    vpnSolution: z.string().optional(),
    mfaProvider: z.string().optional(),
    identityProvider: z.string().optional(),
  })
  .nullable()
  .optional();

const businessContinuitySchema = z
  .object({
    rtoHours: z.number().optional(),
    rpoHours: z.number().optional(),
    bcdrPlanExists: z.boolean().optional(),
    lastDrTestDate: z.string().optional(),
    criticalSystems: z
      .array(
        z.object({
          system: z.string(),
          rtoHours: z.number(),
          rpoHours: z.number(),
        })
      )
      .optional(),
    backupFrequency: z.string().optional(),
    incidentResponsePlanExists: z.boolean().optional(),
    lastIncidentResponseTest: z.string().optional(),
  })
  .nullable()
  .optional();

const vendorManagementSchema = z
  .object({
    criticalVendors: z
      .array(
        z.object({
          name: z.string(),
          service: z.string(),
          securityAssessmentStatus: z
            .enum(["pending", "approved", "requires_review"])
            .optional(),
          lastAssessmentDate: z.string().optional(),
        })
      )
      .optional(),
    thirdPartyIntegrations: z
      .array(
        z.object({
          name: z.string(),
          type: z.string(),
          dataShared: z.array(z.string()).optional(),
        })
      )
      .optional(),
    vendorRiskAssessmentFrequency: z.string().optional(),
  })
  .nullable()
  .optional();

const frameworkConfigsSchema = z
  .object({
    fedramp: z
      .object({
        level: z.enum(["low", "moderate", "high"]),
        impactLevel: z.object({
          confidentiality: z.enum(["low", "moderate", "high"]),
          integrity: z.enum(["low", "moderate", "high"]),
          availability: z.enum(["low", "moderate", "high"]),
        }),
        selectedControls: z.array(z.string()),
      })
      .optional(),
    nist80053: z
      .object({
        version: z.literal("revision-5"),
        selectedControlFamilies: z.array(z.string()),
      })
      .optional(),
    iso27001: z
      .object({
        version: z.literal("2022"),
        scope: z.string(),
        selectedControls: z.array(z.string()),
      })
      .optional(),
    soc2: z
      .object({
        trustServices: z.array(
          z.enum(["security", "availability", "processing", "confidentiality", "privacy"])
        ),
        reportType: z.enum(["type1", "type2"]),
      })
      .optional(),
  })
  .nullable()
  .optional();

/**
 * Pure client-side Zod schema for Company Profile forms (zero Drizzle ORM runtime imports).
 */
export const clientCompanyProfileSchema = z.object({
  organizationId: z.string().optional(),
  createdBy: z.string().optional(),
  companyName: z.string().min(1, "Company name is required"),
  industry: z.string().min(1, "Industry is required"),
  companySize: z.string().min(1, "Company size is required"),
  headquarters: z.string().min(1, "Headquarters is required"),
  cloudInfrastructure: z.array(z.string()).default([]),
  dataClassification: z.string().min(1, "Data classification is required"),
  businessApplications: z.string().min(1, "Business applications are required"),
  complianceFrameworks: z.array(z.string()).default([]),
  contactInfo: contactInfoSchema,
  websiteUrl: z.string().nullable().optional(),
  organizationStructure: organizationStructureSchema,
  keyPersonnel: keyPersonnelSchema,
  productsAndServices: productsAndServicesSchema,
  geographicOperations: geographicOperationsSchema,
  securityInfrastructure: securityInfrastructureSchema,
  businessContinuity: businessContinuitySchema,
  vendorManagement: vendorManagementSchema,
  frameworkConfigs: frameworkConfigsSchema,
  uploadedDocs: z.record(z.unknown()).nullable().optional(),
  aiResearchData: z.record(z.unknown()).nullable().optional(),
  isActive: z.boolean().optional(),
});

// Alias for backward compatibility with pages migrating off @shared/schema
export const insertCompanyProfileSchema = clientCompanyProfileSchema;

// Enhanced form schema with flat personnel & framework UI fields
export const enhancedCompanyProfileSchema = clientCompanyProfileSchema.extend({
  ceoName: z.string().optional(),
  cisoName: z.string().optional(),
  cisoEmail: z.string().email().optional().or(z.literal("")),
  securityOfficerName: z.string().optional(),
  securityOfficerEmail: z.string().email().optional().or(z.literal("")),
  complianceOfficerName: z.string().optional(),
  complianceOfficerEmail: z.string().email().optional().or(z.literal("")),
  itManagerName: z.string().optional(),
  itManagerEmail: z.string().email().optional().or(z.literal("")),
  legalCounselName: z.string().optional(),
  legalCounselEmail: z.string().email().optional().or(z.literal("")),

  selectedFrameworks: z.array(z.string()).default([]),
  fedRampLevel: z.enum(["low", "moderate", "high"]).optional(),
  nistControlFamilies: z.array(z.string()).default([]),
  soc2TrustServices: z.array(z.string()).default([]),
});

export type CompanyProfileFormData = z.infer<typeof enhancedCompanyProfileSchema>;
export type { InsertCompanyProfile };

// Framework and control family data
export const COMPLIANCE_FRAMEWORKS = [
  { id: "iso27001", name: "ISO 27001:2022", description: "International information security standard" },
  { id: "soc2", name: "SOC 2 Type II", description: "Trust service criteria for service organizations" },
  { id: "fedramp-low", name: "FedRAMP Low", description: "155+ controls for low-impact systems" },
  { id: "fedramp-moderate", name: "FedRAMP Moderate", description: "300+ controls for moderate-impact systems" },
  { id: "fedramp-high", name: "FedRAMP High", description: "421+ controls for high-impact systems" },
  { id: "nist-800-53", name: "NIST 800-53 Rev 5", description: "20 control families with 1000+ controls" },
];

export const NIST_CONTROL_FAMILIES = [
  { id: "AC", name: "Access Control", description: "Controls who can access systems and data" },
  { id: "AT", name: "Awareness and Training", description: "Security awareness and training programs" },
  { id: "AU", name: "Audit and Accountability", description: "Audit capabilities and accountability" },
  { id: "CA", name: "Assessment, Authorization, and Monitoring", description: "Security assessment and monitoring" },
  { id: "CM", name: "Configuration Management", description: "Configuration control and management" },
  { id: "CP", name: "Contingency Planning", description: "Business continuity and disaster recovery" },
  { id: "IA", name: "Identification and Authentication", description: "User and device identity verification" },
  { id: "IR", name: "Incident Response", description: "Security incident detection and response" },
  { id: "MA", name: "Maintenance", description: "System and tool maintenance requirements" },
  { id: "MP", name: "Media Protection", description: "Protection of organizational media" },
  { id: "PE", name: "Physical and Environmental Protection", description: "Physical security controls" },
  { id: "PL", name: "Planning", description: "Security planning policies and procedures" },
  { id: "PM", name: "Program Management", description: "Overall security program management" },
  { id: "PS", name: "Personnel Security", description: "Personnel protection and screening" },
  { id: "PT", name: "PII Processing and Transparency", description: "Privacy and PII protection" },
  { id: "RA", name: "Risk Assessment", description: "Risk assessment and vulnerability management" },
  { id: "SA", name: "System and Services Acquisition", description: "Security requirements for acquisitions" },
  { id: "SC", name: "System and Communications Protection", description: "System and communication security" },
  { id: "SI", name: "System and Information Integrity", description: "System and information integrity" },
  { id: "SR", name: "Supply Chain Risk Management", description: "Supply chain cybersecurity risks" },
];

export const SOC2_TRUST_SERVICES = [
  { id: "security", name: "Security", description: "Protection against unauthorized access" },
  { id: "availability", name: "Availability", description: "System accessibility for operation and use" },
  { id: "processing", name: "Processing Integrity", description: "System processing completeness and accuracy" },
  { id: "confidentiality", name: "Confidentiality", description: "Information designated as confidential" },
  { id: "privacy", name: "Privacy", description: "Personal information collection and processing" },
];
