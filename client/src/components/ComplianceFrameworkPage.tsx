import { useState, useMemo, type ComponentType } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ScrollArea } from "@/components/ui/scroll-area";
import {
  Shield,
  Search,
  FileText,
  AlertCircle,
  Download,
  ChevronRight,
  Filter,
  FileCheck,
  Calendar,
  Table as TableIcon,
  Paperclip,
  Link2,
  Trash2,
  ExternalLink,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { useOrganizationOptional } from "@/contexts/OrganizationContext";
import { FrameworkSpreadsheet } from "@/components/compliance/FrameworkSpreadsheet";
import { QueryStateWrapper } from "@/components/ui/QueryStateWrapper";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { getUserFriendlyErrorMessage } from "@/lib/errorFormatter";
import { openExternalUrl } from "@/lib/safeUrl";
import { formatLocalDate } from "@/i18n";
import type { CompanyProfile, FrameworkControlStatus } from "@shared/types/schema";

export type ComplianceFrameworkKey = "iso27001" | "soc2" | "fedramp" | "nist";
export type ComplianceControlStatus =
  | "not_started"
  | "in_progress"
  | "implemented"
  | "not_applicable";
export type ComplianceEvidenceStatus = "none" | "partial" | "complete";
export type ComplianceBaseline = "low" | "moderate" | "high";

export interface ComplianceEvidenceFile {
  id: string;
  organizationId?: string;
  fileName: string;
  fileType: string;
  fileSize: number;
  mimeType: string;
  downloadUrl: string | null;
  createdAt: string;
  mappingId?: string;
  metadata: {
    tags?: string[];
    description?: string;
  } | null;
}

interface EvidenceControlMappingRecord {
  id: string;
  evidenceId: string;
  framework: string;
  controlId: string;
  organizationId?: string;
  evidence?: ComplianceEvidenceFile | null;
}

export interface ComplianceControlItem {
  id: string;
  name: string;
  description: string;
  status: ComplianceControlStatus;
  evidenceStatus: ComplianceEvidenceStatus;
  lastUpdated: string | null;
  baseline?: ComplianceBaseline;
  categoryName?: string;
  implementationTier?: string;
}

export interface ComplianceControlGroup {
  id: string;
  name: string;
  description: string;
  icon: ComponentType<{ className?: string }>;
  controls: ComplianceControlItem[];
}

export interface ComplianceFrameworkPageProps {
  frameworkKey: ComplianceFrameworkKey;
  spreadsheetFramework: string;
  title: string;
  subtitle: string;
  progressDescription?: string;
  icon: ComponentType<{ className?: string }>;
  iconClassName?: string;
  groupLabel?: string;
  groups: ComplianceControlGroup[];
  showBaselineFilter?: boolean;
  filterTestId?: string;
  accordionTestIdPrefix?: string;
}

function formatFileSize(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 Bytes";
  const k = 1024;
  const sizes = ["Bytes", "KB", "MB", "GB"];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

/**
 * Shared TanStack Query optimistic status mutation hook for compliance frameworks.
 * Performs immediate optimistic cache updates with full rollback on error.
 */
export function useOptimisticControlStatus(frameworkKey: ComplianceFrameworkKey) {
  const { toast } = useToast();
  const statusQueryKey = ["/api/frameworks", frameworkKey, "control-statuses"] as const;

  const statusQuery = useQuery<FrameworkControlStatus[]>({
    queryKey: statusQueryKey,
    queryFn: async ({ signal }) => {
      const pageSize = 100;
      const maxPages = 20;
      const allStatuses: FrameworkControlStatus[] = [];

      for (let page = 1; page <= maxPages; page++) {
        const res = await apiRequest(
          `/api/frameworks/${frameworkKey}/control-statuses?limit=${pageSize}&page=${page}`,
          { method: "GET", signal }
        );
        const rawList = Array.isArray(res)
          ? res
          : Array.isArray(res?.data)
            ? res.data
            : [];
        allStatuses.push(...(rawList as FrameworkControlStatus[]));
        if (rawList.length < pageSize) {
          break;
        }
      }

      return allStatuses;
    },
  });

  const updateStatusMutation = useMutation({
    mutationFn: async ({
      controlId,
      status,
      evidenceStatus,
      notes,
    }: {
      controlId: string;
      status?: ComplianceControlStatus;
      evidenceStatus?: ComplianceEvidenceStatus;
      notes?: string;
    }) => {
      return await apiRequest(
        `/api/frameworks/${frameworkKey}/control-statuses/${encodeURIComponent(controlId)}`,
        {
          method: "PUT",
          body: { status, evidenceStatus, notes },
        }
      );
    },
    onMutate: async (newStatus) => {
      await queryClient.cancelQueries({ queryKey: statusQueryKey });
      const previousStatuses =
        queryClient.getQueryData<FrameworkControlStatus[]>(statusQueryKey);

      queryClient.setQueryData<FrameworkControlStatus[]>(statusQueryKey, (old) => {
        const list = Array.isArray(old) ? old : [];
        const existing = list.find((s) => s.controlId === newStatus.controlId);
        const optimisticRecord: FrameworkControlStatus = {
          id: existing?.id ?? `optimistic-${newStatus.controlId}`,
          organizationId: existing?.organizationId ?? "optimistic",
          framework: frameworkKey,
          controlId: newStatus.controlId,
          status: newStatus.status ?? existing?.status ?? "not_started",
          evidenceStatus:
            newStatus.evidenceStatus ?? existing?.evidenceStatus ?? "none",
          notes: newStatus.notes ?? existing?.notes ?? null,
          updatedBy: existing?.updatedBy ?? null,
          updatedAt: new Date().toISOString(),
        };

        if (existing) {
          return list.map((s) =>
            s.controlId === newStatus.controlId
              ? { ...s, ...optimisticRecord }
              : s
          );
        }
        return [...list, optimisticRecord];
      });

      return { previousStatuses };
    },
    onError: (err, _variables, context) => {
      if (context?.previousStatuses !== undefined) {
        queryClient.setQueryData(statusQueryKey, context.previousStatuses);
      }
      toast({
        title: "Failed to save",
        description: getUserFriendlyErrorMessage(
          err,
          "Could not save control status. Your previous value has been restored."
        ),
        variant: "destructive",
      });
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: statusQueryKey });
    },
    onSuccess: (_data, variables) => {
      if (variables.status) {
        toast({
          title: "Control Updated",
          description: `${variables.controlId} status changed to ${variables.status.replace("_", " ")}`,
        });
      }
    },
  });

  return {
    statusQueryKey,
    savedStatuses: statusQuery.data,
    isLoadingStatuses: statusQuery.isLoading,
    isErrorStatuses: statusQuery.isError,
    statusError: statusQuery.error,
    refetchStatuses: statusQuery.refetch,
    updateStatusMutation,
  };
}

