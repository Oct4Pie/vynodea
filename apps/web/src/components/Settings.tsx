// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState } from "react";
import {
  Sun, Moon, Server, Cloud, Shield, Monitor, Key,
  Globe, Package, Image, Boxes, HardDrive, Trash2, GitBranch, FileDiff, RefreshCw
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import { Input } from "@/components/ui/input";
import { GithubIcon } from "@/components/icons";
import { api, apiJson } from "@/lib/api";
import type {
  GeneralConfig,
  GitHubStatus,
  RuntimeConfig,
  RuntimeImagePreset,
  RuntimeOrphanResource,
  RuntimeOrphanResources,
  SetupCache,
  SetupPackagePreset,
  SetupScriptTemplate
} from "@/lib/api";

type SettingsTab = "general" | "cloud" | "github" | "runtime" | "security";
type DiffDisplay = GeneralConfig["diffDisplay"];
type ApprovalRiskThreshold = RuntimeConfig["approvalRiskThreshold"];
type RuntimeSubTab = "images" | "packages" | "scripts" | "caches" | "orphans";

const runtimeSubTabs: RuntimeSubTab[] = ["images", "packages", "scripts", "caches", "orphans"];

interface SettingsProps { initialTab?: string | null; darkMode: boolean; onToggleDarkMode: () => void; }

function isSettingsTab(value: string | null | undefined): value is SettingsTab {
  return value === "general" || value === "cloud" || value === "github" || value === "runtime" || value === "security";
}

function diffDisplayFromValue(value: string): DiffDisplay {
  return value === "split" ? "split" : "unified";
}

function approvalRiskThresholdFromValue(value: string): ApprovalRiskThreshold {
  switch (value) {
    case "blocked":
      return "blocked";
    case "high":
      return "high";
    case "medium":
      return "medium";
    default:
      return "never";
  }
}

export function Settings({ initialTab, darkMode, onToggleDarkMode }: SettingsProps) {
  const [tab, setTab] = useState<SettingsTab>(isSettingsTab(initialTab) ? initialTab : "general");
  const [config, setConfig] = useState<RuntimeConfig | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    void (async () => {
      try { setConfig(await apiJson<RuntimeConfig>(api.api.config.$get())); } catch { /* */ }
      finally { setLoading(false); }
    })();
  }, []);

  useEffect(() => {
    if (isSettingsTab(initialTab)) setTab(initialTab);
  }, [initialTab]);

  if (loading) return <div className="space-y-4 p-1"><Skeleton className="h-8 w-40" /><div className="flex gap-6"><Skeleton className="h-64 w-40" /><Skeleton className="h-64 flex-1" /></div></div>;

  return (
    <div className="space-y-6">
      <div><h2 className="text-2xl font-bold">Settings</h2><p className="text-sm text-muted-foreground mt-1">Manage your Vynodea runtime.</p></div>
      <div className="flex gap-8">
        <nav className="w-44 shrink-0 space-y-1">
          <TabBtn active={tab === "general"} onClick={() => setTab("general")} icon={<Monitor className="h-4 w-4" />}>General</TabBtn>
          <TabBtn active={tab === "cloud"} onClick={() => setTab("cloud")} icon={<Cloud className="h-4 w-4" />}>Remote</TabBtn>
          <TabBtn active={tab === "github"} onClick={() => setTab("github")} icon={<GithubIcon className="h-4 w-4" />}>GitHub</TabBtn>
          <TabBtn active={tab === "runtime"} onClick={() => setTab("runtime")} icon={<Boxes className="h-4 w-4" />}>Runtime</TabBtn>
          <TabBtn active={tab === "security"} onClick={() => setTab("security")} icon={<Shield className="h-4 w-4" />}>Security</TabBtn>
        </nav>
        <div className="flex-1 min-w-0 space-y-6">
          {tab === "general" && <GeneralTab config={config} darkMode={darkMode} onToggleDarkMode={onToggleDarkMode} />}
          {tab === "cloud" && <CloudTab config={config} />}
          {tab === "github" && <GitHubTab />}
          {tab === "runtime" && <RuntimeTab />}
          {tab === "security" && <SecurityTab config={config} />}
        </div>
      </div>
    </div>
  );
}

