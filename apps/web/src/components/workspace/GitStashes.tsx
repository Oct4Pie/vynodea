// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useState } from "react";
import { Archive, ArchiveRestore, Eye, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { DiffBlock } from "@/components/workspace/DiffBlock";
import { useDiffDisplay } from "@/hooks/use-diff-display";
import { api, apiJson, apiText } from "@/lib/api";
import type { GitStash } from "@/lib/api";

interface GitStashesProps {
  workspaceId: string;
  hasChanges: boolean;
  onChanged: () => void;
}

export function GitStashes({ workspaceId, hasChanges, onChanged }: GitStashesProps) {
  const { toast, toastError } = useToast();
  const diffDisplay = useDiffDisplay();
  const [stashes, setStashes] = useState<GitStash[]>([]);
  const [message, setMessage] = useState("");
  const [includeUntracked, setIncludeUntracked] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [shown, setShown] = useState<{ ref: string; diff: string } | null>(null);
  const [pendingDrop, setPendingDrop] = useState<GitStash | null>(null);

  const stashRoutes = api.api.workspaces[":id"]["git-stashes"];

  const load = useCallback(async () => {
    try {
      setStashes(await apiJson(api.api.workspaces[":id"]["git-stashes"].$get({ param: { id: workspaceId } })));
    } catch (e) {
      toastError(e, "stashes");
    }
  }, [workspaceId, toastError]);

  useEffect(() => { void load(); }, [load]);

  async function create() {
    setBusy("create");
    try {
      const result = await apiJson(stashRoutes.$post({ param: { id: workspaceId }, json: { message: message || undefined, includeUntracked } }));
      toast(`Saved ${result.ref}`, "success");
      setMessage("");
      await load();
      onChanged();
    } catch (e) {
      toastError(e, "stashing");
    } finally {
      setBusy(null);
    }
  }

  async function show(ref: string) {
    setBusy(`show:${ref}`);
    try {
      const diff = await apiText(stashRoutes.show.$post({ param: { id: workspaceId }, query: { ref } }));
      setShown({ ref, diff });
    } catch (e) {
      toastError(e, "showing stash");
    } finally {
      setBusy(null);
    }
  }

  async function pop(ref: string) {
    setBusy(`pop:${ref}`);
    try {
      await apiText(stashRoutes.pop.$post({ param: { id: workspaceId }, query: { ref } }));
      toast(`Applied ${ref}`, "success");
      await load();
      onChanged();
    } catch (e) {
      toastError(e, "popping stash");
    } finally {
      setBusy(null);
    }
  }

  async function drop(ref: string) {
    try {
      await apiText(stashRoutes.drop.$post({ param: { id: workspaceId }, query: { ref } }));
      toast(`Dropped ${ref}`, "success");
      await load();
    } catch (e) {
      toastError(e, "dropping stash");
    }
  }

  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm flex items-center justify-between">
          Stashes
          <Badge variant="secondary" className="text-[10px]">{stashes.length}</Badge>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {hasChanges && (
          <div className="space-y-2">
            <Input placeholder="Message (optional)" aria-label="Stash message" value={message} onChange={(e) => setMessage(e.target.value)} className="text-sm" />
            <div className="flex items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-xs">
                <input type="checkbox" checked={includeUntracked} onChange={(e) => setIncludeUntracked(e.target.checked)} className="accent-primary" />
                Include untracked
              </label>
              <Button size="sm" variant="outline" onClick={() => { void create(); }} disabled={busy !== null}>
                <Archive className="h-3.5 w-3.5" /> {busy === "create" ? "Stashing..." : "Stash"}
              </Button>
            </div>
          </div>
        )}
        {stashes.length === 0 ? (
          <p className="text-xs text-muted-foreground">No stashes.</p>
        ) : (
          <div className="space-y-1">
            {stashes.map((stash) => (
              <div key={stash.ref} className="rounded border px-2 py-1.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono font-medium shrink-0">{stash.ref}</span>
                  <div className="flex items-center">
                    <Button size="icon" variant="ghost" className="h-6 w-6" aria-label={`Show ${stash.ref}`} disabled={busy !== null} onClick={() => { void show(stash.ref); }}>
                      <Eye className="h-3 w-3" />
                    </Button>
                    <Button size="icon" variant="ghost" className="h-6 w-6" aria-label={`Pop ${stash.ref}`} disabled={busy !== null} onClick={() => { void pop(stash.ref); }}>
                      <ArchiveRestore className="h-3 w-3" />
                    </Button>
                    <Button size="icon" variant="ghost" className="h-6 w-6 text-destructive" aria-label={`Drop ${stash.ref}`} disabled={busy !== null} onClick={() => setPendingDrop(stash)}>
                      <Trash2 className="h-3 w-3" />
                    </Button>
                  </div>
                </div>
                <p className="text-muted-foreground truncate" title={stash.message}>{stash.message}</p>
              </div>
            ))}
          </div>
        )}
      </CardContent>

      <Dialog open={shown !== null} onOpenChange={(open) => { if (!open) setShown(null); }}>
        <DialogContent className="sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle className="font-mono text-base">{shown?.ref}</DialogTitle>
          </DialogHeader>
          {shown && <div className="min-w-0"><DiffBlock diff={shown.diff} display={diffDisplay} /></div>}
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={pendingDrop !== null}
        onOpenChange={(open) => { if (!open) setPendingDrop(null); }}
        title={`Drop ${pendingDrop?.ref ?? "stash"}?`}
        description={pendingDrop?.message}
        confirmLabel="Drop"
        onConfirm={async () => { if (pendingDrop) await drop(pendingDrop.ref); }}
      />
    </Card>
  );
}
