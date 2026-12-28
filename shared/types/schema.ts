/**
 * Pure TypeScript Domain Schema Types (Zero Runtime Dependencies)
 *
 * Frontend components and browser bundles should import DTO types from this
 * module (`@shared/types/schema`) instead of `@shared/schema` to avoid pulling
 * Drizzle ORM table definitions and PostgreSQL runtime metadata into client bundles.
 */

export type TimestampValue = Date | string;

export interface UserProfilePreferences {
  theme?: 'light' | 'dark' | 'system';
  language?: string;
  timezone?: string;
  dateFormat?: string;
  dashboardLayout?: 'compact' | 'standard' | 'expanded';
  defaultFramework?: string;
  aiAssistantEnabled?: boolean;
}

export interface UserNotificationSettings {
  emailNotifications?: boolean;
  documentUpdates?: boolean;
  complianceAlerts?: boolean;
  teamActivity?: boolean;
  weeklyDigest?: boolean;
  securityAlerts?: boolean;
  marketingEmails?: boolean;
}

export interface User {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  profileImageUrl: string | null;
  role: string;
  isActive: boolean;
  lastLoginAt: TimestampValue | null;
  passwordHash?: string | null;
  emailVerified: boolean | null;
  phoneNumber: string | null;
  phoneVerified: boolean | null;
  twoFactorEnabled: boolean | null;
  accountStatus: 'active' | 'suspended' | 'pending_verification' | null;
  failedLoginAttempts: number | null;
  accountLockedUntil: TimestampValue | null;
  passkeyEnabled: boolean | null;
  profilePreferences: UserProfilePreferences | null;
  notificationSettings: UserNotificationSettings | null;
  deletedAt: TimestampValue | null;
  createdAt: TimestampValue;
  updatedAt: TimestampValue;
  organizationId?: string;
}

export interface Organization {
  id: string;
  name: string;
  slug: string;
  entraTenantId: string | null;
  description: string | null;
  logo: string | null;
  website: string | null;
  contactEmail: string | null;
  isActive: boolean;
  createdAt: TimestampValue;
  updatedAt: TimestampValue;
}

export interface CompanyProfileContactInfo {
  primaryContact: string;
  email: string;
  phone?: string;
  address?: string;
}

export interface CompanyProfileOrganizationStructure {
  legalEntityType?: string;
  parentCompany?: { name: string; relationship?: string };
  subsidiaries?: { name: string; location?: string }[];
  departments?: { name: string; head?: string; employeeCount?: number; responsibilities?: string }[];
  totalEmployees?: number;
  employeesByDepartment?: { department: string; count: number }[];
}

export interface CompanyProfileKeyPersonnel {
  ceo?: { name: string; email?: string; phone?: string };
  cfo?: { name: string; email?: string; phone?: string };
  coo?: { name: string; email?: string; phone?: string };
  cto?: { name: string; email?: string; phone?: string };
  cio?: { name: string; email?: string; phone?: string };
  ciso?: { name: string; email?: string; phone?: string };
  dpo?: { name: string; email?: string; phone?: string };
  cpo?: { name: string; email?: string; phone?: string };
  securityOfficer?: { name: string; email?: string; phone?: string };
  complianceOfficer?: { name: string; email?: string; phone?: string };
  itManager?: { name: string; email?: string; phone?: string };
  hrDirector?: { name: string; email?: string; phone?: string };
  legalCounsel?: { name: string; email?: string; phone?: string };
  boardMembers?: { name: string; role: string; email?: string }[];
  securityTeam?: { name: string; role: string; email?: string }[];
  complianceTeam?: { name: string; role: string; email?: string }[];
  itTeamLeads?: { name: string; area: string; email?: string }[];
  keyStakeholders?: { name: string; role: string; department: string; email?: string }[];
}

export interface CompanyProfileProductsAndServices {
  primaryProducts?: { name: string; description?: string }[];
  primaryServices?: { name: string; description?: string }[];
  customerSegments?: ('B2B' | 'B2C' | 'Government' | 'Enterprise' | 'SMB')[];
  slaCommitments?: { service: string; availability: string; responseTime?: string }[];
  serviceAvailabilityRequirements?: string;
}

export interface CompanyProfileGeographicOperations {
  countriesOfOperation?: string[];
  officeLocations?: { address: string; type: 'headquarters' | 'regional' | 'satellite' | 'remote'; employeeCount?: number }[];
  dataCenterLocations?: { location: string; type: 'primary' | 'disaster_recovery' | 'backup'; provider?: string }[];
  customerRegionsServed?: string[];
  regulatoryJurisdictions?: string[];
}