function TabBtn({ active, onClick, icon, children }: { active: boolean; onClick: () => void; icon: React.ReactNode; children: React.ReactNode }) {
  return <button type="button" onClick={onClick} className={`flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors ${active ? "bg-accent text-accent-foreground" : "text-muted-foreground hover:bg-accent/50 hover:text-foreground"}`}>{icon}{children}</button>;
}

function Row({ label, value, mono, children }: { label: string; value?: string | null; mono?: boolean; children?: React.ReactNode }) {
  return <div className="flex items-center justify-between text-sm"><span className="text-muted-foreground">{label}</span>{children ?? <span className={`font-medium ${mono ? "font-mono text-xs" : ""}`}>{value || "—"}</span>}</div>;
}

// ─── General ─────────────────────────────────────────────────────────────────

function GeneralTab({ config, darkMode, onToggleDarkMode }: { config: RuntimeConfig | null; darkMode: boolean; onToggleDarkMode: () => void }) {
  const [branchFormat, setBranchFormat] = useState("vynodea/{name}");
  const [diffDisplay, setDiffDisplay] = useState<DiffDisplay>("unified");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        const g = await apiJson<GeneralConfig>(api.api.config.general.$get());
        if (g.branchFormat) setBranchFormat(g.branchFormat);
        if (g.diffDisplay) setDiffDisplay(g.diffDisplay);
      } catch { /* */ }
    })();
  }, []);

  async function save() {
    setSaving(true);
    try {
      await apiJson<unknown>(api.api.config.general.$post({ json: { branchFormat, diffDisplay } }));
    } catch { /* */ }
    finally { setSaving(false); }
  }

  return <div className="space-y-6">
    <div><h3 className="text-lg font-semibold">General</h3><p className="text-sm text-muted-foreground">Appearance, runtime, and agent behavior settings.</p></div>
    <Card><CardHeader><CardTitle className="text-base flex items-center gap-2">{darkMode ? <Moon className="h-4 w-4" /> : <Sun className="h-4 w-4" />}Appearance</CardTitle><CardDescription>Toggle between light and dark mode.</CardDescription></CardHeader><CardContent><div className="flex items-center justify-between"><span className="text-sm">Theme</span><Button variant="outline" size="sm" onClick={onToggleDarkMode}>Switch to {darkMode ? "light" : "dark"}</Button></div></CardContent></Card>
    <Card><CardHeader><CardTitle className="text-base flex items-center gap-2"><GitBranch className="h-4 w-4" />Branch format</CardTitle><CardDescription>Template for workspace branch names. Available variables: &#123;name&#125;, &#123;date&#125;, &#123;time&#125;.</CardDescription></CardHeader><CardContent className="space-y-3"><div className="flex gap-2"><Input value={branchFormat} onChange={e => setBranchFormat(e.target.value)} className="max-w-xs font-mono text-sm" placeholder="vynodea/{name}" /><Button size="sm" onClick={save} disabled={saving}>{saving ? "Saving..." : "Save"}</Button></div><p className="text-xs text-muted-foreground">Example: <code className="bg-muted px-1 rounded text-xs">vynodea/unit-tests</code></p></CardContent></Card>
    <Card><CardHeader><CardTitle className="text-base flex items-center gap-2"><FileDiff className="h-4 w-4" />Diff display</CardTitle><CardDescription>How diffs appear in the Git tab.</CardDescription></CardHeader><CardContent className="flex items-center gap-2"><select value={diffDisplay} onChange={e => setDiffDisplay(diffDisplayFromValue(e.target.value))} className="rounded-md border bg-background px-3 py-1.5 text-sm"><option value="unified">Unified</option><option value="split">Split</option></select><Button size="sm" variant="outline" onClick={save} disabled={saving}>{saving ? "Saving..." : "Save"}</Button></CardContent></Card>
    <Card><CardHeader><CardTitle className="text-base flex items-center gap-2"><Server className="h-4 w-4" />Runtime</CardTitle><CardDescription>Server bind address and public URL.</CardDescription></CardHeader><CardContent className="space-y-3"><Row label="Data directory" value={config?.dataDir} mono /><Row label="Listen address" value={`${config?.httpHost}:${config?.httpPort}`} mono /><Row label="Public URL" value={config?.publicUrl} mono /><Row label="OAuth"><Badge variant={config?.oauthEnabled ? "success" : "secondary"}>{config?.oauthEnabled ? `Enabled (${config?.oauthMode})` : "Disabled"}</Badge></Row></CardContent></Card>
  </div>;
}

