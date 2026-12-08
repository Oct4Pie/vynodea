// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { GithubIcon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { DetailRow } from "@/components/workspace/DetailRow";
import { api, apiJson } from "@/lib/api";
import type { SourceStatus, Workspace } from "@/lib/api";

type LocalChanges = "fail" | "stash" | "draft" | "discard";

const localChangeOptions: Array<{ value: LocalChanges; label: string }> = [
  { value: "fail", label: "Stop if there are local changes" },
  { value: "stash", label: "Stash local changes" },
  { value: "draft", label: "Move local changes to a PR draft" },
  { value: "discard", label: "Discard local changes" }
];

function localChangesFromValue(value: string): LocalChanges {
  return localChangeOptions.find((option) => option.value === value)?.value ?? "fail";
}

function shortSha(sha: string | undefined): string {
  return sha ? sha.slice(0, 7) : "-";
}

interface SourceCardProps {
  workspace: Workspace;
  onWorkspaceChanged: () => void;
}

export function SourceCard({ workspace, onWorkspaceChanged }: SourceCardProps) {
  const { toast, toastError } = useToast();
  const [status, setStatus] = useState<SourceStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [localChanges, setLocalChanges] = useState<LocalChanges>("fail");
  const [refreshing, setRefreshing] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const workspaceId = workspace.id;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setStatus(await apiJson(api.api.workspaces[":id"]["source-status"].$get({ param: { id: workspaceId } })));
    } catch (e) {
      toastError(e, "source status");
    } finally {
      setLoading(false);
    }
  }, [workspaceId, toastError]);

  useEffect(() => { void load(); }, [load]);

  async function refresh() {
    setRefreshing(true);
    try {
      const result = await apiJson(api.api.github.workspaces[":id"].refresh.$post({ param: { id: workspaceId }, json: { localChanges } }));
      const extra = result.stashRef ? `, stashed as ${result.stashRef}` : result.draftId ? ", saved as draft" : "";
      toast(result.refreshed ? `Updated to ${shortSha(result.sourceHeadSha)}${extra}` : "Already up to date", "success");
      setLocalChanges("fail");
      onWorkspaceChanged();
      await load();
    } catch (e) {
      toastError(e, "refreshing from GitHub");
    } finally {
      setRefreshing(false);
    }
  }

  const source = workspace.source;
  if (!source) return null;
  const dirtyCount = status ? status.uncommittedTrackedFiles.length + status.untrackedFiles.length : 0;

  return (
    <Card className="sm:col-span-2">
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <CardTitle className="text-sm flex items-center gap-2">
            <GithubIcon className="h-3.5 w-3.5" />
            Source
          </CardTitle>
          {status && (
            <Badge variant={status.safeToRefresh ? "success" : "warning"} className="text-[10px]">
              {status.safeToRefresh ? "clean" : "local changes"}
            </Badge>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <div className="space-y-2">
          <DetailRow label="Repository" value={source.fullName} mono />
          <DetailRow label="Target branch" value={source.targetBranch} mono />
          <DetailRow label="Work branch" value={status?.branch ?? source.workBranch} mono />
          {loading && !status ? <Skeleton className="h-16 w-full" /> : status && (
            <>
              <DetailRow label="Local head" value={shortSha(status.localHead)} mono />
              <DetailRow label="Source head" value={shortSha(status.remoteHeadSha ?? status.sourceHeadSha)} mono />
              <DetailRow label="Ahead / behind" value={`${status.aheadBy} / ${status.behindBy}`} />
              <DetailRow label="Changed files" value={String(dirtyCount)} />
              {status.stashes.length > 0 && <DetailRow label="Stashes" value={String(status.stashes.length)} />}
            </>
          )}
        </div>
        {status?.recommendedNextAction && <p className="text-xs text-muted-foreground">{status.recommendedNextAction}</p>}
        <div className="flex flex-col sm:flex-row sm:items-center gap-2">
          <select
            aria-label="Local changes"
            value={localChanges}
            onChange={(e) => setLocalChanges(localChangesFromValue(e.target.value))}
            className="rounded-md border bg-background px-3 py-1.5 text-sm sm:max-w-xs"
          >
            {localChangeOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
          <div className="flex gap-2">
            <Button size="sm" onClick={() => { if (localChanges === "discard") setConfirmDiscard(true); else void refresh(); }} disabled={refreshing}>
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} /> {refreshing ? "Refreshing..." : "Refresh from GitHub"}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => { void load(); }} disabled={loading} aria-label="Reload source status">
              <RefreshCw className="h-3.5 w-3.5" />
            </Button>
          </div>
        </div>
      </CardContent>

      <ConfirmDialog
        open={confirmDiscard}
        onOpenChange={setConfirmDiscard}
        title="Discard local changes?"
        description="Uncommitted and untracked files in this workspace are deleted before refreshing."
        confirmLabel="Discard and refresh"
        onConfirm={refresh}
      />
    </Card>
  );
}