export interface CompanyProfileSecurityInfrastructure {
  networkArchitectureSummary?: string;
  firewallVendor?: string;
  idsIpsVendor?: string;
  siemSolution?: string;
  endpointProtection?: string;
  encryptionStandards?: { type: string; algorithm: string; keyLength?: number }[];
  backupSolutions?: { type: string; frequency: string; retention?: string }[];
  disasterRecoverySites?: { location: string; type: string; rtoHours?: number }[];
  vpnSolution?: string;
  mfaProvider?: string;
  identityProvider?: string;
}

export interface CompanyProfileBusinessContinuity {
  rtoHours?: number;
  rpoHours?: number;
  bcdrPlanExists?: boolean;
  lastDrTestDate?: string;
  criticalSystems?: { system: string; rtoHours: number; rpoHours: number }[];
  backupFrequency?: string;
  incidentResponsePlanExists?: boolean;
  lastIncidentResponseTest?: string;
}

export interface CompanyProfileVendorManagement {
  criticalVendors?: { name: string; service: string; securityAssessmentStatus?: 'pending' | 'approved' | 'requires_review'; lastAssessmentDate?: string }[];
  thirdPartyIntegrations?: { name: string; type: string; dataShared?: string[] }[];
  vendorRiskAssessmentFrequency?: string;
}

export interface CompanyProfileFrameworkConfigs {
  fedramp?: {
    level: 'low' | 'moderate' | 'high';
    impactLevel: {
      confidentiality: 'low' | 'moderate' | 'high';
      integrity: 'low' | 'moderate' | 'high';
      availability: 'low' | 'moderate' | 'high';
    };
    selectedControls: string[];
  };
  nist80053?: {
    version: 'revision-5';
    selectedControlFamilies: string[];
  };
  iso27001?: {
    version: '2022';
    scope: string;
    selectedControls: string[];
  };
  soc2?: {
    trustServices: ('security' | 'availability' | 'processing' | 'confidentiality' | 'privacy')[];
    reportType: 'type1' | 'type2';
  };
}

export interface CompanyProfile {
  id: string;
  organizationId: string;
  createdBy: string;
  companyName: string;
  industry: string;
  companySize: string;
  headquarters: string;
  cloudInfrastructure: string[];
  dataClassification: string;
  businessApplications: string;
  complianceFrameworks: string[];
  contactInfo: CompanyProfileContactInfo | null;
  websiteUrl: string | null;
  organizationStructure: CompanyProfileOrganizationStructure | null;
  keyPersonnel: CompanyProfileKeyPersonnel | null;
  productsAndServices: CompanyProfileProductsAndServices | null;
  geographicOperations: CompanyProfileGeographicOperations | null;
  securityInfrastructure: CompanyProfileSecurityInfrastructure | null;
  businessContinuity: CompanyProfileBusinessContinuity | null;
  vendorManagement: CompanyProfileVendorManagement | null;
  frameworkConfigs: CompanyProfileFrameworkConfigs | null;
  uploadedDocs: Record<string, unknown> | null;
  aiResearchData: Record<string, unknown> | null;
  isActive: boolean;
  createdAt: TimestampValue;
  updatedAt: TimestampValue;
}

export type InsertCompanyProfile = Omit<CompanyProfile, 'id' | 'createdAt' | 'updatedAt'> & {
  id?: string;
  isActive?: boolean;
};

export interface Document {
  id: string;
  organizationId: string | null;
  companyProfileId: string;
  createdBy: string;
  title: string;
  description: string | null;
  framework: string;
  subFramework: string | null;
  category: string;
  documentType: string;
  content: string;
  templateData: unknown;
  status: string;
  version: number;
  tags: string[] | null;
  fileName: string | null;
  fileType: string | null;
  fileSize: number | null;
  downloadUrl: string | null;
  reviewedBy: string | null;
  reviewedAt: TimestampValue | null;
  approvedBy: string | null;
  approvedAt: TimestampValue | null;
  aiGenerated: boolean;
  aiModel: string | null;
  generationPrompt: string | null;
  deletedAt: TimestampValue | null;
  createdAt: TimestampValue;
  updatedAt: TimestampValue;
}

export interface DocumentVersion {
  id: string;
  documentId: string;
  organizationId: string | null;
  versionNumber: number;
  title: string;
  content: string;
  changes: string | null;
  changeType: 'major' | 'minor' | 'patch' | null;
  createdBy: string;
  createdAt: TimestampValue | null;
  status: 'draft' | 'published' | 'archived' | null;
  fileSize: number | null;
  checksum: string | null;
}

export interface DocumentApproval {
  id: string;
  documentId: string;
  organizationId: string | null;
  versionId: string | null;
  requestedBy: string;
  approverRole: 'ciso' | 'compliance_officer' | 'legal_counsel' | 'ceo' | 'manager';
  assignedTo: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'withdrawn' | null;
  comments: string | null;
  priority: 'low' | 'medium' | 'high' | 'urgent' | null;
  dueDate: TimestampValue | null;
  approvedAt: TimestampValue | null;
  rejectedAt: TimestampValue | null;
  createdAt: TimestampValue | null;
  updatedAt: TimestampValue | null;
}

