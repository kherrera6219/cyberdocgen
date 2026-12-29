import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { getUserFriendlyErrorMessage } from "@/lib/errorFormatter";
import {
  MessageSquare,
  Plus,
  MoreHorizontal,
  Reply,
  Check,
  Info,
  Clock,
  RefreshCw,
} from "lucide-react";
import { formatDistanceToNow } from "date-fns";

export interface AuditorComment {
  id: string;
  organizationId: string;
  documentId?: string;
  controlId?: string;
  parentCommentId?: string;
  authorId: string;
  authorName: string;
  authorRole: string;
  content: string;
  status: "open" | "resolved" | "info";
  createdAt: string;
  updatedAt: string;
}

interface AuditorCommentsApiResponse {
  success?: boolean;
  data?: {
    comments?: AuditorComment[];
    pagination?: {
      total: number;
      limit: number;
      offset: number;
      hasMore: boolean;
    };
  };
  comments?: AuditorComment[];
}

interface DocumentCommentsProps {
  documentId: string;
  section?: string;
  lineNumber?: number;
  className?: string;
}

function normalizeCommentsResponse(payload: unknown): AuditorComment[] {
  if (Array.isArray(payload)) {
    return payload as AuditorComment[];
  }
  if (payload && typeof payload === "object") {
    const typed = payload as AuditorCommentsApiResponse;
    if (Array.isArray(typed.data?.comments)) {
      return typed.data.comments;
    }
    if (Array.isArray(typed.comments)) {
      return typed.comments;
    }
  }
  return [];
}

function formatCommentTimestamp(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return "Just now";
  }
  return formatDistanceToNow(parsed, { addSuffix: true });
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  return parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
}