// ─── Remote ──────────────────────────────────────────────────────────────────

function CloudTab({ config }: { config: RuntimeConfig | null }) {
  const connected = config?.cloudConfigured && config?.cloudProfile?.configured;
  return <div className="space-y-6">
    <div><h3 className="text-lg font-semibold">Remote</h3><p className="text-sm text-muted-foreground">Vynodea Remote access and hosted connector.</p></div>
    <Card>
      <CardHeader>
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10"><Cloud className="h-5 w-5 text-primary" /></div>
            <div><CardTitle className="text-base">Vynodea Remote</CardTitle><CardDescription>{connected ? `Connected to ${config?.cloudProfile?.profileName || "cloud"}` : "Connect for remote access and tunnel provisioning."}</CardDescription></div>
          </div>
          <Badge variant={connected ? "success" : "secondary"}>{connected ? "Connected" : "Not connected"}</Badge>
        </div>
      </CardHeader>
      {connected && <CardContent className="space-y-3"><Separator /><Row label="Profile" value={config?.cloudProfile?.profileName} /><Row label="Control plane" value={config?.cloudProfile?.controlUrl} mono /><Row label="Public URL" value={config?.cloudProfile?.publicUrl} mono /><Separator /><p className="text-xs text-muted-foreground">Run <code className="bg-muted px-1 rounded text-xs">vynodea remote login</code> to reconfigure.</p></CardContent>}
      {!connected && <CardContent><Separator className="mb-4" /><div className="rounded-md bg-muted/50 p-4 text-sm"><p className="font-medium mb-1">Get started</p><p className="text-muted-foreground mb-3">Run the CLI command below:</p><code className="block bg-muted px-3 py-2 rounded text-xs font-mono">vynodea remote login</code></div></CardContent>}
    </Card>
  </div>;
}

// ─── GitHub ──────────────────────────────────────────────────────────────────

