// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useState } from "react";
import { Play, RefreshCw, ScrollText, Stethoscope, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { api, apiJson } from "@/lib/api";
import type { SetupDoctor, Workspace } from "@/lib/api";

type Section = "setup" | "maintenance";
type FailurePolicy = NonNullable<Workspace["maintenanceFailurePolicy"]>;

interface SetupTabProps {
  workspace: Workspace;
  onWorkspaceChanged: () => void;
}

export function SetupTab({ workspace, onWorkspaceChanged }: SetupTabProps) {
  const [section, setSection] = useState<Section>("setup");

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Button size="sm" variant={section === "setup" ? "default" : "outline"} onClick={() => setSection("setup")}>Setup</Button>
        <Button size="sm" variant={section === "maintenance" ? "default" : "outline"} onClick={() => setSection("maintenance")}>Maintenance</Button>
      </div>
      {section === "setup"
        ? <SetupSection workspace={workspace} onWorkspaceChanged={onWorkspaceChanged} />
        : <MaintenanceSection key={workspace.id} workspace={workspace} onWorkspaceChanged={onWorkspaceChanged} />}
    </div>
  );
}

function useScriptLog(workspaceId: string, kind: Section) {
  const [log, setLog] = useState("");
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try {
      const route = kind === "setup" ? api.api.workspaces[":id"].setup.log : api.api.workspaces[":id"].maintenance.log;
      const result = await apiJson(route.$get({ param: { id: workspaceId } }));
      setLog(result.content);
    } catch {
      setLog("");
    } finally {
      setLoading(false);
    }
  }, [workspaceId, kind]);

  useEffect(() => { void load(); }, [load]);

  return { log, loading, reload: load };
}

function SetupSection({ workspace, onWorkspaceChanged }: SetupTabProps) {
  const { toast, toastError } = useToast();
  const { log, loading, reload } = useScriptLog(workspace.id, "setup");
  const [busy, setBusy] = useState<"run" | "doctor" | "cache" | null>(null);
  const [doctor, setDoctor] = useState<SetupDoctor | null>(null);

  async function run() {
    setBusy("run");
    try {
      const result = await apiJson(api.api.workspaces[":id"].setup.run.$post({ param: { id: workspace.id } }));
      if (result.skipped) toast("Setup skipped", "info");
      else if (result.exitCode === 0) toast("Setup finished", "success");
      else toast(`Setup failed (exit ${result.exitCode})`, "error");
      await reload();
      onWorkspaceChanged();
    } catch (e) {
      toastError(e, "running setup");
    } finally {
      setBusy(null);
    }
  }

  async function checkSetup() {
    setBusy("doctor");
    try {
      setDoctor(await apiJson(api.api.workspaces[":id"].setup.doctor.$get({ param: { id: workspace.id } })));
    } catch (e) {
      toastError(e, "checking setup");
    } finally {
      setBusy(null);
    }
  }

  async function clearCache() {
    setBusy("cache");
    try {
      await apiJson(api.api.workspaces[":id"].setup.cache.clear.$post({ param: { id: workspace.id } }));
      toast("Setup cache cleared", "success");
      onWorkspaceChanged();
    } catch (e) {
      toastError(e, "clearing setup cache");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-2">
          <div className="flex items-start justify-between gap-2 flex-wrap">
            <div>
              <CardTitle className="text-sm">Setup script</CardTitle>
              <CardDescription className="mt-1">
                {workspace.setupScriptEnabled ? "Runs on start." : "Manual."}
                {workspace.setupLastRunAt && ` Last run ${new Date(workspace.setupLastRunAt).toLocaleString()}.`}
              </CardDescription>
            </div>
            <div className="flex items-center gap-1.5">
              <StatusBadge status={workspace.setupLastStatus} />
              {workspace.setupCacheEnabled && <Badge variant="outline" className="text-[10px]">cache {workspace.setupCacheStatus ?? "empty"}</Badge>}
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {workspace.setupScript
            ? <pre className="text-xs font-mono bg-muted/30 rounded-md p-3 overflow-auto max-h-48 whitespace-pre-wrap">{workspace.setupScript}</pre>
            : <p className="text-sm text-muted-foreground">No script.</p>}
          {workspace.setupCacheStaleReason && <p className="text-xs text-muted-foreground">Cache stale: {workspace.setupCacheStaleReason}</p>}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => { void run(); }} disabled={busy !== null}>
              <Play className="h-3.5 w-3.5" /> {busy === "run" ? "Running..." : "Run setup"}
            </Button>
            <Button size="sm" variant="outline" onClick={() => { void checkSetup(); }} disabled={busy !== null}>
              <Stethoscope className="h-3.5 w-3.5" /> {busy === "doctor" ? "Checking..." : "Check"}
            </Button>
            {workspace.setupCacheEnabled && (
              <Button size="sm" variant="outline" onClick={() => { void clearCache(); }} disabled={busy !== null}>
                <Trash2 className="h-3.5 w-3.5" /> {busy === "cache" ? "Clearing..." : "Clear cache"}
              </Button>
            )}
          </div>
        </CardContent>
      </Card>

      {doctor && <DoctorCard doctor={doctor} />}

      <LogCard title="Setup output" log={log} loading={loading} onReload={reload} />
    </div>
  );
}

