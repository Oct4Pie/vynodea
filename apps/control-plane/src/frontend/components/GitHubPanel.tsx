// SPDX-License-Identifier: Apache-2.0
import { useState, type FormEvent } from "react";
import { RefreshCw, ExternalLink, Link2 } from "lucide-react";

function GithubIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor">
      <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z" />
    </svg>
  );
}
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import type { GitHubStatus } from "./shared";

interface GitHubPanelProps {
  githubStatus: GitHubStatus | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onSync: (installationId: string) => void;
  isSyncing: (id: string) => boolean;
}

export function GitHubPanel({ githubStatus, loading, error, onRetry, onSync, isSyncing }: GitHubPanelProps) {
  const connections = githubStatus?.connections ?? [];
  const repositories = githubStatus?.repositories ?? [];
  const installUrl = githubStatus?.central.installUrl ?? githubStatus?.central.appUrl;
  const linkExistingUrl = githubStatus?.central.linkExistingUrl;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-bold tracking-tight">GitHub</h2>
          <p className="text-sm text-muted-foreground">
            Manage GitHub App installations and synced repositories.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={onRetry} disabled={loading}>
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </div>

      {error && (
        <Card className="border-destructive/30 bg-destructive/5">
          <CardContent className="p-4 text-sm text-destructive">{error}</CardContent>
        </Card>
      )}

      {loading && !githubStatus ? (
        <Card>
          <CardContent className="p-6 space-y-3">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-3 w-48" />
          </CardContent>
        </Card>
      ) : connections.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center p-12 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-muted mb-4">
              <GithubIcon className="h-6 w-6 text-muted-foreground" />
            </div>
            <p className="text-lg font-medium">No installations</p>
            <p className="text-sm text-muted-foreground mb-4">
              Install the Vynodea GitHub App to sync repositories.
            </p>
            <Button asChild disabled={!installUrl}>
              <a href={installUrl ?? "#"} target="_blank" rel="noreferrer">
                <GithubIcon className="h-4 w-4" />
                Install GitHub App
              </a>
            </Button>
            {linkExistingUrl && <ExistingInstallationLink linkUrl={linkExistingUrl} />}
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-4">
          {connections.map((connection) => {
            const repositoryCount = repositories.filter((repo) => repo.connectionId === connection.id).length;
            return (
            <Card key={connection.installationId}>
              <CardContent className="flex items-center justify-between p-4">
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-medium">{connection.accountLogin}</span>
                    <Badge variant="secondary">{connection.mode}</Badge>
                  </div>
                  <p className="text-sm text-muted-foreground mt-0.5">
                    {repositoryCount} {repositoryCount === 1 ? "repository" : "repositories"}
                  </p>
                </div>
                <div className="flex gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => onSync(connection.installationId)}
                    disabled={isSyncing(connection.installationId)}
                  >
                    <RefreshCw className={`h-4 w-4 ${isSyncing(connection.installationId) ? "animate-spin" : ""}`} />
                    Sync
                  </Button>
                  <Button variant="ghost" size="sm" asChild>
                    <a href={`https://github.com/settings/installations/${connection.installationId}`} target="_blank" rel="noreferrer">
                      <ExternalLink className="h-4 w-4" />
                    </a>
                  </Button>
                </div>
              </CardContent>
            </Card>
            );
          })}
          {linkExistingUrl && (
            <Card>
              <CardContent className="p-4">
                <ExistingInstallationLink linkUrl={linkExistingUrl} />
              </CardContent>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}

function ExistingInstallationLink({ linkUrl }: { linkUrl: string }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const installationInput = value.trim();
    if (!installationInput) {
      setError("Enter a GitHub installation URL or numeric installation ID.");
      return;
    }
    const url = new URL(linkUrl, window.location.origin);
    url.searchParams.set("installationId", installationInput);
    url.searchParams.set("returnTo", "/#/github");
    window.location.assign(url.href);
  }

  return (
    <form className="mt-4 flex w-full max-w-xl flex-col gap-2 sm:flex-row sm:items-start" onSubmit={submit}>
      <div className="min-w-0 flex-1">
        <input
          className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
          placeholder="Installation URL or ID"
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            setError(null);
          }}
        />
        {error && <p className="mt-1 text-xs text-destructive">{error}</p>}
      </div>
      <Button type="submit" variant="outline" size="sm">
        <Link2 className="h-4 w-4" />
        Link existing
      </Button>
    </form>
  );
}