export function DocumentComments({
  documentId,
  section,
  className,
}: DocumentCommentsProps) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [newComment, setNewComment] = useState("");
  const [commentStatus, setCommentStatus] = useState<AuditorComment["status"]>("open");
  const [isAddingComment, setIsAddingComment] = useState(false);
  const [replyingTo, setReplyingTo] = useState<string | null>(null);
  const [replyContent, setReplyContent] = useState("");

  const queryKey = ["/api/auditor/comments", documentId] as const;

  // Fetch comments for this document from the real backend endpoint
  const {
    data: comments = [],
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery<AuditorComment[]>({
    queryKey,
    enabled: Boolean(documentId),
    queryFn: async () => {
      const response = await apiRequest(
        "GET",
        `/api/auditor/comments?documentId=${encodeURIComponent(documentId)}`
      );
      return normalizeCommentsResponse(response);
    },
  });

  // Add comment / reply mutation
  const addCommentMutation = useMutation({
    mutationFn: async (data: {
      content: string;
      status?: AuditorComment["status"];
      parentCommentId?: string;
    }) => {
      return apiRequest("/api/auditor/comments", "POST", {
        content: data.content,
        documentId,
        ...(data.parentCommentId ? { parentCommentId: data.parentCommentId } : {}),
        ...(data.status ? { status: data.status } : {}),
      });
    },
    onSuccess: (_data, variables) => {
      toast({
        title: "Comment Added",
        description: variables.parentCommentId
          ? "Your reply has been added successfully."
          : "Your comment has been added successfully.",
      });
      queryClient.invalidateQueries({ queryKey });
      if (variables.parentCommentId) {
        setReplyContent("");
        setReplyingTo(null);
      } else {
        setNewComment("");
        setCommentStatus("open");
        setIsAddingComment(false);
      }
    },
    onError: (err: unknown) => {
      toast({
        title: "Error",
        description: getUserFriendlyErrorMessage(err, "Failed to add comment."),
        variant: "destructive",
      });
    },
  });

  // Update comment status mutation
  const updateCommentMutation = useMutation({
    mutationFn: async (data: { commentId: string; status: AuditorComment["status"] }) => {
      return apiRequest(
        `/api/auditor/comments/${encodeURIComponent(data.commentId)}`,
        "PATCH",
        { status: data.status }
      );
    },
    onSuccess: () => {
      toast({
        title: "Comment Updated",
        description: "Comment status has been updated.",
      });
      queryClient.invalidateQueries({ queryKey });
    },
    onError: (err: unknown) => {
      toast({
        title: "Error",
        description: getUserFriendlyErrorMessage(err, "Failed to update comment status."),
        variant: "destructive",
      });
    },
  });

  const handleAddComment = () => {
    const trimmed = newComment.trim();
    if (!trimmed) return;

    addCommentMutation.mutate({
      content: trimmed,
      status: commentStatus,
    });
  };

  const handleAddReply = (parentCommentId: string) => {
    const trimmed = replyContent.trim();
    if (!trimmed) return;

    addCommentMutation.mutate({
      content: trimmed,
      parentCommentId,
      status: "open",
    });
  };

  const handleStatusChange = (commentId: string, status: AuditorComment["status"]) => {
    updateCommentMutation.mutate({ commentId, status });
  };

  const getStatusIcon = (status: AuditorComment["status"]) => {
    switch (status) {
      case "resolved":
        return <Check className="h-4 w-4 text-green-500" />;
      case "info":
        return <Info className="h-4 w-4 text-blue-500" />;
      default:
        return <MessageSquare className="h-4 w-4 text-gray-500" />;
    }
  };

  const getStatusBadge = (status: AuditorComment["status"]) => {
    switch (status) {
      case "resolved":
        return (
          <Badge variant="default" className="bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200">
            Resolved
          </Badge>
        );
      case "info":
        return (
          <Badge variant="secondary" className="bg-blue-100 text-blue-800 dark:bg-blue-900/40 dark:text-blue-200">
            Info
          </Badge>
        );
      default:
        return <Badge variant="outline">Open</Badge>;
    }
  };

  const parentComments = comments.filter((comment) => !comment.parentCommentId);
  const replyComments = comments.filter((comment) => Boolean(comment.parentCommentId));

  return (
    <div className={className}>
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between">
            <div className="flex items-center space-x-2">
              <MessageSquare className="h-5 w-5" />
              <CardTitle className="text-lg">Comments & Reviews</CardTitle>
              <Badge variant="outline">{comments.length}</Badge>
            </div>
            <Button
              size="sm"
              onClick={() => setIsAddingComment(true)}
              className="flex items-center space-x-1"
            >
              <Plus className="h-4 w-4" />
              <span>Add Comment</span>
            </Button>
          </div>
          {section && (
            <CardDescription>
              Comments for section: {section}
            </CardDescription>
          )}
        </CardHeader>

        <CardContent className="space-y-4">
          {/* Add Comment Form */}
          {isAddingComment && (
            <Card className="border-dashed">
              <CardContent className="pt-4">
                <div className="space-y-3">
                  <div className="flex space-x-2">
                    <select
                      aria-label="Comment status"
                      value={commentStatus}
                      onChange={(e) =>
                        setCommentStatus(e.target.value as AuditorComment["status"])
                      }
                      className="px-3 py-1 border rounded text-sm bg-background"
                    >
                      <option value="open">Open</option>
                      <option value="info">Info</option>
                      <option value="resolved">Resolved</option>
                    </select>
                  </div>
                  <Textarea
                    placeholder="Add your comment or feedback..."
                    value={newComment}
                    onChange={(e) => setNewComment(e.target.value)}
                    className="min-h-[80px]"
                    maxLength={4000}
                  />
                  <div className="flex justify-end space-x-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setIsAddingComment(false);
                        setNewComment("");
                        setCommentStatus("open");
                      }}
                    >
                      Cancel
                    </Button>
                    <Button
                      size="sm"
                      onClick={handleAddComment}
                      disabled={!newComment.trim() || addCommentMutation.isPending}
                    >
                      {addCommentMutation.isPending ? "Adding..." : "Add Comment"}
                    </Button>
                  </div>
                </div>
              </CardContent>
            </Card>
          )}

          {/* Comments List */}
          {isError ? (
            <div className="text-center py-8 space-y-3">
              <p className="text-sm text-destructive">
                {getUserFriendlyErrorMessage(error, "Unable to load comments.")}
              </p>
              <Button variant="outline" size="sm" onClick={() => refetch()}>
                <RefreshCw className="h-4 w-4 mr-2" />
                Retry
              </Button>
            </div>
          ) : isLoading ? (
            <div className="text-center py-8">
              <Clock className="h-8 w-8 mx-auto text-gray-400 mb-2" />
              <p className="text-gray-500">Loading comments...</p>
            </div>
          ) : parentComments.length === 0 ? (
            <div className="text-center py-8">
              <MessageSquare className="h-8 w-8 mx-auto text-gray-400 mb-2" />
              <p className="text-gray-500">No comments yet</p>
              <p className="text-sm text-gray-400">Be the first to add feedback</p>
            </div>
          ) : (
            <div className="space-y-4">
              {parentComments.map((comment) => (
                <Card key={comment.id} className="border-l-4 border-l-blue-500">
                  <CardContent className="pt-4">
                    <div className="flex items-start space-x-3">
                      <Avatar className="h-8 w-8">
                        <AvatarFallback>{getInitials(comment.authorName)}</AvatarFallback>
                      </Avatar>

                      <div className="flex-1 space-y-2">
                        <div className="flex items-center justify-between">
                          <div className="flex items-center flex-wrap gap-2">
                            <span className="font-medium text-sm">{comment.authorName}</span>
                            {comment.authorRole && (
                              <Badge variant="outline" className="text-xs capitalize">
                                {comment.authorRole}
                              </Badge>
                            )}
                            {getStatusIcon(comment.status)}
                            {getStatusBadge(comment.status)}
                            <span className="text-xs text-gray-500">
                              {formatCommentTimestamp(comment.createdAt)}
                            </span>
                          </div>

                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button variant="ghost" size="sm" aria-label="Comment actions">
                                <MoreHorizontal className="h-4 w-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem
                                onClick={() => {
                                  setReplyingTo(comment.id);
                                  setReplyContent("");
                                }}
                              >
                                <Reply className="h-4 w-4 mr-2" />
                                Reply
                              </DropdownMenuItem>
                              {comment.status !== "resolved" ? (
                                <DropdownMenuItem
                                  onClick={() => handleStatusChange(comment.id, "resolved")}
                                >
                                  <Check className="h-4 w-4 mr-2" />
                                  Mark Resolved
                                </DropdownMenuItem>
                              ) : (
                                <DropdownMenuItem
                                  onClick={() => handleStatusChange(comment.id, "open")}
                                >
                                  <MessageSquare className="h-4 w-4 mr-2" />
                                  Reopen
                                </DropdownMenuItem>
                              )}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </div>

                        <p className="text-sm text-gray-700 dark:text-gray-300 whitespace-pre-wrap">
                          {comment.content}
                        </p>

                        {/* Replies */}
                        {replyComments
                          .filter((reply) => reply.parentCommentId === comment.id)
                          .map((reply) => (
                            <Card
                              key={reply.id}
                              className="ml-4 mt-3 bg-gray-50 dark:bg-gray-800/50"
                            >
                              <CardContent className="pt-3">
                                <div className="flex items-start space-x-2">
                                  <Avatar className="h-6 w-6">
                                    <AvatarFallback className="text-xs">
                                      {getInitials(reply.authorName)}
                                    </AvatarFallback>
                                  </Avatar>
                                  <div className="flex-1">
                                    <div className="flex items-center space-x-2">
                                      <span className="font-medium text-xs">
                                        {reply.authorName}
                                      </span>
                                      <span className="text-xs text-gray-500">
                                        {formatCommentTimestamp(reply.createdAt)}
                                      </span>
                                    </div>
                                    <p className="text-xs text-gray-600 dark:text-gray-400 mt-1 whitespace-pre-wrap">
                                      {reply.content}
                                    </p>
                                  </div>
                                </div>
                              </CardContent>
                            </Card>
                          ))}

                        {/* Reply Form */}
                        {replyingTo === comment.id && (
                          <Card className="ml-4 mt-3 border-dashed">
                            <CardContent className="pt-3">
                              <div className="space-y-2">
                                <Textarea
                                  placeholder="Write a reply..."
                                  value={replyContent}
                                  onChange={(e) => setReplyContent(e.target.value)}
                                  className="min-h-[60px] text-sm"
                                  maxLength={4000}
                                />
                                <div className="flex justify-end space-x-2">
                                  <Button
                                    variant="outline"
                                    size="sm"
                                    onClick={() => {
                                      setReplyingTo(null);
                                      setReplyContent("");
                                    }}
                                  >
                                    Cancel
                                  </Button>
                                  <Button
                                    size="sm"
                                    onClick={() => handleAddReply(comment.id)}
                                    disabled={!replyContent.trim() || addCommentMutation.isPending}
                                  >
                                    {addCommentMutation.isPending ? "Replying..." : "Reply"}
                                  </Button>
                                </div>
                              </div>
                            </CardContent>
                          </Card>
                        )}
                      </div>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
