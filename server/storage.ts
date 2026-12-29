import {
  type User,
  type UpsertUser,
  type InsertUser,
  type Organization,
  type InsertOrganization,
  type UserOrganization,
  type InsertUserOrganization,
  type CompanyProfile,
  type InsertCompanyProfile,
  type Document,
  type InsertDocument,
  type GenerationJob,
  type InsertGenerationJob,
  type GapAnalysisReport,
  type InsertGapAnalysisReport,
  type GapAnalysisFinding,
  type InsertGapAnalysisFinding,
  type RemediationRecommendation,
  type InsertRemediationRecommendation,
  type ComplianceMaturityAssessment,
  type InsertComplianceMaturityAssessment,
  type ContactMessage,
  type InsertContactMessage,
  type DocumentApproval,
  type InsertDocumentApproval,
  type UserInvitation,
  type InsertUserInvitation,
  type UserSession,
  type InsertUserSession,
  type Role,
  type RoleAssignment,
  type FrameworkControlStatus,
  type InsertFrameworkControlStatus,
  type Notification,
  type InsertNotification,
  type AuditLog,
  type InsertAuditLog,
  type DocumentVersion,
  type InsertDocumentVersion,
  type PolicyAcknowledgment,
  type InsertPolicyAcknowledgment,
  type Risk,
  type InsertRisk,
  type AgentState,
  type Vendor,
  type InsertVendor,
  type VendorQuestionnaire,
  type InsertVendorQuestionnaire,
  type QuestionnaireSolver,
  type InsertQuestionnaireSolver,
  type AgentToolLog,
  type InsertAgentToolLog,
  type EvidenceAnalysis,
  type InsertEvidenceAnalysis,
  type TrustCenterNda,
  type InsertTrustCenterNda,
  type TrustCenterDownload,
  type InsertTrustCenterDownload,
  type MockAudit,
  type InsertMockAudit,
} from "@shared/schema";
import { db } from "./db";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite/vector";
import path from "path";
import * as schema from "@shared/schema";

import { createUsersRepository, sanitizeUser, type SafeUser } from "./repositories/usersRepository";
import { createOrganizationsRepository } from "./repositories/organizationsRepository";
import { createCompanyProfilesRepository } from "./repositories/companyProfilesRepository";
import {
  createDocumentsRepository,
  type DocumentSummary,
  type DocumentStats,
} from "./repositories/documentsRepository";
import { createGenerationJobsRepository } from "./repositories/generationJobsRepository";
import { createGapAnalysisRepository } from "./repositories/gapAnalysisRepository";
import { createComplianceMaturityRepository } from "./repositories/complianceMaturityRepository";
import { createAuditRepository } from "./repositories/auditRepository";
import { createContactRepository } from "./repositories/contactRepository";
import { createApprovalsRepository } from "./repositories/approvalsRepository";
import { createRolesRepository } from "./repositories/rolesRepository";
import { createFrameworksRepository } from "./repositories/frameworksRepository";
import { createNotificationsRepository } from "./repositories/notificationsRepository";
import { createInvitationsRepository } from "./repositories/invitationsRepository";
import { createSessionsRepository } from "./repositories/sessionsRepository";
import { createPolicyAcknowledgmentsRepository } from "./repositories/policyAcknowledgmentsRepository";
import { createRisksRepository } from "./repositories/risksRepository";
import { createVendorsRepository } from "./repositories/vendorsRepository";
import { createQuestionnaireSolverRepository } from "./repositories/questionnaireSolverRepository";
import { createAgentToolLogRepository } from "./repositories/agentToolLogRepository";
import { createEvidenceAnalysisRepository } from "./repositories/evidenceAnalysisRepository";
import { createTrustCenterRepository } from "./repositories/trustCenterRepository";
import { createMockAuditRepository } from "./repositories/mockAuditRepository";
import type { UserFilters, PaginationParams, PaginatedResult } from "./repositories/utils";

export { sanitizeUser, type SafeUser, type DocumentSummary, type DocumentStats };

