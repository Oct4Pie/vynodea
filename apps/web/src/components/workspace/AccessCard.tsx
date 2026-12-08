// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useState } from "react";
import { History, ShieldAlert, Trash2 } from "lucide-react";
import { relativeTime } from "@vynodea/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { DetailRow } from "@/components/workspace/DetailRow";
import { ApiError, api, apiJson } from "@/lib/api";
import type { Workspace, WorkspaceAccess, WorkspaceCheckpoint } from "@/lib/api";
import { usePasswordSet } from "@/hooks/use-password-set";

const MODES = [
  { value: "read-only", label: "Read-only: commands can't write" },
  { value: "workspace-write", label: "Workspace write: writes stay in the folder" },
  { value: "full-access", label: "Full access: network on, no sandbox or a relaxed container" },
  { value: "bypass", label: "Bypass: full access with no approvals" }
] as const;

const ENVIRONMENTS = [
  { value: "machine", label: "This machine" },
  { value: "container", label: "Docker container" }
] as const;

const APPROVALS = [
  { value: "rules-only", label: "Only ask when a rule says so" },
  { value: "ask-writes", label: "Ask for every edit and command" }
] as const;

type Mode = (typeof MODES)[number]["value"];
type Approvals = (typeof APPROVALS)[number]["value"];

export function BypassBanner({ access }: { access: WorkspaceAccess | null }) {
  if (!access?.bypass) return null;
  return (
    <div className="flex items-start gap-3 rounded-lg border border-destructive bg-destructive/10 p-3 text-sm text-destructive">
      <ShieldAlert className="mt-0.5 size-4 shrink-0" />
      <div>
        <p className="font-semibold">Bypass: no sandbox, no approvals</p>
        <p>
          Agents run commands as you, unsupervised. Only your deny rules apply
          {access.bypassUntil ? `, until ${new Date(access.bypassUntil).toLocaleString()}` : ""}
          {access.bypassScope === "runtime" ? ". Turned on for every workspace with vynodea start --bypass." : "."}
        </p>
      </div>
    </div>
  );
}

// version changes whenever the workspace list reloads, so access follows it.
export function useWorkspaceAccess(workspaceId: string | undefined, version: unknown) {
  const [access, setAccess] = useState<WorkspaceAccess | null>(null);
  const reload = useCallback(async () => {
    if (!workspaceId) return;
    setAccess(await apiJson(api.api.workspaces[":id"].access.$get({ param: { id: workspaceId } })));
  }, [workspaceId]);
  useEffect(() => {
    void reload().catch(() => setAccess(null));
  }, [reload, version]);
  return { access, reload };
}

