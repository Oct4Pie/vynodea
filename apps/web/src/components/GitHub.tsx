// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState, useCallback } from "react";
import { RefreshCw, Plus, Trash2, ExternalLink, Globe, Settings, Check, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import { GithubIcon } from "@/components/icons";
import { api, apiJson } from "@/lib/api";
import type { GitHubStatus, GitHubRepo, CloudProfile } from "@/lib/api";

type ConfiguredCloudProfile = Extract<CloudProfile, { configured: true }>;

export function GitHub() {
  const [status, setStatus] = useState<GitHubStatus | null>(null);
  const [repos, setRepos] = useState<GitHubRepo[]>([]);
  const [cloudProfile, setCloudProfile] = useState<ConfiguredCloudProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [adding, setAdding] = useState(false);
  const [fullName, setFullName] = useState("");
  const [branch, setBranch] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [s, r] = await Promise.all([
        apiJson<GitHubStatus>(api.api.github.status.$get()),
        apiJson<GitHubRepo[]>(api.api.github.repos.$get()),
      ]);
      setStatus(s);
      setRepos(r);
    } catch (e) { console.error("GitHub load error:", e); }
    try {
      const profile = await apiJson<CloudProfile>(api.api.cloud.profile.$get());
      setCloudProfile(profile.configured ? profile : null);
    } catch { setCloudProfile(null); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function addRepo() {
    if (!fullName) return;
    setAdding(true);
    try {
      await apiJson<unknown>(api.api.github.repos.$post({ json: { fullName, targetBranch: branch || undefined } }));
      setFullName("");
      setBranch("");
      await load();
    } catch { /* ignore */ }
    finally { setAdding(false); }
  }

  async function removeRepo(repoId: string) {
    try {
      await api.api.github.repos[":fullName"].$delete({ param: { fullName: repoId } });
      await load();
    } catch { /* ignore */ }
  }

  const filtered = repos.filter((r) =>
    r.fullName.toLowerCase().includes(search.toLowerCase())
  );

  const installUrl = status?.installUrl || cloudProfile?.githubInstallUrl;

  if (loading) {
    return (
      <div className="space-y-6">
        <div><h2 className="text-2xl font-bold">GitHub</h2></div>
        {[1, 2, 3].map((i) => <Skeleton key={i} className="h-32 w-full" />)}
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-bold tracking-tight">GitHub</h2>
          <p className="text-sm text-muted-foreground mt-1">Manage repositories, PR drafts, and GitHub App integration.</p>
        </div>
        <Button variant="outline" size="sm" onClick={load} disabled={loading}>
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
        </Button>
      </div>

      {/* Local GitHub App Connector */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10">
                <GithubIcon className="h-5 w-5 text-primary" />
              </div>
              <div>
                <CardTitle className="text-base">GitHub App</CardTitle>
                <CardDescription>
                  {status?.appConfigured
                    ? `Connected — mode: ${status.mode}`
                    : "Install a GitHub App to create pull requests and sync branches from this runtime."}
                </CardDescription>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <Badge variant={status?.appConfigured ? "success" : "secondary"}>
                {status?.appConfigured ? "Configured" : "Not configured"}
              </Badge>
              {status?.appConfigured && (
                <Badge variant="outline">{status?.mode ?? ""}</Badge>
              )}
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <Separator className="mb-4" />
          <div className="flex flex-wrap items-center gap-4 text-sm">
            <div className="flex items-center gap-1.5">
              <span className="text-muted-foreground">GitHub PR creation:</span>
              {status?.createsRemotePr ? (
                <Check className="h-4 w-4 text-emerald-500" />
              ) : (
                <X className="h-4 w-4 text-muted-foreground" />
              )}
              <span>{status?.createsRemotePr ? "Can create PRs on GitHub" : "Local drafts only"}</span>
            </div>
            <p className="text-xs text-muted-foreground mt-1">
              {!status?.createsRemotePr ? "Configure a GitHub App to push PRs to GitHub.com." : "PRs will be created directly on GitHub."}
            </p>
            <div className="flex items-center gap-1.5">
              <span className="text-muted-foreground">Repo sources:</span>
              <span className="font-medium">{status?.repoSources ?? 0}</span>
            </div>
          </div>
          <div className="flex gap-2 mt-4">
            {installUrl && (
              <Button variant="default" size="sm" asChild>
                <a href={installUrl} target="_blank" rel="noopener noreferrer">
                  <ExternalLink className="h-4 w-4 mr-2" />
                  Install GitHub App
                </a>
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={() => window.location.hash = "settings/github"}>
              <Settings className="h-4 w-4 mr-2" />
              Configure
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Cloud GitHub App (if available) */}
      {cloudProfile?.githubConfigured && (
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-3">
                <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10">
                  <Globe className="h-5 w-5 text-primary" />
                </div>
                <div>
                  <CardTitle className="text-base">Cloud GitHub App</CardTitle>
                  <CardDescription>
                    Vynodea Cloud hosted GitHub integration for remote PR creation.
                  </CardDescription>
                </div>
              </div>
              <Badge variant="success" className="shrink-0">Available via Cloud</Badge>
            </div>
          </CardHeader>
          {cloudProfile.githubInstallUrl && (
            <CardContent>
              <Separator className="mb-4" />
              <Button variant="outline" size="sm" asChild>
                <a href={cloudProfile.githubInstallUrl} target="_blank" rel="noopener noreferrer">
                  <ExternalLink className="h-4 w-4 mr-2" />
                  Install Cloud GitHub App
                </a>
              </Button>
            </CardContent>
          )}
        </Card>
      )}

      {/* Add Repository */}
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <Plus className="h-4 w-4" />
            Add repository
          </CardTitle>
          <CardDescription>Include a GitHub repository to create workspaces from it.</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex gap-2">
            <Input
              placeholder="owner/repo"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              className="max-w-xs font-mono text-sm"
            />
            <Input
              placeholder="branch (optional)"
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
              className="max-w-[150px] text-sm"
            />
            <Button onClick={addRepo} disabled={adding || !fullName} size="sm">
              {adding ? "Adding..." : "Add"}
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* Repository List */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="text-base flex items-center gap-2">
                <Globe className="h-4 w-4" />
                Repositories
              </CardTitle>
              <CardDescription>Included repositories available for workspace creation.</CardDescription>
            </div>
            <Badge variant="secondary">{repos.length} repos</Badge>
          </div>
        </CardHeader>
        <CardContent>
          <Input
            placeholder="Filter repositories..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="max-w-xs mb-4"
          />
          {filtered.length === 0 ? (
            <p className="text-sm text-muted-foreground text-center py-4">
              {repos.length === 0 ? "No repositories added yet. Add one above to get started." : "No matching repositories."}
            </p>
          ) : (
            <div className="space-y-1 max-h-[50vh] overflow-y-auto">
              {filtered.map((repo) => (
                <div
                  key={repo.id}
                  className="flex items-center justify-between rounded-md border px-3 py-2 text-sm hover:bg-muted/50 transition-colors"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <GithubIcon className="h-4 w-4 shrink-0 text-muted-foreground" />
                    <div className="min-w-0">
                      <p className="font-mono font-medium truncate">{repo.fullName}</p>
                      <p className="text-xs text-muted-foreground">
                        {repo.defaultBranch}
                        {repo.installationId && (
                          <Badge variant="outline" className="ml-2 text-[10px]">App installed</Badge>
                        )}
                        {repo.visibility && (
                          <Badge variant="outline" className="ml-1 text-[10px]">{repo.visibility}</Badge>
                        )}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 ml-4">
                    <Badge variant={repo.status === "available" ? "success" : "destructive"} className="text-xs">
                      {repo.status}
                    </Badge>
                    <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => removeRepo(repo.id)}>
                      <Trash2 className="h-3.5 w-3.5 text-destructive" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