/**
 * Reusable configurable Compliance Framework Page shared across
 * ISO 27001, SOC 2, NIST CSF, and FedRAMP (QUAL-02, UX-M7).
 */
export function ComplianceFrameworkPage({
  frameworkKey,
  spreadsheetFramework,
  title,
  subtitle,
  progressDescription,
  icon: HeaderIcon,
  iconClassName = "text-blue-600",
  groupLabel = "Domain",
  groups,
  showBaselineFilter = false,
  filterTestId = "select-domain-filter",
  accordionTestIdPrefix = "accordion-domain",
}: ComplianceFrameworkPageProps) {
  const { toast } = useToast();
  const [, setLocation] = useLocation();
  const organizationContext = useOrganizationOptional();
  const activeOrganizationId = organizationContext?.profile?.organizationId ?? undefined;
  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [groupFilter, setGroupFilter] = useState<string>("all");
  const [baselineFilter, setBaselineFilter] = useState<string>("all");
  const [expandedGroups, setExpandedGroups] = useState<string[]>([]);
  const [activeTab, setActiveTab] = useState("controls");
  const [selectedCompanyProfileId, setSelectedCompanyProfileId] = useState<string | null>(null);
  const [evidenceDialogOpen, setEvidenceDialogOpen] = useState(false);
  const [selectedControlForEvidence, setSelectedControlForEvidence] =
    useState<ComplianceControlItem | null>(null);

  const { data: companyProfiles } = useQuery<CompanyProfile[]>({
    queryKey: ["/api/company-profiles"],
  });

  const {
    savedStatuses,
    isLoadingStatuses,
    isErrorStatuses,
    statusError,
    refetchStatuses,
    updateStatusMutation,
  } = useOptimisticControlStatus(frameworkKey);

  const evidenceQueryKey = ["/api/evidence"] as const;
  const mappingsQueryKey = ["/api/evidence/mappings", frameworkKey] as const;

  const { data: evidenceData } = useQuery<{
    evidence: ComplianceEvidenceFile[];
    count: number;
  }>({
    queryKey: evidenceQueryKey,
    queryFn: async ({ signal }) => {
      const json = await apiRequest(`/api/evidence?limit=100`, {
        method: "GET",
        signal,
      });
      const payload = json?.data ?? json;
      const list = Array.isArray(payload?.evidence)
        ? payload.evidence
        : Array.isArray(payload)
          ? payload
          : [];
      return { evidence: list as ComplianceEvidenceFile[], count: list.length };
    },
  });

  const { data: evidenceMappings = [] } = useQuery<EvidenceControlMappingRecord[]>({
    queryKey: mappingsQueryKey,
    queryFn: async ({ signal }) => {
      const pageSize = 100;
      const maxPages = 10;
      const allMappings: EvidenceControlMappingRecord[] = [];
      for (let page = 1; page <= maxPages; page++) {
        const json = await apiRequest(
          `/api/evidence/mappings?framework=${encodeURIComponent(frameworkKey)}&limit=${pageSize}&page=${page}`,
          { method: "GET", signal }
        );
        const list = Array.isArray(json)
          ? json
          : Array.isArray(json?.data)
            ? json.data
            : [];
        allMappings.push(...(list as EvidenceControlMappingRecord[]));
        if (list.length < pageSize) {
          break;
        }
      }
      return allMappings;
    },
  });

  const evidenceById = useMemo(() => {
    const map = new Map<string, ComplianceEvidenceFile>();
    for (const file of evidenceData?.evidence ?? []) {
      map.set(file.id, file);
    }
    return map;
  }, [evidenceData]);

  const getControlEvidence = (controlId: string): ComplianceEvidenceFile[] => {
    const matchedMappings = evidenceMappings.filter((m) => m.controlId === controlId);
    const items: ComplianceEvidenceFile[] = [];
    for (const m of matchedMappings) {
      const file = m.evidence ?? evidenceById.get(m.evidenceId);
      if (file) {
        items.push({ ...file, mappingId: m.id });
      }
    }
    return items;
  };

  const getAvailableEvidence = (): ComplianceEvidenceFile[] => {
    if (!evidenceData?.evidence || !selectedControlForEvidence) return [];
    const linkedIds = new Set(
      evidenceMappings
        .filter((m) => m.controlId === selectedControlForEvidence.id)
        .map((m) => m.evidenceId)
    );
    return evidenceData.evidence.filter((file) => !linkedIds.has(file.id));
  };

  const linkEvidenceMutation = useMutation({
    mutationFn: async ({
      evidenceId,
      controlId,
      action,
      mappingId,
    }: {
      evidenceId: string;
      controlId: string;
      action: "add" | "remove";
      mappingId?: string;
    }) => {
      if (action === "remove") {
        const resolvedMappingId =
          mappingId ??
          evidenceMappings.find(
            (m) => m.evidenceId === evidenceId && m.controlId === controlId
          )?.id;
        if (!resolvedMappingId) {
          throw new Error("Could not locate evidence mapping to remove.");
        }
        return await apiRequest(`/api/evidence/mappings/${encodeURIComponent(resolvedMappingId)}`, {
          method: "DELETE",
        });
      }

      const fileRecord = evidenceById.get(evidenceId);
      const organizationId = activeOrganizationId ?? fileRecord?.organizationId;
      return await apiRequest(`/api/evidence/mappings`, {
        method: "POST",
        body: {
          evidenceId,
          framework: frameworkKey,
          controlId,
          ...(organizationId ? { organizationId } : {}),
        },
      });
    },
    onSuccess: (_data, variables) => {
      queryClient.invalidateQueries({ queryKey: mappingsQueryKey });
      queryClient.invalidateQueries({ queryKey: evidenceQueryKey });
      toast({
        title: variables.action === "add" ? "Evidence Linked" : "Evidence Unlinked",
        description: `Evidence has been ${
          variables.action === "add" ? "linked to" : "removed from"
        } the control`,
      });
    },
    onError: (error: unknown) => {
      toast({
        title: "Failed to update evidence",
        description: getUserFriendlyErrorMessage(
          error,
          "Could not update evidence linking."
        ),
        variant: "destructive",
      });
    },
  });

  const mergedGroups = useMemo(() => {
    const statusMap = new Map<string, FrameworkControlStatus>();
    if (Array.isArray(savedStatuses)) {
      for (const s of savedStatuses) {
        statusMap.set(s.controlId, s);
      }
    }

    return groups.map((group) => ({
      ...group,
      controls: group.controls.map((control) => {
        const saved = statusMap.get(control.id);
        if (!saved) return control;
        return {
          ...control,
          status: (saved.status || "not_started") as ComplianceControlStatus,
          evidenceStatus: (saved.evidenceStatus || "none") as ComplianceEvidenceStatus,
          lastUpdated: saved.updatedAt ? new Date(saved.updatedAt).toISOString() : null,
        };
      }),
    }));
  }, [groups, savedStatuses]);

  const allControls = useMemo(() => {
    return mergedGroups.flatMap((group) =>
      group.controls.map((control) => ({
        ...control,
        groupId: group.id,
        groupName: group.name,
      }))
    );
  }, [mergedGroups]);

  const matchesControlFilters = (
    control: ComplianceControlItem,
    groupId?: string
  ) => {
    const lower = searchTerm.trim().toLowerCase();
    const matchesSearch =
      lower === "" ||
      control.id.toLowerCase().includes(lower) ||
      control.name.toLowerCase().includes(lower) ||
      control.description.toLowerCase().includes(lower) ||
      (control.categoryName?.toLowerCase().includes(lower) ?? false);
    const matchesStatus =
      statusFilter === "all" || control.status === statusFilter;
    const matchesGroup =
      groupFilter === "all" || !groupId || groupId === groupFilter;
    const matchesBaseline =
      !showBaselineFilter ||
      baselineFilter === "all" ||
      control.baseline === baselineFilter;
    return matchesSearch && matchesStatus && matchesGroup && matchesBaseline;
  };

  const filteredControls = useMemo(
    () => allControls.filter((c) => matchesControlFilters(c, c.groupId)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allControls, searchTerm, statusFilter, groupFilter, baselineFilter, showBaselineFilter]
  );

  const stats = useMemo(() => {
    const baseControls =
      showBaselineFilter && baselineFilter !== "all"
        ? allControls.filter((c) => c.baseline === baselineFilter)
        : allControls;
    const total = baseControls.length;
    const implemented = baseControls.filter((c) => c.status === "implemented").length;
    const inProgress = baseControls.filter((c) => c.status === "in_progress").length;
    const notStarted = baseControls.filter((c) => c.status === "not_started").length;
    const notApplicable = baseControls.filter(
      (c) => c.status === "not_applicable"
    ).length;
    const applicableTotal = total - notApplicable;
    const score =
      applicableTotal > 0 ? Math.round((implemented / applicableTotal) * 100) : 0;
    return { total, implemented, inProgress, notStarted, notApplicable, score };
  }, [allControls, showBaselineFilter, baselineFilter]);

  const filteredGroups = useMemo(() => {
    if (groupFilter !== "all") {
      return mergedGroups.filter((g) => g.id === groupFilter);
    }
    return mergedGroups;
  }, [mergedGroups, groupFilter]);

  const handleGenerateDocument = (controlId: string, controlName: string) => {
    toast({
      title: "Opening Document Generator",
      description: `Preparing ${spreadsheetFramework} documentation for ${controlId}: ${controlName}`,
    });
    setLocation(
      `/ai-doc-generator?framework=${encodeURIComponent(frameworkKey)}&control=${encodeURIComponent(controlId)}`
    );
  };

  const handleGenerateAllDocuments = () => {
    toast({
      title: "Opening Document Generator",
      description: `Preparing documentation suite for ${spreadsheetFramework} (${stats.total} controls)`,
    });
    setLocation(`/ai-doc-generator?framework=${encodeURIComponent(frameworkKey)}`);
  };

  const hasActiveFilters =
    searchTerm !== "" ||
    statusFilter !== "all" ||
    groupFilter !== "all" ||
    (showBaselineFilter && baselineFilter !== "all");

  return (
    <div className="p-3 sm:p-6 space-y-4 sm:space-y-6">
      {/* Header */}
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div className="flex items-center gap-3">
          <HeaderIcon
            className={`h-6 w-6 sm:h-8 sm:w-8 flex-shrink-0 ${iconClassName}`}
            aria-hidden="true"
          />
          <div>
            <h1 className="text-xl sm:text-2xl font-bold" data-testid="text-page-title">
              {title}
            </h1>
            <p className="text-sm sm:text-base text-muted-foreground">{subtitle}</p>
          </div>
        </div>
        <Button
          onClick={handleGenerateAllDocuments}
          data-testid="button-generate-all-documents"
        >
          <Download className="h-4 w-4 mr-2" aria-hidden="true" />
          Generate All Documents
        </Button>
      </div>

      {/* Tabs */}
      <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <TabsList data-testid="tabs-framework-sections">
            <TabsTrigger value="controls" data-testid="tab-controls">
              <Shield className="h-4 w-4 mr-2" aria-hidden="true" />
              Controls
            </TabsTrigger>
            <TabsTrigger value="templates" data-testid="tab-templates">
              <TableIcon className="h-4 w-4 mr-2" aria-hidden="true" />
              Template Data
            </TabsTrigger>
          </TabsList>

          {activeTab === "templates" && (
            <div className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground">Company Profile:</span>
              <Select
                value={selectedCompanyProfileId || ""}
                onValueChange={(v) => setSelectedCompanyProfileId(v || null)}
              >
                <SelectTrigger
                  className="w-[200px]"
                  aria-label="Select company profile"
                  data-testid="select-company-profile"
                >
                  <SelectValue placeholder="Select profile..." />
                </SelectTrigger>
                <SelectContent>
                  {companyProfiles?.map((profile) => (
                    <SelectItem key={profile.id} value={profile.id}>
                      {profile.companyName}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
        </div>

        <TabsContent value="templates" className="space-y-4">
          <FrameworkSpreadsheet
            framework={spreadsheetFramework}
            companyProfileId={selectedCompanyProfileId}
          />
        </TabsContent>

        <TabsContent value="controls" className="space-y-4">
          <QueryStateWrapper
            isLoading={isLoadingStatuses && !savedStatuses}
            isError={isErrorStatuses && !savedStatuses}
            error={statusError}
            onRetry={() => void refetchStatuses()}
            loadingTitle={`Loading ${spreadsheetFramework} controls...`}
            errorTitle={`Could not load ${spreadsheetFramework} control statuses`}
          >
            {/* Overall Progress Card */}
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-lg flex items-center gap-2">
                  <ChevronRight className="h-5 w-5" aria-hidden="true" />
                  Overall Compliance Progress
                </CardTitle>
                <CardDescription>
                  {progressDescription ??
                    `Track your organization's ${spreadsheetFramework} implementation status`}
                </CardDescription>
              </CardHeader>
              <CardContent>
                <div className="space-y-4">
                  <div className="flex items-center justify-between gap-4">
                    <div className="flex-1">
                      <div className="flex items-center justify-between mb-2">
                        <span className="text-sm font-medium">Compliance Score</span>
                        <span
                          className="text-2xl font-bold"
                          data-testid="text-compliance-score"
                        >
                          {stats.score}%
                        </span>
                      </div>
                      <Progress
                        value={stats.score}
                        className="h-3"
                        aria-label={`${spreadsheetFramework} overall compliance progress`}
                        data-testid="progress-compliance"
                      />
                    </div>
                  </div>

                  {/* Quick Stats */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 sm:gap-4 pt-4 border-t">
                    <div className="text-center p-3 rounded-lg bg-green-50 dark:bg-green-950">
                      <div
                        className="text-2xl font-bold text-green-700 dark:text-green-400"
                        data-testid="text-stat-implemented"
                      >
                        {stats.implemented}
                      </div>
                      <div className="text-xs text-green-600 dark:text-green-500">
                        Implemented
                      </div>
                    </div>
                    <div className="text-center p-3 rounded-lg bg-yellow-50 dark:bg-yellow-950">
                      <div
                        className="text-2xl font-bold text-yellow-700 dark:text-yellow-400"
                        data-testid="text-stat-in-progress"
                      >
                        {stats.inProgress}
                      </div>
                      <div className="text-xs text-yellow-600 dark:text-yellow-500">
                        In Progress
                      </div>
                    </div>
                    <div className="text-center p-3 rounded-lg bg-gray-50 dark:bg-gray-900">
                      <div
                        className="text-2xl font-bold text-gray-700 dark:text-gray-400"
                        data-testid="text-stat-not-started"
                      >
                        {stats.notStarted}
                      </div>
                      <div className="text-xs text-gray-600 dark:text-gray-500">
                        Not Started
                      </div>
                    </div>
                    <div className="text-center p-3 rounded-lg bg-blue-50 dark:bg-blue-950">
                      <div
                        className="text-2xl font-bold text-blue-700 dark:text-blue-400"
                        data-testid="text-stat-total"
                      >
                        {stats.total}
                      </div>
                      <div className="text-xs text-blue-600 dark:text-blue-500">
                        Total Controls
                      </div>
                    </div>
                  </div>
                </div>
              </CardContent>
            </Card>

            {/* Filters */}
            <Card>
              <CardHeader className="pb-3">
                <CardTitle className="text-base flex items-center gap-2">
                  <Filter className="h-4 w-4" aria-hidden="true" />
                  Filters & Search
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div
                  className={`grid grid-cols-1 gap-3 sm:gap-4 ${
                    showBaselineFilter ? "sm:grid-cols-4" : "sm:grid-cols-3"
                  }`}
                >
                  <div className="relative">
                    <Search
                      className="absolute left-3 top-3 h-4 w-4 text-muted-foreground"
                      aria-hidden="true"
                    />
                    <Input
                      placeholder="Search controls by ID or name..."
                      value={searchTerm}
                      onChange={(e) => setSearchTerm(e.target.value)}
                      className="pl-10"
                      aria-label="Search controls"
                      data-testid="input-search-controls"
                    />
                  </div>
                  <Select value={statusFilter} onValueChange={setStatusFilter}>
                    <SelectTrigger
                      aria-label="Filter controls by status"
                      data-testid="select-status-filter"
                    >
                      <SelectValue placeholder="Filter by status" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All Statuses</SelectItem>
                      <SelectItem value="implemented">Implemented</SelectItem>
                      <SelectItem value="in_progress">In Progress</SelectItem>
                      <SelectItem value="not_started">Not Started</SelectItem>
                      <SelectItem value="not_applicable">Not Applicable</SelectItem>
                    </SelectContent>
                  </Select>
                  <Select value={groupFilter} onValueChange={setGroupFilter}>
                    <SelectTrigger
                      aria-label={`Filter controls by ${groupLabel.toLowerCase()}`}
                      data-testid={filterTestId}
                    >
                      <SelectValue placeholder={`Filter by ${groupLabel.toLowerCase()}`} />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All {groupLabel}s</SelectItem>
                      {mergedGroups.map((group) => (
                        <SelectItem key={group.id} value={group.id}>
                          {group.id} - {group.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {showBaselineFilter && (
                    <Select value={baselineFilter} onValueChange={setBaselineFilter}>
                      <SelectTrigger
                        aria-label="Filter controls by baseline"
                        data-testid="select-baseline-filter"
                      >
                        <SelectValue placeholder="Filter by baseline" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">All Baselines</SelectItem>
                        <SelectItem value="low">Low Impact</SelectItem>
                        <SelectItem value="moderate">Moderate Impact</SelectItem>
                        <SelectItem value="high">High Impact</SelectItem>
                      </SelectContent>
                    </Select>
                  )}
                </div>
                {hasActiveFilters && (
                  <div className="mt-3 text-sm text-muted-foreground">
                    Showing {filteredControls.length} of {stats.total} controls
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Control Groups Accordion */}
            <Accordion
              type="multiple"
              value={expandedGroups}
              onValueChange={setExpandedGroups}
              className="space-y-4"
            >
              {filteredGroups.map((group) => {
                const groupControls = group.controls.filter((c) =>
                  matchesControlFilters(c, group.id)
                );
                if (groupControls.length === 0) return null;

                const totalInGroup = group.controls.length;
                const implementedInGroup = group.controls.filter(
                  (c) => c.status === "implemented"
                ).length;
                const GroupIcon = group.icon;

                return (
                  <AccordionItem
                    key={group.id}
                    value={group.id}
                    className="border rounded-lg"
                    data-testid={`${accordionTestIdPrefix}-${group.id}`}
                  >
                    <AccordionTrigger className="px-4 py-3 hover:no-underline">
                      <div className="flex items-center justify-between w-full pr-4">
                        <div className="flex items-center gap-3">
                          <div className="p-2 rounded-lg bg-blue-100 dark:bg-blue-900">
                            <GroupIcon
                              className="h-5 w-5 text-blue-700 dark:text-blue-300"
                              aria-hidden="true"
                            />
                          </div>
                          <div className="text-left">
                            <div className="font-semibold">
                              {group.id} - {group.name}
                            </div>
                            <div className="text-sm text-muted-foreground">
                              {group.description}
                            </div>
                          </div>
                        </div>
                        <div className="flex items-center gap-4">
                          <div className="hidden sm:flex items-center gap-2">
                            <Badge variant="outline">
                              {groupControls.length} controls
                            </Badge>
                            <Badge className="bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200">
                              {implementedInGroup} done
                            </Badge>
                          </div>
                          <Progress
                            value={
                              totalInGroup > 0
                                ? (implementedInGroup / totalInGroup) * 100
                                : 0
                            }
                            aria-label={`${group.name} implementation progress`}
                            className="w-20 h-2 hidden sm:block"
                          />
                        </div>
                      </div>
                    </AccordionTrigger>
                    <AccordionContent className="px-4 pb-4">
                      <div className="space-y-3 mt-2">
                        {groupControls.map((control) => {
                          const linkedEvidence = getControlEvidence(control.id);
                          return (
                            <Card
                              key={control.id}
                              className="border"
                              data-testid={`card-control-${control.id}`}
                            >
                              <CardContent className="p-4">
                                <div className="flex flex-col lg:flex-row lg:items-start gap-4">
                                  {/* Control Info */}
                                  <div className="flex-1 min-w-0">
                                    <div className="flex flex-wrap items-start gap-2 mb-2">
                                      <Badge variant="secondary" className="shrink-0">
                                        {control.id}
                                      </Badge>
                                      {control.baseline && (
                                        <Badge variant="outline" className="text-xs capitalize">
                                          {control.baseline}
                                        </Badge>
                                      )}
                                      {control.categoryName && (
                                        <Badge variant="outline" className="text-xs">
                                          {control.categoryName}
                                        </Badge>
                                      )}
                                      <h4 className="font-medium text-sm">
                                        {control.name}
                                      </h4>
                                    </div>
                                    <p className="text-sm text-muted-foreground line-clamp-2">
                                      {control.description}
                                    </p>
                                  </div>

                                  {/* Status & Actions */}
                                  <div className="flex flex-col sm:flex-row lg:flex-col xl:flex-row items-start sm:items-center gap-3">
                                    <Select
                                      value={control.status}
                                      onValueChange={(value) =>
                                        updateStatusMutation.mutate({
                                          controlId: control.id,
                                          status: value as ComplianceControlStatus,
                                        })
                                      }
                                    >
                                      <SelectTrigger
                                        className="w-full sm:w-[160px]"
                                        aria-label={`Implementation status for ${control.id}`}
                                        data-testid={`select-status-${control.id}`}
                                      >
                                        <SelectValue />
                                      </SelectTrigger>
                                      <SelectContent>
                                        <SelectItem value="not_started">
                                          Not Started
                                        </SelectItem>
                                        <SelectItem value="in_progress">
                                          In Progress
                                        </SelectItem>
                                        <SelectItem value="implemented">
                                          Implemented
                                        </SelectItem>
                                        <SelectItem value="not_applicable">
                                          Not Applicable
                                        </SelectItem>
                                      </SelectContent>
                                    </Select>

                                    <Select
                                      value={control.evidenceStatus}
                                      onValueChange={(value) =>
                                        updateStatusMutation.mutate({
                                          controlId: control.id,
                                          evidenceStatus:
                                            value as ComplianceEvidenceStatus,
                                        })
                                      }
                                    >
                                      <SelectTrigger
                                        className="w-full sm:w-[140px]"
                                        aria-label={`Evidence status for ${control.id}`}
                                        data-testid={`select-evidence-${control.id}`}
                                      >
                                        <SelectValue />
                                      </SelectTrigger>
                                      <SelectContent>
                                        <SelectItem value="none">No Evidence</SelectItem>
                                        <SelectItem value="partial">Partial</SelectItem>
                                        <SelectItem value="complete">Complete</SelectItem>
                                      </SelectContent>
                                    </Select>

                                    <Button
                                      variant="outline"
                                      size="sm"
                                      onClick={() => {
                                        setSelectedControlForEvidence(control);
                                        setEvidenceDialogOpen(true);
                                      }}
                                      data-testid={`button-evidence-${control.id}`}
                                    >
                                      <Paperclip
                                        className="h-4 w-4 mr-1"
                                        aria-hidden="true"
                                      />
                                      <span className="hidden sm:inline">Evidence</span>
                                      {linkedEvidence.length > 0 && (
                                        <Badge
                                          variant="secondary"
                                          className="ml-1 text-xs"
                                        >
                                          {linkedEvidence.length}
                                        </Badge>
                                      )}
                                    </Button>

                                    <Button
                                      variant="outline"
                                      size="sm"
                                      onClick={() =>
                                        handleGenerateDocument(control.id, control.name)
                                      }
                                      data-testid={`button-generate-${control.id}`}
                                    >
                                      <FileText
                                        className="h-4 w-4 mr-1"
                                        aria-hidden="true"
                                      />
                                      <span className="hidden sm:inline">
                                        Generate Doc
                                      </span>
                                      <span className="sm:hidden">Generate</span>
                                    </Button>
                                  </div>
                                </div>

                                {/* Linked Evidence Preview */}
                                {linkedEvidence.length > 0 && (
                                  <div className="mt-3 pt-3 border-t">
                                    <div className="flex items-center gap-2 text-xs text-muted-foreground mb-2">
                                      <Paperclip
                                        className="h-3 w-3"
                                        aria-hidden="true"
                                      />
                                      <span>
                                        Linked Evidence ({linkedEvidence.length})
                                      </span>
                                    </div>
                                    <div className="flex flex-wrap gap-2">
                                      {linkedEvidence.slice(0, 3).map((evidence) => (
                                        <Badge
                                          key={evidence.id}
                                          variant="outline"
                                          className="text-xs"
                                        >
                                          <FileCheck
                                            className="h-3 w-3 mr-1"
                                            aria-hidden="true"
                                          />
                                          {evidence.fileName.length > 20
                                            ? `${evidence.fileName.substring(0, 20)}...`
                                            : evidence.fileName}
                                        </Badge>
                                      ))}
                                      {linkedEvidence.length > 3 && (
                                        <Badge variant="outline" className="text-xs">
                                          +{linkedEvidence.length - 3} more
                                        </Badge>
                                      )}
                                    </div>
                                  </div>
                                )}

                                {/* Last Updated */}
                                {control.lastUpdated && (
                                  <div className="mt-3 pt-3 border-t flex items-center gap-2 text-xs text-muted-foreground">
                                    <Calendar
                                      className="h-3 w-3"
                                      aria-hidden="true"
                                    />
                                    Last updated: {formatLocalDate(control.lastUpdated)}
                                  </div>
                                )}
                              </CardContent>
                            </Card>
                          );
                        })}
                      </div>
                    </AccordionContent>
                  </AccordionItem>
                );
              })}
            </Accordion>

            {/* Empty State */}
            {filteredControls.length === 0 && (
              <Card>
                <CardContent className="p-8 text-center">
                  <AlertCircle
                    className="h-12 w-12 mx-auto text-muted-foreground mb-4"
                    aria-hidden="true"
                  />
                  <h3 className="font-semibold mb-2">No Controls Found</h3>
                  <p className="text-muted-foreground text-sm">
                    No controls match your current filter criteria. Try adjusting your
                    search or filters.
                  </p>
                  <Button
                    variant="outline"
                    className="mt-4"
                    onClick={() => {
                      setSearchTerm("");
                      setStatusFilter("all");
                      setGroupFilter("all");
                      setBaselineFilter("all");
                    }}
                    data-testid="button-clear-filters"
                  >
                    Clear Filters
                  </Button>
                </CardContent>
              </Card>
            )}
          </QueryStateWrapper>
        </TabsContent>
      </Tabs>

      {/* Evidence Dialog */}
      <Dialog open={evidenceDialogOpen} onOpenChange={setEvidenceDialogOpen}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Paperclip className="h-5 w-5" aria-hidden="true" />
              Evidence for {selectedControlForEvidence?.id}
            </DialogTitle>
            <DialogDescription>
              {selectedControlForEvidence?.name}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div>
              <h4 className="text-sm font-medium mb-3">Linked Evidence Files</h4>
              {selectedControlForEvidence &&
              getControlEvidence(selectedControlForEvidence.id).length > 0 ? (
                <ScrollArea className="h-[200px]">
                  <div className="space-y-2">
                    {getControlEvidence(selectedControlForEvidence.id).map(
                      (evidence) => (
                        <div
                          key={evidence.id}
                          className="flex items-center justify-between p-3 border rounded-md"
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <FileCheck
                              className="h-5 w-5 text-muted-foreground shrink-0"
                              aria-hidden="true"
                            />
                            <div className="min-w-0">
                              <p className="text-sm font-medium truncate">
                                {evidence.fileName}
                              </p>
                              <p className="text-xs text-muted-foreground">
                                {evidence.fileType?.toUpperCase()} -{" "}
                                {formatFileSize(evidence.fileSize)}
                              </p>
                            </div>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            {evidence.downloadUrl && (
                              <Button
                                variant="ghost"
                                size="icon"
                                aria-label={`Open ${evidence.fileName}`}
                                onClick={() => openExternalUrl(evidence.downloadUrl)}
                                data-testid={`button-download-evidence-${evidence.id}`}
                              >
                                <ExternalLink className="h-4 w-4" aria-hidden="true" />
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label={`Unlink ${evidence.fileName}`}
                              onClick={() => {
                                if (selectedControlForEvidence) {
                                  linkEvidenceMutation.mutate({
                                    evidenceId: evidence.id,
                                    controlId: selectedControlForEvidence.id,
                                    action: "remove",
                                    mappingId: evidence.mappingId,
                                  });
                                }
                              }}
                              data-testid={`button-unlink-evidence-${evidence.id}`}
                            >
                              <Trash2
                                className="h-4 w-4 text-destructive"
                                aria-hidden="true"
                              />
                            </Button>
                          </div>
                        </div>
                      )
                    )}
                  </div>
                </ScrollArea>
              ) : (
                <div className="text-center py-8 border rounded-md bg-muted/30">
                  <Paperclip
                    className="h-8 w-8 mx-auto text-muted-foreground mb-2"
                    aria-hidden="true"
                  />
                  <p className="text-sm text-muted-foreground">
                    No evidence linked to this control
                  </p>
                </div>
              )}
            </div>

            <div>
              <h4 className="text-sm font-medium mb-3">Available Evidence to Link</h4>
              {getAvailableEvidence().length > 0 ? (
                <ScrollArea className="h-[150px]">
                  <div className="space-y-2">
                    {getAvailableEvidence().map((evidence) => (
                      <button
                        type="button"
                        key={evidence.id}
                        className="w-full text-left flex items-center justify-between p-3 border rounded-md hover:bg-muted/50 transition-colors cursor-pointer"
                        onClick={() => {
                          if (selectedControlForEvidence) {
                            linkEvidenceMutation.mutate({
                              evidenceId: evidence.id,
                              controlId: selectedControlForEvidence.id,
                              action: "add",
                            });
                          }
                        }}
                        data-testid={`button-link-evidence-${evidence.id}`}
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <FileText
                            className="h-5 w-5 text-muted-foreground shrink-0"
                            aria-hidden="true"
                          />
                          <div className="min-w-0">
                            <p className="text-sm font-medium truncate">
                              {evidence.fileName}
                            </p>
                            <p className="text-xs text-muted-foreground">
                              {evidence.fileType?.toUpperCase()} -{" "}
                              {formatFileSize(evidence.fileSize)}
                            </p>
                          </div>
                        </div>
                        <Link2
                          className="h-4 w-4 text-muted-foreground shrink-0"
                          aria-hidden="true"
                        />
                      </button>
                    ))}
                  </div>
                </ScrollArea>
              ) : (
                <div className="text-center py-6 border rounded-md bg-muted/30">
                  <p className="text-sm text-muted-foreground">
                    No additional evidence available. Upload evidence files first.
                  </p>
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 pt-4 border-t">
              <Button
                variant="outline"
                onClick={() => setEvidenceDialogOpen(false)}
                data-testid="button-close-evidence-dialog"
              >
                Close
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default ComplianceFrameworkPage;