function GitHubTab() {
  const [status, setStatus] = useState<GitHubStatus | null>(null);
  const [appId, setAppId] = useState("");
  const [privateKey, setPrivateKey] = useState("");
  const [privateKeyPath, setPrivateKeyPath] = useState("");
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);

  async function loadStatus() {
    try { setStatus(await apiJson<GitHubStatus>(api.api.github.status.$get())); } catch { /* */ }
  }

  useEffect(() => { void loadStatus(); }, []);

  async function saveConfig() {
    if (!appId && !privateKey && !privateKeyPath) return;
    setSaving(true);
    try {
      await apiJson<unknown>(api.api.github["app-config"].$post({
        json: {
          appId: appId || undefined,
          privateKey: privateKey || undefined,
          privateKeyPath: privateKeyPath || undefined
        }
      }));
      await loadStatus();
      setAppId("");
      setPrivateKey("");
      setPrivateKeyPath("");
    } catch { /* */ }
    finally { setSaving(false); }
  }

  async function syncGithubApp() {
    setSyncing(true);
    setSyncError(null);
    try {
      await apiJson<unknown>(api.api.github.sync.$post());
      await loadStatus();
    } catch (error) {
      setSyncError(error instanceof Error ? error.message : String(error));
    } finally {
      setSyncing(false);
    }
  }

  const localConfigured = Boolean(status?.appConfigured);
  const installUrl = status?.installUrl;
  const showSyncInstalledRepositories = status?.enabled === true;
  const canSyncInstalledRepositories = status?.canSyncInstalledRepositories === true;
  const syncUnavailableReason = status?.syncInstalledRepositoriesUnavailableReason;

  return <div className="space-y-6">
    <div><h3 className="text-lg font-semibold">GitHub</h3><p className="text-sm text-muted-foreground">Configure the GitHub App for PR drafts and repository sync.</p></div>
    <Card><CardHeader><div className="flex items-center justify-between"><div className="flex items-center gap-3"><div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10"><GithubIcon className="h-5 w-5 text-primary" /></div><div><CardTitle className="text-base">GitHub App</CardTitle><CardDescription>{localConfigured ? "Local GitHub App configured." : "Install a GitHub App for PR drafts and branch management."}</CardDescription></div></div><Badge variant={localConfigured ? "success" : "secondary"}>{localConfigured ? "Configured" : "Not configured"}</Badge></div></CardHeader>
      <CardContent className="space-y-4">
        {!localConfigured && <><Separator /><div className="space-y-3"><Row label="Mode" value={status?.mode} /><Row label="GitHub PR creation"><Badge variant={status?.createsRemotePr ? "success" : "secondary"}>{status?.createsRemotePr ? "Can create PRs on GitHub" : "Local drafts only"}</Badge></Row><p className="text-xs text-muted-foreground mt-1">Local drafts stay on your machine. Configure a GitHub App to push PRs to GitHub.</p></div><Separator /><div className="space-y-3"><p className="text-sm font-medium">Configure manually</p><Input placeholder="GitHub App ID" value={appId} onChange={e => setAppId(e.target.value)} className="max-w-xs" /><Input placeholder="Private key value" value={privateKey} onChange={e => setPrivateKey(e.target.value)} className="max-w-sm" /><Input placeholder="Private key file path" value={privateKeyPath} onChange={e => setPrivateKeyPath(e.target.value)} className="max-w-sm" /><Button size="sm" onClick={saveConfig} disabled={saving || (!appId && !privateKey && !privateKeyPath)}>{saving ? "Saving..." : "Save configuration"}</Button></div></>}
        {localConfigured && <><Separator /><div className="space-y-3 text-sm"><Row label="Mode" value={status?.mode} /><Row label="GitHub PR creation"><Badge variant={status?.createsRemotePr ? "success" : "secondary"}>{status?.createsRemotePr ? "Can create PRs on GitHub" : "Local drafts only"}</Badge></Row><p className="text-xs text-muted-foreground mt-1">{status?.createsRemotePr ? "GitHub App publishing is enabled for PR drafts." : "Saved configuration exists, but PR publishing still needs valid GitHub App credentials."}</p></div></>}
        {syncError && <p className="text-xs text-destructive">{syncError}</p>}
        {(installUrl || showSyncInstalledRepositories) && <><Separator /><div className="flex flex-wrap gap-2">
          {installUrl && <Button variant="outline" size="sm" asChild><a href={installUrl} target="_blank" rel="noopener noreferrer"><Globe className="h-4 w-4 mr-2" />Install GitHub App</a></Button>}
          {showSyncInstalledRepositories && <Button variant="outline" size="sm" onClick={syncGithubApp} disabled={syncing || !canSyncInstalledRepositories} title={canSyncInstalledRepositories ? undefined : syncUnavailableReason}><RefreshCw className={`h-4 w-4 mr-2 ${syncing ? "animate-spin" : ""}`} />{syncing ? "Syncing..." : "Sync / relink installed repositories"}</Button>}
        </div></>}
        {showSyncInstalledRepositories && !canSyncInstalledRepositories && syncUnavailableReason && <p className="text-xs text-muted-foreground">{syncUnavailableReason}</p>}
      </CardContent></Card>
  </div>;
}

// ─── Runtime (Images, Presets, Caches, Orphans) ──────────────────────────────

