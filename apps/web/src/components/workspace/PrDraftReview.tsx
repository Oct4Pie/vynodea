// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, ArrowLeft, ExternalLink, GitBranch, Upload } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { DiffBlock } from "@/components/workspace/DiffBlock";
import { useDiffDisplay } from "@/hooks/use-diff-display";
import { api, apiJson } from "@/lib/api";
import type { PrDraftDetail } from "@/lib/api";

interface PrDraftReviewProps {
  draftId: string;
  onBack: () => void;
  onChanged: () => void;
}

export function PrDraftReview({ draftId, onBack, onChanged }: PrDraftReviewProps) {
  const { toast, toastError } = useToast();
  const diffDisplay = useDiffDisplay();
  const [draft, setDraft] = useState<PrDraftDetail | null>(null);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState<"save" | "publish" | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  const applyDraft = useCallback((next: PrDraftDetail) => {
    setDraft(next);
    setTitle(next.title);
    setDescription(next.description);
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        applyDraft(await apiJson(api.api["pr-drafts"][":id"].$get({ param: { id: draftId } })));
      } catch (e) {
        toastError(e, "PR draft");
        setLoadFailed(true);
      }
    })();
  }, [draftId, applyDraft, toastError]);

  const published = draft?.status === "published";
  const dirty = draft !== null && (title !== draft.title || description !== draft.description);

  async function saveDraft(): Promise<boolean> {
    try {
      applyDraft(await apiJson(api.api["pr-drafts"][":id"].update.$post({ param: { id: draftId }, json: { title, description } })));
      onChanged();
      return true;
    } catch (e) {
      toastError(e, "saving PR draft");
      return false;
    }
  }

  async function save() {
    setBusy("save");
    if (await saveDraft()) toast("Draft saved", "success");
    setBusy(null);
  }

  async function publish() {
    setBusy("publish");
    try {
      if (dirty && !(await saveDraft())) return;
      const result = await apiJson(api.api["pr-drafts"][":id"].publish.$post({ param: { id: draftId } }));
      toast(`Published #${result.number}`, "success");
      applyDraft(await apiJson(api.api["pr-drafts"][":id"].$get({ param: { id: draftId } })));
      onChanged();
    } catch (e) {
      toastError(e, "publishing PR");
    } finally {
      setBusy(null);
    }
  }

  if (!draft) {
    if (!loadFailed) return <Skeleton className="h-64 w-full" />;
    return (
      <div className="flex flex-col items-center gap-3 py-8">
        <p className="text-sm text-muted-foreground">Could not load this draft.</p>
        <Button size="sm" variant="outline" onClick={onBack}>Back to drafts</Button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2 min-w-0">
        <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0" onClick={onBack} aria-label="Back to drafts">
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <div className="min-w-0">
          <p className="text-sm font-medium truncate">{draft.title}</p>
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground flex-wrap">
            <span className="font-mono">{draft.branchName}</span>
            <GitBranch className="h-3 w-3" />
            <span className="font-mono">{draft.targetBranch}</span>
          </p>
        </div>
        <Badge variant={published ? "success" : "secondary"} className="ml-auto text-[10px] shrink-0">{draft.status}</Badge>
      </div>

      {draft.warnings.length > 0 && (
        <div className="rounded-md border border-amber-500/30 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-100 space-y-1">
          {draft.warnings.map((warning, index) => (
            <p key={index} className="flex items-start gap-1.5"><AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-px" />{warning}</p>
          ))}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-[1fr_340px] gap-4">
        <Card className="min-w-0 order-2 lg:order-1">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">Diff</CardTitle>
          </CardHeader>
          <CardContent>
            <DiffBlock diff={draft.diff} display={diffDisplay} />
          </CardContent>
        </Card>

        <Card className="order-1 lg:order-2 self-start">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">Pull request</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <Input aria-label="Title" placeholder="Title" value={title} onChange={(e) => setTitle(e.target.value)} disabled={published} />
            <textarea
              aria-label="Description"
              placeholder="Description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              disabled={published}
              rows={8}
              className="w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            />
            {published ? (
              draft.publishedUrl && (
                <Button size="sm" variant="outline" asChild>
                  <a href={draft.publishedUrl} target="_blank" rel="noopener noreferrer"><ExternalLink className="h-3.5 w-3.5" />Open #{draft.publishedNumber}</a>
                </Button>
              )
            ) : (
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" onClick={() => { void save(); }} disabled={busy !== null || !dirty || !title.trim()}>
                  {busy === "save" ? "Saving..." : "Save"}
                </Button>
                <Button size="sm" onClick={() => { void publish(); }} disabled={busy !== null || !title.trim()}>
                  <Upload className="h-3.5 w-3.5" /> {busy === "publish" ? "Publishing..." : "Publish"}
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
