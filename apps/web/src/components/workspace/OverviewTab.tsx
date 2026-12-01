// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { RotateCcw } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { useToast } from "@/components/ui/toast";
import { DetailRow } from "@/components/workspace/DetailRow";
import { SourceCard } from "@/components/workspace/SourceCard";
import { api, apiJson } from "@/lib/api";
import type { Workspace, WorkspaceProcess, WorkspaceService } from "@/lib/api";

interface OverviewTabProps {
  ws: Workspace;
  services: WorkspaceService[];
  processes: WorkspaceProcess[];
  onWorkspaceChanged: () => void;
}

export function OverviewTab({ ws, services, processes, onWorkspaceChanged }: OverviewTabProps) {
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
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">Details</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 text-sm">
          <DetailRow label="Status"><Badge variant={ws.status === "running" ? "success" : "secondary"}>{ws.status}</Badge></DetailRow>
          <DetailRow label="ID" value={ws.id} mono />
          <DetailRow label="Root path" value={ws.rootPath} mono />
          <DetailRow label="Runtime" value={ws.runtimeProvider} />
          {ws.deviceAccessMode && <DetailRow label="Device access" value={ws.deviceAccessMode} />}
          {ws.runtimeImage && <DetailRow label="Image" value={ws.runtimeImage} mono />}
          {ws.networkPolicy && <DetailRow label="Network" value={ws.networkPolicy} />}
          <DetailRow label="Created" value={ws.createdAt ? new Date(ws.createdAt).toLocaleString() : "—"} />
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
          <p className="text-muted-foreground">Rebuild the runtime from the current profile. Repo files are kept.</p>
          <Button size="sm" variant="outline" onClick={() => setConfirmRecreate(true)}>
            <RotateCcw className="h-3.5 w-3.5" /> Recreate
          </Button>
        </CardContent>
      </Card>

      {ws.source && <SourceCard workspace={ws} onWorkspaceChanged={onWorkspaceChanged} />}

      <ConfirmDialog
        open={confirmRecreate}
        onOpenChange={setConfirmRecreate}
        title="Recreate runtime?"
        description="The runtime is torn down and started again from the current profile. Anything running in it stops. Repo files are kept."
        confirmLabel="Recreate"
        onConfirm={recreate}
      />
    </div>
  );
}
