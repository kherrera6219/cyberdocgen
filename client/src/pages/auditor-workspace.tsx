import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorCard } from "@/components/ui/loading-error-states";
import {
  Eye,
  Download,
  FileText,
  Shield,
  Clock,
  Search,
  CheckCircle2,
  Lock,
  Grid,
  MessageSquare,
  Send,
  Sparkles,
  Loader2,
} from "lucide-react";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { getUserFriendlyErrorMessage } from "@/lib/errorFormatter";
import { formatLocalDateTime } from "@/i18n";
import { useToast } from "@/hooks/use-toast";
import type { Document } from "@shared/types/schema";

interface AuditLogEntry {
  id: string;
  action: string;
  entityType: string;
  entityId: string;
  userId: string;
  ipAddress?: string;
  userAgent?: string;
  timestamp: string;
  metadata?: Record<string, unknown>;
  riskLevel?: string;
}

interface AuditTrailResponse {
  logs: AuditLogEntry[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

interface AuditorCommentRecord {
  id: string;
  organizationId: string;
  documentId?: string;
  controlId?: string;
  authorId: string;
  authorName: string;
  authorRole: string;
  content: string;
  status: "open" | "resolved" | "info";
  createdAt: string;
  updatedAt: string;
}

interface AuditorCommentsResponse {
  comments: AuditorCommentRecord[];
  pagination?: {
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
  };
}

export default function AuditorWorkspace() {
  const { toast } = useToast();
  const [activeTab, setActiveTab] = useState("documents");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedFramework, setSelectedFramework] = useState<string>("all");

  const [selectedDocForQA, setSelectedDocForQA] = useState<Document | null>(null);
  const [qaInput, setQaInput] = useState("");
  const [previewDoc, setPreviewDoc] = useState<Document | null>(null);
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);

  const fetchFullDocument = async (doc: Document): Promise<Document> => {
    if (doc.content && doc.content.trim().length > 0) return doc;
    const response = await apiRequest(`/api/documents/${doc.id}`, "GET");
    const resolved = response?.data ?? response;
    return (resolved && typeof resolved === "object" ? resolved : doc) as Document;
  };

  const handleViewDocument = async (doc: Document) => {
    setPreviewDoc(doc);
    if (!doc.content) {
      setIsLoadingPreview(true);
      try {
        const full = await fetchFullDocument(doc);
        setPreviewDoc(full);
      } catch (err) {
        toast({
          title: "Preview Failed",
          description: getUserFriendlyErrorMessage(err, "Unable to load document content."),
          variant: "destructive",
        });
      } finally {
        setIsLoadingPreview(false);
      }
    }
  };

  const handleDownloadDocument = async (doc: Document) => {
    try {
      const full = await fetchFullDocument(doc);
      const safeName = (full.title || "document")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
      const body = full.content
        ? `# ${full.title}\n\nFramework: ${full.framework}\nStatus: ${full.status}\n\n${full.content}`
        : `# ${full.title}\n\nFramework: ${full.framework}\nStatus: ${full.status}\n`;
      const blob = new Blob([body], { type: "text/markdown;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `${safeName || "document"}.md`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      toast({
        title: "Download Started",
        description: `Downloading ${full.title}.`,
      });
    } catch (err) {
      toast({
        title: "Download Failed",
        description: getUserFriendlyErrorMessage(err, "Unable to download document."),
        variant: "destructive",
      });
    }
  };

  const selectedDocId = selectedDocForQA ? String(selectedDocForQA.id) : null;

  const {
    data: commentsData,
    isLoading: isLoadingComments,
    isError: isCommentsError,
    error: commentsError,
    refetch: refetchComments,
  } = useQuery<AuditorCommentsResponse>({
    queryKey: ["/api/auditor/comments", selectedDocId],
    enabled: Boolean(selectedDocId),
    queryFn: async () => {
      const response = await apiRequest(
        `/api/auditor/comments?documentId=${encodeURIComponent(selectedDocId!)}&limit=100`,
        "GET"
      );
      const data = response?.data ?? response;
      return {
        comments: Array.isArray(data?.comments) ? data.comments : Array.isArray(data) ? data : [],
        pagination: data?.pagination,
      };
    },
  });

  const activeDocComments = commentsData?.comments ?? [];