export interface IStorage {
  // User operations
  getUser(id: string): Promise<User | undefined>;
  getUserSafe(id: string): Promise<SafeUser<User> | undefined>;
  getUserByEmail(email: string): Promise<User | undefined>;
  createUser(user: InsertUser): Promise<User>;
  updateUser(id: string, user: Partial<InsertUser>): Promise<User | undefined>;
  upsertUser(user: UpsertUser): Promise<User>;

  // Extended user management operations
  getAllUsers(filters?: UserFilters, pagination?: PaginationParams): Promise<PaginatedResult<User>>;
  deleteUser(id: string): Promise<boolean>;
  suspendUser(id: string, reason?: string): Promise<User | undefined>;
  reactivateUser(id: string): Promise<User | undefined>;
  bulkUpdateUsers(ids: string[], updates: Partial<InsertUser>): Promise<number>;

  // User invitation operations
  createInvitation(invitation: InsertUserInvitation): Promise<UserInvitation>;
  getInvitation(id: string): Promise<UserInvitation | undefined>;
  getInvitationByToken(token: string): Promise<UserInvitation | undefined>;
  getInvitationsByOrganization(
    organizationId: string,
    pagination?: PaginationParams
  ): Promise<UserInvitation[]>;
  getPendingInvitations(
    organizationId?: string,
    pagination?: PaginationParams
  ): Promise<UserInvitation[]>;
  updateInvitation(
    id: string,
    updates: Partial<InsertUserInvitation>
  ): Promise<UserInvitation | undefined>;
  revokeInvitation(id: string): Promise<boolean>;
  acceptInvitation(token: string, userId: string): Promise<UserInvitation | undefined>;

  // User session operations
  createUserSession(session: InsertUserSession): Promise<UserSession>;
  getUserSessions(userId: string, pagination?: PaginationParams): Promise<UserSession[]>;
  getActiveUserSessions(userId: string, pagination?: PaginationParams): Promise<UserSession[]>;
  terminateSession(sessionId: string): Promise<boolean>;
  terminateAllUserSessions(userId: string): Promise<number>;
  updateSessionActivity(sessionId: string): Promise<UserSession | undefined>;
  cleanupExpiredSessions(): Promise<number>;

  // Organization operations
  getOrganizations(pagination?: PaginationParams): Promise<Organization[]>;
  getOrganization(id: string): Promise<Organization | undefined>;
  getOrganizationBySlug(slug: string): Promise<Organization | undefined>;
  getOrganizationByEntraTenantId(tenantId: string): Promise<Organization | undefined>;
  createOrganization(org: InsertOrganization): Promise<Organization>;
  updateOrganization(
    id: string,
    org: Partial<InsertOrganization>
  ): Promise<Organization | undefined>;

  // User-Organization operations
  getUserOrganizations(userId: string, pagination?: PaginationParams): Promise<UserOrganization[]>;
  getOrganizationUsers(
    organizationId: string,
    pagination?: PaginationParams
  ): Promise<UserOrganization[]>;
  addUserToOrganization(membership: InsertUserOrganization): Promise<UserOrganization>;
  updateUserOrganizationRole(
    userId: string,
    organizationId: string,
    role: string
  ): Promise<UserOrganization | undefined>;
  removeUserFromOrganization(userId: string, organizationId: string): Promise<boolean>;

  // Company Profile methods
  getCompanyProfile(id: string): Promise<CompanyProfile | undefined>;
  getCompanyProfiles(
    organizationId?: string,
    pagination?: PaginationParams
  ): Promise<CompanyProfile[]>;
  createCompanyProfile(profile: InsertCompanyProfile): Promise<CompanyProfile>;
  updateCompanyProfile(
    id: string,
    profile: Partial<InsertCompanyProfile>
  ): Promise<CompanyProfile | undefined>;