function RuntimeTab() {
  const [sub, setSub] = useState<RuntimeSubTab>("images");
  return <div className="space-y-6">
    <div><h3 className="text-lg font-semibold">Runtime</h3><p className="text-sm text-muted-foreground">Docker images, package presets, setup scripts, and maintenance.</p></div>
    <div className="flex gap-2 border-b pb-2">
      {runtimeSubTabs.map(s => (
        <Button key={s} size="sm" variant={sub === s ? "default" : "ghost"} onClick={() => setSub(s)} className="text-xs capitalize">{s}</Button>
      ))}
    </div>
    {sub === "images" && <ImagePresets />}
    {sub === "packages" && <PackagePresets />}
    {sub === "scripts" && <ScriptTemplates />}
    {sub === "caches" && <SetupCaches />}
    {sub === "orphans" && <OrphanResources />}
  </div>;
}

function ImagePresets() {
  const [items, setItems] = useState<RuntimeImagePreset[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => { void (async () => { try { setItems(await apiJson<RuntimeImagePreset[]>(api.api["runtime-image-presets"].$get())); } catch { /* */ } finally { setLoading(false); } })(); }, []);
  if (loading) return <Skeleton className="h-32 w-full" />;
  return <Card><CardHeader><CardTitle className="text-base flex items-center gap-2"><Image className="h-4 w-4" />Docker image presets</CardTitle><CardDescription>Available base images for workspace runtimes.</CardDescription></CardHeader><CardContent>{items.length === 0 ? <p className="text-sm text-muted-foreground py-4 text-center">No image presets configured.</p> : <div className="space-y-1">{items.map((item, i) => <div key={i} className="flex items-center justify-between rounded-md border px-3 py-2 text-sm"><div className="flex items-center gap-2"><Image className="h-3.5 w-3.5 text-muted-foreground" /><span className="font-medium">{String(item.label ?? item.name ?? "")}</span></div><div className="flex items-center gap-2"><span className="text-xs text-muted-foreground">{String(item.description ?? "")}</span><code className="text-xs font-mono bg-muted px-1.5 py-0.5 rounded">{String(item.image ?? "")}</code></div></div>)}</div>}</CardContent></Card>;
}

function PackagePresets() {
  const [items, setItems] = useState<SetupPackagePreset[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => { void (async () => { try { setItems(await apiJson<SetupPackagePreset[]>(api.api["setup-package-presets"].$get())); } catch { /* */ } finally { setLoading(false); } })(); }, []);
  if (loading) return <Skeleton className="h-32 w-full" />;
  return <Card><CardHeader><CardTitle className="text-base flex items-center gap-2"><Package className="h-4 w-4" />Package presets</CardTitle><CardDescription>Pre-configured package groups for workspace setup.</CardDescription></CardHeader><CardContent>{items.length === 0 ? <p className="text-sm text-muted-foreground py-4 text-center">No package presets configured.</p> : <div className="space-y-3">{items.map((item, i) => <div key={i} className="rounded-md border p-3 text-sm"><div className="flex items-center justify-between mb-1.5"><span className="font-medium">{item.label}</span><Badge variant="outline" className="text-[10px]">{item.packages.length} packages</Badge></div><p className="text-xs text-muted-foreground mb-2">{item.description}</p><div className="flex flex-wrap gap-1">{item.packages.map((p) => <Badge key={p} variant="secondary" className="text-[10px] font-mono">{p}</Badge>)}</div></div>)}</div>}</CardContent></Card>;
}

function ScriptTemplates() {
  const [items, setItems] = useState<SetupScriptTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => { void (async () => { try { setItems(await apiJson<SetupScriptTemplate[]>(api.api["setup-script-templates"].$get())); } catch { /* */ } finally { setLoading(false); } })(); }, []);
  if (loading) return <Skeleton className="h-32 w-full" />;
  return <Card><CardHeader><CardTitle className="text-base flex items-center gap-2"><Server className="h-4 w-4" />Setup script templates</CardTitle><CardDescription>Pre-written initialization scripts for workspaces.</CardDescription></CardHeader><CardContent>{items.length === 0 ? <p className="text-sm text-muted-foreground py-4 text-center">No script templates configured.</p> : <div className="space-y-3">{items.map((item, i) => <div key={i} className="rounded-md border p-3 text-sm"><div className="flex items-center justify-between mb-1.5"><span className="font-medium">{String(item.label ?? item.name ?? "")}</span></div><p className="text-xs text-muted-foreground mb-2">{String(item.description ?? "")}</p><pre className="text-xs font-mono bg-muted/30 rounded p-2 overflow-auto max-h-32 whitespace-pre-wrap">{String(item.script ?? "")}</pre></div>)}</div>}</CardContent></Card>;
}

