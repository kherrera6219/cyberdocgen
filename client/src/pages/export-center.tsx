import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  FolderOutput,
  FileText,
  FileSpreadsheet,
  FileCode2,
  FileType2,
  Download,
  Clock,
  Loader2,
  CheckCircle2,
} from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { apiRequest, getCsrfTokenFromCookie } from "@/lib/queryClient";
import { getUserFriendlyErrorMessage, parseApiErrorBody } from "@/lib/errorFormatter";
import { formatLocalDateTime } from "@/i18n";
import type { Document } from "@shared/types/schema";

type DocumentExportFormat = "pdf" | "docx" | "json" | "html" | "md" | "txt";

interface RecentExportRecord {
  id: string;
  filename: string;
  format: string;
  documentTitle: string;
  exportedAt: string;
}

interface DocumentsApiResponse {
  data?: Document[];
}

function normalizeDocuments(payload: unknown): Document[] {
  if (Array.isArray(payload)) {
    return payload as Document[];
  }
  if (payload && typeof payload === "object") {
    const data = (payload as DocumentsApiResponse).data;
    if (Array.isArray(data)) {
      return data;
    }
  }
  return [];
}

function sanitizeFilenameSegment(rawTitle: string): string {
  const cleaned = rawTitle
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 80) || "compliance-document";
}

