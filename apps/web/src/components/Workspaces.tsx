// SPDX-License-Identifier: Apache-2.0
import { useState, useEffect } from "react";
import { PageHeader } from "@/components/shared/Page";
import { Boxes, FolderOpen, Plus, RefreshCw, ChevronDown, ChevronRight, Image, Package, Settings, Globe, Monitor, Shield } from "lucide-react";
import { GithubIcon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import { api, apiJson } from "@/lib/api";
import { useToast } from "@/components/ui/toast";
import type { GitHubRepo, RuntimeImagePreset, RuntimeProviderCapability, SetupPackagePreset, Workspace } from "@/lib/api";

interface WorkspacesProps {
  workspaces: Workspace[];
  loading: boolean;
  onRefresh: () => void;
}

type WorkspaceRuntimeProvider = Workspace["runtimeProvider"];
type WorkspacePermissionMode = NonNullable<Workspace["permissionMode"]>;

const PERMISSION_MODES: Array<{ value: WorkspacePermissionMode; label: string }> = [
  { value: "read-only", label: "Read-only: commands can't write" },
  { value: "workspace-write", label: "Workspace write: writes stay in the folder" },
  { value: "full-access", label: "Full access: network on, no sandbox or a relaxed container" }
];

function permissionModeFromValue(value: string): WorkspacePermissionMode {
  return PERMISSION_MODES.find((mode) => mode.value === value)?.value ?? "workspace-write";
}

function runtimeProviderFromValue(value: string, capabilities: RuntimeProviderCapability[]): WorkspaceRuntimeProvider | undefined {
  return capabilities.find((capability) => capability.provider === value)?.provider;
}

function firstAvailableProvider(capabilities: RuntimeProviderCapability[]): RuntimeProviderCapability | undefined {
  return capabilities.find((capability) => capability.available);
}

export function Workspaces({ workspaces, loading, onRefresh }: WorkspacesProps) {
  const [search, setSearch] = useState("");
  const [showCreate, setShowCreate] = useState(false);
  const [showOpen, setShowOpen] = useState(false);

  const filtered = workspaces.filter((w) =>
    w.name.toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title="Workspaces"
        description="Open a folder on this computer for agents to work in, or create a workspace in a container."
        actions={
          <>
            <Button variant="outline" size="icon" aria-label="Refresh" onClick={onRefresh} disabled={loading}>
              <RefreshCw className={loading ? "animate-spin" : undefined} />
            </Button>
            <Button variant="outline" onClick={() => setShowOpen(!showOpen)}>
              <FolderOpen />
              {showOpen ? "Cancel" : "Open folder"}
            </Button>
            <Button onClick={() => setShowCreate(!showCreate)}>
              <Plus />
              {showCreate ? "Cancel" : "New workspace"}
            </Button>
          </>
        }
      />

      {showOpen && (
        <OpenFolderForm onOpened={() => { setShowOpen(false); onRefresh(); }} />
      )}

      {showCreate && (
        <CreateWorkspaceForm onCreated={() => { setShowCreate(false); onRefresh(); }} />
      )}

      <Input
        placeholder="Search workspaces..."
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        className="max-w-xs"
      />

      {loading && workspaces.length === 0 ? (
        <div className="space-y-2">
          {[1, 2, 3].map((i) => <Skeleton key={i} className="h-16 w-full" />)}
        </div>
      ) : filtered.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center py-10 gap-3">
            <Boxes className="h-10 w-10 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">
              {workspaces.length === 0 ? "No workspaces yet. Create your first one to get started." : "No matching workspaces."}
            </p>
            {workspaces.length === 0 && (
              <Button variant="outline" size="sm" onClick={() => setShowCreate(true)}>
                <Plus className="h-4 w-4 mr-1.5" /> Create workspace
              </Button>
            )}
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-2">
          {filtered.map((ws) => (
            <a key={ws.id} href={`#workspace-detail/${ws.id}`} className="block rounded-xl">
            <Card className="transition-colors hover:border-primary/40">
              <CardContent className="flex items-center justify-between p-4">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="flex h-8 w-8 items-center justify-center rounded-md bg-primary/10 shrink-0">
                    <Boxes className="h-4 w-4 text-primary" />
                  </div>
                  <div className="min-w-0">
                    <p className="font-medium text-sm truncate">{ws.name}</p>
                    <div className="flex items-center gap-2 text-xs text-muted-foreground mt-0.5">
                      {ws.source && (
                        <>
                          <Globe className="h-3 w-3" />
                          <span className="font-mono truncate">{ws.source.fullName}</span>
                        </>
                      )}
                      {ws.createdAt && <span>{new Date(ws.createdAt).toLocaleDateString()}</span>}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0 ml-3">
                  <Badge variant={ws.status === "running" ? "success" : ws.status === "error" ? "destructive" : "secondary"} className="text-[10px]">
                    {ws.status}
                  </Badge>
                </div>
              </CardContent>
            </Card>
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

function CreateWorkspaceForm({ onCreated }: { onCreated: () => void }) {
  const [name, setName] = useState("");
  const [repos, setRepos] = useState<GitHubRepo[]>([]);
  const [selectedRepo, setSelectedRepo] = useState("");
  const [selectedBranch, setSelectedBranch] = useState("");
  const [branches, setBranches] = useState<string[]>([]);
  const [images, setImages] = useState<RuntimeImagePreset[]>([]);
  const [selectedImage, setSelectedImage] = useState("");
  const [runtimeCapabilities, setRuntimeCapabilities] = useState<RuntimeProviderCapability[]>([]);
  const [runtimeProvider, setRuntimeProvider] = useState<WorkspaceRuntimeProvider | "">("");
  const [permissionMode, setPermissionMode] = useState<WorkspacePermissionMode>("workspace-write");
  const [packages, setPackages] = useState<SetupPackagePreset[]>([]);
  const [selectedPackagePreset, setSelectedPackagePreset] = useState("");
  const [network, setNetwork] = useState(true);
  const [setupScript, setSetupScript] = useState("");
  const [setupEnabled, setSetupEnabled] = useState(true);
  const [cacheEnabled, setCacheEnabled] = useState(true);
  const [creating, setCreating] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    void (async () => {
      try { setRepos(await apiJson(api.api.github.repos.$get())); } catch { /* */ }
      try { setImages(await apiJson(api.api["runtime-image-presets"].$get())); } catch { /* */ }
      try {
        const capabilities = await apiJson(api.api["runtime-capabilities"].$get());
        setRuntimeCapabilities(capabilities);
        const provider = firstAvailableProvider(capabilities);
        if (provider) setRuntimeProvider(provider.provider);
      } catch { /* */ }
      try { setPackages(await apiJson(api.api["setup-package-presets"].$get())); } catch { /* */ }
    })();
  }, []);

  useEffect(() => {
    if (!selectedRepo) { setBranches([]); return; }
    void (async () => {
      try {
        const data = await apiJson(api.api.github.repos[":fullName"].branches.$get({ param: { fullName: selectedRepo } }));
        setBranches((data.branches ?? []).map(b => b.name));
      } catch { setBranches([]); }
    })();
  }, [selectedRepo]);

  async function handleCreate() {
    if (!name) { setError("Name is required."); return; }
    if (!/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(name)) { setError("Name must be lowercase alphanumeric with hyphens."); return; }
    setCreating(true);
    setError("");
    try {
      let wsId: string;

      if (selectedRepo) {
        const ws = await apiJson(api.api.github.repos[":fullName"].workspace.$post({
          param: { fullName: selectedRepo },
          json: {
            workspaceName: name,
            branch: selectedBranch || undefined,
            runtimeProvider: runtimeProviderPayload,
            permissionMode
          }
        }));
        wsId = ws.id;
      } else {
        const ws = await apiJson(api.api.workspaces.$post({
          json: {
            name,
            runtimeProvider: runtimeProviderPayload,
            permissionMode
          }
        }));
        wsId = ws.id;
      }

      if ((!isDeviceRuntime && selectedImage) || !network || (!isDeviceRuntime && selectedPackagePreset)) {
        await apiJson(api.api.workspaces[":id"].profile.$post({
          param: { id: wsId },
          json: {
            runtimeImage: !isDeviceRuntime ? selectedImage || undefined : undefined,
            networkPolicy: network ? undefined : "offline",
            setupPackagePresets: !isDeviceRuntime && selectedPackagePreset ? [selectedPackagePreset] : undefined
          }
        }));
      }

      if (setupScript || !setupEnabled) {
        await apiJson(api.api.workspaces[":id"].setup.$post({
          param: { id: wsId },
          json: {
            script: setupScript || "",
            enabled: setupEnabled,
            cacheEnabled: supportsSetupCache ? cacheEnabled : false
          }
        }));
      }

      onCreated();
    } catch (e: unknown) { setError(String(e)); }
    finally { setCreating(false); }
  }

  const selectedRepoData = repos.find(r => r.fullName === selectedRepo);
  const selectedRuntimeCapability = runtimeCapabilities.find((capability) => capability.provider === runtimeProvider);
  const isDeviceRuntime = selectedRuntimeCapability?.location === "device";
  const supportsSetupCache = selectedRuntimeCapability?.capabilities.setupCache.supported === true;
  const runtimeProviderPayload = runtimeProvider || undefined;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Create workspace</CardTitle>
        <CardDescription>Configure a new development environment. Start with a name and optionally link a GitHub repository.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <div className="space-y-4">
          <div>
            <label className="text-sm font-medium">Name</label>
            <Input
              placeholder="my-workspace"
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="max-w-xs mt-1.5 font-mono text-sm"
            />
            <p className="text-xs text-muted-foreground mt-1">Lowercase letters, numbers, and hyphens. {name.length}/63</p>
          </div>

          {repos.length > 0 && (
            <div>
              <label className="text-sm font-medium flex items-center gap-1.5">
                <GithubIcon className="h-3.5 w-3.5" /> Repository <span className="text-muted-foreground font-normal">(optional)</span>
              </label>
              <p className="text-xs text-muted-foreground mt-1 mb-2">Clone a GitHub repository into the workspace.</p>
              <div className="grid max-w-lg grid-cols-1 gap-2 sm:grid-cols-2">
                <select
                  value={selectedRepo}
                  onChange={(e) => { setSelectedRepo(e.target.value); setSelectedBranch(""); }}
                  className="rounded-md border bg-background px-3 py-1.5 text-sm"
                >
                  <option value="">No repository</option>
                  {repos.map((r) => (
                    <option key={r.id} value={r.fullName}>{r.fullName}</option>
                  ))}
                </select>
                {branches.length > 0 && (
                  <select
                    value={selectedBranch}
                    onChange={(e) => setSelectedBranch(e.target.value)}
                    className="rounded-md border bg-background px-3 py-1.5 text-sm"
                  >
                    <option value="">Default branch</option>
                    {branches.map((b) => (
                      <option key={b} value={b}>{b}</option>
                    ))}
                  </select>
                )}
              </div>
              {selectedRepoData && (
                <p className="text-xs text-muted-foreground mt-1">
                  {selectedRepoData.defaultBranch} · {selectedRepoData.visibility || "unknown"} ·{" "}
                  {selectedRepoData.installationId ? "App installed" : "Public clone"}
                </p>
              )}
            </div>
          )}
        </div>

        <Separator />

        <div>
          <button
            type="button"
            onClick={() => setAdvancedOpen(!advancedOpen)}
            className="flex items-center gap-2 text-sm font-medium hover:text-foreground transition-colors"
          >
            {advancedOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
            Runtime configuration
          </button>
          <p className="text-xs text-muted-foreground mt-0.5 ml-6">Image, packages, networking, and setup scripts.</p>
        </div>

        {advancedOpen && (
          <div className="space-y-6 pl-6 border-l-2 border-muted">
            {runtimeCapabilities.length > 0 && (
              <div>
                <label className="text-sm font-medium flex items-center gap-1.5">
                  <Monitor className="h-3.5 w-3.5" /> Runtime
                </label>
                <p className="text-xs text-muted-foreground mt-1 mb-2">Choose where commands execute.</p>
                <select
                  value={runtimeProvider}
                  onChange={(e) => {
                    const provider = runtimeProviderFromValue(e.target.value, runtimeCapabilities);
                    if (provider) setRuntimeProvider(provider);
                  }}
                  className="rounded-md border bg-background px-3 py-1.5 text-sm max-w-xs w-full"
                >
                  {runtimeCapabilities.map((capability) => (
                    <option key={capability.provider} value={capability.provider} disabled={!capability.available}>
                      {capability.label}{capability.available ? "" : " (unavailable)"}
                    </option>
                  ))}
                </select>
                {selectedRuntimeCapability && (
                  <p className="text-xs text-muted-foreground mt-1">
                    {selectedRuntimeCapability.available
                      ? selectedRuntimeCapability.description
                      : selectedRuntimeCapability.unavailableReason ?? selectedRuntimeCapability.description}
                  </p>
                )}
              </div>
            )}

            <div>
              <label className="text-sm font-medium flex items-center gap-1.5">
                <Shield className="h-3.5 w-3.5" /> Mode
              </label>
              <p className="text-xs text-muted-foreground mt-1 mb-2">What commands may do. The same on this machine and in a container.</p>
              <select
                value={permissionMode}
                onChange={(e) => setPermissionMode(permissionModeFromValue(e.target.value))}
                className="rounded-md border bg-background px-3 py-1.5 text-sm max-w-xs w-full"
              >
                {PERMISSION_MODES.map((mode) => (
                  <option key={mode.value} value={mode.value}>{mode.label}</option>
                ))}
              </select>
            </div>

            {!isDeviceRuntime && (
            <div>
              <label className="text-sm font-medium flex items-center gap-1.5">
                <Image className="h-3.5 w-3.5" /> Container image
              </label>
              <p className="text-xs text-muted-foreground mt-1 mb-2">Base Docker image for the workspace runtime.</p>
              <select
                value={selectedImage}
                onChange={(e) => setSelectedImage(e.target.value)}
                className="rounded-md border bg-background px-3 py-1.5 text-sm max-w-xs w-full"
              >
                <option value="">Default (ubuntu:latest)</option>
                {images.map((img, i) => (
                  <option key={i} value={String(img.image ?? img.name ?? "")}>
                    {String(img.label ?? img.name ?? "")}
                  </option>
                ))}
              </select>
              {selectedImage && (
                <p className="text-xs text-muted-foreground mt-1">
                  {images.find(i => String(i.image ?? i.name ?? "") === selectedImage)?.description ?? ""}
                </p>
              )}
            </div>
            )}

            {!isDeviceRuntime && packages.length > 0 && (
              <div>
                <label className="text-sm font-medium flex items-center gap-1.5">
                  <Package className="h-3.5 w-3.5" /> Package preset <span className="text-muted-foreground font-normal">(optional)</span>
                </label>
                <p className="text-xs text-muted-foreground mt-1 mb-2">Pre-installed packages for the workspace.</p>
                <select
                  value={selectedPackagePreset}
                  onChange={(e) => setSelectedPackagePreset(e.target.value)}
                  className="rounded-md border bg-background px-3 py-1.5 text-sm max-w-xs w-full"
                >
                  <option value="">None</option>
                  {packages.map((pkg, i) => (
                    <option key={i} value={String(pkg.name ?? "")}>
                      {pkg.label} ({pkg.packages.length} packages)
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div>
              <label className="text-sm font-medium flex items-center gap-1.5">
                <Globe className="h-3.5 w-3.5" /> Network
              </label>
              <p className="text-xs text-muted-foreground mt-1 mb-2">Full access always has the network.</p>
              <select
                value={network ? "on" : "off"}
                onChange={(e) => setNetwork(e.target.value === "on")}
                className="rounded-md border bg-background px-3 py-1.5 text-sm max-w-xs w-full"
              >
                <option value="on">On</option>
                <option value="off">Off</option>
              </select>
            </div>

            <div>
              <label className="text-sm font-medium flex items-center gap-1.5">
                <Settings className="h-3.5 w-3.5" /> Setup script
              </label>
              <div className="flex items-center gap-4 mt-2">
                <label className="flex items-center gap-2 text-sm">
                  <input type="radio" checked={setupEnabled} onChange={() => setSetupEnabled(true)} className="accent-primary" />
                  Automatic
                </label>
                <label className="flex items-center gap-2 text-sm">
                  <input type="radio" checked={!setupEnabled} onChange={() => setSetupEnabled(false)} className="accent-primary" />
                  Manual
                </label>
              </div>
              {setupEnabled && (
                <>
                  <p className="text-xs text-muted-foreground mt-2">Runs install commands like npm install for common package managers.</p>
                  {supportsSetupCache && (
                    <div className="flex items-center gap-3 mt-3">
                      <label className="flex items-center gap-2 text-sm">
                        <input type="checkbox" checked={cacheEnabled} onChange={(e) => setCacheEnabled(e.target.checked)} className="accent-primary rounded" />
                        Cache setup
                      </label>
                      <span className="text-xs text-muted-foreground">Speed up container start by caching state after running setup.</span>
                    </div>
                  )}
                </>
              )}
              <Input
                placeholder="Custom setup script (optional)"
                value={setupScript}
                onChange={(e) => setSetupScript(e.target.value)}
                className="max-w-md mt-2 text-sm font-mono"
              />
            </div>
          </div>
        )}

        {error && (
          <div className="rounded-md bg-destructive/10 border border-destructive/20 px-3 py-2 text-sm text-destructive">
            {error}
          </div>
        )}

        <div className="flex gap-2 pt-2">
          <Button onClick={handleCreate} disabled={creating || !name}>
            {creating ? "Creating..." : "Create workspace"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

function OpenFolderForm({ onOpened }: { onOpened: () => void }) {
  const { toast, toastError } = useToast();
  const [folder, setFolder] = useState("");
  const [mode, setMode] = useState<WorkspacePermissionMode>("workspace-write");
  const [docker, setDocker] = useState(false);
  const [busy, setBusy] = useState(false);

  async function open() {
    setBusy(true);
    try {
      const ws = await apiJson(api.api.folders.open.$post({ json: { path: folder.trim(), permissionMode: mode, docker } }));
      toast(`Opened ${ws.folderPath ?? folder}`, "success");
      onOpened();
    } catch (e) {
      toastError(e, "opening folder");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Open folder</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-muted-foreground">Agents work in the folder itself. Nothing is copied, and removing the workspace later keeps the folder.</p>
        <Input value={folder} onChange={(e) => setFolder(e.target.value)} placeholder="/Users/you/code/app" />
        <select
          aria-label="Environment"
          className="rounded-md border bg-background px-3 py-1.5 max-w-xs w-full"
          value={docker ? "container" : "machine"}
          onChange={(e) => setDocker(e.target.value === "container")}
        >
          <option value="machine">This machine</option>
          <option value="container">Docker container</option>
        </select>
        <select
          aria-label="Mode"
          className="rounded-md border bg-background px-3 py-1.5 max-w-xs w-full"
          value={mode}
          onChange={(e) => setMode(permissionModeFromValue(e.target.value))}
        >
          {PERMISSION_MODES.map((item) => (
            <option key={item.value} value={item.value}>{item.label}</option>
          ))}
        </select>
        <div>
          <Button disabled={busy || !folder.trim()} onClick={() => void open()}>{busy ? "Opening..." : "Open folder"}</Button>
        </div>
      </CardContent>
    </Card>
  );
}