function SetupCaches() {
  const [items, setItems] = useState<SetupCache[]>([]);
  const [loading, setLoading] = useState(true);
  const [pruning, setPruning] = useState(false);
  const load = async () => {
    setLoading(true);
    try {
      setItems(await apiJson<SetupCache[]>(api.api["setup-caches"].$get()));
    } catch {
      /* ignore transient settings-panel failures */
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(); }, []);
  async function prune() { setPruning(true); try { await apiJson<unknown>(api.api["setup-caches"].prune.$post({ json: { mode: "stale" } })); await load(); } catch { /* */ } finally { setPruning(false); } }
  if (loading) return <Skeleton className="h-32 w-full" />;
  return <Card><CardHeader className="flex flex-row items-center justify-between"><div><CardTitle className="text-base flex items-center gap-2"><HardDrive className="h-4 w-4" />Setup caches</CardTitle><CardDescription>Cached Docker layers for workspace initialization.</CardDescription></div><Button size="sm" variant="outline" onClick={prune} disabled={pruning || items.length === 0}><Trash2 className="h-3.5 w-3.5 mr-1" />{pruning ? "Pruning..." : "Prune stale"}</Button></CardHeader><CardContent>{items.length === 0 ? <p className="text-sm text-muted-foreground py-4 text-center">No setup caches.</p> : <div className="space-y-1">{items.map((item, i) => <div key={i} className="flex items-center justify-between rounded-md border px-3 py-2 text-sm"><div className="flex items-center gap-2 min-w-0"><Badge variant={String(item.status) === "ready" ? "success" : String(item.status) === "stale" ? "warning" : "secondary"} className="text-[10px] shrink-0">{String(item.status ?? "")}</Badge><span className="font-mono text-xs truncate">{String(item.image ?? "")}</span></div><div className="flex items-center gap-2 text-xs text-muted-foreground shrink-0 ml-2">{item.workspaceName ? <span>{String(item.workspaceName)}</span> : null}{item.sizeBytes ? <span>{Math.round(Number(item.sizeBytes) / 1024)} KB</span> : null}</div></div>)}</div>}</CardContent></Card>;
}

function OrphanResources() {
  const [items, setItems] = useState<RuntimeOrphanResource[]>([]);
  const [loading, setLoading] = useState(true);
  const [pruning, setPruning] = useState(false);
  const load = async () => {
    setLoading(true);
    try {
      const data = await apiJson<RuntimeOrphanResources>(api.api["runtime-orphans"].$get());
      setItems(data.resources);
    } catch {
      /* ignore transient settings-panel failures */
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void load(); }, []);
  async function prune() { setPruning(true); try { await apiJson<unknown>(api.api["runtime-orphans"].prune.$post({ json: {} })); await load(); } catch { /* */ } finally { setPruning(false); } }
  if (loading) return <Skeleton className="h-32 w-full" />;
  return <Card><CardHeader className="flex flex-row items-center justify-between"><div><CardTitle className="text-base flex items-center gap-2"><Trash2 className="h-4 w-4" />Orphan resources</CardTitle><CardDescription>Unused containers, networks, and volumes.</CardDescription></div><Button size="sm" variant="destructive" onClick={prune} disabled={pruning || items.length === 0}>{pruning ? "Pruning..." : "Prune all"}</Button></CardHeader><CardContent>{items.length === 0 ? <p className="text-sm text-muted-foreground py-4 text-center">No orphan resources found.</p> : <div className="space-y-1">{items.map((item, i) => <div key={i} className="flex items-center justify-between rounded-md border px-3 py-2 text-sm"><div className="flex items-center gap-2"><Badge variant="outline" className="text-[10px]">{String(item.type ?? "")}</Badge><span className="font-mono text-xs truncate">{String(item.name ?? "")}</span></div>{item.workspaceId ? <span className="text-xs text-muted-foreground">{String(item.workspaceId).slice(0, 8)}</span> : null}</div>)}</div>}</CardContent></Card>;
}