  // Document methods
  getDocument(id: string, organizationId?: string): Promise<Document | undefined>;
  getDocuments(
    organizationId?: string,
    pagination?: PaginationParams,
    options?: { omitContent?: boolean }
  ): Promise<Document[]>;
  getDocumentsSummary(
    organizationId?: string,
    pagination?: PaginationParams
  ): Promise<DocumentSummary[]>;
  getDocumentStats(organizationId: string): Promise<DocumentStats>;
  getDocumentsByCompanyProfile(
    companyProfileId: string,
    pagination?: PaginationParams
  ): Promise<Document[]>;
  getDocumentsByFramework(
    framework: string,
    organizationId?: string,
    pagination?: PaginationParams,
    options?: { omitContent?: boolean }
  ): Promise<Document[]>;
  createDocument(document: InsertDocument): Promise<Document>;
  updateDocument(id: string, document: Partial<InsertDocument>): Promise<Document | undefined>;
  deleteDocument(id: string): Promise<boolean>;

  // Generation Job methods
  getGenerationJob(id: string): Promise<GenerationJob | undefined>;
  getGenerationJobs(
    organizationId?: string,
    pagination?: PaginationParams
  ): Promise<GenerationJob[]>;
  getGenerationJobsByCompanyProfile(
    companyProfileId: string,
    pagination?: PaginationParams
  ): Promise<GenerationJob[]>;
  createGenerationJob(job: InsertGenerationJob): Promise<GenerationJob>;
  updateGenerationJob(
    id: string,
    job: Partial<InsertGenerationJob>
  ): Promise<GenerationJob | undefined>;

  // Gap analysis methods
  createGapAnalysisReport(report: InsertGapAnalysisReport): Promise<GapAnalysisReport>;
  getGapAnalysisReports(
    organizationId: string,
    pagination?: PaginationParams
  ): Promise<GapAnalysisReport[]>;
  getGapAnalysisReport(id: string): Promise<GapAnalysisReport | undefined>;
  updateGapAnalysisReport(
    id: string,
    updates: Partial<GapAnalysisReport>
  ): Promise<GapAnalysisReport>;
  createGapAnalysisFinding(finding: InsertGapAnalysisFinding): Promise<GapAnalysisFinding>;
  getGapAnalysisFindings(
    reportId: string,
    pagination?: PaginationParams
  ): Promise<GapAnalysisFinding[]>;
  getGapAnalysisFinding(id: string): Promise<GapAnalysisFinding | undefined>;
  createRemediationRecommendation(
    recommendation: InsertRemediationRecommendation
  ): Promise<RemediationRecommendation>;
  getRemediationRecommendations(
    findingId: string,
    pagination?: PaginationParams
  ): Promise<RemediationRecommendation[]>;
  getRemediationRecommendationsByFindingIds(
    findingIds: string[]
  ): Promise<RemediationRecommendation[]>;
  getRemediationRecommendation(id: string): Promise<RemediationRecommendation | undefined>;
  updateRemediationRecommendation(
    id: string,
    updates: Partial<RemediationRecommendation>
  ): Promise<RemediationRecommendation>;
  createComplianceMaturityAssessment(
    assessment: InsertComplianceMaturityAssessment
  ): Promise<ComplianceMaturityAssessment>;
  getComplianceMaturityAssessment(
    organizationId: string,
    framework: ComplianceMaturityAssessment["framework"]
  ): Promise<ComplianceMaturityAssessment | undefined>;

  // Contact messages
  createContactMessage(message: InsertContactMessage): Promise<ContactMessage>;

  // Document approvals
  getDocumentApprovals(
    status?: string,
    organizationId?: string,
    pagination?: PaginationParams
  ): Promise<DocumentApproval[]>;
  getDocumentApproval(id: string, organizationId?: string): Promise<DocumentApproval | undefined>;
  getDocumentApprovalsByDocumentId(
    documentId: string,
    pagination?: PaginationParams
  ): Promise<DocumentApproval[]>;
  createDocumentApproval(approval: InsertDocumentApproval): Promise<DocumentApproval>;
  updateDocumentApproval(
    id: string,
    updates: Partial<InsertDocumentApproval>,
    organizationId?: string
  ): Promise<DocumentApproval | undefined>;

