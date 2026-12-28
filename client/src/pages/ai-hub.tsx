import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorCard } from "@/components/ui/loading-error-states";
import { getUserFriendlyErrorMessage } from "@/lib/errorFormatter";
import { apiRequest } from "@/lib/queryClient";
import { 
  Sparkles, 
  FileText, 
  AlertTriangle, 
  CheckCircle2, 
  TrendingUp,
  Brain,
  Zap,
  BarChart3,
  Clock,
  ArrowRight
} from "lucide-react";
import { Link } from "wouter";

interface AIInsight {
  id: string;
  type: "recommendation" | "warning" | "info";
  title: string;
  description: string;
  framework?: string;
  actionUrl?: string;
}

interface RiskItem {
  id: string;
  title: string;
  severity: "critical" | "high" | "medium" | "low";
  framework: string;
  control: string;
  recommendation: string;
}

interface HubInsightsResponse {
  success: boolean;
  stats: {
    documentsGenerated: number;
    totalDocuments: number;
    gapsIdentified: number;
    risksAssessed: number;
    complianceScore: number;
    controlsTotal: number;
    controlsImplemented: number;
    controlsInProgress: number;
    controlsNotStarted: number;
  };
  insights: AIInsight[];
  risks: RiskItem[];
}

export default function AIHub() {
  const [activeTab, setActiveTab] = useState("insights");

  // Aggregate live data from existing backend endpoints (/api/dashboard/stats, /api/risks, /api/gap-analysis)
  const { data: hubData, isLoading, isError, error, refetch } = useQuery<HubInsightsResponse>({
    queryKey: ["/api/dashboard/stats", "ai-hub-insights"],
    queryFn: async ({ signal }) => {
      const [dashboardRes, risksRes, gapsRes] = await Promise.allSettled([
        apiRequest("/api/dashboard/stats", { method: "GET", signal }),
        apiRequest("/api/risks", { method: "GET", signal }),
        apiRequest("/api/gap-analysis", { method: "GET", signal }),
      ]);

      if (
        dashboardRes.status === "rejected" &&
        risksRes.status === "rejected" &&
        gapsRes.status === "rejected"
      ) {
        throw dashboardRes.reason;
      }

      const dashboard =
        dashboardRes.status === "fulfilled"
          ? (dashboardRes.value?.data ?? dashboardRes.value ?? {})
          : {};
      const risksPayload =
        risksRes.status === "fulfilled"
          ? (risksRes.value?.data ?? risksRes.value ?? [])
          : [];
      const gapsPayload =
        gapsRes.status === "fulfilled"
          ? (gapsRes.value?.data ?? gapsRes.value ?? [])
          : [];

      const riskList = Array.isArray(risksPayload) ? risksPayload : [];
      const gapList = Array.isArray(gapsPayload) ? gapsPayload : [];

      const totalDocuments = Number(dashboard?.documents?.total ?? 0);
      const completedDocuments = Number(dashboard?.documents?.completed ?? 0);
      const controlsTotal = Number(dashboard?.controls?.total ?? 0);
      const controlsImplemented = Number(dashboard?.controls?.implemented ?? 0);
      const controlsInProgress = Number(dashboard?.controls?.inProgress ?? 0);
      const controlsNotStarted = Number(dashboard?.controls?.notStarted ?? 0);
      const complianceScore = Number(dashboard?.compliance?.overallScore ?? 0);

      const insights: AIInsight[] = [];
      if (totalDocuments === 0) {
        insights.push({
          id: "generate-initial-docs",
          type: "recommendation",
          title: "Generate Baseline Compliance Policies",
          description:
            "Start building your compliance repository by generating framework-aligned security policies with AI.",
          actionUrl: "/ai-doc-generator",
        });
      } else if (completedDocuments < totalDocuments) {
        insights.push({
          id: "complete-draft-docs",
          type: "info",
          title: `${totalDocuments - completedDocuments} Documents Awaiting Completion`,
          description:
            "Review and finalize draft compliance policies to strengthen audit readiness.",
          actionUrl: "/documents",
        });
      }

      if (controlsNotStarted > 0) {
        insights.push({
          id: "not-started-controls",
          type: "warning",
          title: `${controlsNotStarted} Controls Not Started`,
          description:
            "Prioritize unimplemented controls across your active compliance frameworks to close audit gaps.",
          actionUrl: "/gap-analysis",
        });
      }

      if (gapList.length === 0) {
        insights.push({
          id: "run-gap-analysis",
          type: "recommendation",
          title: "Run an Automated Gap Analysis",
          description:
            "Evaluate your current controls against ISO 27001, SOC 2, NIST, or FedRAMP requirements.",
          actionUrl: "/gap-analysis",
        });
      }

      const mappedRisks: RiskItem[] = riskList.slice(0, 10).map((r: any, idx: number) => {
        const score = Number(r.residualScore ?? r.inherentScore ?? 0);
        const severity: RiskItem["severity"] =
          score >= 16 ? "critical" : score >= 10 ? "high" : score >= 5 ? "medium" : "low";
        return {
          id: String(r.id ?? `risk-${idx}`),
          title: String(r.title ?? "Identified Risk"),
          severity,
          framework: String(r.category ?? "General"),
          control: Array.isArray(r.mitigatingControls) && r.mitigatingControls.length > 0
            ? r.mitigatingControls.join(", ")
            : "Unmapped Control",
          recommendation: String(
            r.treatmentPlan || r.description || "Review and assign remediation controls."
          ),
        };
      });

      return {
        success: true,
        stats: {
          documentsGenerated: totalDocuments,
          totalDocuments,
          gapsIdentified: gapList.length,
          risksAssessed: riskList.length,
          complianceScore,
          controlsTotal,
          controlsImplemented,
          controlsInProgress,
          controlsNotStarted,
        },
        insights,
        risks: mappedRisks,
      };
    },
  });

  const stats = hubData?.stats;
  const insights = hubData?.insights || [];
  const risks = hubData?.risks || [];

  const getSeverityColor = (severity: string) => {
    switch (severity) {
      case "critical": return "bg-red-500 dark:bg-red-600";
      case "high": return "bg-orange-500 dark:bg-orange-600";
      case "medium": return "bg-yellow-500 dark:bg-yellow-600";
      case "low": return "bg-green-500 dark:bg-green-600";
      default: return "bg-gray-500";
    }
  };

  const getInsightIcon = (type: string) => {
    switch (type) {
      case "recommendation": return <Sparkles className="w-5 h-5 text-blue-500" />;
      case "warning": return <AlertTriangle className="w-5 h-5 text-yellow-500" />;
      case "info": return <CheckCircle2 className="w-5 h-5 text-green-500" />;
      default: return <Brain className="w-5 h-5" />;
    }
  };

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold text-foreground" data-testid="text-page-title">AI Assistant Hub</h1>
          <p className="text-muted-foreground">AI-powered insights and recommendations for your compliance journey</p>
        </div>
        <Button asChild data-testid="button-generate-document">
          <Link href="/ai-doc-generator">
            <Sparkles className="w-4 h-4 mr-2" />
            Generate Document
          </Link>
        </Button>
      </div>

      {isError && (
        <ErrorCard
          title="Failed to load AI Hub insights"
          message={getUserFriendlyErrorMessage(error, "Unable to fetch AI compliance insights.")}
          onRetry={() => refetch()}
        />
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        <Card>
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-blue-100 dark:bg-blue-900/30 rounded-lg">
                <FileText className="w-5 h-5 text-blue-600 dark:text-blue-400" />
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Documents Generated</p>
                {isLoading ? (
                  <Skeleton className="h-8 w-12" />
                ) : (
                  <p className="text-2xl font-bold" data-testid="text-stat-documents">{stats?.documentsGenerated ?? 0}</p>
                )}
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-yellow-100 dark:bg-yellow-900/30 rounded-lg">
                <AlertTriangle className="w-5 h-5 text-yellow-600 dark:text-yellow-400" />
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Gaps Identified</p>
                {isLoading ? (
                  <Skeleton className="h-8 w-12" />
                ) : (
                  <p className="text-2xl font-bold" data-testid="text-stat-gaps">{stats?.gapsIdentified ?? 0}</p>
                )}
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-red-100 dark:bg-red-900/30 rounded-lg">
                <BarChart3 className="w-5 h-5 text-red-600 dark:text-red-400" />
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Risks Assessed</p>
                {isLoading ? (
                  <Skeleton className="h-8 w-12" />
                ) : (
                  <p className="text-2xl font-bold" data-testid="text-stat-risks">{stats?.risksAssessed ?? 0}</p>
                )}
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-4">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-green-100 dark:bg-green-900/30 rounded-lg">
                <TrendingUp className="w-5 h-5 text-green-600 dark:text-green-400" />
              </div>
              <div>
                <p className="text-sm text-muted-foreground">Compliance Score</p>
                {isLoading ? (
                  <Skeleton className="h-8 w-12" />
                ) : (
                  <p className="text-2xl font-bold" data-testid="text-stat-score">{stats?.complianceScore ?? 0}%</p>
                )}
              </div>
            </div>
          </CardContent>
        </Card>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <Card className="hover-elevate">
          <CardHeader className="pb-2">
            <CardTitle className="text-base flex items-center gap-2">
              <Sparkles className="w-4 h-4" />
              Generate Documents
            </CardTitle>
            <CardDescription>Create compliance documents with AI</CardDescription>
          </CardHeader>
          <CardContent>
            <Button asChild variant="outline" className="w-full" data-testid="button-quick-generate">
              <Link href="/ai-doc-generator">
                Start Generator
                <ArrowRight className="w-4 h-4 ml-2" />
              </Link>
            </Button>
          </CardContent>
        </Card>

        <Card className="hover-elevate">
          <CardHeader className="pb-2">
            <CardTitle className="text-base flex items-center gap-2">
              <Zap className="w-4 h-4" />
              Upload Evidence
            </CardTitle>
            <CardDescription>Ingest and process compliance evidence</CardDescription>
          </CardHeader>
          <CardContent>
            <Button asChild variant="outline" className="w-full" data-testid="button-quick-evidence">
              <Link href="/evidence-ingestion">
                Upload Evidence
                <ArrowRight className="w-4 h-4 ml-2" />
              </Link>
            </Button>
          </CardContent>
        </Card>

        <Card className="hover-elevate">
          <CardHeader className="pb-2">
            <CardTitle className="text-base flex items-center gap-2">
              <Clock className="w-4 h-4" />
              Review Approvals
            </CardTitle>
            <CardDescription>Manage pending control approvals</CardDescription>
          </CardHeader>
          <CardContent>
            <Button asChild variant="outline" className="w-full" data-testid="button-quick-approvals">
              <Link href="/control-approvals">
                View Approvals
                <ArrowRight className="w-4 h-4 ml-2" />
              </Link>
            </Button>
          </CardContent>
        </Card>
      </div>

      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList>
          <TabsTrigger value="insights" data-testid="tab-insights">AI Insights</TabsTrigger>
          <TabsTrigger value="risks" data-testid="tab-risks">Risk Assessment</TabsTrigger>
        </TabsList>

        <TabsContent value="insights" className="mt-4">
          <Card>
            <CardHeader>
              <CardTitle>Recent AI Insights</CardTitle>
              <CardDescription>Automated recommendations based on your compliance data</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {isLoading ? (
                <div className="space-y-4">
                  {[1, 2, 3].map((i) => (
                    <div key={i} className="flex items-start gap-3 p-4 bg-muted/50 rounded-lg">
                      <Skeleton className="w-5 h-5 rounded" />
                      <div className="flex-1 space-y-2">
                        <Skeleton className="h-4 w-1/3" />
                        <Skeleton className="h-3 w-full" />
                      </div>
                    </div>
                  ))}
                </div>
              ) : insights.length > 0 ? (
                insights.map((insight) => (
                  <div 
                    key={insight.id} 
                    className="flex items-start gap-3 p-4 bg-muted/50 rounded-lg"
                    data-testid={`insight-item-${insight.id}`}
                  >
                    {getInsightIcon(insight.type)}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h4 className="font-medium">{insight.title}</h4>
                        {insight.framework && (
                          <Badge variant="secondary">{insight.framework}</Badge>
                        )}
                      </div>
                      <p className="text-sm text-muted-foreground mt-1">{insight.description}</p>
                      {insight.actionUrl && (
                        <Button asChild variant="link" className="p-0 h-auto mt-2" data-testid={`button-insight-action-${insight.id}`}>
                          <Link href={insight.actionUrl}>
                            Take Action
                            <ArrowRight className="w-3 h-3 ml-1" />
                          </Link>
                        </Button>
                      )}
                    </div>
                  </div>
                ))
              ) : (
                <div className="text-center py-8 text-muted-foreground">
                  <Brain className="w-10 h-10 mx-auto mb-2 opacity-50" />
                  <p>No insights available yet. Start by configuring your compliance frameworks.</p>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="risks" className="mt-4">
          <Card>
            <CardHeader>
              <CardTitle>Risk Assessment</CardTitle>
              <CardDescription>AI-identified compliance risks requiring attention</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {isLoading ? (
                <div className="space-y-4">
                  {[1, 2, 3].map((i) => (
                    <div key={i} className="flex items-start gap-3 p-4 border rounded-lg">
                      <Skeleton className="w-2 h-16 rounded-full" />
                      <div className="flex-1 space-y-2">
                        <Skeleton className="h-4 w-1/3" />
                        <Skeleton className="h-3 w-1/4" />
                        <Skeleton className="h-3 w-full" />
                      </div>
                    </div>
                  ))}
                </div>
              ) : risks.length > 0 ? (
                risks.map((risk) => (
                  <div 
                    key={risk.id} 
                    className="flex items-start gap-3 p-4 border rounded-lg"
                    data-testid={`risk-item-${risk.id}`}
                  >
                    <div className={`w-2 h-full min-h-[60px] rounded-full ${getSeverityColor(risk.severity)}`} />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <h4 className="font-medium">{risk.title}</h4>
                        <Badge className={getSeverityColor(risk.severity)}>
                          {risk.severity.toUpperCase()}
                        </Badge>
                      </div>
                      <p className="text-sm text-muted-foreground mt-1">
                        {risk.framework} - {risk.control}
                      </p>
                      <p className="text-sm mt-2">{risk.recommendation}</p>
                    </div>
                  </div>
                ))
              ) : (
                <div className="text-center py-8 text-muted-foreground">
                  <CheckCircle2 className="w-10 h-10 mx-auto mb-2 opacity-50" />
                  <p>No risks identified. Your compliance posture looks good!</p>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
