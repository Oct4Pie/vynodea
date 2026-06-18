// SPDX-License-Identifier: Apache-2.0
import { useState, useEffect, useCallback } from "react";
import { ArrowLeft, RefreshCw, Play, Square, Trash2, Copy, GitBranch, GitCommit, GitPullRequest, FileText, Terminal, FolderOpen, Plus, ExternalLink, ScrollText, Package, Globe, Eye, CheckSquare } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { GithubIcon } from "@/components/icons";
import { DiffBlock } from "@/components/workspace/DiffBlock";
import { FilesTab } from "@/components/workspace/FilesTab";
import { TasksTab } from "@/components/workspace/TasksTab";
import { useActionLock } from "@/hooks/use-action-lock";
import { api, apiJson, apiText } from "@/lib/api";
import type {
  DependencyDetection,
  ExecResult,
  GeneralConfig,
  GitBranchResponse,
  PrDraft,
  PreviewRecord,
  Workspace,
  WorkspaceLogResponse,
  WorkspaceProcess,
  WorkspaceService
} from "@/lib/api";
import type { Screen } from "@/App";

type Tab = "overview" | "services" | "dependencies" | "git" | "pr-drafts" | "previews" | "logs" | "tasks" | "files";

interface WorkspaceDetailProps {
  workspaceId: string | null;
  workspaces: Workspace[];
  onRefresh: () => void;
  onNavigate: (screen: Screen, id?: string) => void;
  toastError: (error: unknown, context?: string) => void;
}