  // Role-based access control
  getUserRoleAssignments(
    userId: string,
    organizationId?: string
  ): Promise<Array<RoleAssignment & { role: Role | null }>>;

  // Framework Control Status methods
  getFrameworkControlStatuses(
    organizationId: string,
    framework: string,
    pagination?: PaginationParams
  ): Promise<FrameworkControlStatus[]>;
  updateFrameworkControlStatus(
    organizationId: string,
    framework: string,
    controlId: string,
    updates: Partial<InsertFrameworkControlStatus>
  ): Promise<FrameworkControlStatus>;

  // Notification methods
  getNotifications(userId: string, limitOrPagination?: number | PaginationParams): Promise<Notification[]>;
  getUnreadNotificationCount(userId: string): Promise<number>;
  createNotification(notification: InsertNotification): Promise<Notification>;
  markNotificationAsRead(id: string, userId: string): Promise<Notification | undefined>;
  markAllNotificationsAsRead(userId: string): Promise<number>;
  deleteNotification(id: string, userId: string): Promise<boolean>;

  // Versioning operations
  getDocumentVersions(
    documentId: string,
    pagination?: PaginationParams
  ): Promise<DocumentVersion[]>;
  getDocumentVersion(
    documentId: string,
    versionNumber: number
  ): Promise<DocumentVersion | undefined>;
  createDocumentVersion(version: InsertDocumentVersion): Promise<DocumentVersion>;
  deleteDocumentVersion(documentId: string, versionNumber: number): Promise<boolean>;

  // Audit operations
  createAuditEntry(entry: InsertAuditLog): Promise<AuditLog>;
  getLatestAuditSignature(organizationId?: string): Promise<string | null>;
  getAuditLogById(id: string, organizationId: string): Promise<AuditLog | null>;
  getAuditLogsByDateRange(
    startDate: Date,
    endDate: Date,
    organizationId?: string,
    pagination?: PaginationParams
  ): Promise<AuditLog[]>;
  verifyAuditChain(
    limit: number,
    organizationId?: string
  ): Promise<{ valid: boolean; failedId?: string; count: number }>;
  getAuditLogsDetailed(
    organizationId: string,
    query: {
      page?: number;
      limit?: number;
      entityType?: string;
      action?: string;
      dateFrom?: Date;
      dateTo?: Date;
    }
  ): Promise<{ data: AuditLog[]; total: number }>;
  getAuditStats(organizationId: string): Promise<{
    totalEvents: number;
    highRiskEvents: number;
    actions: Record<string, number>;
    entities: Record<string, number>;
    totalActions: number;
    activeUsers: number;
    actionsByType: Record<string, number>;
    recentActivity: Array<{ date: string; count: number }>;
  }>;

  // Policy Acknowledgment operations
  createPolicyAcknowledgment(ack: InsertPolicyAcknowledgment): Promise<PolicyAcknowledgment>;
  getPolicyAcknowledgmentsByUser(
    userId: string,
    pagination?: PaginationParams
  ): Promise<PolicyAcknowledgment[]>;
  getPolicyAcknowledgment(
    userId: string,
    documentId: string
  ): Promise<PolicyAcknowledgment | undefined>;
  getPolicyAcknowledgmentsByDocument(
    documentId: string,
    pagination?: PaginationParams
  ): Promise<PolicyAcknowledgment[]>;

  // Risk catalog operations
  createRisk(risk: InsertRisk): Promise<Risk>;
  getRisk(id: string, organizationId?: string): Promise<Risk | undefined>;
  getRisks(orgId: string, pagination?: PaginationParams): Promise<Risk[]>;
  updateRisk(
    id: string,
    risk: Partial<InsertRisk>,
    organizationId?: string
  ): Promise<Risk | undefined>;
  deleteRisk(id: string, organizationId?: string): Promise<boolean>;

  // Agent State Store operations
  getAgentState(agentId: string): Promise<AgentState | undefined>;
  saveAgentState(state: {
    agentId: string;
    agentName: string;
    trajectory: any[];
    variables: any;
    status: string;
    organizationId: string;
  }): Promise<AgentState>;
  deleteAgentState(agentId: string): Promise<boolean>;