// ─── Security ────────────────────────────────────────────────────────────────

function SecurityTab({ config }: { config: RuntimeConfig | null }) {
  const [secret, setSecret] = useState("");
  const [saving, setSaving] = useState(false);
  const [threshold, setThreshold] = useState<ApprovalRiskThreshold>(config?.approvalRiskThreshold ?? "never");
  const [savingThresh, setSavingThresh] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => { setThreshold(config?.approvalRiskThreshold ?? "never"); }, [config?.approvalRiskThreshold]);

  async function saveSecret() {
    if (!secret) return;
    setSaving(true); setMessage("");
    try {
      await apiJson<unknown>(api.api.config["approval-secret"].$post({ json: { secret } }));
      setSecret("");
      setMessage("Approval secret saved.");
    } catch (e: unknown) { setMessage(String(e)); }
    finally { setSaving(false); }
  }

  async function saveThreshold() {
    setSavingThresh(true); setMessage("");
    try {
      await apiJson<unknown>(api.api.config["approval-threshold"].$post({ json: { threshold } }));
      setMessage("Risk threshold updated.");
    } catch (e: unknown) { setMessage(String(e)); }
    finally { setSavingThresh(false); }
  }

  return <div className="space-y-6">
    <div><h3 className="text-lg font-semibold">Security</h3><p className="text-sm text-muted-foreground">Configure authentication and tool approval settings.</p></div>

    <Card>
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2"><Key className="h-4 w-4" />Dashboard access</CardTitle>
        <CardDescription>Token-based authentication for the local dashboard.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <Row label="Status"><Badge variant={config?.dashboardTokenConfigured ? "success" : "secondary"}>{config?.dashboardTokenConfigured ? "Active" : "Not configured"}</Badge></Row>
        {!config?.dashboardTokenConfigured && (
          <div className="rounded-md bg-muted/50 p-3 text-sm">
            <p className="text-muted-foreground">
              Set the <code className="bg-muted px-1 rounded text-xs">VYNODEA_DASHBOARD_TOKEN</code> environment variable when starting the server to enable authentication. Restart required after changes.
            </p>
          </div>
        )}
      </CardContent>
    </Card>

    <Card>
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2"><Shield className="h-4 w-4" />Tool approval</CardTitle>
        <CardDescription>Require human approval for risky tool calls. Changes take effect immediately.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          <label className="text-sm font-medium">Approval secret</label>
          <div className="flex gap-2">
            <Input type="password" placeholder="Enter a secret phrase" value={secret} onChange={e => setSecret(e.target.value)} className="max-w-xs" />
            <Button size="sm" onClick={saveSecret} disabled={saving || !secret}>{saving ? "Saving..." : "Save"}</Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Status: <Badge variant={config?.approvalSecretConfigured ? "success" : "secondary"} className="text-[10px]">{config?.approvalSecretConfigured ? "Configured" : "Not set"}</Badge>
          </p>
        </div>
        <Separator />
        <div className="space-y-2">
          <label className="text-sm font-medium">Risk threshold</label>
          <div className="flex gap-2 items-center">
            <select value={threshold} onChange={e => setThreshold(approvalRiskThresholdFromValue(e.target.value))} className="rounded-md border bg-background px-3 py-1.5 text-sm">
              <option value="never">Never require approval</option>
              <option value="blocked">Block all risky tools</option>
              <option value="high">High risk only</option>
              <option value="medium">Medium risk and above</option>
            </select>
            <Button size="sm" onClick={saveThreshold} disabled={savingThresh || threshold === config?.approvalRiskThreshold}>{savingThresh ? "Saving..." : "Update"}</Button>
          </div>
          <p className="text-xs text-muted-foreground">
            Tools with risk level at or above this threshold will require approval before execution.
          </p>
        </div>
        {message && <p className="text-xs text-muted-foreground bg-muted/50 rounded px-3 py-1.5">{message}</p>}
      </CardContent>
    </Card>
  </div>;
}