export interface GenerationJob {
  id: string;
  organizationId: string | null;
  companyProfileId: string;
  createdBy: string;
  framework: string;
  status: string;
  progress: number;
  documentsGenerated: number;
  totalDocuments: number;
  currentDocument: string | null;
  errorMessage: string | null;
  completedAt: TimestampValue | null;
  createdAt: TimestampValue;
  updatedAt: TimestampValue;
}

export interface FrameworkControlStatus {
  id: string;
  organizationId: string;
  framework: 'iso27001' | 'soc2' | 'fedramp' | 'nist';
  controlId: string;
  status: 'not_started' | 'in_progress' | 'implemented' | 'not_applicable' | null;
  evidenceStatus: 'none' | 'partial' | 'complete' | null;
  notes: string | null;
  updatedBy: string | null;
  updatedAt: TimestampValue | null;
}

export interface AuditLog {
  id: string;
  userId: string | null;
  organizationId: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  oldValues: unknown;
  newValues: unknown;
  ipAddress: string;
  userAgent: string | null;
  riskLevel: string;
  additionalContext: unknown;
  timestamp: TimestampValue;
  signature: string | null;
  previousSignature: string | null;
}

export interface AuditTrail {
  id: string;
  entityType: string;
  entityId: string;
  action: string;
  userId: string;
  userEmail: string | null;
  userName: string | null;
  organizationId: string | null;
  oldValues: unknown;
  newValues: unknown;
  metadata: unknown;
  timestamp: TimestampValue | null;
  ipAddress: string | null;
  userAgent: string | null;
  sessionId: string | null;
}

export interface Risk {
  id: string;
  organizationId: string;
  title: string;
  description: string | null;
  category: string;
  status: string;
  inherentLikelihood: number;
  inherentImpact: number;
  inherentScore: number;
  residualLikelihood: number;
  residualImpact: number;
  residualScore: number;
  mitigatingControls: string[] | null;
  treatmentPlan: string | null;
  createdBy: string | null;
  createdAt: TimestampValue;
  updatedAt: TimestampValue;
}

export interface Vendor {
  id: string;
  organizationId: string;
  name: string;
  serviceDescription: string | null;
  dataClassification: string;
  securityStatus: string;
  lastAssessmentDate: TimestampValue | null;
  soc2Status: string;
  iso27001Status: string;
  createdBy: string | null;
  createdAt: TimestampValue;
  updatedAt: TimestampValue;
}

export interface VendorQuestionnaire {
  id: string;
  vendorId: string;
  organizationId: string;
  status: string;
  score: number | null;
  questionsJson: unknown;
  sentAt: TimestampValue | null;
  receivedAt: TimestampValue | null;
  reviewedAt: TimestampValue | null;
  createdAt: TimestampValue;
  updatedAt: TimestampValue;
}

export interface QuestionnaireSolver {
  id: string;
  organizationId: string;
  fileName: string;
  status: string;
  totalQuestionsCount: number;
  completedQuestionsCount: number;
  averageConfidenceScore: string | null;
  questionsData: unknown;
  filePath: string | null;
  createdBy: string | null;
  createdAt: TimestampValue;
  updatedAt: TimestampValue;
}

export interface PolicyAcknowledgment {
  id: string;
  organizationId: string | null;
  userId: string;
  documentId: string;
  signedAt: TimestampValue;
  signatureEnvelope: {
    algorithm: string;
    hash: string;
    hmac: string;
    ipAddress: string;
  };
}

export interface Notification {
  id: string;
  userId: string;
  organizationId: string | null;
  type: 'document' | 'compliance' | 'security' | 'team' | 'system' | 'ai';
  title: string;
  message: string;
  link: string | null;
  isRead: boolean;
  metadata: {
    entityType?: string;
    entityId?: string;
    actionType?: string;
    severity?: 'low' | 'medium' | 'high' | 'critical';
  } | null;
  createdAt: TimestampValue;
}

export interface KeyRotationHistory {
  id: string;
  keyName: string;
  keyType: string;
  previousKeyId: string | null;
  newKeyId: string;
  rotationReason: string;
  rotatedBy: string | null;
  keyMetadata: {
    algorithm?: string;
    keySize?: number;
    expiresAt?: string;
    purpose?: string;
  } | null;
  status: 'pending' | 'active' | 'revoked' | 'expired';
  rotatedAt: TimestampValue;
  activatedAt: TimestampValue | null;
  revokedAt: TimestampValue | null;
}

export interface DatabaseSnapshot {
  id: string;
  snapshotType: string;
  filePath: string | null;
  sizeBytes: number | null;
  createdAt: TimestampValue;
  retentionUntil: TimestampValue | null;
  description: string | null;
}

export interface UsageMetric {
  id: string;
  eventType: string;
  eventData: string | null;
  timestamp: TimestampValue;
}
