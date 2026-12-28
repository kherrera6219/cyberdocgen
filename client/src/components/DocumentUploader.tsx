import React, { useState } from "react";
import { useDropzone } from "react-dropzone";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { Upload } from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import { getUserFriendlyErrorMessage } from "@/lib/errorFormatter";

// Sub-components
import { FileListItem, UploadedFile } from "./upload/FileListItem";

interface DocumentUploaderProps {
  onUploadComplete?: (extractedData: unknown[]) => void;
  acceptedFileTypes?: string[];
  maxFiles?: number;
  title?: string;
  description?: string;
}

export function DocumentUploader({
  onUploadComplete,
  acceptedFileTypes = [".pdf", ".doc", ".docx", ".txt"],
  maxFiles = 5,
  title = "Upload Company Documents",
  description = "Upload incorporation documents, company registration files, or other company profile documents for AI analysis",
}: DocumentUploaderProps) {
  const [uploadedFiles, setUploadedFiles] = useState<UploadedFile[]>([]);
  const [isProcessing, setIsProcessing] = useState(false);
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const uploadAndProcessMutation = useMutation({
    mutationFn: async (files: File[]) => {
      const extractedData: Array<{ filename: string; [key: string]: unknown }> = [];

      for (const file of files) {
        const formData = new FormData();
        formData.append("file", file);

        const rawResponse = await apiRequest("/api/documents/upload-and-extract", {
          method: "POST",
          body: formData,
        });
        const payload = rawResponse?.data ?? rawResponse;
        const items = Array.isArray(payload?.extractedData)
          ? payload.extractedData
          : payload && typeof payload === "object"
            ? [payload]
            : [];
        for (const item of items) {
          extractedData.push({
            filename: file.name,
            ...(item && typeof item === "object" ? item : {}),
          });
        }
      }

      return { extractedData };
    },
    onSuccess: (data: {
      extractedData?: Array<{ filename: string; [key: string]: unknown }>;
    }) => {
      setUploadedFiles((prev) =>
        prev.map((file) => ({
          ...file,
          status: "completed" as const,
          extractedData: data?.extractedData?.find(
            (d) => d.filename === file.file.name
          ),
        }))
      );
      setIsProcessing(false);

      toast({
        title: "Upload Complete",
        description: `Successfully processed ${data?.extractedData?.length || 0} documents`,
      });

      onUploadComplete?.(data?.extractedData || []);
      queryClient.invalidateQueries({ queryKey: ["/api/documents"] });
    },
    onError: (error: unknown) => {
      const friendlyMessage = getUserFriendlyErrorMessage(
        error,
        "Failed to upload and process documents. Please try again."
      );
      setUploadedFiles((prev) =>
        prev.map((file) => ({
          ...file,
          status: "error",
          error: friendlyMessage,
        }))
      );
      setIsProcessing(false);

      toast({
        title: "Upload Failed",
        description: friendlyMessage,
        variant: "destructive",
      });
    },
  });

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    accept: {
      "application/pdf": [".pdf"],
      "application/msword": [".doc"],
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document": [".docx"],
      "text/plain": [".txt"],
    },
    maxFiles,
    onDrop: (acceptedFiles) => {
      if (acceptedFiles.length === 0) return;

      const newFiles: UploadedFile[] = acceptedFiles.map((file) => ({
        file,
        progress: 0,
        status: "pending",
      }));

      setUploadedFiles((prev) => [...prev, ...newFiles]);
    },
  });

  const startUpload = async () => {
    if (uploadedFiles.length === 0) return;

    setIsProcessing(true);

    setUploadedFiles((prev) =>
      prev.map((file) => ({ ...file, status: "uploading" as const, progress: 0 }))
    );

    const progressInterval = setInterval(() => {
      setUploadedFiles((prev) =>
        prev.map((file) => {
          if (file.status === "uploading" && file.progress < 90) {
            return { ...file, progress: file.progress + 10 };
          }
          return file;
        })
      );
    }, 500);

    try {
      const files = uploadedFiles.map((f) => f.file);

      setTimeout(() => {
        setUploadedFiles((prev) =>
          prev.map((file) => ({ ...file, status: "processing" as const, progress: 100 }))
        );
      }, 2000);

      await uploadAndProcessMutation.mutateAsync(files);
    } finally {
      clearInterval(progressInterval);
    }
  };

  const removeFile = (index: number) => {
    setUploadedFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const clearAll = () => {
    setUploadedFiles([]);
    setIsProcessing(false);
  };

  return (
    <Card className="w-full">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Upload className="h-5 w-5" aria-hidden="true" />
          {title}
        </CardTitle>
        <CardDescription>{description}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {/* Upload Zone */}
        <div
          {...getRootProps()}
          className={`border-2 border-dashed rounded-lg p-8 text-center cursor-pointer transition-colors ${
            isDragActive
              ? "border-blue-500 bg-blue-50 dark:bg-blue-950"
              : "border-gray-300 dark:border-gray-700 hover:border-gray-400 dark:hover:border-gray-600"
          }`}
        >
          <input {...getInputProps()} />
          <Upload className="h-10 w-10 mx-auto mb-4 text-gray-400" aria-hidden="true" />
          {isDragActive ? (
            <p className="text-blue-600 dark:text-blue-400">Drop the files here...</p>
          ) : (
            <div className="space-y-2">
              <p className="text-gray-600 dark:text-gray-400">
                Drag & drop company documents here, or{" "}
                <span className="text-blue-600 dark:text-blue-400">click to browse</span>
              </p>
              <p className="text-sm text-gray-500 dark:text-gray-500">
                Supported: {acceptedFileTypes.join(", ")} (max {maxFiles} files)
              </p>
            </div>
          )}
        </div>

        {/* File List */}
        {uploadedFiles.length > 0 && (
          <div className="space-y-4">
            <div className="flex justify-between items-center">
              <h4 className="font-medium">Documents to Process</h4>
              <Button variant="outline" size="sm" onClick={clearAll} disabled={isProcessing}>
                Clear All
              </Button>
            </div>

            <div className="space-y-3">
              {uploadedFiles.map((uploadedFile, index) => (
                <FileListItem
                  key={index}
                  uploadedFile={uploadedFile}
                  isProcessing={isProcessing}
                  onRemove={() => removeFile(index)}
                />
              ))}
            </div>

            <Separator />

            {/* Upload Button */}
            <div className="flex justify-between items-center">
              <p className="text-sm text-gray-600 dark:text-gray-400">
                {uploadedFiles.filter((f) => f.status === "completed").length} of{" "}
                {uploadedFiles.length} processed
              </p>
              <Button
                onClick={startUpload}
                disabled={isProcessing || uploadedFiles.length === 0}
                className="bg-blue-600 hover:bg-blue-700"
              >
                {isProcessing ? "Processing..." : "Upload & Extract Data"}
              </Button>
            </div>
          </div>
        )}

        {/* Processing Info */}
        {isProcessing && (
          <div className="bg-blue-50 dark:bg-blue-950 p-4 rounded-lg" role="status" aria-live="polite">
            <h4 className="font-medium text-blue-800 dark:text-blue-200 mb-2">
              AI Processing
            </h4>
            <p className="text-sm text-blue-700 dark:text-blue-300">
              Our AI is analyzing your documents to extract company information including names,
              addresses, incorporation details, business type, and key personnel. This helps
              auto-populate your company profile and compliance documentation.
            </p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