  // Third-party Vendor operations
  getVendor(id: string, organizationId?: string): Promise<Vendor | undefined>;
  getVendors(organizationId: string, pagination?: PaginationParams): Promise<Vendor[]>;
  createVendor(vendor: InsertVendor): Promise<Vendor>;
  updateVendor(
    id: string,
    vendor: Partial<InsertVendor>,
    organizationId?: string
  ): Promise<Vendor | undefined>;
  deleteVendor(id: string, organizationId?: string): Promise<boolean>;

  getVendorQuestionnaire(
    id: string,
    organizationId?: string
  ): Promise<VendorQuestionnaire | undefined>;
  getVendorQuestionnaires(
    vendorId: string,
    pagination?: PaginationParams
  ): Promise<VendorQuestionnaire[]>;
  createVendorQuestionnaire(
    questionnaire: InsertVendorQuestionnaire
  ): Promise<VendorQuestionnaire>;
  updateVendorQuestionnaire(
    id: string,
    questionnaire: Partial<InsertVendorQuestionnaire>,
    organizationId?: string
  ): Promise<VendorQuestionnaire | undefined>;
  deleteVendorQuestionnaire(id: string, organizationId?: string): Promise<boolean>;

  // Questionnaire Solver operations
  getQuestionnaireSolver(
    id: string,
    organizationId?: string
  ): Promise<QuestionnaireSolver | undefined>;
  getQuestionnaireSolvers(
    organizationId: string,
    pagination?: PaginationParams
  ): Promise<QuestionnaireSolver[]>;
  createQuestionnaireSolver(job: InsertQuestionnaireSolver): Promise<QuestionnaireSolver>;
  updateQuestionnaireSolver(
    id: string,
    job: Partial<InsertQuestionnaireSolver>,
    organizationId?: string
  ): Promise<QuestionnaireSolver | undefined>;
  deleteQuestionnaireSolver(id: string, organizationId?: string): Promise<boolean>;

  // Agent Tool Log operations
  getAgentToolLogs(organizationId: string, pagination?: PaginationParams): Promise<AgentToolLog[]>;
  getAgentToolLogsByAgent(agentId: string, pagination?: PaginationParams): Promise<AgentToolLog[]>;
  createAgentToolLog(log: InsertAgentToolLog): Promise<AgentToolLog>;

  // Evidence screenshot analysis operations
  getEvidenceAnalysis(id: string, organizationId?: string): Promise<EvidenceAnalysis | undefined>;
  getEvidenceAnalysisByFile(
    evidenceId: string,
    organizationId?: string
  ): Promise<EvidenceAnalysis | undefined>;
  getEvidenceAnalyses(
    organizationId: string,
    pagination?: PaginationParams
  ): Promise<EvidenceAnalysis[]>;
  createEvidenceAnalysis(analysis: InsertEvidenceAnalysis): Promise<EvidenceAnalysis>;
  updateEvidenceAnalysis(
    id: string,
    analysis: Partial<InsertEvidenceAnalysis>,
    organizationId?: string
  ): Promise<EvidenceAnalysis | undefined>;
  deleteEvidenceAnalysis(id: string, organizationId?: string): Promise<boolean>;

  // Trust Center operations
  getTrustCenterNda(id: string, organizationId?: string): Promise<TrustCenterNda | undefined>;
  getTrustCenterNdaByEmail(
    organizationId: string,
    email: string
  ): Promise<TrustCenterNda | undefined>;
  getTrustCenterNdaHistory(
    organizationId: string,
    pagination?: PaginationParams
  ): Promise<TrustCenterNda[]>;
  createTrustCenterNda(nda: InsertTrustCenterNda): Promise<TrustCenterNda>;
  updateTrustCenterNda(
    id: string,
    nda: Partial<InsertTrustCenterNda>,
    organizationId?: string
  ): Promise<TrustCenterNda | undefined>;
  createTrustCenterDownload(download: InsertTrustCenterDownload): Promise<TrustCenterDownload>;
  getTrustCenterDownloads(
    ndaId: string,
    pagination?: PaginationParams
  ): Promise<TrustCenterDownload[]>;
  getTrustCenterDownloadsByOrg(
    organizationId: string,
    pagination?: PaginationParams
  ): Promise<(TrustCenterDownload & { ndaEmail: string; ndaName: string; fileName: string })[]>;

