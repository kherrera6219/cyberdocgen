import { useState, useEffect, useRef, lazy, Suspense, useMemo } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { getUserFriendlyErrorMessage } from "@/lib/errorFormatter";
import { DashboardSkeleton } from "@/components/loading/loading-skeleton";
import { DocumentPreview } from "@/components/templates/document-preview";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { ErrorCard } from "@/components/ui/loading-error-states";
import { useOrganization } from "@/contexts/OrganizationContext";
import { logger } from '../utils/logger';
import { Layers, CheckCircle2, Sparkles } from "lucide-react";
import type { Document, DocumentApproval, GenerationJob } from "@shared/types/schema";

// Sub-components
import { QuickStats } from "@/components/dashboard/QuickStats";
import { CompanyProfileSummary } from "@/components/dashboard/CompanyProfileSummary";
import { FrameworkGenerationCards } from "@/components/dashboard/FrameworkGenerationCards";
import { RecentDocuments } from "@/components/dashboard/RecentDocuments";
import { GenerationProgressDialog } from "@/components/dashboard/GenerationProgressDialog";
import { ActivityFeed } from "@/components/activity/ActivityFeed";
import { useLocation } from "wouter";

const AIInsightsDashboard = lazy(() => import("@/components/ai/AIInsightsDashboard").then(m => ({ default: m.AIInsightsDashboard })));
const RiskHeatmap = lazy(() => import("@/components/ai/RiskHeatmap").then(m => ({ default: m.RiskHeatmap })));
const ControlPrioritizer = lazy(() => import("@/components/ai/ControlPrioritizer").then(m => ({ default: m.ControlPrioritizer })));

const GENERATION_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes timeout
type ApiArrayResponse<T> = { success?: boolean; data?: T[] };

interface PreviewTemplate {
  title: string;
  description: string;
  category: string;
  priority: number;
  preview: string;
}

const DEFAULT_FRAMEWORK_TEMPLATES: Record<string, PreviewTemplate[]> = {
  ISO27001: [
    { title: "Information Security Policy", description: "Overarching ISMS governance policy aligned with ISO 27001 Clause 5.2.", category: "Policy", priority: 1, preview: "" },
    { title: "Statement of Applicability (SoA)", description: "Mapping of all Annex A controls, justifications, and implementation statuses.", category: "Assessment", priority: 2, preview: "" },
    { title: "Risk Assessment & Treatment Plan", description: "Methodology for identifying, scoring, and treating information security risks.", category: "Assessment", priority: 3, preview: "" },
    { title: "Access Control Standard", description: "Identity lifecycle, least privilege, and MFA enforcement requirements.", category: "Policy", priority: 4, preview: "" },
    { title: "Incident Management Procedure", description: "Detection, escalation, containment, and post-incident review workflows.", category: "Procedure", priority: 5, preview: "" },
  ],
  SOC2: [
    { title: "System Description (Trust Services Criteria)", description: "Comprehensive description of system boundaries, components, and controls.", category: "Assessment", priority: 1, preview: "" },
    { title: "Logical Access & Identity Policy", description: "CC6.1–CC6.3 controls governing authentication, provisioning, and access reviews.", category: "Policy", priority: 2, preview: "" },
    { title: "Change Management Procedure", description: "CC8.1 SDLC peer review, CI/CD testing, and production release approvals.", category: "Procedure", priority: 3, preview: "" },
    { title: "Business Continuity & Disaster Recovery Plan", description: "Availability and recovery objectives, backup testing, and failover procedures.", category: "Procedure", priority: 4, preview: "" },
    { title: "Vendor Risk Management Policy", description: "CC9.2 third-party due diligence, security questionnaires, and annual reviews.", category: "Policy", priority: 5, preview: "" },
  ],
  FedRAMP: [
    { title: "System Security Plan (SSP)", description: "NIST SP 800-53 Rev 5 control implementation narratives for FedRAMP authorization.", category: "Assessment", priority: 1, preview: "" },
    { title: "Continuous Monitoring Plan (ConMon)", description: "Monthly vulnerability scanning, POA&M tracking, and annual assessments.", category: "Procedure", priority: 2, preview: "" },
    { title: "Configuration Management Plan", description: "CM family baseline hardening, change control boards, and drift monitoring.", category: "Policy", priority: 3, preview: "" },
    { title: "Incident Response Plan (FedRAMP)", description: "US-CERT / CISA reporting timelines, containment playbooks, and tabletop testing.", category: "Procedure", priority: 4, preview: "" },
  ],
  NIST: [
    { title: "Cybersecurity Governance & Risk Strategy", description: "NIST CSF 2.0 Govern (GV) policies, roles, and supply chain risk management.", category: "Policy", priority: 1, preview: "" },
    { title: "Asset Management & Data Protection Standard", description: "Identify & Protect controls for inventory, encryption, and access governance.", category: "Policy", priority: 2, preview: "" },
    { title: "Security Monitoring & Response Playbook", description: "Detect, Respond, and Recover procedures with continuous telemetry.", category: "Procedure", priority: 3, preview: "" },
  ],
};

