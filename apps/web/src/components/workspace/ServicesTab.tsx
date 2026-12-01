// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { Eraser, Play, RefreshCw, RotateCw, ScrollText, Square, Terminal } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { api, apiJson, apiText } from "@/lib/api";
import type { WorkspaceProcess, WorkspaceService } from "@/lib/api";

type ServiceAction = "start" | "stop" | "restart";

const actionDone: Record<ServiceAction, string> = { start: "Started", stop: "Stopped", restart: "Restarted" };

interface ServicesTabProps {
  workspaceId: string;
  services: WorkspaceService[];
  processes: WorkspaceProcess[];
  loading: boolean;
  onRefresh: () => Promise<void>;
}

export function ServicesTab({ workspaceId, services, processes, loading, onRefresh }: ServicesTabProps) {
  const { toast, toastError } = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [openLog, setOpenLog] = useState<{ kind: "service" | "process"; id: string } | null>(null);
  const [logText, setLogText] = useState("");
  const [logLoading, setLogLoading] = useState(false);
  const [pendingStop, setPendingStop] = useState<WorkspaceProcess | null>(null);

  async function serviceAction(service: string, action: ServiceAction) {
    setBusy(`service:${service}`);
    try {
      const route = api.api.services[":service"][action];
      await apiJson(route.$post({ param: { service }, query: { workspaceId } }));
      toast(`${actionDone[action]} ${service}`, "success");
      await onRefresh();
      if (openLog?.kind === "service" && openLog.id === service) await loadLog(openLog);
    } catch (e) {
      toastError(e, `${action} ${service}`);
    } finally {
      setBusy(null);
    }
  }

  async function loadLog(target: { kind: "service" | "process"; id: string }) {
    setLogLoading(true);
    try {
      setLogText(target.kind === "service"
        ? await apiText(api.api.services[":service"].logs.$get({ param: { service: target.id }, query: { workspaceId } }))
        : await apiText(api.api.processes[":id"].logs.$get({ param: { id: target.id }, query: { workspaceId } })));
    } catch (e) {
      setLogText("");
      toastError(e, "logs");
    } finally {
      setLogLoading(false);
    }
  }

  function toggleLog(kind: "service" | "process", id: string) {
    if (openLog?.kind === kind && openLog.id === id) {
      setOpenLog(null);
      return;
    }
    const target = { kind, id };
    setOpenLog(target);
    setLogText("");
    void loadLog(target);
  }

  async function stopProcess(proc: WorkspaceProcess) {
    try {
      await apiJson(api.api.processes[":id"].stop.$post({ param: { id: proc.id }, query: { workspaceId } }));
      toast("Process stopped", "success");
      await onRefresh();
    } catch (e) {
      toastError(e, "stopping process");
    }
  }

  async function cleanup() {
    setBusy("cleanup");
    try {
      await apiJson(api.api.processes.cleanup.$post({ json: { workspaceId } }));
      toast("Processes cleaned up", "success");
      await onRefresh();
    } catch (e) {
      toastError(e, "cleaning up processes");
    } finally {
      setBusy(null);
    }
  }

  if (loading) return <Skeleton className="h-32 w-full" />;

  const logPanel = (
    <div className="mt-2 rounded-md border bg-muted/30">
      <div className="flex items-center justify-end px-2 pt-1">
        <Button size="icon" variant="ghost" className="h-6 w-6" aria-label="Reload log" onClick={() => { if (openLog) void loadLog(openLog); }}>
          <RefreshCw className="h-3 w-3" />
        </Button>
      </div>
      {logLoading ? <Skeleton className="m-3 h-16" /> : (
        <pre className="text-xs font-mono px-3 pb-3 overflow-auto max-h-[40vh] whitespace-pre-wrap">{logText || "No output."}</pre>
      )}
    </div>
  );

  return (
    <div className="space-y-4">
      {services.length === 0 && processes.length === 0 && (
        <Card>
          <CardContent className="flex flex-col items-center py-8 gap-2">
            <Terminal className="h-8 w-8 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">No services or processes running.</p>
          </CardContent>
        </Card>
      )}

      {services.length > 0 && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">Services ({services.length})</CardTitle>
          </CardHeader>
          <CardContent className="space-y-1">
            {services.map((svc) => {
              const running = svc.status === "running";
              const disabled = busy !== null;
              return (
                <div key={svc.name} className="rounded-md border px-3 py-2 text-sm" data-testid={`service-${svc.name}`}>
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 min-w-0">
                      <Badge variant={running ? "success" : "secondary"} className="text-[10px]">{svc.status}</Badge>
                      <span className="font-medium">{svc.name}</span>
                      <span className="text-xs text-muted-foreground font-mono truncate">
                        {svc.ports.map((p) => `${p.containerPort}${p.hostPort ? `:${p.hostPort}` : ""}`).join(", ")}
                      </span>
                    </div>
                    <div className="flex items-center gap-1">
                      {running ? (
                        <Button size="sm" variant="outline" disabled={disabled} onClick={() => { void serviceAction(svc.name, "stop"); }}>
                          <Square className="h-3 w-3" /> Stop
                        </Button>
                      ) : (
                        <Button size="sm" variant="outline" disabled={disabled} onClick={() => { void serviceAction(svc.name, "start"); }}>
                          <Play className="h-3 w-3" /> Start
                        </Button>
                      )}
                      <Button size="sm" variant="outline" disabled={disabled} onClick={() => { void serviceAction(svc.name, "restart"); }}>
                        <RotateCw className="h-3 w-3" /> Restart
                      </Button>
                      <Button size="sm" variant={openLog?.kind === "service" && openLog.id === svc.name ? "secondary" : "ghost"} onClick={() => toggleLog("service", svc.name)}>
                        <ScrollText className="h-3 w-3" /> Logs
                      </Button>
                    </div>
                  </div>
                  {openLog?.kind === "service" && openLog.id === svc.name && logPanel}
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}

      {processes.length > 0 && (
        <Card>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="text-sm">Processes ({processes.length})</CardTitle>
              <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => { void cleanup(); }}>
                <Eraser className="h-3 w-3" /> {busy === "cleanup" ? "Cleaning..." : "Clean up"}
              </Button>
            </div>
          </CardHeader>
          <CardContent className="space-y-1">
            {processes.map((proc) => (
              <div key={proc.id} className="rounded-md border px-3 py-2 text-sm">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2 min-w-0">
                    <Badge variant={proc.status === "running" ? "success" : "secondary"} className="text-[10px] shrink-0">{proc.status}</Badge>
                    <span className="font-mono font-medium truncate">{proc.cmd}</span>
                  </div>
                  <div className="flex items-center gap-1">
                    <Button size="sm" variant={openLog?.kind === "process" && openLog.id === proc.id ? "secondary" : "ghost"} onClick={() => toggleLog("process", proc.id)}>
                      <ScrollText className="h-3 w-3" /> Logs
                    </Button>
                    {proc.status === "running" && (
                      <Button size="sm" variant="ghost" className="text-destructive" onClick={() => setPendingStop(proc)}>
                        <Square className="h-3 w-3" /> Stop
                      </Button>
                    )}
                  </div>
                </div>
                {openLog?.kind === "process" && openLog.id === proc.id && logPanel}
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      <ConfirmDialog
        open={pendingStop !== null}
        onOpenChange={(open) => { if (!open) setPendingStop(null); }}
        title="Stop process?"
        description={pendingStop ? <span className="font-mono break-all">{pendingStop.cmd}</span> : null}
        confirmLabel="Stop"
        onConfirm={async () => { if (pendingStop) await stopProcess(pendingStop); }}
      />
    </div>
  );
}