  // AI Auditor Digital Twin Mock Audit operations
  getMockAudit(id: string, organizationId?: string): Promise<MockAudit | undefined>;
  getMockAudits(organizationId: string, pagination?: PaginationParams): Promise<MockAudit[]>;
  createMockAudit(audit: InsertMockAudit): Promise<MockAudit>;
  updateMockAudit(
    id: string,
    audit: Partial<InsertMockAudit>,
    organizationId?: string
  ): Promise<MockAudit | undefined>;
  deleteMockAudit(id: string, organizationId?: string): Promise<boolean>;
}

export function createStorage(dbClient: typeof db): IStorage {
  return {
    ...createUsersRepository(dbClient),
    ...createOrganizationsRepository(dbClient),
    ...createCompanyProfilesRepository(dbClient),
    ...createDocumentsRepository(dbClient),
    ...createGenerationJobsRepository(dbClient),
    ...createGapAnalysisRepository(dbClient),
    ...createComplianceMaturityRepository(dbClient),
    ...createAuditRepository(dbClient),
    ...createContactRepository(dbClient),
    ...createApprovalsRepository(dbClient),
    ...createRolesRepository(dbClient),
    ...createFrameworksRepository(dbClient),
    ...createNotificationsRepository(dbClient),
    ...createInvitationsRepository(dbClient),
    ...createSessionsRepository(dbClient),
    ...createPolicyAcknowledgmentsRepository(dbClient),
    ...createRisksRepository(dbClient),
    ...createVendorsRepository(dbClient),
    ...createQuestionnaireSolverRepository(dbClient),
    ...createAgentToolLogRepository(dbClient),
    ...createEvidenceAnalysisRepository(dbClient),
    ...createTrustCenterRepository(dbClient),
    ...createMockAuditRepository(dbClient),
  };
}

export const storage: IStorage = createStorage(db);

export class MemStorage {
  private dbInstance: any = null;
  private pg: any = null;
  private storageImpl: any = null;
  private initPromise: Promise<void> | null = null;

  constructor() {
    return new Proxy(this, {
      get(target, prop, receiver) {
        if (
          prop === "__proto__" ||
          prop === "constructor" ||
          prop === "prototype"
        ) {
          return Reflect.get(target, prop, receiver);
        }

        if (
          prop === "pg" ||
          prop === "dbInstance" ||
          prop === "close" ||
          prop === "ensureInitialized" ||
          prop === "initPromise" ||
          prop === "storageImpl"
        ) {
          return Reflect.get(target, prop, receiver);
        }

        return async function (...args: any[]) {
          await target.ensureInitialized();
          const method = Reflect.get(target.storageImpl, prop);
          if (typeof method !== "function") {
            throw new Error(`Method ${String(prop)} is not defined on storage`);
          }
          return method.apply(target.storageImpl, args);
        };
      },
    });
  }

  private async ensureInitialized() {
    if (this.initPromise) {
      return this.initPromise;
    }
    this.initPromise = (async () => {
      this.pg = new PGlite({
        extensions: { vector },
      });
      await this.pg.waitReady;
      await this.pg.exec("CREATE EXTENSION IF NOT EXISTS vector;");

      this.dbInstance = drizzle({ client: this.pg, schema });
      const migrationsFolder = path.resolve(process.cwd(), "server/migrations/postgres");
      await migrate(this.dbInstance, { migrationsFolder });
      this.storageImpl = createStorage(this.dbInstance);
    })();
    return this.initPromise;
  }

  async close() {
    if (this.pg) {
      await this.pg.close();
      this.pg = null;
      this.initPromise = null;
    }
  }
}