export function AccessCard({ ws, access, onChanged }: { ws: Workspace; access: WorkspaceAccess | null; onChanged: () => void }) {
  const { toast, toastError } = useToast();
  const [checkpoints, setCheckpoints] = useState<WorkspaceCheckpoint[]>([]);
  const [bypassOpen, setBypassOpen] = useState(false);
  const [restore, setRestore] = useState<WorkspaceCheckpoint | null>(null);

  const loadCheckpoints = useCallback(async () => {
    if (!ws.folderPath) return;
    setCheckpoints(await apiJson(api.api.workspaces[":id"].checkpoints.$get({ param: { id: ws.id } })));
  }, [ws.id, ws.folderPath]);

  useEffect(() => {
    void loadCheckpoints().catch(() => setCheckpoints([]));
  }, [loadCheckpoints]);

  if (!access) return null;
  const device = ws.runtimeProvider === "device";

  async function update(body: { permissionMode?: Exclude<Mode, "bypass">; approvalMode?: Approvals; network?: boolean; restrictReads?: boolean; readableDirs?: string[]; writableDirs?: string[] }): Promise<boolean> {
    try {
      if (access?.bypass && body.permissionMode) await apiJson(api.api.workspaces[":id"].bypass.$delete({ param: { id: ws.id } }));
      await apiJson(api.api.workspaces[":id"].access.$post({ param: { id: ws.id }, json: body }));
      toast("Saved", "success");
      onChanged();
      return true;
    } catch (e) {
      toastError(e, "changing access");
      return false;
    }
  }

  async function moveTo(environment: string) {
    try {
      const runtimeProvider = environment === "container" ? "docker" : "device";
      await apiJson(api.api.workspaces[":id"].profile.$post({ param: { id: ws.id }, json: { runtimeProvider } }));
      toast("Saved", "success");
      onChanged();
    } catch (e) {
      toastError(e, "changing environment");
    }
  }

  async function restoreCheckpoint(checkpoint: WorkspaceCheckpoint) {
    try {
      const result = await apiJson(api.api.workspaces[":id"].checkpoints[":checkpointId"].restore.$post({ param: { id: ws.id, checkpointId: checkpoint.id } }));
      toast(`Restored. ${result.restoredFiles.length} files restored, ${result.removedFiles.length} removed.`, "success");
      await loadCheckpoints();
    } catch (e) {
      toastError(e, "restoring checkpoint");
    }
  }

  return (
    <Card className="sm:col-span-2">
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <CardTitle className="text-sm">Access</CardTitle>
          {access.bypass ? <Badge variant="destructive">bypass</Badge> : <Badge variant="secondary">{access.mode}</Badge>}
        </div>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {access.opened && <DetailRow label="Folder" value={access.folder} mono />}
        <DetailRow label="Sandbox" value={access.sandbox.detail} />
        <DetailRow label="Writable" value={access.writableRoots.join(", ") || "nothing"} mono />
        {access.readableRoots.length > 1 && <DetailRow label="Readable" value={access.readableRoots.join(", ")} mono />}

        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="grid gap-1">
            <span className="text-muted-foreground">Environment</span>
            <select className="rounded-md border bg-background px-2 py-1.5" value={access.environment} onChange={(e) => void moveTo(e.target.value)}>
              {ENVIRONMENTS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          </label>
          <label className="grid gap-1">
            <span className="text-muted-foreground">Mode</span>
            <select
              className="rounded-md border bg-background px-2 py-1.5"
              value={access.mode}
              onChange={(e) => {
                const value = e.target.value as Mode;
                if (value === "bypass") setBypassOpen(true);
                else void update({ permissionMode: value });
              }}
            >
              {MODES.map((mode) => (
                <option key={mode.value} value={mode.value}>{mode.label}</option>
              ))}
            </select>
          </label>
          <label className="grid gap-1">
            <span className="text-muted-foreground">Approvals</span>
            <select className="rounded-md border bg-background px-2 py-1.5" value={access.approvals} onChange={(e) => void update({ approvalMode: e.target.value as Approvals })}>
              {APPROVALS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
            </select>
          </label>
          <label className="grid gap-1">
            <span className="text-muted-foreground">Network</span>
            <select className="rounded-md border bg-background px-2 py-1.5" value={access.savedNetworkPolicy === "offline" ? "off" : "on"} onChange={(e) => void update({ network: e.target.value === "on" })}>
              <option value="off">Off</option>
              <option value="on">On</option>
            </select>
          </label>
        </div>
        {access.network && access.savedNetworkPolicy === "offline" && (
          <p className="text-muted-foreground">In full-access and bypass commands always have the network. The setting applies again in the other modes.</p>
        )}
        {device && (
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-1" checked={access.restrictReads} onChange={(e) => void update({ restrictReads: e.target.checked })} />
            <span>
              Limit what commands can read
              <span className="block text-muted-foreground">{access.commandReads}</span>
            </span>
          </label>
        )}

        {access.opened && (
          <div className="space-y-2 pt-2">
            <p className="font-medium">Extra folders</p>
            <p className="text-muted-foreground">
              Agents in this workspace can also read or write these folders.
              {device ? "" : " In Docker only file tools reach them; commands see just the container."}
            </p>
            <div className="grid gap-3 sm:grid-cols-2">
              <FolderList label="Can read" dirs={ws.readableDirs ?? []} onChange={(dirs) => update({ readableDirs: dirs })} />
              <FolderList label="Can write" dirs={ws.writableDirs ?? []} onChange={(dirs) => update({ writableDirs: dirs })} />
            </div>
          </div>
        )}

        {ws.folderPath && (
          <div className="space-y-2 pt-2">
            <p className="flex items-center gap-1.5 font-medium"><History className="size-3.5" /> Checkpoints</p>
            {checkpoints.length === 0 ? (
              <p className="text-muted-foreground">None yet. One is taken before the first write of each agent session.</p>
            ) : (
              <ul className="divide-y rounded-md border">
                {checkpoints.map((checkpoint) => (
                  <li key={checkpoint.id} className="flex items-center justify-between gap-2 px-3 py-2">
                    <span>
                      <span className="font-mono text-xs">{checkpoint.id}</span>
                      <span className="text-muted-foreground"> · {checkpoint.kind === "git" ? "whole tree" : `${checkpoint.files?.length ?? 0} files`} · {relativeTime(checkpoint.createdAt)}</span>
                    </span>
                    <Button size="sm" variant="outline" onClick={() => setRestore(checkpoint)}>Restore</Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </CardContent>

      <BypassDialog ws={ws} open={bypassOpen} onOpenChange={setBypassOpen} onDone={onChanged} />
      <ConfirmDialog
        open={restore !== null}
        onOpenChange={(open) => { if (!open) setRestore(null); }}
        title="Restore this checkpoint?"
        description="Files go back to how they were then. The current state is saved as a new checkpoint first."
        confirmLabel="Restore"
        onConfirm={async () => { if (restore) await restoreCheckpoint(restore); }}
      />
    </Card>
  );
}

function FolderList({ label, dirs, onChange }: { label: string; dirs: string[]; onChange: (dirs: string[]) => Promise<boolean> }) {
  const [dir, setDir] = useState("");
  return (
    <div className="space-y-2">
      <p className="text-muted-foreground">{label}</p>
      {dirs.length === 0 ? <p className="text-muted-foreground">None.</p> : (
        <ul className="divide-y rounded-md border">
          {dirs.map((item) => (
            <li key={item} className="flex items-center justify-between gap-2 px-3 py-1.5">
              <span className="font-mono text-xs break-all">{item}</span>
              <Button size="sm" variant="ghost" aria-label={`Remove ${item}`} onClick={() => void onChange(dirs.filter((other) => other !== item))}>
                <Trash2 className="size-3.5" />
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-2">
        <Input value={dir} onChange={(e) => setDir(e.target.value)} placeholder="/Users/you/shared" />
        <Button variant="outline" disabled={!dir.trim()} onClick={() => void onChange([...dirs, dir.trim()]).then((ok) => { if (ok) setDir(""); })}>Add</Button>
      </div>
    </div>
  );
}

function BypassDialog({ ws, open, onOpenChange, onDone }: { ws: Workspace; open: boolean; onOpenChange: (open: boolean) => void; onDone: () => void }) {
  const { toastError } = useToast();
  const [password, setPassword] = useState("");
  const passwordSet = usePasswordSet();
  const [duration, setDuration] = useState("");
  const [remote, setRemote] = useState<string | null>(null);
  const [remoteOk, setRemoteOk] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit() {
    setBusy(true);
    try {
      await apiJson(api.api.workspaces[":id"].bypass.$post({
        param: { id: ws.id },
        json: { password: password || undefined, for: duration.trim() || undefined, acknowledgeRemote: remoteOk || undefined }
      }));
      setPassword("");
      onOpenChange(false);
      onDone();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setRemote(e.message);
      else toastError(e, "turning on bypass");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Turn on bypass for {ws.name}?</DialogTitle>
          <DialogDescription>
            Commands run with no sandbox and no approvals. An agent can change or delete anything your user can.
            Your deny rules, the audit log and checkpoints still apply.
          </DialogDescription>
        </DialogHeader>
        {remote && (
          <label className="flex items-start gap-2 rounded-md border border-destructive bg-destructive/10 p-3 text-sm text-destructive">
            <input type="checkbox" className="mt-1" checked={remoteOk} onChange={(e) => setRemoteOk(e.target.checked)} />
            <span>{remote} I understand.</span>
          </label>
        )}
        <div className="grid gap-2 text-sm">
          <label className="grid gap-1">
            <span className="text-muted-foreground">Turn off after (optional, like 30m or 2h)</span>
            <Input value={duration} onChange={(e) => setDuration(e.target.value)} placeholder="2h" />
          </label>
          {passwordSet && (
            <label className="grid gap-1">
              <span className="text-muted-foreground">Approval password</span>
              <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
            </label>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>Cancel</Button>
          <Button variant="destructive" onClick={() => void submit()} disabled={busy || (passwordSet && !password) || (remote !== null && !remoteOk)}>
            {busy ? "Working..." : "Turn on bypass"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