function MaintenanceSection({ workspace, onWorkspaceChanged }: SetupTabProps) {
  const { toast, toastError } = useToast();
  const { log, loading, reload } = useScriptLog(workspace.id, "maintenance");
  const [script, setScript] = useState(workspace.maintenanceScript ?? "");
  const [enabled, setEnabled] = useState(workspace.maintenanceScriptEnabled === true);
  const [failurePolicy, setFailurePolicy] = useState<FailurePolicy>(workspace.maintenanceFailurePolicy ?? "continue");
  const [busy, setBusy] = useState<"save" | "run" | null>(null);

  const dirty = script !== (workspace.maintenanceScript ?? "")
    || enabled !== (workspace.maintenanceScriptEnabled === true)
    || failurePolicy !== (workspace.maintenanceFailurePolicy ?? "continue");

  async function save() {
    setBusy("save");
    try {
      await apiJson(api.api.workspaces[":id"].maintenance.$post({ param: { id: workspace.id }, json: { script, enabled, failurePolicy } }));
      toast("Maintenance saved", "success");
      onWorkspaceChanged();
    } catch (e) {
      toastError(e, "saving maintenance");
    } finally {
      setBusy(null);
    }
  }

  async function run() {
    setBusy("run");
    try {
      const result = await apiJson(api.api.workspaces[":id"].maintenance.run.$post({ param: { id: workspace.id } }));
      if (result.skipped) toast("Maintenance skipped", "info");
      else if (result.exitCode === 0) toast("Maintenance finished", "success");
      else toast(`Maintenance failed (exit ${result.exitCode})`, "error");
      await reload();
      onWorkspaceChanged();
    } catch (e) {
      toastError(e, "running maintenance");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="pb-2">
          <div className="flex items-start justify-between gap-2 flex-wrap">
            <div>
              <CardTitle className="text-sm">Maintenance script</CardTitle>
              <CardDescription className="mt-1">
                Runs before commands and processes.
                {workspace.maintenanceLastRunAt && ` Last run ${new Date(workspace.maintenanceLastRunAt).toLocaleString()}.`}
              </CardDescription>
            </div>
            <StatusBadge status={workspace.maintenanceLastStatus} />
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <textarea
            aria-label="Maintenance script"
            value={script}
            onChange={(e) => setScript(e.target.value)}
            placeholder="pnpm install --frozen-lockfile"
            rows={5}
            className="w-full rounded-md border border-input bg-transparent px-3 py-2 font-mono text-xs shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="accent-primary" />
              Enabled
            </label>
            <label className="flex items-center gap-2">
              On failure
              <select
                value={failurePolicy}
                onChange={(e) => setFailurePolicy(e.target.value === "fail" ? "fail" : "continue")}
                className="rounded-md border bg-background px-2 py-1 text-sm"
              >
                <option value="continue">Continue</option>
                <option value="fail">Block</option>
              </select>
            </label>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => { void save(); }} disabled={busy !== null || !dirty}>
              {busy === "save" ? "Saving..." : "Save"}
            </Button>
            <Button size="sm" variant="outline" onClick={() => { void run(); }} disabled={busy !== null || dirty}>
              <Play className="h-3.5 w-3.5" /> {busy === "run" ? "Running..." : "Run now"}
            </Button>
          </div>
        </CardContent>
      </Card>

      <LogCard title="Maintenance output" log={log} loading={loading} onReload={reload} />
    </div>
  );
}

function StatusBadge({ status }: { status: Workspace["setupLastStatus"] }) {
  if (!status) return null;
  const variant = status === "success" ? "success" : status === "failed" ? "destructive" : status === "running" ? "warning" : "secondary";
  return <Badge variant={variant} className="text-[10px]">{status.replace("_", " ")}</Badge>;
}

function DoctorCard({ doctor }: { doctor: SetupDoctor }) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm flex items-center gap-2"><Stethoscope className="h-3.5 w-3.5" />Setup check</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="space-y-1">
          {doctor.checks.map((check, index) => (
            <div key={index} className="flex items-start gap-2 rounded-md border px-3 py-2 text-sm">
              <Badge variant={check.level === "ok" ? "success" : check.level === "warn" ? "warning" : "destructive"} className="text-[10px] shrink-0">{check.level}</Badge>
              <div className="min-w-0">
                <p className="font-medium">{check.label}</p>
                {check.detail && <p className="text-xs text-muted-foreground break-words">{check.detail}</p>}
              </div>
            </div>
          ))}
        </div>
        {doctor.nextActions.length > 0 && (
          <ul className="list-disc pl-5 text-xs text-muted-foreground space-y-1">
            {doctor.nextActions.map((action, index) => <li key={index}>{action}</li>)}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function LogCard({ title, log, loading, onReload }: { title: string; log: string; loading: boolean; onReload: () => Promise<void> }) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between">
          <CardTitle className="text-sm flex items-center gap-2"><ScrollText className="h-3.5 w-3.5" />{title}</CardTitle>
          <Button size="icon" variant="ghost" className="h-7 w-7" aria-label="Reload log" onClick={() => { void onReload(); }}>
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
        </div>
      </CardHeader>
      <CardContent>
        {loading ? <Skeleton className="h-32 w-full" /> : log ? (
          <pre className="text-xs font-mono bg-muted/30 rounded-md p-3 overflow-auto max-h-[60vh] whitespace-pre-wrap">{log}</pre>
        ) : (
          <p className="text-sm text-muted-foreground py-6 text-center">No output yet.</p>
        )}
      </CardContent>
    </Card>
  );
}