function unwrapArrayData<T>(payload: T[] | ApiArrayResponse<T> | undefined): T[] {
  if (Array.isArray(payload)) {
    return payload;
  }
  if (payload && Array.isArray(payload.data)) {
    return payload.data;
  }
  return [];
}

export default function Dashboard() {
  const { toast } = useToast();
  const [, setLocation] = useLocation();
  const [isGenerating, setIsGenerating] = useState(false);
  const [generationProgress, setGenerationProgress] = useState(0);
  const [currentFramework, setCurrentFramework] = useState("");
  const [showPreview, setShowPreview] = useState(false);
  const [previewFramework, setPreviewFramework] = useState("");
  const [showCustomizer, setShowCustomizer] = useState(false);
  const [selectedFramework, setSelectedFramework] = useState("");

  // Ref for tracking component mount state, active job ID, and polling cleanup
  const isMountedRef = useRef(true);
  const activeJobIdRef = useRef<string | null>(null);
  const pollAbortControllerRef = useRef<AbortController | null>(null);
  const pollingTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const generationTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Cleanup on unmount
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      pollAbortControllerRef.current?.abort();
      if (pollingTimeoutRef.current) {
        clearTimeout(pollingTimeoutRef.current);
        pollingTimeoutRef.current = null;
      }
      if (generationTimeoutRef.current) {
        clearTimeout(generationTimeoutRef.current);
        generationTimeoutRef.current = null;
      }
    };
  }, []);

  // Get company profile from shared context
  const {
    profile,
    isLoading: profilesLoading,
    isError: profilesError,
    refetch: refetchProfiles,
  } = useOrganization();

  // Get documents
  const {
    data: documentsResponse,
    isLoading: documentsLoading,
    isError: documentsError,
    refetch: refetchDocuments,
  } = useQuery<Document[] | ApiArrayResponse<Document>>({
    queryKey: ["/api/documents"],
  });

  const documents = useMemo(() => unwrapArrayData(documentsResponse), [documentsResponse]);

  const { data: approvalsResponse } = useQuery<DocumentApproval[] | ApiArrayResponse<DocumentApproval>>({
    queryKey: ["/api/approvals?status=pending"],
  });
  const approvals = useMemo(() => unwrapArrayData(approvalsResponse), [approvalsResponse]);

  const { data: templatesResponse } = useQuery<PreviewTemplate[] | ApiArrayResponse<PreviewTemplate>>({
    queryKey: ["/api/document-templates", previewFramework],
    enabled: showPreview && Boolean(previewFramework),
    queryFn: async () => {
      try {
        const res = await apiRequest(`/api/document-templates?framework=${encodeURIComponent(previewFramework)}`, "GET");
        const templates = res?.data?.templates ?? res?.templates;
        return Array.isArray(templates) ? templates : unwrapArrayData<PreviewTemplate>(res);
      } catch {
        return [];
      }
    },
  });

  const previewTemplates = useMemo<PreviewTemplate[]>(() => {
    const remote = unwrapArrayData(templatesResponse);
    if (remote.length > 0) {
      return remote.map((tpl, idx) => ({
        title: tpl.title,
        description: tpl.description || "",
        category: tpl.category || "Policy",
        priority: typeof tpl.priority === "number" ? tpl.priority : idx + 1,
        preview: tpl.preview || "",
      }));
    }
    const normalizedKey = previewFramework.replace(/[^a-zA-Z0-9]/g, "").toUpperCase();
    const matchedKey = Object.keys(DEFAULT_FRAMEWORK_TEMPLATES).find(
      (k) => k.toUpperCase() === normalizedKey || normalizedKey.includes(k.toUpperCase())
    );
    return matchedKey ? DEFAULT_FRAMEWORK_TEMPLATES[matchedKey] : DEFAULT_FRAMEWORK_TEMPLATES.ISO27001;
  }, [templatesResponse, previewFramework]);

  // Calculate stats with guards for undefined data
  const completedDocs = documents?.filter(doc => doc.status === 'complete').length ?? 0;
  const activeFrameworks = documents?.length > 0
    ? Array.from(new Set(documents.map(doc => doc.framework))).length
    : 0;

  // Framework stats with guards
  const iso27001Docs = documents?.filter(doc => doc.framework === 'ISO27001' && doc.status === 'complete').length ?? 0;
  const soc2Docs = documents?.filter(doc => doc.framework === 'SOC2' && doc.status === 'complete').length ?? 0;

  const iso27001Progress = Math.round((iso27001Docs / 14) * 100);
  const soc2Progress = Math.round((soc2Docs / 12) * 100);

  const recentDocuments = [...documents]
    .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime())
    .slice(0, 3);

  const nextApprovalDeadline = useMemo(() => {
    const pendingDeadlines = approvals
      .filter((approval) => approval.status === "pending" && approval.dueDate)
      .map((approval) => new Date(approval.dueDate as Date | string))
      .filter((date) => !Number.isNaN(date.getTime()))
      .sort((a, b) => a.getTime() - b.getTime());

    return pendingDeadlines[0] ?? null;
  }, [approvals]);

  // Cleanup function for local polling state
  const cleanupGeneration = () => {
    pollAbortControllerRef.current?.abort();
    pollAbortControllerRef.current = null;
    if (pollingTimeoutRef.current) {
      clearTimeout(pollingTimeoutRef.current);
      pollingTimeoutRef.current = null;
    }
    if (generationTimeoutRef.current) {
      clearTimeout(generationTimeoutRef.current);
      generationTimeoutRef.current = null;
    }
    activeJobIdRef.current = null;
    setIsGenerating(false);
    setGenerationProgress(0);
    setCurrentFramework("");
  };

  // Cancel active generation job on the backend to stop LLM token spend (UX-H2)
  const handleCancelGeneration = async () => {
    const jobIdToCancel = activeJobIdRef.current;
    cleanupGeneration();

    if (jobIdToCancel) {
      try {
        await apiRequest(`/api/generation-jobs/${jobIdToCancel}/cancel`, {
          method: "POST",
        });
        toast({
          title: "Generation Cancelled",
          description: "Document generation has been stopped on the server.",
        });
      } catch (error) {
        logger.error("Failed to cancel generation job:", error);
        toast({
          title: "Cancellation Warning",
          description: getUserFriendlyErrorMessage(
            error,
            "Stopped tracking progress, but the server cancellation request could not be confirmed."
          ),
          variant: "destructive",
        });
      }
    }
  };

  // Document generation mutation - must be called before any conditional returns
  const generateDocsMutation = useMutation({
    mutationFn: async ({ framework }: { framework: string }) => {
      if (!profile) throw new Error("No company profile found");

      return await apiRequest("/api/documents/generate", {
        method: "POST",
        body: {
          companyProfileId: profile.id,
          framework,
        },
      });
    },
    onSuccess: (data: { jobId?: string; data?: { jobId?: string } }) => {
      const jobId = data?.data?.jobId ?? data?.jobId;
      if (!jobId) {
        cleanupGeneration();
        toast({
          title: "Generation Failed",
          description: "Generation job could not be started.",
          variant: "destructive",
        });
        return;
      }

      activeJobIdRef.current = jobId;

      // Set generation timeout
      generationTimeoutRef.current = setTimeout(() => {
        if (!isMountedRef.current) return;
        void handleCancelGeneration();
        toast({
          title: "Generation Timeout",
          description: "Document generation took too long and was cancelled. Please try again.",
          variant: "destructive",
        });
      }, GENERATION_TIMEOUT_MS);

      // Poll for job status using apiRequest (ensuring credentials: "include" & CSRF/error parsing)
      const pollJob = async () => {
        if (!isMountedRef.current || activeJobIdRef.current !== jobId) return;

        const controller = new AbortController();
        pollAbortControllerRef.current = controller;

        try {
          const jobPayload = await apiRequest(`/api/generation-jobs/${jobId}`, {
            method: "GET",
            signal: controller.signal,
          });
          const job: GenerationJob = jobPayload?.data ?? jobPayload;

          if (!isMountedRef.current || activeJobIdRef.current !== jobId) return;

          setGenerationProgress(job.progress);

          if (job.status === 'completed') {
            cleanupGeneration();
            queryClient.invalidateQueries({ queryKey: ["/api/documents"] });
            toast({
              title: "Documents Generated",
              description: "All compliance documents have been generated successfully.",
            });
          } else if (job.status === 'cancelled') {
            cleanupGeneration();
            toast({
              title: "Generation Cancelled",
              description: "Document generation was cancelled.",
            });
          } else if (job.status === 'failed') {
            cleanupGeneration();
            toast({
              title: "Generation Failed",
              description: "There was an error generating documents. Please try again.",
              variant: "destructive",
            });
          } else {
            pollingTimeoutRef.current = setTimeout(pollJob, 2000);
          }
        } catch (error) {
          if (error instanceof Error && error.name === "AbortError") {
            return;
          }
          logger.error("Error polling job:", error);
          if (!isMountedRef.current) return;
          cleanupGeneration();
          toast({
            title: "Polling Error",
            description: getUserFriendlyErrorMessage(
              error,
              "Failed to check generation status. The generation may still be in progress."
            ),
            variant: "destructive",
          });
        }
      };

      pollingTimeoutRef.current = setTimeout(pollJob, 1000);
    },
    onError: (error: unknown) => {
      cleanupGeneration();
      toast({
        title: "Generation Failed",
        description: getUserFriendlyErrorMessage(error, "Failed to start document generation. Please try again."),
        variant: "destructive",
      });
    },
  });

  // Show loading skeleton if data is loading
  if (profilesLoading || documentsLoading) {
    return <DashboardSkeleton />;
  }

  // Show error state if queries failed
  if (profilesError || documentsError) {
    return (
      <div className="space-y-6 sm:space-y-8">
        <div className="border-b border-gray-200 dark:border-gray-700 pb-4 sm:pb-6">
          <div className="flex flex-col sm:flex-row sm:items-center space-y-3 sm:space-y-0 sm:space-x-4">
            <div className="w-10 h-10 sm:w-12 sm:h-12 bg-gradient-to-r from-primary to-accent rounded-xl flex items-center justify-center shadow-md">
              <Layers className="w-5 h-5 sm:w-6 sm:h-6 text-white" aria-hidden="true" />
            </div>
            <div>
              <h1 className="text-2xl sm:text-3xl font-bold text-gray-900 dark:text-white">Compliance Dashboard</h1>
              <p className="text-sm sm:text-base text-gray-600 dark:text-gray-300 mt-1">Automate your compliance documentation with AI-powered generation</p>
            </div>
          </div>
        </div>
        <ErrorCard
          title="Failed to load dashboard data"
          message="We couldn't load your company profiles or documents. Please check your connection and try again."
          onRetry={() => {
            refetchProfiles();
            refetchDocuments();
          }}
        />
      </div>
    );
  }

  const handleGenerateDocuments = (framework: string) => {
    if (!profile) {
      toast({
        title: "Profile Required",
        description: "Please create a company profile first.",
        variant: "destructive",
      });
      return;
    }

    setIsGenerating(true);
    setCurrentFramework(framework);
    generateDocsMutation.mutate({ framework });
  };

  const handleStartGeneration = (framework: string) => {
    handleGenerateDocuments(framework);
  };

  return (
    <div className="space-y-6 sm:space-y-8">
      {/* Header */}
      <div className="border-b border-gray-200 dark:border-gray-700 pb-4 sm:pb-6">
        <div className="flex flex-col sm:flex-row sm:items-center space-y-3 sm:space-y-0 sm:space-x-4">
          <div className="w-10 h-10 sm:w-12 sm:h-12 bg-gradient-to-r from-primary to-accent rounded-xl flex items-center justify-center shadow-md">
            <Layers className="w-5 h-5 sm:w-6 sm:h-6 text-white" aria-hidden="true" />
          </div>
          <div>
            <h1 className="text-2xl sm:text-3xl font-bold text-gray-900 dark:text-white">Compliance Dashboard</h1>
            <p className="text-sm sm:text-base text-gray-600 dark:text-gray-300 mt-1">Automate your compliance documentation with AI-powered generation</p>
          </div>
        </div>
      </div>

      <QuickStats
        documents={documents}
        completedDocs={completedDocs}
        activeFrameworks={activeFrameworks}
        nextApprovalDeadline={nextApprovalDeadline}
      />

      {/* Onboarding Wizard / Getting Started Checklist */}
      {completedDocs === 0 && (
        <Card className="border border-blue-500/20 bg-gradient-to-br from-blue-500/5 via-transparent to-purple-500/5 shadow-md">
          <CardContent className="p-6">
            <div className="flex items-center gap-3 mb-4">
              <div className="p-2 bg-blue-500/10 rounded-lg text-blue-500">
                <Sparkles className="w-5 h-5" aria-hidden="true" />
              </div>
              <div>
                <h2 className="text-base font-bold text-gray-900 dark:text-white">Getting Started Checklist</h2>
                <p className="text-xs text-gray-500 dark:text-gray-400">Complete these initial steps to assess risk and secure your compliance posture</p>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-4 gap-4 mt-6">
              {/* Step 1 */}
              <div className={`p-4 rounded-xl border transition-all duration-300 flex flex-col justify-between space-y-3 ${
                profile
                  ? "bg-emerald-500/5 border-emerald-500/20 text-emerald-900 dark:text-emerald-300"
                  : "bg-white dark:bg-gray-800 border-gray-200 dark:border-gray-700"
              }`}>
                <div>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold uppercase tracking-wider text-gray-400">Step 1</span>
                    {profile ? <CheckCircle2 className="w-5 h-5 text-emerald-500" aria-hidden="true" /> : <div className="w-5 h-5 rounded-full border-2 border-gray-300 dark:border-gray-600" />}
                  </div>
                  <h3 className="font-bold text-sm mt-2 text-gray-900 dark:text-white">Company Profile</h3>
                  <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">Configure company baseline info & extraction.</p>
                </div>
                {!profile && (
                  <Button size="sm" variant="outline" className="w-full text-xs" onClick={() => setLocation("/profile")}>
                    Configure Profile
                  </Button>
                )}
              </div>

              {/* Step 2 */}
              <div className={`p-4 rounded-xl border transition-all duration-300 flex flex-col justify-between space-y-3 ${
                activeFrameworks > 0
                  ? "bg-emerald-500/5 border-emerald-500/20 text-emerald-900 dark:text-emerald-300"
                  : "bg-white dark:bg-gray-800 border-gray-200 dark:border-gray-700"
              }`}>
                <div>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold uppercase tracking-wider text-gray-400">Step 2</span>
                    {activeFrameworks > 0 ? <CheckCircle2 className="w-5 h-5 text-emerald-500" aria-hidden="true" /> : <div className="w-5 h-5 rounded-full border-2 border-gray-300 dark:border-gray-600" />}
                  </div>
                  <h3 className="font-bold text-sm mt-2 text-gray-900 dark:text-white">Active Frameworks</h3>
                  <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">Select and configure your active frameworks.</p>
                </div>
                {activeFrameworks === 0 && (
                  <Button size="sm" variant="outline" className="w-full text-xs" onClick={() => {
                    const el = document.getElementById("ai-generation-section");
                    if (el) el.scrollIntoView({ behavior: "smooth" });
                  }}>
                    Select Frameworks
                  </Button>
                )}
              </div>

              {/* Step 3 */}
              <div className="p-4 rounded-xl border bg-white dark:bg-gray-800 border-gray-200 dark:border-gray-700 transition-all duration-300 flex flex-col justify-between space-y-3">
                <div>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold uppercase tracking-wider text-gray-400">Step 3</span>
                    <div className="w-5 h-5 rounded-full border-2 border-gray-300 dark:border-gray-600" />
                  </div>
                  <h3 className="font-bold text-sm mt-2 text-gray-900 dark:text-white">Evidence Sources</h3>
                  <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">Configure GRC evidence connectors & file uploads.</p>
                </div>
                <Button size="sm" variant="outline" className="w-full text-xs" onClick={() => setLocation("/connectors")}>
                  Setup Connectors
                </Button>
              </div>

              {/* Step 4 */}
              <div className={`p-4 rounded-xl border transition-all duration-300 flex flex-col justify-between space-y-3 ${
                completedDocs > 0
                  ? "bg-emerald-500/5 border-emerald-500/20 text-emerald-900 dark:text-emerald-300"
                  : "bg-white dark:bg-gray-800 border-gray-200 dark:border-gray-700"
              }`}>
                <div>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold uppercase tracking-wider text-gray-400">Step 4</span>
                    {completedDocs > 0 ? <CheckCircle2 className="w-5 h-5 text-emerald-500" aria-hidden="true" /> : <div className="w-5 h-5 rounded-full border-2 border-gray-300 dark:border-gray-600" />}
                  </div>
                  <h3 className="font-bold text-sm mt-2 text-gray-900 dark:text-white">Document Compliance</h3>
                  <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">Generate legally compliant GRC document artifacts.</p>
                </div>
                {completedDocs === 0 && (
                  <Button size="sm" variant="outline" className="w-full text-xs" onClick={() => {
                    const el = document.getElementById("ai-generation-section");
                    if (el) el.scrollIntoView({ behavior: "smooth" });
                  }}>
                    Generate Documents
                  </Button>
                )}
              </div>
            </div>
          </CardContent>
        </Card>
      )}

      {/* AI Insights Dashboard wrapped with ErrorBoundary and Suspense for code-splitting */}
      <ErrorBoundary
        fallback={
          <ErrorCard
            title="AI Insights Unavailable"
            message="The AI insights component encountered an error. Please try refreshing the page."
          />
        }
      >
        <Suspense fallback={
          <Card className="border-0 bg-gradient-to-br from-white to-blue-50/50 dark:from-gray-800 dark:to-gray-900 shadow-lg">
            <CardContent className="p-6">
              <div className="flex items-center gap-3 mb-6">
                <Skeleton className="h-10 w-10 rounded-lg" />
                <div className="space-y-2">
                  <Skeleton className="h-5 w-40" />
                  <Skeleton className="h-4 w-56" />
                </div>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <Skeleton className="h-32 rounded-xl" />
                <Skeleton className="h-32 rounded-xl" />
                <Skeleton className="h-32 rounded-xl" />
              </div>
            </CardContent>
          </Card>
        }>
          <AIInsightsDashboard
            companyProfile={profile ? { industry: profile.industry, companySize: profile.companySize } : undefined}
            documentsCount={completedDocs}
            totalDocumentsCount={documents.length}
            frameworksActive={activeFrameworks}
            onViewDetails={() => setLocation("/gap-analysis")}
          />
        </Suspense>
      </ErrorBoundary>

      {/* Risk Heatmap and Control Prioritizer wrapped with ErrorBoundary and Suspense for code-splitting */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 mt-6">
        <ErrorBoundary
          fallback={
            <ErrorCard
              title="Risk Heatmap Unavailable"
              message="The risk heatmap component encountered an error."
            />
          }
        >
          <Suspense fallback={
            <Card className="border-0 bg-white dark:bg-gray-800 shadow-lg">
              <CardContent className="p-6">
                <div className="flex items-center gap-3 mb-4">
                  <Skeleton className="h-9 w-9 rounded-lg" />
                  <div className="space-y-2">
                    <Skeleton className="h-5 w-32" />
                    <Skeleton className="h-4 w-48" />
                  </div>
                </div>
                <div className="space-y-3">
                  {[1, 2, 3, 4, 5].map(i => (
                    <Skeleton key={i} className="h-12 w-full rounded-lg" />
                  ))}
                </div>
              </CardContent>
            </Card>
          }>
            <RiskHeatmap />
          </Suspense>
        </ErrorBoundary>
        <ErrorBoundary
          fallback={
            <ErrorCard
              title="Control Prioritizer Unavailable"
              message="The control prioritizer component encountered an error."
            />
          }
        >
          <Suspense fallback={
            <Card className="border-0 bg-white dark:bg-gray-800 shadow-lg">
              <CardContent className="p-6">
                <div className="flex items-center gap-3 mb-4">
                  <Skeleton className="h-9 w-9 rounded-lg" />
                  <div className="space-y-2">
                    <Skeleton className="h-5 w-40" />
                    <Skeleton className="h-4 w-52" />
                  </div>
                </div>
                <div className="space-y-3">
                  {[1, 2, 3].map(i => (
                    <Skeleton key={i} className="h-20 w-full rounded-lg" />
                  ))}
                </div>
              </CardContent>
            </Card>
          }>
            <ControlPrioritizer onImplementControl={(controlId) => {
              toast({
                title: "Control Implementation Started",
                description: `Starting implementation for control ${controlId}. This feature will guide you through the process.`,
              });
            }} />
          </Suspense>
        </ErrorBoundary>
      </div>

      <CompanyProfileSummary
        profile={profile}
        onEdit={() => setLocation("/profile")}
      />

      <div id="ai-generation-section">
        <FrameworkGenerationCards
          profile={profile}
          iso27001Progress={iso27001Progress}
          soc2Progress={soc2Progress}
          isGenerating={isGenerating}
          onGenerate={handleGenerateDocuments}
          onPreview={(framework) => {
            setPreviewFramework(framework);
            setShowPreview(true);
          }}
        />
      </div>

      {/* Recent Documents and Activity Feed Row */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <RecentDocuments documents={recentDocuments} />
        <ActivityFeed limit={8} compact={true} />
      </div>

      <GenerationProgressDialog
        isOpen={isGenerating}
        onOpenChange={(open) => {
          if (!open) void handleCancelGeneration();
        }}
        currentFramework={currentFramework}
        progress={generationProgress}
        onCancel={() => void handleCancelGeneration()}
      />

      {/* Document Templates Preview Dialog */}
      <Dialog open={showPreview} onOpenChange={setShowPreview}>
        <DialogContent className="max-w-6xl max-h-[80vh]">
          <DialogHeader>
            <DialogTitle>Document Templates - {previewFramework}</DialogTitle>
            <DialogDescription>
              Preview available document templates for {previewFramework} compliance framework
            </DialogDescription>
          </DialogHeader>
          {showPreview && (
            <DocumentPreview
              templates={previewTemplates}
              framework={previewFramework}
            />
          )}
        </DialogContent>
      </Dialog>

      {/* Accessible Generation Customizer Dialog (WCAG focus trap & dark mode) */}
      <Dialog open={showCustomizer} onOpenChange={setShowCustomizer}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Customize Generation</DialogTitle>
            <DialogDescription>
              Customize AI document generation for {selectedFramework} framework.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="gap-2">
            <Button onClick={() => setShowCustomizer(false)} variant="outline">
              Cancel
            </Button>
            <Button onClick={() => {
              setShowCustomizer(false);
              handleStartGeneration(selectedFramework);
            }}>
              Generate Documents
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