function parseFilenameFromContentDisposition(
  headerValue: string | null,
  fallbackFilename: string
): string {
  if (!headerValue) {
    return fallbackFilename;
  }
  const quotedIndex = headerValue.toLowerCase().indexOf('filename="');
  if (quotedIndex !== -1) {
    const start = quotedIndex + 'filename="'.length;
    const end = headerValue.indexOf('"', start);
    if (end > start) {
      const candidate = headerValue.slice(start, end).trim();
      if (candidate) return candidate;
    }
  }
  const plainIndex = headerValue.toLowerCase().indexOf("filename=");
  if (plainIndex !== -1) {
    const rest = headerValue.slice(plainIndex + "filename=".length);
    const semiIndex = rest.indexOf(";");
    const candidate = (semiIndex === -1 ? rest : rest.slice(0, semiIndex))
      .replace(/^["']|["']$/g, "")
      .trim();
    if (candidate) return candidate;
  }
  return fallbackFilename;
}

function triggerBrowserDownload(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(objectUrl);
}

async function resolveCsrfToken(): Promise<string | null> {
  const cookieToken =
    typeof getCsrfTokenFromCookie === "function" ? getCsrfTokenFromCookie() : null;
  if (cookieToken) {
    return cookieToken;
  }
  try {
    const res = await fetch("/api/csrf-token", { credentials: "include" });
    if (res.ok) {
      const data = await res.json();
      return data?.csrfToken ?? data?.data?.csrfToken ?? null;
    }
  } catch {
    // Proceed without token if endpoint is unavailable
  }
  return null;
}

export default function ExportCenter() {
  const { toast } = useToast();
  const [selectedDocumentId, setSelectedDocumentId] = useState<string>("");
  const [exportingFormat, setExportingFormat] = useState<string | null>(null);
  const [recentExports, setRecentExports] = useState<RecentExportRecord[]>([]);

  const { data: documents = [], isLoading: isLoadingDocuments } = useQuery<Document[]>({
    queryKey: ["/api/documents", "export-center"],
    queryFn: async () => {
      const response = await apiRequest("GET", "/api/documents?includeContent=true&limit=100");
      return normalizeDocuments(response);
    },
  });

  useEffect(() => {
    if (!selectedDocumentId && documents.length > 0) {
      setSelectedDocumentId(documents[0].id);
    }
  }, [documents, selectedDocumentId]);

  const selectedDocument = documents.find((doc) => doc.id === selectedDocumentId) ?? null;

  const handleDocumentExport = async (format: DocumentExportFormat) => {
    setExportingFormat(format);
    try {
      let targetDoc = selectedDocument;
      let content = targetDoc?.content?.trim() ?? "";

      if (targetDoc && !content) {
        const detail = await apiRequest(
          "GET",
          `/api/documents/${encodeURIComponent(targetDoc.id)}`
        );
        const resolved =
          detail && typeof detail === "object" && "data" in detail
            ? (detail as { data?: Document }).data
            : (detail as Document | null);
        if (resolved) {
          targetDoc = resolved;
          content = resolved.content?.trim() ?? "";
        }
      }

      if (!targetDoc || !content) {
        toast({
          title: "No Document Available",
          description: "Select a compliance document with content before exporting.",
          variant: "destructive",
        });
        return;
      }

      const fallbackFilename = `${sanitizeFilenameSegment(targetDoc.title)}.${format}`;
      const csrfToken = await resolveCsrfToken();
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (csrfToken) {
        headers["X-CSRF-Token"] = csrfToken;
      }

      const response = await fetch("/api/export-document", {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify({
          content,
          format,
          filename: fallbackFilename,
        }),
      });

      if (!response.ok) {
        const errorText = (await response.text()) || response.statusText;
        const parsed = parseApiErrorBody(response.status, errorText);
        throw new Error(parsed.message);
      }

      const blob = await response.blob();
      const downloadFilename = parseFilenameFromContentDisposition(
        response.headers.get("Content-Disposition"),
        fallbackFilename
      );

      triggerBrowserDownload(blob, downloadFilename);

      setRecentExports((prev) => [
        {
          id: `${Date.now()}-${format}`,
          filename: downloadFilename,
          format: format.toUpperCase(),
          documentTitle: targetDoc.title,
          exportedAt: new Date().toISOString(),
        },
        ...prev.slice(0, 19),
      ]);

      toast({
        title: "Export Complete",
        description: `Downloaded ${downloadFilename}.`,
      });
    } catch (error: unknown) {
      toast({
        title: "Export Failed",
        description: getUserFriendlyErrorMessage(
          error,
          `Unable to export document as ${format.toUpperCase()}.`
        ),
        variant: "destructive",
      });
    } finally {
      setExportingFormat(null);
    }
  };

  const handleAuditSpreadsheetExport = async () => {
    setExportingFormat("csv");
    try {
      const response = await fetch("/api/auditor/export?format=csv", {
        method: "GET",
        credentials: "include",
      });

      if (!response.ok) {
        const errorText = (await response.text()) || response.statusText;
        const parsed = parseApiErrorBody(response.status, errorText);
        throw new Error(parsed.message);
      }

      const blob = await response.blob();
      const timestamp = new Date().toISOString().split("T")[0];
      const fallbackFilename = `compliance-audit-export-${timestamp}.csv`;
      const downloadFilename = parseFilenameFromContentDisposition(
        response.headers.get("Content-Disposition"),
        fallbackFilename
      );

      triggerBrowserDownload(blob, downloadFilename);

      setRecentExports((prev) => [
        {
          id: `${Date.now()}-csv`,
          filename: downloadFilename,
          format: "CSV",
          documentTitle: "Organization Audit Export",
          exportedAt: new Date().toISOString(),
        },
        ...prev.slice(0, 19),
      ]);

      toast({
        title: "Export Complete",
        description: `Downloaded ${downloadFilename}.`,
      });
    } catch (error: unknown) {
      toast({
        title: "Export Failed",
        description: getUserFriendlyErrorMessage(
          error,
          "Unable to export audit spreadsheet."
        ),
        variant: "destructive",
      });
    } finally {
      setExportingFormat(null);
    }
  };

  const isBusy = exportingFormat !== null;

  return (
    <div className="space-y-6 max-w-4xl mx-auto">
      {/* Header */}
      <div className="space-y-2">
        <h1 className="text-2xl lg:text-3xl font-bold text-gray-900 dark:text-white">
          Export Center
        </h1>
        <p className="text-sm sm:text-base text-gray-600 dark:text-gray-300">
          Export your compliance documents and audit reports in multiple formats
        </p>
      </div>

      {/* Document Selection */}
      <Card>
        <CardHeader className="p-4 sm:p-6">
          <CardTitle className="text-base sm:text-lg">Select Document to Export</CardTitle>
          <CardDescription className="text-xs sm:text-sm">
            Choose a compliance document for PDF, Word (.docx), HTML, Markdown, JSON, or Plain Text export
          </CardDescription>
        </CardHeader>
        <CardContent className="p-4 sm:p-6 pt-0">
          {isLoadingDocuments ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading documents...
            </div>
          ) : documents.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              No compliance documents found yet. Create or generate a document first, or export an
              organization audit CSV below.
            </p>
          ) : (
            <Select value={selectedDocumentId} onValueChange={setSelectedDocumentId}>
              <SelectTrigger data-testid="select-export-document">
                <SelectValue placeholder="Choose a document..." />
              </SelectTrigger>
              <SelectContent>
                {documents.map((doc) => (
                  <SelectItem key={doc.id} value={doc.id}>
                    {doc.title} ({doc.framework})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </CardContent>
      </Card>

      {/* Export Options */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4 sm:gap-6">
        <Card>
          <CardHeader className="p-4 sm:p-6">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-primary/10 rounded-lg">
                <FileText className="h-5 w-5 text-primary" />
              </div>
              <div>
                <CardTitle className="text-base sm:text-lg">PDF & Word Export</CardTitle>
                <CardDescription className="text-xs sm:text-sm">
                  Export selected document as binary PDF or Word (.docx)
                </CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent className="p-4 sm:p-6 pt-0 flex gap-2">
            <Button
              className="flex-1"
              data-testid="button-export-pdf"
              disabled={isBusy}
              onClick={() => void handleDocumentExport("pdf")}
            >
              {exportingFormat === "pdf" ? (
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              ) : (
                <Download className="h-4 w-4 mr-2" />
              )}
              {exportingFormat === "pdf" ? "Exporting PDF..." : "Export PDF"}
            </Button>
            <Button
              variant="outline"
              className="flex-1"
              data-testid="button-export-docx"
              disabled={isBusy}
              onClick={() => void handleDocumentExport("docx")}
            >
              {exportingFormat === "docx" ? (
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              ) : (
                <Download className="h-4 w-4 mr-2" />
              )}
              {exportingFormat === "docx" ? "Exporting Word..." : "Word (.docx)"}
            </Button>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="p-4 sm:p-6">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-green-500/10 rounded-lg">
                <FileSpreadsheet className="h-5 w-5 text-green-600" />
              </div>
              <div>
                <CardTitle className="text-base sm:text-lg">Spreadsheet Export (CSV)</CardTitle>
                <CardDescription className="text-xs sm:text-sm">
                  Export organization compliance & approvals report as CSV
                </CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent className="p-4 sm:p-6 pt-0">
            <Button
              variant="outline"
              className="w-full"
              data-testid="button-export-excel"
              disabled={isBusy}
              onClick={() => void handleAuditSpreadsheetExport()}
            >
              {exportingFormat === "csv" ? (
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              ) : (
                <Download className="h-4 w-4 mr-2" />
              )}
              {exportingFormat === "csv" ? "Exporting CSV..." : "Export Audit CSV"}
            </Button>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="p-4 sm:p-6">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-blue-500/10 rounded-lg">
                <FileCode2 className="h-5 w-5 text-blue-600" />
              </div>
              <div>
                <CardTitle className="text-base sm:text-lg">HTML & Markdown Export</CardTitle>
                <CardDescription className="text-xs sm:text-sm">
                  Download formatted web HTML or raw Markdown (.md)
                </CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent className="p-4 sm:p-6 pt-0 flex gap-2">
            <Button
              variant="outline"
              className="flex-1"
              data-testid="button-export-html"
              disabled={isBusy}
              onClick={() => void handleDocumentExport("html")}
            >
              {exportingFormat === "html" ? (
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              ) : (
                <Download className="h-4 w-4 mr-2" />
              )}
              HTML
            </Button>
            <Button
              variant="outline"
              className="flex-1"
              data-testid="button-export-md"
              disabled={isBusy}
              onClick={() => void handleDocumentExport("md")}
            >
              {exportingFormat === "md" ? (
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              ) : (
                <Download className="h-4 w-4 mr-2" />
              )}
              Markdown
            </Button>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="p-4 sm:p-6">
            <div className="flex items-center gap-3">
              <div className="p-2 bg-purple-500/10 rounded-lg">
                <FileType2 className="h-5 w-5 text-purple-600" />
              </div>
              <div>
                <CardTitle className="text-base sm:text-lg">JSON & Plain Text</CardTitle>
                <CardDescription className="text-xs sm:text-sm">
                  Export structured JSON (.json) or portable plain text (.txt)
                </CardDescription>
              </div>
            </div>
          </CardHeader>
          <CardContent className="p-4 sm:p-6 pt-0 flex gap-2">
            <Button
              variant="outline"
              className="flex-1"
              data-testid="button-export-json"
              disabled={isBusy}
              onClick={() => void handleDocumentExport("json")}
            >
              {exportingFormat === "json" ? (
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              ) : (
                <Download className="h-4 w-4 mr-2" />
              )}
              JSON
            </Button>
            <Button
              variant="outline"
              className="flex-1"
              data-testid="button-export-txt"
              disabled={isBusy}
              onClick={() => void handleDocumentExport("txt")}
            >
              {exportingFormat === "txt" ? (
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              ) : (
                <Download className="h-4 w-4 mr-2" />
              )}
              Plain Text
            </Button>
          </CardContent>
        </Card>
      </div>

      {/* Recent Exports */}
      <Card>
        <CardHeader className="p-4 sm:p-6">
          <div className="flex items-center gap-2">
            <Clock className="h-5 w-5 text-gray-500" />
            <CardTitle className="text-base sm:text-lg">Recent Exports</CardTitle>
          </div>
          <CardDescription className="text-xs sm:text-sm">
            Your recent export history from this session
          </CardDescription>
        </CardHeader>
        <CardContent className="p-4 sm:p-6 pt-0">
          {recentExports.length === 0 ? (
            <div className="text-center py-8 text-gray-500 dark:text-gray-400">
              <FolderOutput className="h-12 w-12 mx-auto mb-3 opacity-50" />
              <p className="text-sm">No exports yet</p>
              <p className="text-xs text-muted-foreground mt-1">
                Your exported documents will appear here
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {recentExports.map((item) => (
                <div
                  key={item.id}
                  className="flex items-center justify-between rounded-md border p-3 text-sm"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <CheckCircle2 className="h-4 w-4 text-green-600 shrink-0" />
                    <div className="min-w-0">
                      <p className="font-medium truncate">{item.filename}</p>
                      <p className="text-xs text-muted-foreground truncate">
                        {item.documentTitle} •{" "}
                        {formatLocalDateTime(item.exportedAt, { fallback: item.exportedAt })}
                      </p>
                    </div>
                  </div>
                  <Badge variant="secondary">{item.format}</Badge>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