export function WorkspaceDetail({ workspaceId, workspaces, onRefresh, onNavigate, toastError }: WorkspaceDetailProps) {
  const [tab, setTab] = useState<Tab>("overview");
  const ws = workspaces.find((w) => w.id === workspaceId);
  const { withLock } = useActionLock();

  const [services, setServices] = useState<WorkspaceService[]>([]);
  const [processes, setProcesses] = useState<WorkspaceProcess[]>([]);
  const [gitStatus, setGitStatus] = useState<string>("");
  const [gitBranch, setGitBranch] = useState<string>("");
  const [gitDiff, setGitDiff] = useState<string>("");
  const [prDrafts, setPrDrafts] = useState<PrDraft[]>([]);
  const [setupLog, setSetupLog] = useState("");
  const [maintLog, setMaintLog] = useState("");
  const [loadingDetail, setLoadingDetail] = useState(true);

  const loadDetail = useCallback(async () => {
    if (!workspaceId) return;
    setLoadingDetail(true);
    try {
      const [s, p, gs, gb, gd, pr, sl, ml] = await Promise.all([
        apiJson<WorkspaceService[]>(api.api.services.$get({ query: { workspaceId } })).catch(() => []),
        apiJson<WorkspaceProcess[]>(api.api.processes.$get({ query: { workspaceId } })).catch(() => []),
        apiText(api.api.workspaces[":id"]["git-status"].$get({ param: { id: workspaceId } })).catch(() => ""),
        apiJson<GitBranchResponse>(api.api.workspaces[":id"]["git-branch"].$get({ param: { id: workspaceId } })).catch(() => ({ current: null, branches: [], detached: false })),
        apiText(api.api.workspaces[":id"].diff.$get({ param: { id: workspaceId } })).catch(() => ""),
        apiJson<PrDraft[]>(api.api["pr-drafts"].$get({ query: { workspaceId } })).catch(() => []),
        apiJson<WorkspaceLogResponse>(api.api.workspaces[":id"].setup.log.$get({ param: { id: workspaceId } })).catch(() => ({ workspaceId, content: "" })),
        apiJson<WorkspaceLogResponse>(api.api.workspaces[":id"].maintenance.log.$get({ param: { id: workspaceId } })).catch(() => ({ workspaceId, content: "" })),
      ]);
      setServices(s);
      setProcesses(p);
      setGitStatus(gs);
      setGitBranch(gb.current ?? "");
      setGitDiff(gd);
      setPrDrafts(pr);
      setSetupLog(sl.content);
      setMaintLog(ml.content);
    } catch (e) { toastError(e, `workspace "${workspaceId}" details`); }
    finally { setLoadingDetail(false); }
  }, [toastError, workspaceId]);

  useEffect(() => { void loadDetail(); }, [loadDetail]);

  if (!ws) {
    return (
      <div className="flex flex-col items-center justify-center h-64 gap-4">
        <FolderOpen className="h-10 w-10 text-muted-foreground" />
        <p className="text-muted-foreground">Workspace not found.</p>
        <Button variant="outline" onClick={() => onNavigate("workspaces")}>Back to Workspaces</Button>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Top bar — like Codex task header */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <Button variant="ghost" size="icon" className="h-8 w-8 shrink-0" onClick={() => onNavigate("workspaces")}>
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <div className="min-w-0">
            <h2 className="text-lg font-bold truncate">{ws.name}</h2>
            <div className="flex items-center gap-2 text-xs text-muted-foreground mt-0.5">
              <Badge variant={ws.status === "running" ? "success" : ws.status === "error" ? "destructive" : "secondary"} className="text-[10px]">
                {ws.status}
              </Badge>
              {gitBranch && (
                <>
                  <span>·</span>
                  <GitBranch className="h-3 w-3" />
                  <span className="font-mono">{gitBranch}</span>
                </>
              )}
              {ws.source && (
                <>
                  <span>·</span>
                  <GithubIcon className="h-3 w-3" />
                  <span className="font-mono">{ws.source.fullName}</span>
                </>
              )}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {ws.status !== "running" ? (
            <Button size="sm" variant="default" onClick={() => void withLock(`workspace:${ws.id}:start`, async () => {
              await apiJson<unknown>(api.api.workspaces[":id"].start.$post({ param: { id: ws.id } }));
              onRefresh();
            }).catch((e) => toastError(e, "starting workspace"))}>
              <Play className="h-3.5 w-3.5 mr-1.5" /> Start
            </Button>
          ) : (
            <Button size="sm" variant="outline" onClick={() => void withLock(`workspace:${ws.id}:stop`, async () => {
              await apiJson<unknown>(api.api.workspaces[":id"].stop.$post({ param: { id: ws.id } }));
              onRefresh();
            }).catch((e) => toastError(e, "stopping workspace"))}>
              <Square className="h-3.5 w-3.5 mr-1.5" /> Stop
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={() => void withLock(`workspace:${ws.id}:refresh`, loadDetail).catch((e) => toastError(e, "refreshing workspace"))}>
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
          <Button size="sm" variant="ghost" className="text-destructive" onClick={() => void withLock(`workspace:${ws.id}:delete`, async () => {
            await apiJson<unknown>(api.api.workspaces[":id"].$delete({ param: { id: ws.id } }));
            onNavigate("workspaces");
          }).catch((e) => toastError(e, "deleting workspace"))}>
            <Trash2 className="h-3.5 w-3.5" />
          </Button>
        </div>
      </div>

      {/* Tab bar — like Codex tabs */}
      <div className="flex items-center gap-1 border-b">
        <TabButton active={tab === "overview"} onClick={() => setTab("overview")} icon={<FileText className="h-3.5 w-3.5" />}>Overview</TabButton>
        <TabButton active={tab === "services"} onClick={() => setTab("services")} icon={<Terminal className="h-3.5 w-3.5" />}>Services</TabButton>
        <TabButton active={tab === "dependencies"} onClick={() => setTab("dependencies")} icon={<Package className="h-3.5 w-3.5" />}>Deps</TabButton>
        <TabButton active={tab === "git"} onClick={() => setTab("git")} icon={<GitCommit className="h-3.5 w-3.5" />}>Git</TabButton>
        <TabButton active={tab === "pr-drafts"} onClick={() => setTab("pr-drafts")} icon={<GitPullRequest className="h-3.5 w-3.5" />}>PR Drafts</TabButton>
        <TabButton active={tab === "previews"} onClick={() => setTab("previews")} icon={<Eye className="h-3.5 w-3.5" />}>Previews</TabButton>
        <TabButton active={tab === "logs"} onClick={() => setTab("logs")} icon={<ScrollText className="h-3.5 w-3.5" />}>Logs</TabButton>
        <TabButton active={tab === "tasks"} onClick={() => setTab("tasks")} icon={<CheckSquare className="h-3.5 w-3.5" />}>Tasks</TabButton>
        <TabButton active={tab === "files"} onClick={() => setTab("files")} icon={<FolderOpen className="h-3.5 w-3.5" />}>Files</TabButton>
      </div>

      {/* Tab content */}
      {tab === "overview" && <OverviewTab ws={ws} services={services} processes={processes} />}
      {tab === "services" && <ServicesTab services={services} processes={processes} loading={loadingDetail} />}
      {tab === "dependencies" && <DependenciesTab workspaceId={ws.id} toastError={toastError} />}
      {tab === "git" && <GitTab workspaceId={ws.id} gitStatus={gitStatus} gitDiff={gitDiff} loading={loadingDetail} onRefresh={loadDetail} toastError={toastError} />}
      {tab === "pr-drafts" && <PrDraftsTab workspaceId={ws.id} prDrafts={prDrafts} loading={loadingDetail} onRefresh={loadDetail} toastError={toastError} />}
      {tab === "previews" && <PreviewsTab workspaceId={ws.id} toastError={toastError} />}
      {tab === "logs" && <LogsTab setupLog={setupLog} maintLog={maintLog} loading={loadingDetail} />}
      {tab === "tasks" && <TasksTab workspaceId={ws.id} toastError={toastError} />}
      {tab === "files" && <FilesTab workspaceId={ws.id} />}
    </div>
  );
}

function TabButton({ active, onClick, icon, children }: { active: boolean; onClick: () => void; icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex items-center gap-1.5 px-3 py-2 text-sm font-medium border-b-2 transition-colors -mb-[1px] ${
        active
          ? "border-primary text-primary"
          : "border-transparent text-muted-foreground hover:text-foreground hover:border-border"
      }`}
    >
      {icon}
      {children}
    </button>
  );
}

// ─── Overview Tab ────────────────────────────────────────────────────────────

function OverviewTab({ ws, services, processes }: { ws: Workspace; services: WorkspaceService[]; processes: WorkspaceProcess[] }) {
  return (
    <div className="grid grid-cols-2 gap-4">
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
          <DetailRow label="Running processes">{processes.filter(p => p.status === "running").length}</DetailRow>
        </CardContent>
      </Card>

      {/* Source info */}
      {ws.source && (
        <Card className="col-span-2">
          <CardHeader className="pb-2">
            <CardTitle className="text-sm flex items-center gap-2">
              <GithubIcon className="h-3.5 w-3.5" />
              Source
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <DetailRow label="Repository" value={ws.source.fullName} mono />
            <DetailRow label="Branch" value={ws.source.targetBranch} mono />
            <DetailRow label="Type" value={ws.source.kind} />
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function DetailRow({ label, value, mono, children }: { label: string; value?: string; mono?: boolean; children?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between">
      <span className="text-muted-foreground">{label}</span>
      {children ?? <span className={`font-medium text-xs ${mono ? "font-mono" : ""}`}>{value ?? "—"}</span>}
    </div>
  );
}

// ─── Services Tab ────────────────────────────────────────────────────────────

function ServicesTab({ services, processes, loading }: { services: WorkspaceService[]; processes: WorkspaceProcess[]; loading: boolean }) {
  if (loading) return <Skeleton className="h-32 w-full" />;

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
            {services.map((svc) => (
              <div key={svc.name} className="flex items-center justify-between rounded-md border px-3 py-2 text-sm">
                <div className="flex items-center gap-2">
                  <Badge variant={svc.status === "running" ? "success" : "secondary"} className="text-[10px]">{svc.status}</Badge>
                  <span className="font-medium">{svc.name}</span>
                </div>
                <span className="text-xs text-muted-foreground font-mono">
                  {svc.ports?.map(p => `${p.containerPort}${p.hostPort ? `:${p.hostPort}` : ""}`).join(", ")}
                </span>
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      {processes.length > 0 && (
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">Processes ({processes.length})</CardTitle>
          </CardHeader>
          <CardContent className="space-y-1">
            {processes.map((proc) => (
              <div key={proc.id} className="flex items-center justify-between rounded-md border px-3 py-2 text-sm">
                <div className="flex items-center gap-2 min-w-0">
                  <Badge variant={proc.status === "running" ? "success" : "secondary"} className="text-[10px] shrink-0">{proc.status}</Badge>
                  <span className="font-mono font-medium truncate">{proc.cmd}</span>
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

// ─── Git Tab — like Codex diff panel ─────────────────────────────────────────

function GitTab({ workspaceId, gitStatus, gitDiff, loading, onRefresh, toastError }: { workspaceId: string; gitStatus: string; gitDiff: string; loading: boolean; onRefresh: () => void; toastError: (error: unknown, context?: string) => void }) {
  const [message, setMessage] = useState("");
  const [committing, setCommitting] = useState(false);
  const [showPrForm, setShowPrForm] = useState(false);
  const [prTitle, setPrTitle] = useState("");
  const [prTargetBranch, setPrTargetBranch] = useState("");
  const [creating, setCreating] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [diffDisplay, setDiffDisplay] = useState<GeneralConfig["diffDisplay"]>("unified");

  useEffect(() => {
    void (async () => {
      try {
        const general = await apiJson<GeneralConfig>(api.api.config.general.$get());
        setDiffDisplay(general.diffDisplay);
      } catch {
        setDiffDisplay("unified");
      }
    })();
  }, []);

  async function createDraftFromDiff() {
    if (!prTitle) return;
    setCreating(true);
    try {
      await apiJson<unknown>(api.api["pr-drafts"].$post({
        json: { workspaceId, title: prTitle, targetBranch: prTargetBranch || undefined }
      }));
      setPrTitle("");
      setPrTargetBranch("");
      setShowPrForm(false);
      onRefresh();
    } catch (e) { toastError(e, "creating PR draft"); }
    finally { setCreating(false); }
  }

  async function copyToClipboard(text: string, label: string) {
    await navigator.clipboard.writeText(text);
    setCopied(label);
    setTimeout(() => setCopied(null), 2000);
  }

  async function doCommit() {
    if (!message) return;
    setCommitting(true);
    try {
      await apiJson<unknown>(api.api.workspaces[":id"]["git-commit"].$post({
        param: { id: workspaceId },
        json: { message, includeUntracked: true }
      }));
      setMessage("");
      onRefresh();
    } catch (e) { toastError(e, "committing"); }
    finally { setCommitting(false); }
  }

  // Parse git status into sections
  const parseStatus = (raw: string) => {
    const lines = raw.split("\n").filter(Boolean);
    let branch = "";
    const staged: string[] = [];
    const modified: string[] = [];
    const untracked: string[] = [];
    const deleted: string[] = [];
    let section: "staged" | "modified" | "untracked" | "deleted" | null = null;

    for (const line of lines) {
      if (line.startsWith("On branch ")) { branch = line.replace("On branch ", ""); continue; }
      if (line.includes("Changes to be committed:")) { section = "staged"; continue; }
      if (line.includes("Changes not staged for commit:")) { section = "modified"; continue; }
      if (line.includes("Untracked files:")) { section = "untracked"; continue; }
      if (line.includes("deleted:")) { section = "deleted"; continue; }
      if (section && line.trim()) {
        const file = line.trim().replace(/^(?:modified:|new file:|deleted:)\s*/, "").trim();
        if (file && !file.startsWith("(")) {
          if (section === "staged") staged.push(file);
          else if (section === "modified") modified.push(file);
          else if (section === "untracked") untracked.push(file);
          else if (section === "deleted") deleted.push(file);
        }
      }
    }
    return { branch, staged, modified, untracked, deleted };
  };

  const parsed = parseStatus(gitStatus);
  const totalChanges = parsed.staged.length + parsed.modified.length + parsed.untracked.length + parsed.deleted.length;

  if (loading) return <Skeleton className="h-64 w-full" />;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[1fr_300px] gap-4">
      {/* Left: Diff content */}
      <div className="space-y-4">
        {totalChanges > 0 && (
          <Card>
            <CardHeader className="pb-3">
              <div className="flex items-center justify-between flex-wrap gap-2">
                <CardTitle className="text-sm flex items-center gap-2">
                  <GitCommit className="h-3.5 w-3.5" />
                  {totalChanges} changed file{totalChanges !== 1 ? "s" : ""}
                </CardTitle>
                <div className="flex items-center gap-1">
                  <Button size="sm" onClick={() => setShowPrForm(!showPrForm)} disabled={committing}>
                    <GitPullRequest className="h-3.5 w-3.5 mr-1.5" />
                    Create PR
                  </Button>
                  <div className="relative">
                    <Button size="sm" variant="ghost" className="px-1.5" onClick={() => setMenuOpen(!menuOpen)}>
                      <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M6 9l6 6 6-6" />
                      </svg>
                    </Button>
                    {menuOpen && (
                      <>
                        <div className="fixed inset-0 z-10" onClick={() => setMenuOpen(false)} />
                        <div className="absolute right-0 top-full mt-1 z-20 w-48 rounded-md border bg-popover shadow-md">
                          <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-sm hover:bg-accent rounded-t-md" onClick={() => { setMenuOpen(false); setShowPrForm(true); }}>
                            <GitPullRequest className="h-3.5 w-3.5" /> Create PR draft
                          </button>
                          <div className="h-px bg-border mx-2" />
                          <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-sm hover:bg-accent" onClick={() => { setMenuOpen(false); void copyToClipboard(gitDiff, "git apply"); }}>
                            <Copy className="h-3.5 w-3.5" /> {copied === "git apply" ? "Copied!" : "Copy git apply"}
                          </button>
                          <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-sm hover:bg-accent rounded-b-md" onClick={() => { setMenuOpen(false); void copyToClipboard(gitDiff, "diff"); }}>
                            <Copy className="h-3.5 w-3.5" /> {copied === "diff" ? "Copied!" : "Copy patch"}
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                </div>
              </div>
            </CardHeader>
            {showPrForm && (
              <CardContent className="space-y-3 pt-0">
                <Input placeholder="PR title" value={prTitle} onChange={e => setPrTitle(e.target.value)} />
                <Input placeholder="Target branch (optional)" value={prTargetBranch} onChange={e => setPrTargetBranch(e.target.value)} />
                <div className="flex gap-2">
                  <Button size="sm" onClick={createDraftFromDiff} disabled={creating || !prTitle}>{creating ? "Creating..." : "Create PR draft"}</Button>
                  <Button size="sm" variant="outline" onClick={() => setShowPrForm(false)}>Cancel</Button>
                </div>
              </CardContent>
            )}
            {!showPrForm && (
              <CardContent className="space-y-2 pt-0">
                <div className="flex gap-2">
                  <Input placeholder="Commit message" value={message} onChange={e => setMessage(e.target.value)} className="text-sm" />
                  <Button size="sm" variant="outline" onClick={doCommit} disabled={committing || !message}>
                    {committing ? "Committing..." : "Commit"}
                  </Button>
                </div>
              </CardContent>
            )}
          </Card>
        )}

        {gitDiff ? (
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm">Diff</CardTitle>
            </CardHeader>
            <CardContent>
              <DiffBlock diff={gitDiff} display={diffDisplay} />
            </CardContent>
          </Card>
        ) : totalChanges === 0 ? (
          <Card>
            <CardContent className="flex flex-col items-center py-8 gap-2">
              <GitCommit className="h-8 w-8 text-muted-foreground" />
              <p className="text-sm text-muted-foreground">Working tree clean. No changes to show.</p>
            </CardContent>
          </Card>
        ) : null}
      </div>

      {/* Right: File list — like Codex sidebar */}
      <div className="space-y-3">
        {totalChanges > 0 && (
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm flex items-center justify-between">
                Files
                <Badge variant="secondary" className="text-[10px]">{totalChanges}</Badge>
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-0.5 max-h-[60vh] overflow-y-auto">
              {parsed.staged.map((f) => (
                <FileRow key={f} path={f} type="staged" />
              ))}
              {parsed.modified.map((f) => (
                <FileRow key={f} path={f} type="modified" />
              ))}
              {parsed.untracked.map((f) => (
                <FileRow key={f} path={f} type="untracked" />
              ))}
              {parsed.deleted.map((f) => (
                <FileRow key={f} path={f} type="deleted" />
              ))}
            </CardContent>
          </Card>
        )}

        {parsed.branch && (
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm">Branch</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="flex items-center gap-2 text-sm">
                <GitBranch className="h-3.5 w-3.5 text-muted-foreground" />
                <span className="font-mono font-medium">{parsed.branch}</span>
              </div>
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}

function FileRow({ path, type }: { path: string; type: "staged" | "modified" | "untracked" | "deleted" }) {
  const colors: Record<string, string> = {
    staged: "text-emerald-600",
    modified: "text-amber-600",
    untracked: "text-muted-foreground",
    deleted: "text-destructive"
  };
  const badges: Record<string, string> = {
    staged: "✓",
    modified: "M",
    untracked: "?",
    deleted: "D"
  };
  return (
    <div className="flex items-center gap-2 rounded px-2 py-1 text-xs hover:bg-muted/50 transition-colors">
      <span className={`font-mono font-bold w-4 text-center shrink-0 ${colors[type]}`}>{badges[type]}</span>
      <span className="font-mono truncate">{path}</span>
    </div>
  );
}

// ─── PR Drafts Tab — like Codex PR creation ──────────────────────────────────

function PrDraftsTab({ workspaceId, prDrafts, loading, onRefresh, toastError }: { workspaceId: string; prDrafts: PrDraft[]; loading: boolean; onRefresh: () => void; toastError: (error: unknown, context?: string) => void }) {
  const [showCreate, setShowCreate] = useState(false);
  const [title, setTitle] = useState("");
  const [targetBranch, setTargetBranch] = useState("");
  const [creating, setCreating] = useState(false);

  async function createDraft() {
    if (!title) return;
    setCreating(true);
    try {
      await apiJson<unknown>(api.api["pr-drafts"].$post({
        json: { workspaceId, title, targetBranch: targetBranch || undefined }
      }));
      setTitle("");
      setTargetBranch("");
      setShowCreate(false);
      onRefresh();
    } catch (e) { toastError(e, "creating PR draft"); }
    finally { setCreating(false); }
  }

  async function publishDraft(draftId: string) {
    try {
      await apiJson<unknown>(api.api["pr-drafts"][":id"].publish.$post({ param: { id: draftId } }));
      onRefresh();
    } catch (e) { toastError(e, "publishing PR"); }
  }

  async function deleteDraft(draftId: string) {
    try {
      await api.api["pr-drafts"][":id"].$delete({ param: { id: draftId } });
      onRefresh();
    } catch (e) { toastError(e, "deleting PR draft"); }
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
            <Input
              placeholder="PR title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
            <Input
              placeholder="Target branch (optional)"
              value={targetBranch}
              onChange={(e) => setTargetBranch(e.target.value)}
            />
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

      {/* Draft list — like Codex task list */}
      {prDrafts.map((draft) => (
        <Card key={draft.id}>
          <CardHeader className="pb-2">
            <div className="flex items-center justify-between">
              <div className="min-w-0">
                <CardTitle className="text-sm truncate">{draft.title}</CardTitle>
                <CardDescription className="flex items-center gap-2 mt-1 text-xs">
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
                      <span className="font-mono">{draft.branchName}</span>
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
              {draft.status !== "published" && (
                <Button size="sm" variant="default" onClick={() => publishDraft(draft.id)}>
                  <ExternalLink className="h-3 w-3 mr-1" /> Publish
                </Button>
              )}
              <Button size="sm" variant="ghost" className="text-destructive" onClick={() => deleteDraft(draft.id)}>
                <Trash2 className="h-3 w-3" />
              </Button>
            </div>
          </CardContent>
        </Card>
      ))}
    </div>
  );
}

// ─── Logs Tab — like Codex work logs ────────────────────────────────────────

function LogsTab({ setupLog, maintLog, loading }: { setupLog: string; maintLog: string; loading: boolean }) {
  const [logType, setLogType] = useState<"setup" | "maintenance">("setup");

  if (loading) return <Skeleton className="h-64 w-full" />;

  const currentLog = logType === "setup" ? setupLog : maintLog;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Button
          size="sm"
          variant={logType === "setup" ? "default" : "outline"}
          onClick={() => setLogType("setup")}
        >
          Setup log
        </Button>
        <Button
          size="sm"
          variant={logType === "maintenance" ? "default" : "outline"}
          onClick={() => setLogType("maintenance")}
        >
          Maintenance log
        </Button>
      </div>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm flex items-center gap-2">
            <ScrollText className="h-3.5 w-3.5" />
            {logType === "setup" ? "Setup script" : "Maintenance script"} output
          </CardTitle>
        </CardHeader>
        <CardContent>
          {currentLog ? (
            <pre className="text-xs font-mono bg-muted/30 rounded-md p-3 overflow-auto max-h-[60vh] whitespace-pre-wrap">
              {currentLog}
            </pre>
          ) : (
            <div className="flex flex-col items-center py-8 gap-2">
              <ScrollText className="h-8 w-8 text-muted-foreground" />
              <p className="text-sm text-muted-foreground">
                No {logType} logs yet. Run the {logType} script to see output.
              </p>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

// ─── Dependencies Tab — like Codex environments/deps ────────────────────────

function DependenciesTab({ workspaceId, toastError }: { workspaceId: string; toastError: (error: unknown, context?: string) => void }) {
  const [deps, setDeps] = useState<{ packageManager: string; evidence: string[]; availableOnPath: boolean; recommendedCommand?: string; scripts?: string[] } | null>(null);
  const [loading, setLoading] = useState(true);
  const [pkgName, setPkgName] = useState("");
  const [adding, setAdding] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [scriptName, setScriptName] = useState("");
  const [scriptOutput, setScriptOutput] = useState("");
  const [runningScript, setRunningScript] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = await apiJson<DependencyDetection>(api.api.workspaces[":id"].dependencies.$get({ param: { id: workspaceId } }));
      setDeps(d);
    } catch (e) { toastError(e, "dependencies"); setDeps(null); }
    finally { setLoading(false); }
  }, [workspaceId, toastError]);

  useEffect(() => { void load(); }, [load]);

  async function doInstall() {
    setInstalling(true);
    setScriptOutput("");
    try {
      const r = await apiJson<ExecResult>(api.api.workspaces[":id"].dependencies.install.$post({ param: { id: workspaceId }, json: {} }));
      setScriptOutput(r.stdout + (r.stderr ? "\n" + r.stderr : ""));
      await load();
    } catch (e: unknown) { setScriptOutput(String(e)); toastError(e, "installing dependencies"); }
    finally { setInstalling(false); }
  }

  async function doAdd() {
    if (!pkgName) return;
    setAdding(true);
    setScriptOutput("");
    try {
      const r = await apiJson<ExecResult>(api.api.workspaces[":id"].dependencies.add.$post({ param: { id: workspaceId }, json: { name: pkgName } }));
      setScriptOutput(r.stdout + (r.stderr ? "\n" + r.stderr : ""));
      setPkgName("");
    } catch (e: unknown) { setScriptOutput(String(e)); toastError(e, "adding dependency"); }
    finally { setAdding(false); }
  }

  async function doRunScript(selectedScript = scriptName) {
    if (!selectedScript) return;
    setRunningScript(true);
    setScriptName(selectedScript);
    setScriptOutput("");
    try {
      const r = await apiJson<ExecResult>(api.api.workspaces[":id"].scripts.run.$post({ param: { id: workspaceId }, json: { script: selectedScript } }));
      setScriptOutput(r.stdout + (r.stderr ? "\n" + r.stderr : ""));
    } catch (e: unknown) { setScriptOutput(String(e)); toastError(e, "running script"); }
    finally { setRunningScript(false); }
  }

  if (loading) return <Skeleton className="h-64 w-full" />;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-4">
      {/* Left: Output */}
      <div className="space-y-4">
        {deps ? (
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm flex items-center gap-2">
                <Package className="h-3.5 w-3.5" />
                Package manager
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              <div className="flex items-center gap-2">
                <span className="font-mono font-bold text-lg">{deps.packageManager}</span>
                <Badge variant={deps.availableOnPath ? "success" : "destructive"} className="text-[10px]">
                  {deps.availableOnPath ? "Available" : "Not found"}
                </Badge>
              </div>
              {deps.recommendedCommand && (
                <div className="rounded-md bg-muted/50 p-2">
                  <code className="text-xs font-mono">{deps.recommendedCommand}</code>
                </div>
              )}
              <div className="flex gap-2">
                <Button size="sm" onClick={doInstall} disabled={installing || !deps.availableOnPath}>
                  {installing ? "Installing..." : "Install dependencies"}
                </Button>
              </div>
            </CardContent>
          </Card>
        ) : (
          <Card>
            <CardContent className="flex flex-col items-center py-8 gap-2">
              <Package className="h-8 w-8 text-muted-foreground" />
              <p className="text-sm text-muted-foreground">
                Start the workspace to detect dependencies.
              </p>
            </CardContent>
          </Card>
        )}

        {scriptOutput && (
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm">Output</CardTitle>
            </CardHeader>
            <CardContent>
              <pre className="text-xs font-mono bg-muted/30 rounded-md p-3 overflow-auto max-h-[40vh] whitespace-pre-wrap">
                {scriptOutput}
              </pre>
            </CardContent>
          </Card>
        )}
      </div>

      {/* Right: Actions */}
      <div className="space-y-3">
        <Card>
          <CardHeader className="pb-2">
            <CardTitle className="text-sm">Add dependency</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            <Input
              placeholder="package name"
              value={pkgName}
              onChange={(e) => setPkgName(e.target.value)}
              className="text-sm"
            />
            <Button size="sm" onClick={doAdd} disabled={adding || !pkgName || !deps?.availableOnPath} className="w-full">
              {adding ? "Adding..." : "Add"}
            </Button>
          </CardContent>
        </Card>

        {deps?.scripts && deps.scripts.length > 0 && (
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm flex items-center justify-between">
                Scripts
                <Badge variant="secondary" className="text-[10px]">{deps.scripts.length}</Badge>
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              <div className="space-y-1 max-h-[200px] overflow-y-auto">
                {deps.scripts.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => { void doRunScript(s); }}
                    className="flex items-center justify-between w-full rounded px-2 py-1 text-xs font-mono hover:bg-muted/50 transition-colors text-left"
                  >
                    <span className="truncate">{s}</span>
                    <Play className="h-3 w-3 shrink-0 text-muted-foreground" />
                  </button>
                ))}
              </div>
              {scriptName && (
                <Button size="sm" onClick={() => { void doRunScript(); }} disabled={runningScript} className="w-full mt-2">
                  {runningScript ? "Running..." : `Run ${scriptName}`}
                </Button>
              )}
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}

// ─── Previews Tab ───────────────────────────────────────────────────────────

function PreviewsTab({ workspaceId, toastError }: { workspaceId: string; toastError: (error: unknown, context?: string) => void }) {
  const [previews, setPreviews] = useState<PreviewRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [port, setPort] = useState("");
  const [opening, setOpening] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try { setPreviews(await apiJson<PreviewRecord[]>(api.api.previews.$get({ query: { workspaceId } }))); } catch (e) { toastError(e, "previews"); }
    finally { setLoading(false); }
  }, [workspaceId, toastError]);

  useEffect(() => { void load(); }, [load]);

  async function openPreview() {
    if (!port) return;
    setOpening(true);
    try { await apiJson<unknown>(api.api.previews.open.$post({ json: { port: parseInt(port, 10), workspaceId } })); setPort(""); await load(); } catch (e) { toastError(e, "opening preview"); }
    finally { setOpening(false); }
  }

  async function closePreview(id: string) {
    try { await api.api.previews[":id"].close.$post({ param: { id }, query: { workspaceId } }); await load(); } catch (e) { toastError(e, "closing preview"); }
  }

  if (loading) return <Skeleton className="h-32 w-full" />;

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[1fr_280px] gap-4">
      <div className="space-y-4">
        {previews.length === 0 ? (
          <Card><CardContent className="flex flex-col items-center py-8 gap-2"><Eye className="h-8 w-8 text-muted-foreground" /><p className="text-sm text-muted-foreground">No active previews.</p></CardContent></Card>
        ) : (
          previews.map((p, i) => (
            <Card key={i}>
              <CardHeader className="pb-2"><div className="flex items-center justify-between"><div><CardTitle className="text-sm flex items-center gap-2"><Globe className="h-3.5 w-3.5" />Port {p.port ?? "?"}</CardTitle><CardDescription className="flex items-center gap-2 mt-1 text-xs"><Badge variant={p.status === "open" ? "success" : "secondary"} className="text-[10px]">{p.status ?? "unknown"}</Badge>{p.url ? <span className="font-mono">{p.url}</span> : null}</CardDescription></div><Button size="sm" variant="ghost" className="text-destructive" onClick={() => { void closePreview(p.id ?? ""); }}><Trash2 className="h-3.5 w-3.5" /></Button></div></CardHeader>
              {Boolean(p.url) && <CardContent className="pt-0"><Button size="sm" variant="outline" asChild><a href={p.url} target="_blank" rel="noopener noreferrer"><ExternalLink className="h-3 w-3 mr-1" />Open</a></Button></CardContent>}
            </Card>
          ))
        )}
      </div>
      <div className="space-y-3">
        <Card><CardHeader className="pb-2"><CardTitle className="text-sm">Open preview</CardTitle></CardHeader><CardContent className="space-y-2"><Input placeholder="Port number" type="number" value={port} onChange={e => setPort(e.target.value)} className="text-sm" /><Button size="sm" onClick={() => { void openPreview(); }} disabled={opening || !port} className="w-full">{opening ? "Opening..." : "Open port"}</Button></CardContent></Card>
      </div>
    </div>
  );
}