  const addCommentMutation = useMutation({
    mutationFn: async ({ documentId, content }: { documentId: string; content: string }) => {
      return await apiRequest("/api/auditor/comments", {
        method: "POST",
        body: {
          documentId,
          content,
          status: "open",
        },
      });
    },
    onSuccess: () => {
      setQaInput("");
      queryClient.invalidateQueries({ queryKey: ["/api/auditor/comments", selectedDocId] });
      toast({
        title: "Comment Saved",
        description: "Your audit comment has been recorded in the organization audit trail.",
      });
    },
    onError: (error: unknown) => {
      toast({
        title: "Comment Failed",
        description: getUserFriendlyErrorMessage(error, "Unable to save comment. Please try again."),
        variant: "destructive",
      });
    },
  });

  const updateCommentStatusMutation = useMutation({
    mutationFn: async ({ id, status }: { id: string; status: "open" | "resolved" }) => {
      return await apiRequest(`/api/auditor/comments/${encodeURIComponent(id)}`, {
        method: "PATCH",
        body: { status },
      });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/auditor/comments", selectedDocId] });
    },
    onError: (error: unknown) => {
      toast({
        title: "Update Failed",
        description: getUserFriendlyErrorMessage(error, "Could not update comment status."),
        variant: "destructive",
      });
    },
  });

  const handleAddComment = () => {
    if (!selectedDocId || !qaInput.trim() || addCommentMutation.isPending) return;
    addCommentMutation.mutate({
      documentId: selectedDocId,
      content: qaInput.trim(),
    });
  };

  const matrixMappings = [
    {
      docName: "Backup, Restore & Disaster Recovery Policy",
      category: "Backup",
      iso: { badge: "A.12.3.1", desc: "Data & System Backup Management" },
      soc2: { badge: "CC6.8", desc: "Disaster Recovery & Redundancy" },
      fedramp: { badge: "CP-9", desc: "Information System Backup" },
      nist: { badge: "PR.DS-11", desc: "Data Backups & Retention" }
    },
    {
      docName: "Access Control, Identity & MFA Standard",
      category: "Access Control",
      iso: { badge: "A.9.1.1", desc: "Access Control Policy Framework" },
      soc2: { badge: "CC6.1", desc: "Logical Access Control & Entitlements" },
      fedramp: { badge: "AC-2", desc: "Account Management & Control" },
      nist: { badge: "PR.AC-1", desc: "Access Control Policies" }
    },
    {
      docName: "Incident Response Plan & Breach Protocol",
      category: "Incident Management",
      iso: { badge: "A.16.1.1", desc: "Information Security Incident Management" },
      soc2: { badge: "CC7.3", desc: "Incident Containment & Remediation" },
      fedramp: { badge: "IR-4", desc: "Incident Handling & Coordination" },
      nist: { badge: "DE.AE-2", desc: "Detection Processes & Analysis" }
    },
    {
      docName: "Continuous Telemetry Logging & Monitoring Policy",
      category: "Auditing",
      iso: { badge: "A.12.4.1", desc: "Event Logging & Audit Trails" },
      soc2: { badge: "CC7.2", desc: "Continuous Security Telemetry Monitoring" },
      fedramp: { badge: "AU-2", desc: "Event Logging Events" },
      nist: { badge: "DE.CM-1", desc: "Security Monitoring Logs" }
    },
    {
      docName: "Data Encryption Standard (AES-GCM & SSL)",
      category: "Cryptography",
      iso: { badge: "A.10.1.1", desc: "Cryptographic Controls Policy" },
      soc2: { badge: "CC6.7", desc: "Transmission & Storage Protection" },
      fedramp: { badge: "SC-28", desc: "Protection of Information at Rest" },
      nist: { badge: "PR.DS-2", desc: "Data in Transit & at Rest Protection" }
    }
  ];

  const {
    data: documents = [],
    isLoading: isLoadingDocuments,
    error: documentsError,
    refetch: refetchDocuments,
  } = useQuery<Document[]>({
    queryKey: ["/api/documents"],
  });

  const {
    data: auditTrailData,
    isLoading: isLoadingAuditLogs,
    error: auditError,
    refetch: refetchAuditLogs,
  } = useQuery<AuditTrailResponse>({
    queryKey: ["/api/audit-trail", "limit-50"],
    queryFn: async () => {
      const json = await apiRequest("/api/audit-trail?limit=50", "GET");
      const unwrapped = json?.success && json?.data ? json.data : json;
      return {
        logs: Array.isArray(unwrapped?.logs)
          ? unwrapped.logs
          : Array.isArray(unwrapped?.data)
            ? unwrapped.data
            : [],
        pagination: unwrapped?.pagination ?? { page: 1, limit: 50, total: 0, totalPages: 1 },
      };
    },
  });

