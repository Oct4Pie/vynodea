// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { ExternalLink, FileSearch, GitBranch, GitPullRequest, Plus, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { PrDraftReview } from "@/components/workspace/PrDraftReview";
import { api, apiJson } from "@/lib/api";
import type { PrDraft } from "@/lib/api";

interface PrDraftsTabProps {
  workspaceId: string;
  prDrafts: PrDraft[];
  loading: boolean;
  onRefresh: () => void;
}

export function PrDraftsTab({ workspaceId, prDrafts, loading, onRefresh }: PrDraftsTabProps) {
  const { toastError } = useToast();
  const [showCreate, setShowCreate] = useState(false);
  const [title, setTitle] = useState("");
  const [targetBranch, setTargetBranch] = useState("");
  const [creating, setCreating] = useState(false);
  const [reviewId, setReviewId] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PrDraft | null>(null);

  async function createDraft() {
    if (!title) return;
    setCreating(true);
    try {
      const draft = await apiJson(api.api["pr-drafts"].$post({
        json: { workspaceId, title, targetBranch: targetBranch || undefined }
      }));
      setTitle("");
      setTargetBranch("");
      setShowCreate(false);
      onRefresh();
      setReviewId(draft.id);
    } catch (e) { toastError(e, "creating PR draft"); }
    finally { setCreating(false); }
  }

  async function deleteDraft(draftId: string) {
    try {
      await apiJson(api.api["pr-drafts"][":id"].$delete({ param: { id: draftId } }));
      onRefresh();
    } catch (e) { toastError(e, "deleting PR draft"); }
  }

  if (reviewId) {
    return <PrDraftReview draftId={reviewId} onBack={() => setReviewId(null)} onChanged={onRefresh} />;
  }

  if (loading) return <Skeleton className="h-64 w-full" />;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-sm text-muted-foreground">{prDrafts.length} draft{prDrafts.length !== 1 ? "s" : ""}</p>
        <Button size="sm" variant={showCreate ? "outline" : "default"} onClick={() => setShowCreate(!showCreate)}>
          <Plus className="h-3.5 w-3.5 mr-1.5" />
          {showCreate ? "Cancel" : "New draft"}
        </Button>
      </div>

      {showCreate && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">Create PR draft</CardTitle>
            <CardDescription>Prepare a pull request from this workspace.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <Input placeholder="PR title" value={title} onChange={(e) => setTitle(e.target.value)} />
            <Input placeholder="Target branch (optional)" value={targetBranch} onChange={(e) => setTargetBranch(e.target.value)} />
            <div className="flex gap-2">
              <Button size="sm" onClick={createDraft} disabled={creating || !title}>
                {creating ? "Creating..." : "Create draft"}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {prDrafts.length === 0 && !showCreate && (
        <Card>
          <CardContent className="flex flex-col items-center py-8 gap-2">
            <GitPullRequest className="h-8 w-8 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">No PR drafts yet.</p>
            <Button variant="outline" size="sm" onClick={() => setShowCreate(true)}>
              <Plus className="h-3.5 w-3.5 mr-1.5" /> Create your first draft
            </Button>
          </CardContent>
        </Card>
      )}

      {prDrafts.map((draft) => (
        <Card key={draft.id}>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <CardTitle className="text-sm truncate">{draft.title}</CardTitle>
                <CardDescription className="flex items-center gap-2 mt-1 text-xs flex-wrap">
                  <span>{draft.createdAt ? new Date(draft.createdAt).toLocaleDateString() : ""}</span>
                  {draft.targetBranch && (
                    <>
                      <span>·</span>
                      <GitBranch className="h-3 w-3" />
                      <span className="font-mono">{draft.targetBranch}</span>
                    </>
                  )}
                  {draft.branchName && (
                    <>
                      <span>·</span>
                      <span className="font-mono break-all">{draft.branchName}</span>
                    </>
                  )}
                </CardDescription>
              </div>
              <Badge variant={draft.status === "published" ? "success" : "secondary"} className="text-[10px] shrink-0">
                {draft.status}
              </Badge>
            </div>
          </CardHeader>
          <CardContent className="pt-0">
            <div className="flex gap-2">
              <Button size="sm" variant={draft.status === "published" ? "outline" : "default"} onClick={() => setReviewId(draft.id)}>
                <FileSearch className="h-3 w-3 mr-1" /> Review
              </Button>
              {draft.publishedUrl && (
                <Button size="sm" variant="outline" asChild>
                  <a href={draft.publishedUrl} target="_blank" rel="noopener noreferrer"><ExternalLink className="h-3 w-3 mr-1" />#{draft.publishedNumber}</a>
                </Button>
              )}
              <Button size="sm" variant="ghost" className="text-destructive" aria-label={`Delete ${draft.title}`} onClick={() => setPendingDelete(draft)}>
                <Trash2 className="h-3 w-3" />
              </Button>
            </div>
          </CardContent>
        </Card>
      ))}

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => { if (!open) setPendingDelete(null); }}
        title="Delete PR draft?"
        description={pendingDelete?.title}
        confirmLabel="Delete"
        onConfirm={async () => { if (pendingDelete) await deleteDraft(pendingDelete.id); }}
      />
    </div>
  );
}
