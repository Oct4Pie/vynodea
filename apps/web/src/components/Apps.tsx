// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useState } from "react";
import { AppWindow, RefreshCw } from "lucide-react";
import { relativeTime } from "@vynodea/shared";
import { EmptyState, PageHeader } from "@/components/shared/Page";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { api, apiJson } from "@/lib/api";
import type { App, Workspace } from "@/lib/api";

type Choice = "all" | "only" | "blocked";

export function Apps({ workspaces }: { workspaces: Workspace[] }) {
  const { toastError } = useToast();
  const [apps, setApps] = useState<App[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setApps(await apiJson(api.api.apps.$get()));
    } catch (e) {
      toastError(e, "apps");
    } finally {
      setLoading(false);
    }
  }, [toastError]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Apps"
        description="Apps that connect over OAuth, such as ChatGPT. Choose which workspaces each one may use."
        actions={
          <Button variant="outline" size="icon" aria-label="Refresh" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={loading ? "animate-spin" : undefined} />
          </Button>
        }
      />

      {loading && !apps.length ? (
        <div className="space-y-2">
          {[1, 2].map((i) => <Skeleton key={i} className="h-24 w-full" />)}
        </div>
      ) : !apps.length ? (
        <EmptyState icon={<AppWindow />} title="No apps yet">
          An app shows up here after it connects with OAuth.
        </EmptyState>
      ) : (
        <div className="space-y-3">
          {apps.map((app) => <AppRow key={`${app.clientId}:${JSON.stringify(app.workspaceIds)}`} app={app} workspaces={workspaces} onSaved={(saved) => setApps((list) => list.map((item) => (item.clientId === saved.clientId ? saved : item)))} />)}
        </div>
      )}

      <p className="text-sm text-muted-foreground">
        Local apps started on this machine (stdio, Claude Code, Codex, agy) use every workspace within its mode.
      </p>
    </div>
  );
}

function choiceOf(app: App): Choice {
  if (app.workspaceIds === null) return "all";
  return app.workspaceIds.length ? "only" : "blocked";
}

function AppRow({ app, workspaces, onSaved }: { app: App; workspaces: Workspace[]; onSaved: (app: App) => void }) {
  const { toast, toastError } = useToast();
  const [choice, setChoice] = useState<Choice>(choiceOf(app));
  const [selected, setSelected] = useState<string[]>(app.workspaceIds ?? []);
  const [saving, setSaving] = useState(false);

  const workspaceIds = choice === "all" ? null : choice === "blocked" ? [] : selected;
  const changed = JSON.stringify(workspaceIds) !== JSON.stringify(app.workspaceIds);
  const invalid = choice === "only" && !selected.length;

  function toggle(id: string, on: boolean) {
    setSelected((list) => (on ? [...list, id] : list.filter((item) => item !== id)));
  }

  async function save() {
    setSaving(true);
    try {
      const saved = await apiJson(api.api.apps[":clientId"].workspaces.$put({ param: { clientId: app.clientId }, json: { workspaceIds } }));
      onSaved(saved);
      toast("Saved", "success");
    } catch (e) {
      toastError(e, "saving");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardContent className="space-y-3 p-5 text-sm">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="font-medium">{app.name ?? "Unnamed app"}</span>
            <span className="truncate font-mono text-xs text-muted-foreground" title={app.clientId}>{app.clientId.slice(0, 16)}</span>
          </div>
          <span className="text-xs text-muted-foreground">Last seen {relativeTime(app.lastSeen)}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={`limit-${app.clientId}`} className="text-muted-foreground">Workspaces</label>
          <select
            id={`limit-${app.clientId}`}
            value={choice}
            onChange={(e) => setChoice(e.target.value === "only" ? "only" : e.target.value === "blocked" ? "blocked" : "all")}
            className="h-9 rounded-lg border border-input bg-card px-3"
          >
            <option value="all">All workspaces</option>
            <option value="only">Only these</option>
            <option value="blocked">Blocked</option>
          </select>
          <Button size="sm" disabled={!changed || invalid || saving} onClick={() => void save()}>Save</Button>
        </div>
        {choice === "only" && (
          workspaces.length ? (
            <div className="flex flex-wrap gap-x-4 gap-y-2">
              {workspaces.map((workspace) => (
                <label key={workspace.id} className="flex items-center gap-2">
                  <input type="checkbox" className="accent-primary" checked={selected.includes(workspace.id)} onChange={(e) => toggle(workspace.id, e.target.checked)} />
                  {workspace.name}
                </label>
              ))}
            </div>
          ) : (
            <p className="text-muted-foreground">There are no workspaces yet.</p>
          )
        )}
        {choice === "blocked" && <p className="text-muted-foreground">{"This app can't use any workspace."}</p>}
      </CardContent>
    </Card>
  );
}