  const auditLogs = auditTrailData?.logs || [];

  const mapDocumentStatus = (status: string): "current" | "archived" | "draft" => {
    switch (status) {
      case "approved":
      case "published":
      case "complete":
        return "current";
      case "draft":
      case "in_progress":
        return "draft";
      default:
        return "archived";
    }
  };

  const filteredDocuments = documents.filter(doc => {
    const matchesSearch = doc.title.toLowerCase().includes(searchQuery.toLowerCase());
    const matchesFramework = selectedFramework === "all" || doc.framework === selectedFramework;
    return matchesSearch && matchesFramework;
  });

  const uniqueFrameworks = [...new Set(documents.map(d => d.framework))];

  const formatDate = (dateString: string | Date | null | undefined) => {
    return formatLocalDateTime(dateString, { fallback: "N/A" });
  };

  const getStatusBadge = (status: string) => {
    const mappedStatus = mapDocumentStatus(status);
    switch (mappedStatus) {
      case "current":
        return <Badge className="bg-green-500"><CheckCircle2 className="w-3 h-3 mr-1" aria-hidden="true" /> Current</Badge>;
      case "archived":
        return <Badge variant="secondary"><Clock className="w-3 h-3 mr-1" aria-hidden="true" /> Archived</Badge>;
      case "draft":
        return <Badge variant="outline"><FileText className="w-3 h-3 mr-1" aria-hidden="true" /> Draft</Badge>;
    }
  };

  const getRiskBadge = (level: string | undefined) => {
    switch (level) {
      case "high":
        return <Badge variant="destructive">High Risk</Badge>;
      case "medium":
        return <Badge className="bg-yellow-500">Medium</Badge>;
      case "low":
      default:
        return <Badge variant="secondary">Low</Badge>;
    }
  };

  const formatAction = (action: string) => {
    return action
      .replace(/_/g, " ")
      .split(" ")
      .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
      .join(" ");
  };

  const currentDocsCount = documents.filter(d => ["approved", "published", "complete"].includes(d.status)).length;

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-4">
        <div className="flex items-center gap-3">
          <div className="p-2 bg-blue-100 dark:bg-blue-900/30 rounded-lg">
            <Shield className="w-6 h-6 text-blue-600 dark:text-blue-400" aria-hidden="true" />
          </div>
          <div>
            <h1 className="text-2xl font-bold text-foreground" data-testid="text-page-title">Auditor Workspace</h1>
            <p className="text-muted-foreground">Read-only access to compliance documentation and audit trails</p>
          </div>
        </div>
        <Badge variant="outline" className="text-base px-3 py-1">
          <Lock className="w-4 h-4 mr-1" aria-hidden="true" />
          Read-Only Access
        </Badge>
      </div>

      <Card>
        <CardHeader className="pb-3">
          <CardTitle>Compliance Overview</CardTitle>
          <CardDescription>Summary of compliance documentation status</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div className="p-4 bg-muted/50 rounded-lg text-center">
              {isLoadingDocuments ? (
                <Skeleton className="h-8 w-12 mx-auto mb-1" />
              ) : (
                <p className="text-2xl font-bold" data-testid="text-total-docs">{documents.length}</p>
              )}
              <p className="text-sm text-muted-foreground">Total Documents</p>
            </div>
            <div className="p-4 bg-muted/50 rounded-lg text-center">
              {isLoadingDocuments ? (
                <Skeleton className="h-8 w-12 mx-auto mb-1" />
              ) : (
                <p className="text-2xl font-bold text-green-600" data-testid="text-current-docs">
                  {currentDocsCount}
                </p>
              )}
              <p className="text-sm text-muted-foreground">Current</p>
            </div>
            <div className="p-4 bg-muted/50 rounded-lg text-center">
              {isLoadingDocuments ? (
                <Skeleton className="h-8 w-12 mx-auto mb-1" />
              ) : (
                <p className="text-2xl font-bold" data-testid="text-frameworks">{uniqueFrameworks.length}</p>
              )}
              <p className="text-sm text-muted-foreground">Frameworks</p>
            </div>
            <div className="p-4 bg-muted/50 rounded-lg text-center">
              {isLoadingAuditLogs ? (
                <Skeleton className="h-8 w-12 mx-auto mb-1" />
              ) : (
                <p className="text-2xl font-bold" data-testid="text-audit-entries">{auditLogs.length}</p>
              )}
              <p className="text-sm text-muted-foreground">Audit Entries (Recent)</p>
            </div>
          </div>
        </CardContent>
      </Card>

      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList>
          <TabsTrigger value="documents" data-testid="tab-documents">
            <FileText className="w-4 h-4 mr-1" aria-hidden="true" />
            Documents
          </TabsTrigger>
          <TabsTrigger value="matrix" data-testid="tab-matrix">
            <Grid className="w-4 h-4 mr-1" aria-hidden="true" />
            Control Cross-Map
          </TabsTrigger>
          <TabsTrigger value="audit-trail" data-testid="tab-audit-trail">
            <Clock className="w-4 h-4 mr-1" aria-hidden="true" />
            Audit Trail
          </TabsTrigger>
        </TabsList>

