// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState } from "react";
import { relativeTime } from "@vynodea/shared";
import { RotateCcw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { useToast } from "@/components/ui/toast";
import { DetailRow } from "@/components/workspace/DetailRow";
import { SourceCard } from "@/components/workspace/SourceCard";
import { api, apiJson } from "@/lib/api";
import type { Workspace, WorkspaceAccess, WorkspaceAgent, WorkspaceProcess, WorkspaceService } from "@/lib/api";
import { AccessCard } from "@/components/workspace/AccessCard";

interface OverviewTabProps {
  ws: Workspace;
  access: WorkspaceAccess | null;
  services: WorkspaceService[];
  processes: WorkspaceProcess[];
  onWorkspaceChanged: () => void;
}

export function OverviewTab({ ws, access, services, processes, onWorkspaceChanged }: OverviewTabProps) {
  const { toast, toastError } = useToast();
  const [confirmRecreate, setConfirmRecreate] = useState(false);

  async function recreate() {
    try {
      await apiJson(api.api.workspaces[":id"].recreate.$post({ param: { id: ws.id } }));
      toast("Runtime recreated", "success");
      onWorkspaceChanged();
    } catch (e) {
      toastError(e, "recreating workspace");
    }
  }

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
      <AccessCard ws={ws} access={access} onChanged={onWorkspaceChanged} />

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">Details</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <DetailRow label="Status"><Badge variant={ws.status === "running" ? "success" : "secondary"}>{ws.status}</Badge></DetailRow>
          <DetailRow label="ID" value={ws.id} mono />
          <DetailRow label="Root path" value={ws.rootPath} mono />
          <DetailRow label="Runtime" value={ws.runtimeProvider} />
          {ws.runtimeImage && <DetailRow label="Image" value={ws.runtimeImage} mono />}
          {ws.networkPolicy && <DetailRow label="Network" value={ws.networkPolicy} />}
          <DetailRow label="Created" value={ws.createdAt ? new Date(ws.createdAt).toLocaleString() : "-"} />
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">Stats</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <DetailRow label="Services">{services.length}</DetailRow>
          <DetailRow label="Processes">{processes.length}</DetailRow>
          <DetailRow label="Running processes">{processes.filter((p) => p.status === "running").length}</DetailRow>
        </CardContent>
      </Card>

      <Card className="sm:col-span-2">
        <CardHeader className="pb-2">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <CardTitle className="text-sm">Runtime</CardTitle>
            {ws.runtimeProfileStatus === "recreate_required" && <Badge variant="warning" className="text-[10px]">recreate required</Badge>}
          </div>
        </CardHeader>
        <CardContent className="flex items-center justify-between gap-3 flex-wrap text-sm">
          <p className="text-muted-foreground">Rebuild the runtime from the current profile. {ws.folderPath ? "The folder is kept." : "Repo files are kept."}</p>
          <Button size="sm" variant="outline" onClick={() => setConfirmRecreate(true)}>
            <RotateCcw className="h-3.5 w-3.5" /> Recreate
          </Button>
        </CardContent>
      </Card>

      {ws.source && <SourceCard workspace={ws} onWorkspaceChanged={onWorkspaceChanged} />}

      <AgentsCard workspaceId={ws.id} />

      <ConfirmDialog
        open={confirmRecreate}
        onOpenChange={setConfirmRecreate}
        title="Recreate runtime?"
        description="Rebuilds the runtime from the current profile. Running processes stop; repo files are kept."
        confirmLabel="Recreate"
        onConfirm={recreate}
      />
    </div>
  );
}

function AgentsCard({ workspaceId }: { workspaceId: string }) {
  const [agents, setAgents] = useState<WorkspaceAgent[]>([]);

  useEffect(() => {
    const load = () => apiJson(api.api.workspaces[":id"].agents.$get({ param: { id: workspaceId } })).then(setAgents, () => setAgents([]));
    void load();
    const timer = setInterval(() => void load(), 15_000);
    return () => clearInterval(timer);
  }, [workspaceId]);

  return (
    <Card className="sm:col-span-2">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm">Active agents</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        {agents.length === 0 && <p className="text-muted-foreground">No agent has used this workspace in the last 10 minutes.</p>}
        {agents.map((agent) => (
          <div key={agent.id} className="flex items-center justify-between gap-3 flex-wrap">
            <span>
              <span className="font-mono">{agent.id}</span> <span className="text-muted-foreground">{agent.client}</span>
            </span>
            <span className="text-muted-foreground">{agent.task ? agent.task.title : "no task"}</span>
            <span className="text-xs text-muted-foreground">{relativeTime(agent.lastActive)}</span>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
