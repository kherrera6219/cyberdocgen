import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useLocation, useSearch } from "wouter";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { 
  FileText, 
  Search, 
  Download, 
  Edit, 
  Eye,
  Trash2, 
  Plus,
  CheckCircle,
  Clock,
  AlertCircle,
  FolderOpen
} from "lucide-react";
import { Dialog, DialogContent, DialogTrigger, DialogTitle, DialogHeader, DialogDescription } from "@/components/ui/dialog";
import { EmptyStateCard, ErrorCard } from "@/components/ui/loading-error-states";
import { apiRequest } from "@/lib/queryClient";
import { getUserFriendlyErrorMessage } from "@/lib/errorFormatter";
import { formatLocalDate } from "@/i18n";
import { useOrganizationOptional } from "@/contexts/OrganizationContext";
import type { Document } from "@shared/types/schema";
import { useToast } from "@/hooks/use-toast";

export default function Documents() {
  const [, setLocation] = useLocation();
  const searchString = useSearch();
  const searchParams = new URLSearchParams(
    searchString || (typeof window !== "undefined" ? window.location.search : "")
  );
  const frameworkFilter = searchParams.get('framework') || '';
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const organizationContext = useOrganizationOptional();
  const profile = organizationContext?.profile ?? null;

  const [searchTerm, setSearchTerm] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newFramework, setNewFramework] = useState(frameworkFilter || "ISO27001");
  const [newCategory, setNewCategory] = useState("policy");
  const [newDescription, setNewDescription] = useState("");

  const [previewDoc, setPreviewDoc] = useState<Document | null>(null);
  const [editingDoc, setEditingDoc] = useState<Document | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editStatus, setEditStatus] = useState("draft");
  const [editContent, setEditContent] = useState("");
  const [loadingDetail, setLoadingDetail] = useState(false);

  // Get documents
  const { data: documents = [], isLoading, isError, error, refetch } = useQuery<Document[]>({
    queryKey: ["/api/documents"],
  });

  const fetchFullDocument = async (doc: Document): Promise<Document> => {
    if (doc.content && doc.content.trim().length > 0) return doc;
    const response = await apiRequest("GET", `/api/documents/${doc.id}`);
    const resolved = response?.data ?? response;
    return (resolved && typeof resolved === "object" ? resolved : doc) as Document;
  };

  const createDocumentMutation = useMutation({
    mutationFn: async () => {
      if (!newTitle.trim()) {
        throw new Error("Document title is required.");
      }
      return apiRequest("/api/documents", {
        method: "POST",
        body: {
          title: newTitle.trim(),
          framework: newFramework,
          category: newCategory,
          description: newDescription.trim() || undefined,
          status: "draft",
          content: `# ${newTitle.trim()}\n\nFramework: ${newFramework}\nCategory: ${newCategory}\n`,
          ...(profile?.id ? { companyProfileId: profile.id } : {}),
        },
      });
    },
    onSuccess: () => {
      toast({
        title: "Document Created",
        description: "New compliance document has been created.",
      });
      setCreateDialogOpen(false);
      setNewTitle("");
      setNewDescription("");
      queryClient.invalidateQueries({ queryKey: ["/api/documents"] });
    },
    onError: (err: unknown) => {
      toast({
        title: "Creation Failed",
        description: getUserFriendlyErrorMessage(err, "Failed to create document."),
        variant: "destructive",
      });
    },
  });

  const updateDocumentMutation = useMutation({
    mutationFn: async () => {
      if (!editingDoc) throw new Error("No document selected");
      return apiRequest(`/api/documents/${editingDoc.id}`, {
        method: "PUT",
        body: {
          title: editTitle.trim() || editingDoc.title,
          status: editStatus,
          content: editContent,
        },
      });
    },
    onSuccess: () => {
      toast({
        title: "Document Updated",
        description: "Document changes have been saved.",
      });
      setEditingDoc(null);
      queryClient.invalidateQueries({ queryKey: ["/api/documents"] });
    },
    onError: (err: unknown) => {
      toast({
        title: "Update Failed",
        description: getUserFriendlyErrorMessage(err, "Failed to update document."),
        variant: "destructive",
      });
    },
  });

  const deleteDocumentMutation = useMutation({
    mutationFn: async (documentId: string) => {
      return apiRequest(`/api/documents/${documentId}`, {
        method: "DELETE",
      });
    },
    onSuccess: () => {
      toast({
        title: "Document Deleted",
        description: "Document has been removed from your library.",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/documents"] });
    },
    onError: (err: unknown) => {
      toast({
        title: "Delete Failed",
        description: getUserFriendlyErrorMessage(err, "Failed to delete document."),
        variant: "destructive",
      });
    },
  });

  const handlePreview = async (doc: Document) => {
    setPreviewDoc(doc);
    if (!doc.content) {
      setLoadingDetail(true);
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
        setLoadingDetail(false);
      }
    }
  };

  const handleOpenEdit = async (doc: Document) => {
    setLoadingDetail(true);
    try {
      const full = await fetchFullDocument(doc);
      setEditingDoc(full);
      setEditTitle(full.title || "");
      setEditStatus(full.status || "draft");
      setEditContent(full.content || "");
    } catch (err) {
      toast({
        title: "Load Failed",
        description: getUserFriendlyErrorMessage(err, "Unable to load document for editing."),
        variant: "destructive",
      });
    } finally {
      setLoadingDetail(false);
    }
  };

  const handleDownload = async (doc: Document) => {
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

  const handleExportAll = () => {
    if (filteredDocuments.length === 0) {
      toast({
        title: "No Documents",
        description: "There are no documents matching your filters to export.",
      });
      return;
    }
    const payload = JSON.stringify(filteredDocuments, null, 2);
    const blob = new Blob([payload], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${frameworkFilter ? `${frameworkFilter.toLowerCase()}-` : ""}documents-export.json`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    toast({
      title: "Export Complete",
      description: `Exported ${filteredDocuments.length} documents.`,
    });
  };

  // Filter documents
  const filteredDocuments = documents.filter(doc => {
    const matchesSearch = doc.title.toLowerCase().includes(searchTerm.toLowerCase()) ||
                         doc.description?.toLowerCase().includes(searchTerm.toLowerCase());
    const matchesFramework = !frameworkFilter || doc.framework === frameworkFilter;
    const matchesStatus = statusFilter === "all" || doc.status === statusFilter;

    return matchesSearch && matchesFramework && matchesStatus;
  });

  const getStatusIcon = (status: string) => {
    switch (status) {
      case 'complete':
        return <CheckCircle className="w-4 h-4 text-accent" />;
      case 'in_progress':
        return <Clock className="w-4 h-4 text-warning" />;
      case 'draft':
        return <AlertCircle className="w-4 h-4 text-gray-400" />;
      default:
        return <AlertCircle className="w-4 h-4 text-gray-400" />;
    }
  };

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'complete':
        return 'bg-green-100 text-green-800';
      case 'in_progress':
        return 'bg-yellow-100 text-yellow-800';
      case 'draft':
        return 'bg-gray-100 text-gray-800';
      default:
        return 'bg-gray-100 text-gray-800';
    }
  };

  const getFrameworkColor = (framework: string) => {
    switch (framework) {
      case 'ISO27001':
        return 'bg-green-100 text-green-800';
      case 'SOC2':
        return 'bg-blue-100 text-blue-800';
      case 'FedRAMP':
        return 'bg-purple-100 text-purple-800';
      case 'NIST':
        return 'bg-orange-100 text-orange-800';
      default:
        return 'bg-gray-100 text-gray-800';
    }
  };

  if (isLoading) {
    return (
      <div className="p-3 sm:p-6" role="status" aria-live="polite" aria-busy="true">
        <span className="sr-only">Loading documents...</span>
        <div className="animate-pulse space-y-4">
          <div className="h-6 sm:h-8 bg-gray-200 dark:bg-gray-700 rounded w-1/2 sm:w-1/4"></div>
          <div className="h-48 sm:h-64 bg-gray-200 dark:bg-gray-700 rounded"></div>
        </div>
      </div>
    );
  }

  if (isError) {
    return (
      <div className="space-y-4 sm:space-y-6">
        <h1 className="text-xl sm:text-2xl lg:text-3xl font-bold text-gray-900 dark:text-white">
          {frameworkFilter ? `${frameworkFilter} Documents` : 'Document Library'}
        </h1>
        <ErrorCard
          title="Failed to load documents"
          message={getUserFriendlyErrorMessage(error, "Unable to fetch your compliance documents.")}
          onRetry={() => refetch()}
        />
      </div>
    );
  }

  return (
    <div className="space-y-4 sm:space-y-6 lg:space-y-8">
      {/* Header */}
      <div className="border-b border-gray-200 dark:border-gray-700 pb-3 sm:pb-4 lg:pb-6">
        <h1 className="text-xl sm:text-2xl lg:text-3xl font-bold text-gray-900 dark:text-white">
          {frameworkFilter ? `${frameworkFilter} Documents` : 'Document Library'}
        </h1>
        <p className="mt-1 sm:mt-2 text-sm sm:text-base text-gray-600 dark:text-gray-400">Manage your compliance documentation and exports</p>
      </div>

      {/* Filters and Search */}
      <Card>
        <CardContent className="p-4 sm:p-6">
          <div className="flex flex-col sm:flex-row gap-4">
            <div className="flex-1">
              <div className="relative">
                <Search className="absolute left-3 top-3 h-4 w-4 text-gray-400" aria-hidden="true" />
                <Input
                  placeholder="Search documents..."
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="pl-10"
                  aria-label="Search documents"
                  data-testid="input-search-documents"
                />
              </div>
            </div>

            <div className="flex flex-col sm:flex-row gap-3 sm:gap-4">
              <Select value={statusFilter} onValueChange={setStatusFilter}>
                <SelectTrigger className="w-full sm:w-40" aria-label="Filter by status" data-testid="select-status-filter">
                  <SelectValue placeholder="All Status" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Status</SelectItem>
                  <SelectItem value="complete">Complete</SelectItem>
                  <SelectItem value="in_progress">In Progress</SelectItem>
                  <SelectItem value="draft">Draft</SelectItem>
                </SelectContent>
              </Select>

              <Dialog open={createDialogOpen} onOpenChange={setCreateDialogOpen}>
                <DialogTrigger asChild>
                  <Button className="w-full sm:w-auto" data-testid="button-new-document">
                    <Plus className="w-4 h-4 mr-2" aria-hidden="true" />
                    <span className="hidden sm:inline">New Document</span>
                    <span className="sm:hidden">New</span>
                  </Button>
                </DialogTrigger>
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle>Add New Document</DialogTitle>
                    <DialogDescription>Create a new compliance document manually or start from a template.</DialogDescription>
                  </DialogHeader>
                  <div className="py-4 space-y-4">
                    <div className="space-y-2">
                      <label className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70">Document Title</label>
                      <Input
                        placeholder="e.g., Information Security Policy"
                        value={newTitle}
                        onChange={(e) => setNewTitle(e.target.value)}
                      />
                    </div>
                    <div className="space-y-2">
                      <label className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70">Description (Optional)</label>
                      <Input
                        placeholder="Brief document description"
                        value={newDescription}
                        onChange={(e) => setNewDescription(e.target.value)}
                      />
                    </div>
                    <div className="space-y-2">
                      <label className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70">Framework</label>
                      <Select value={newFramework} onValueChange={setNewFramework}>
                        <SelectTrigger>
                          <SelectValue placeholder="Select Framework" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="ISO27001">ISO 27001</SelectItem>
                          <SelectItem value="SOC2">SOC 2 Type II</SelectItem>
                          <SelectItem value="FedRAMP">FedRAMP</SelectItem>
                          <SelectItem value="NIST">NIST 800-53</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="space-y-2">
                      <label className="text-sm font-medium leading-none peer-disabled:cursor-not-allowed peer-disabled:opacity-70">Category</label>
                      <Select value={newCategory} onValueChange={setNewCategory}>
                        <SelectTrigger>
                          <SelectValue placeholder="Select Category" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="policy">Policy</SelectItem>
                          <SelectItem value="procedure">Procedure</SelectItem>
                          <SelectItem value="evidence">Evidence</SelectItem>
                          <SelectItem value="plan">Plan</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </div>
                  <div className="flex justify-end space-x-2">
                    <Button variant="outline" onClick={() => setCreateDialogOpen(false)}>Cancel</Button>
                    <Button
                      disabled={createDocumentMutation.isPending || !newTitle.trim()}
                      onClick={() => createDocumentMutation.mutate()}
                    >
                      {createDocumentMutation.isPending ? "Creating..." : "Create Document"}
                    </Button>
                  </div>
                </DialogContent>
              </Dialog>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Documents List */}
      <Card>
        <CardHeader className="border-b border-gray-200 dark:border-gray-700">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <CardTitle className="text-base sm:text-lg">
              Documents ({filteredDocuments.length})
            </CardTitle>
            <Button
              variant="outline"
              size="sm"
              className="self-start sm:self-auto"
              aria-label="Export all documents"
              data-testid="button-export-all"
              onClick={handleExportAll}
            >
              <Download className="w-4 h-4 mr-2" aria-hidden="true" />
              <span className="hidden sm:inline">Export All</span>
              <span className="sm:hidden">Export</span>
            </Button>
          </div>
        </CardHeader>

        <CardContent className="p-0">
          {filteredDocuments.length === 0 ? (
            <EmptyStateCard
              className="border-0 shadow-none bg-transparent"
              icon={<FolderOpen className="w-6 h-6 text-primary/60" />}
              title={documents.length === 0 ? "No documents yet" : "No matching documents"}
              message={
                documents.length === 0 
                  ? "Start building your compliance foundation by generating documents or uploading existing ones."
                  : "Try adjusting your search terms or filters to find what you're looking for."
              }
              action={documents.length === 0 ? {
                label: "Generate Documents",
                onClick: () => setLocation('/ai-doc-generator')
              } : undefined}
            />
          ) : (
            <>
              {/* Mobile Card View */}
              <div className="lg:hidden divide-y divide-gray-200 dark:divide-gray-700">
                {filteredDocuments.map((doc) => (
                  <div key={doc.id} className="p-4 space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-start gap-3 min-w-0 flex-1">
                        <FileText className="w-5 h-5 text-gray-400 flex-shrink-0 mt-0.5" />
                        <div className="min-w-0">
                          <h4 className="text-sm font-medium text-gray-900 dark:text-white truncate">{doc.title}</h4>
                          {doc.description && (
                            <p className="text-xs text-gray-500 dark:text-gray-400 line-clamp-2 mt-1">{doc.description}</p>
                          )}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 flex-shrink-0">
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8"
                          aria-label={`Preview ${doc.title}`}
                          onClick={() => void handlePreview(doc)}
                        >
                          <Eye className="w-4 h-4" aria-hidden="true" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8"
                          aria-label={`Edit ${doc.title}`}
                          data-testid={`button-edit-${doc.id}`}
                          onClick={() => void handleOpenEdit(doc)}
                        >
                          <Edit className="w-4 h-4" aria-hidden="true" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-8 w-8"
                          aria-label={`Download ${doc.title}`}
                          data-testid={`button-download-${doc.id}`}
                          onClick={() => void handleDownload(doc)}
                        >
                          <Download className="w-4 h-4" aria-hidden="true" />
                        </Button>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge className={getFrameworkColor(doc.framework)}>
                        {doc.framework}
                      </Badge>
                      <div className="flex items-center gap-1">
                        {getStatusIcon(doc.status)}
                        <Badge className={getStatusColor(doc.status)}>
                          {doc.status.replace('_', ' ')}
                        </Badge>
                      </div>
                      <span className="text-xs text-gray-500 dark:text-gray-400">
                        {formatLocalDate(doc.updatedAt)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>

              {/* Desktop Table View */}
              <div className="hidden lg:block overflow-x-auto" role="region" aria-label="Documents table">
                <table className="w-full" aria-label="Documents list">
                  <thead className="bg-gray-50 dark:bg-gray-800">
                    <tr>
                      <th scope="col" className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Document</th>
                      <th scope="col" className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Framework</th>
                      <th scope="col" className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Category</th>
                      <th scope="col" className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Status</th>
                      <th scope="col" className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Last Modified</th>
                      <th scope="col" className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="bg-white dark:bg-gray-900 divide-y divide-gray-200 dark:divide-gray-700">
                    {filteredDocuments.map((doc) => (
                      <tr key={doc.id} className="hover:bg-gray-50 dark:hover:bg-gray-800">
                        <td className="px-6 py-4 whitespace-nowrap">
                          <div className="flex items-center">
                            <FileText className="w-5 h-5 text-gray-400 mr-3" />
                            <div>
                              <div className="text-sm font-medium text-gray-900 dark:text-white">{doc.title}</div>
                              {doc.description && (
                                <div className="text-sm text-gray-500 dark:text-gray-400">{doc.description}</div>
                              )}
                            </div>
                          </div>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap">
                          <Badge className={getFrameworkColor(doc.framework)}>
                            {doc.framework}
                          </Badge>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap">
                          <span className="text-sm text-gray-900 dark:text-white capitalize">{doc.category}</span>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap">
                          <div className="flex items-center">
                            {getStatusIcon(doc.status)}
                            <Badge className={`ml-2 ${getStatusColor(doc.status)}`}>
                              {doc.status.replace('_', ' ')}
                            </Badge>
                          </div>
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500 dark:text-gray-400">
                          {formatLocalDate(doc.updatedAt)}
                        </td>
                        <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                          <div className="flex items-center space-x-2">
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label={`Preview ${doc.title}`}
                              onClick={() => void handlePreview(doc)}
                            >
                              <Eye className="w-4 h-4" aria-hidden="true" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label={`Edit ${doc.title}`}
                              data-testid={`button-edit-desktop-${doc.id}`}
                              onClick={() => void handleOpenEdit(doc)}
                            >
                              <Edit className="w-4 h-4" aria-hidden="true" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label={`Download ${doc.title}`}
                              data-testid={`button-download-desktop-${doc.id}`}
                              onClick={() => void handleDownload(doc)}
                            >
                              <Download className="w-4 h-4" aria-hidden="true" />
                            </Button>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="text-gray-400 hover:text-destructive"
                              aria-label={`Delete ${doc.title}`}
                              data-testid={`button-delete-${doc.id}`}
                              disabled={deleteDocumentMutation.isPending}
                              onClick={() => deleteDocumentMutation.mutate(doc.id)}
                            >
                              <Trash2 className="w-4 h-4" aria-hidden="true" />
                            </Button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Preview Dialog */}
      <Dialog open={Boolean(previewDoc)} onOpenChange={(open) => !open && setPreviewDoc(null)}>
        <DialogContent className="max-w-3xl max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{previewDoc?.title}</DialogTitle>
            <DialogDescription>
              {previewDoc?.framework} • {previewDoc?.category} • {previewDoc?.status}
            </DialogDescription>
          </DialogHeader>
          <div className="p-4 border rounded-md bg-muted/40 whitespace-pre-wrap text-sm">
            {loadingDetail
              ? "Loading document content..."
              : previewDoc?.content || "No content available yet."}
          </div>
          <div className="flex justify-end gap-2">
            {previewDoc && (
              <>
                <Button
                  variant="outline"
                  onClick={() => {
                    const doc = previewDoc;
                    setPreviewDoc(null);
                    void handleOpenEdit(doc);
                  }}
                >
                  <Edit className="w-4 h-4 mr-2" />
                  Edit
                </Button>
                <Button onClick={() => void handleDownload(previewDoc)}>
                  <Download className="w-4 h-4 mr-2" />
                  Download
                </Button>
              </>
            )}
          </div>
        </DialogContent>
      </Dialog>

      {/* Edit Dialog */}
      <Dialog open={Boolean(editingDoc)} onOpenChange={(open) => !open && setEditingDoc(null)}>
        <DialogContent className="max-w-3xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Edit Document</DialogTitle>
            <DialogDescription>Update document title, status, and body content.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <label className="text-sm font-medium">Title</label>
              <Input value={editTitle} onChange={(e) => setEditTitle(e.target.value)} />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">Status</label>
              <Select value={editStatus} onValueChange={setEditStatus}>
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="draft">Draft</SelectItem>
                  <SelectItem value="in_progress">In Progress</SelectItem>
                  <SelectItem value="complete">Complete</SelectItem>
                  <SelectItem value="approved">Approved</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium">Content</label>
              <Textarea
                value={editContent}
                onChange={(e) => setEditContent(e.target.value)}
                rows={12}
                className="font-mono text-sm"
              />
            </div>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setEditingDoc(null)}>Cancel</Button>
              <Button
                disabled={updateDocumentMutation.isPending}
                onClick={() => updateDocumentMutation.mutate()}
              >
                {updateDocumentMutation.isPending ? "Saving..." : "Save Changes"}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}