        <TabsContent value="documents" className="mt-4">
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between flex-wrap gap-4">
                <div>
                  <CardTitle>Compliance Documents</CardTitle>
                  <CardDescription>Browse approved compliance documentation</CardDescription>
                </div>
                <div className="flex items-center gap-2">
                  <div className="relative">
                    <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                    <Input
                      placeholder="Search documents..."
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      className="pl-9 w-64"
                      aria-label="Search documents"
                      data-testid="input-search-documents"
                    />
                  </div>
                  <Select value={selectedFramework} onValueChange={setSelectedFramework}>
                    <SelectTrigger
                      className="w-40"
                      aria-label="Filter by framework"
                      data-testid="select-framework-filter"
                    >
                      <SelectValue placeholder="Framework" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All Frameworks</SelectItem>
                      {uniqueFrameworks.map(framework => (
                        <SelectItem key={framework} value={framework}>{framework}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </CardHeader>
            <CardContent>
              {documentsError ? (
                <ErrorCard
                  title="Failed to load documents"
                  message={getUserFriendlyErrorMessage(documentsError, "Unable to fetch compliance documents.")}
                  onRetry={() => refetchDocuments()}
                />
              ) : isLoadingDocuments ? (
                <div className="space-y-3">
                  {[...Array(5)].map((_, i) => (
                    <Skeleton key={i} className="h-12 w-full" />
                  ))}
                </div>
              ) : filteredDocuments.length === 0 ? (
                <div className="text-center p-8 text-muted-foreground">
                  <FileText className="w-12 h-12 mx-auto mb-4 opacity-50" aria-hidden="true" />
                  <p>No documents found</p>
                </div>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Document</TableHead>
                      <TableHead>Framework</TableHead>
                      <TableHead>Version</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Last Modified</TableHead>
                      <TableHead>Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filteredDocuments.map((doc) => (
                      <TableRow key={doc.id} data-testid={`row-document-${doc.id}`}>
                        <TableCell>
                          <div>
                            <p className="font-medium">{doc.title}</p>
                            <p className="text-sm text-muted-foreground">{doc.category}</p>
                          </div>
                        </TableCell>
                        <TableCell>
                          <Badge variant="outline">{doc.framework}</Badge>
                        </TableCell>
                        <TableCell>v{doc.version}</TableCell>
                        <TableCell>{getStatusBadge(doc.status)}</TableCell>
                        <TableCell>
                          <div>
                            <p className="text-sm">{formatDate(doc.updatedAt)}</p>
                            {doc.approvedBy && (
                              <p className="text-xs text-muted-foreground">Approved</p>
                            )}
                          </div>
                        </TableCell>
                        <TableCell>
                          <div className="flex items-center gap-1">
                            <Button
                              size="icon"
                              variant="ghost"
                              data-testid={`button-view-${doc.id}`}
                              aria-label={`View ${doc.title}`}
                              onClick={() => void handleViewDocument(doc)}
                            >
                              <Eye className="w-4 h-4" aria-hidden="true" />
                            </Button>
                            <Button
                              size="icon"
                              variant="ghost"
                              data-testid={`button-download-${doc.id}`}
                              aria-label={`Download ${doc.title}`}
                              onClick={() => void handleDownloadDocument(doc)}
                            >
                              <Download className="w-4 h-4" aria-hidden="true" />
                            </Button>
                            <Button
                              size="icon"
                              variant="ghost"
                              onClick={() => setSelectedDocForQA(doc)}
                              className="text-blue-500 hover:text-blue-600 hover:bg-blue-500/10"
                              aria-label={`Open Q&A for ${doc.title}`}
                              data-testid={`button-qa-${doc.id}`}
                            >
                              <MessageSquare className="w-4 h-4" aria-hidden="true" />
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="matrix" className="mt-4">
          <Card className="border-muted-foreground/10 shadow-lg">
            <CardHeader>
              <CardTitle className="text-lg flex items-center gap-2">
                <Sparkles className="w-5 h-5 text-purple-500" aria-hidden="true" />
                Unified Cross-Framework Mapping Matrix
              </CardTitle>
              <CardDescription>
                Visual alignment of on-premises GRC evidence items mapping to controls overlapping SOC 2, ISO 27001, FedRAMP, and NIST CSF.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="w-72">Evidence Document</TableHead>
                    <TableHead className="text-center font-bold text-blue-500 dark:text-blue-400">SOC 2 Type II</TableHead>
                    <TableHead className="text-center font-bold text-purple-500 dark:text-purple-400">ISO 27001</TableHead>
                    <TableHead className="text-center font-bold text-amber-500 dark:text-amber-400">FedRAMP (Low/Mod)</TableHead>
                    <TableHead className="text-center font-bold text-emerald-500 dark:text-emerald-400">NIST CSF 2.0</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {matrixMappings.map((row, idx) => (
                    <TableRow key={idx} className="hover:bg-muted/30 transition-colors">
                      <TableCell className="font-medium">
                        <div>
                          <p className="text-sm font-semibold">{row.docName}</p>
                          <p className="text-xs text-muted-foreground mt-0.5">{row.category}</p>
                        </div>
                      </TableCell>

                      {/* SOC 2 */}
                      <TableCell className="text-center">
                        <div className="group relative inline-block cursor-help">
                          <Badge className="bg-blue-500/10 text-blue-500 dark:text-blue-400 border border-blue-500/20 text-xs px-2 py-0.5 font-semibold hover:bg-blue-500 hover:text-white transition-all">
                            {row.soc2.badge}
                          </Badge>
                          <div className="absolute z-50 left-1/2 -translate-x-1/2 bottom-full mb-2 hidden group-hover:block w-48 p-2 rounded bg-gray-900 border border-blue-500/20 shadow-xl text-left text-[10px] text-gray-200">
                            <span className="font-bold text-blue-400 block mb-0.5">{row.soc2.badge} Control Description:</span>
                            {row.soc2.desc}
                          </div>
                        </div>
                      </TableCell>

                      {/* ISO 27001 */}
                      <TableCell className="text-center">
                        <div className="group relative inline-block cursor-help">
                          <Badge className="bg-purple-500/10 text-purple-500 dark:text-purple-400 border border-purple-500/20 text-xs px-2 py-0.5 font-semibold hover:bg-purple-500 hover:text-white transition-all">
                            {row.iso.badge}
                          </Badge>
                          <div className="absolute z-50 left-1/2 -translate-x-1/2 bottom-full mb-2 hidden group-hover:block w-48 p-2 rounded bg-gray-900 border border-purple-500/20 shadow-xl text-left text-[10px] text-gray-200">
                            <span className="font-bold text-purple-400 block mb-0.5">{row.iso.badge} Annex A Control:</span>
                            {row.iso.desc}
                          </div>
                        </div>
                      </TableCell>

                      {/* FedRAMP */}
                      <TableCell className="text-center">
                        <div className="group relative inline-block cursor-help">
                          <Badge className="bg-amber-500/10 text-amber-500 dark:text-amber-400 border border-amber-500/20 text-xs px-2 py-0.5 font-semibold hover:bg-amber-500 hover:text-white transition-all">
                            {row.fedramp.badge}
                          </Badge>
                          <div className="absolute z-50 left-1/2 -translate-x-1/2 bottom-full mb-2 hidden group-hover:block w-48 p-2 rounded bg-gray-900 border border-amber-500/20 shadow-xl text-left text-[10px] text-gray-200">
                            <span className="font-bold text-amber-400 block mb-0.5">{row.fedramp.badge} FedRAMP Control:</span>
                            {row.fedramp.desc}
                          </div>
                        </div>
                      </TableCell>

                      {/* NIST CSF */}
                      <TableCell className="text-center">
                        <div className="group relative inline-block cursor-help">
                          <Badge className="bg-emerald-500/10 text-emerald-500 dark:text-emerald-400 border border-emerald-500/20 text-xs px-2 py-0.5 font-semibold hover:bg-emerald-500 hover:text-white transition-all">
                            {row.nist.badge}
                          </Badge>
                          <div className="absolute z-50 left-1/2 -translate-x-1/2 bottom-full mb-2 hidden group-hover:block w-48 p-2 rounded bg-gray-900 border border-emerald-500/20 shadow-xl text-left text-[10px] text-gray-200">
                            <span className="font-bold text-emerald-400 block mb-0.5">{row.nist.badge} NIST Control:</span>
                            {row.nist.desc}
                          </div>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="audit-trail" className="mt-4">
          <Card>
            <CardHeader>
              <CardTitle>Audit Trail</CardTitle>
              <CardDescription>Complete history of compliance-related activities</CardDescription>
            </CardHeader>
            <CardContent>
              {auditError ? (
                <ErrorCard
                  title="Failed to load audit logs"
                  message={getUserFriendlyErrorMessage(auditError, "Unable to fetch audit trail entries.")}
                  onRetry={() => refetchAuditLogs()}
                />
              ) : isLoadingAuditLogs ? (
                <div className="space-y-3">
                  {[...Array(5)].map((_, i) => (
                    <Skeleton key={i} className="h-24 w-full" />
                  ))}
                </div>
              ) : auditLogs.length === 0 ? (
                <div className="text-center p-8 text-muted-foreground">
                  <Clock className="w-12 h-12 mx-auto mb-4 opacity-50" aria-hidden="true" />
                  <p>No audit entries found</p>
                </div>
              ) : (
                <div className="space-y-4">
                  {auditLogs.map((entry) => (
                    <div
                      key={entry.id}
                      className="flex items-start gap-4 p-4 border rounded-lg"
                      data-testid={`audit-entry-${entry.id}`}
                    >
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap mb-1">
                          <span className="font-medium">{formatAction(entry.action)}</span>
                          {getRiskBadge(entry.riskLevel)}
                        </div>
                        <p className="text-sm text-muted-foreground mb-2">
                          {entry.entityType}: {entry.entityId}
                        </p>
                        <div className="flex items-center gap-4 text-xs text-muted-foreground flex-wrap">
                          <span>User: {entry.userId}</span>
                          {entry.ipAddress && <span>IP: {entry.ipAddress}</span>}
                          <span>{formatDate(entry.timestamp)}</span>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* Auditor Q&A Thread Slide-out Drawer Sheet (Persisted to Backend /api/auditor/comments) */}
      <Sheet open={Boolean(selectedDocForQA)} onOpenChange={(open) => !open && setSelectedDocForQA(null)}>
        <SheetContent side="right" className="w-[450px] p-6 flex flex-col h-full bg-slate-900 border-l border-muted-foreground/10 text-sans">
          <SheetHeader className="border-b border-muted-foreground/10 pb-4">
            <SheetTitle className="text-lg flex items-center gap-2 text-white">
              <MessageSquare className="w-5 h-5 text-blue-400" aria-hidden="true" />
              Auditor Clarification Drawer
            </SheetTitle>
            <SheetDescription className="text-xs text-slate-400">
              Organization-scoped, audit-logged communication regarding compliance evidence documentation.
            </SheetDescription>
          </SheetHeader>

          {selectedDocForQA && (
            <div className="flex-1 flex flex-col min-h-0 space-y-4 pt-4">
              {/* Target File details summary */}
              <div className="p-3.5 bg-slate-800/50 rounded-xl border border-slate-700 space-y-2 text-xs">
                <div className="flex items-center gap-2">
                  <FileText className="w-4 h-4 text-blue-400" aria-hidden="true" />
                  <span className="font-semibold text-slate-200 truncate block w-72">{selectedDocForQA.title}</span>
                </div>
                <div className="flex items-center justify-between text-slate-400">
                  <span>Framework: <Badge variant="outline" className="text-[10px] text-slate-300 border-slate-700 py-0">{selectedDocForQA.framework}</Badge></span>
                  <span>Version: v{selectedDocForQA.version}</span>
                </div>
              </div>

              {/* Thread Chat Area */}
              <div className="flex-1 overflow-y-auto space-y-3.5 p-1 min-h-0">
                {isLoadingComments ? (
                  <div className="space-y-3">
                    <Skeleton className="h-16 w-4/5 bg-slate-800" />
                    <Skeleton className="h-16 w-4/5 ml-auto bg-slate-800" />
                  </div>
                ) : isCommentsError ? (
                  <ErrorCard
                    title="Failed to load comments"
                    message={getUserFriendlyErrorMessage(commentsError, "Unable to load auditor comments.")}
                    onRetry={() => refetchComments()}
                  />
                ) : activeDocComments.length === 0 ? (
                  <div className="flex flex-col items-center justify-center h-full text-slate-500 text-xs text-center space-y-2 py-10">
                    <MessageSquare className="w-10 h-10 stroke-1 opacity-50" aria-hidden="true" />
                    <p>No questions or clarifications flagged yet.<br />Type below to initiate the audit thread.</p>
                  </div>
                ) : (
                  activeDocComments.map((comment) => {
                    const isAuditorRole = comment.authorRole.toLowerCase().includes("auditor");
                    return (
                      <div
                        key={comment.id}
                        className={`flex flex-col max-w-[90%] rounded-2xl p-3.5 text-xs shadow-sm transition-all duration-300 ${
                          isAuditorRole
                            ? "mr-auto bg-blue-500/10 border border-blue-500/20 text-blue-200"
                            : "ml-auto bg-emerald-500/10 border border-emerald-500/20 text-emerald-200"
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 mb-1">
                          <span className="text-[10px] font-bold uppercase tracking-wider opacity-85">
                            {comment.authorName} ({comment.authorRole})
                          </span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-5 px-1.5 text-[10px] text-slate-300 hover:text-white"
                            disabled={updateCommentStatusMutation.isPending}
                            onClick={() =>
                              updateCommentStatusMutation.mutate({
                                id: comment.id,
                                status: comment.status === "resolved" ? "open" : "resolved",
                              })
                            }
                          >
                            {comment.status === "resolved" ? "Reopen" : "Resolve"}
                          </Button>
                        </div>
                        <p className="whitespace-pre-wrap leading-relaxed">{comment.content}</p>
                        <div className="flex items-center justify-between gap-2 mt-1.5 opacity-60 text-[9px]">
                          <span className="uppercase">{comment.status}</span>
                          <span>{formatLocalDateTime(comment.createdAt, { fallback: "" })}</span>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              {/* Thread Chat Input */}
              <div className="flex items-center gap-2 pt-2 border-t border-slate-800">
                <Input
                  placeholder="Add an auditor question or compliance reply..."
                  value={qaInput}
                  onChange={(e) => setQaInput(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && handleAddComment()}
                  disabled={addCommentMutation.isPending}
                  aria-label="Auditor comment"
                  className="bg-slate-950 border-slate-700/80 text-white placeholder-slate-500 h-9 text-xs"
                />
                <Button
                  size="icon"
                  onClick={handleAddComment}
                  disabled={!qaInput.trim() || addCommentMutation.isPending}
                  aria-label="Send comment"
                  className="h-9 w-9 shrink-0 bg-blue-600 hover:bg-blue-500 text-white"
                >
                  {addCommentMutation.isPending ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Send className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                </Button>
              </div>
            </div>
          )}
        </SheetContent>
      </Sheet>

      {/* Document Preview Dialog */}
      <Dialog open={Boolean(previewDoc)} onOpenChange={(open) => !open && setPreviewDoc(null)}>
        <DialogContent className="max-w-3xl max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{previewDoc?.title}</DialogTitle>
            <DialogDescription>
              {previewDoc?.framework} • v{previewDoc?.version} • {previewDoc?.status}
            </DialogDescription>
          </DialogHeader>
          <div className="p-4 border rounded-md bg-muted/40 whitespace-pre-wrap text-sm">
            {isLoadingPreview
              ? "Loading document content..."
              : previewDoc?.content || "No content available yet."}
          </div>
          {previewDoc && (
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setPreviewDoc(null)}>
                Close
              </Button>
              <Button onClick={() => void handleDownloadDocument(previewDoc)}>
                <Download className="w-4 h-4 mr-2" aria-hidden="true" />
                Download
              </Button>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
