// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { ExternalLink, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { GithubIcon } from "./shared/Brand";
import { EmptyState, Notice, PageHeader } from "./shared/Layout";
import { api, friendlyErrorMessage, readResponse, relativeTime, type GitHubStatus } from "./shared";

export function GitHubPanel() {
  const [status, setStatus] = useState<GitHubStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setStatus(await readResponse(await api.api.github.status.$get()));
      setError(null);
    } catch (e) {
      setError(friendlyErrorMessage(e, "GitHub status"));
    }
  }, []);

  useEffect(() => void load(), [load]);

  async function sync(installationId: string) {
    setSyncing(installationId);
    try {
      await readResponse(await api.api.github.installations[":installationId"].sync.$post({ param: { installationId } }));
      await load();
    } catch (e) {
      setError(friendlyErrorMessage(e, "GitHub sync"));
    } finally {
      setSyncing(null);
    }
  }

  const connections = status?.connections ?? [];
  const repositories = status?.repositories ?? [];
  const installUrl = status?.central.installUrl ?? status?.central.appUrl;
  const linkExistingUrl = status?.central.linkExistingUrl;

  return (
    <div>
      <PageHeader
        title="GitHub"
        description="Install the Vynodea GitHub App on the repositories your agents may open pull requests for. Your runtime gets short-lived tokens for those repositories only."
        actions={
          connections.length > 0 && installUrl ? (
            <Button variant="outline" asChild>
              <a href={installUrl} target="_blank" rel="noreferrer">
                Add repositories
              </a>
            </Button>
          ) : undefined
        }
      />

      {error ? <Notice tone="error" className="mb-6">{error}</Notice> : null}

      {!status && !error ? (
        <Card className="flex flex-col gap-2 p-6">
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-3 w-64" />
        </Card>
      ) : connections.length === 0 ? (
        <EmptyState
          icon={<GithubIcon className="size-5" />}
          title="GitHub is not connected"
          action={
            installUrl ? (
              <Button asChild>
                <a href={installUrl} target="_blank" rel="noreferrer">
                  <GithubIcon className="size-4" />
                  Install the GitHub App
                </a>
              </Button>
            ) : null
          }
        >
          {installUrl ? "You pick the repositories on GitHub. You can change them later." : "This server has no GitHub App configured."}
          {linkExistingUrl ? <LinkExisting linkUrl={linkExistingUrl} /> : null}
        </EmptyState>
      ) : (
        <div className="flex flex-col gap-6">
          <Card className="divide-y">
            {connections.map((connection) => {
              const count = repositories.filter((repo) => repo.connectionId === connection.id).length;
              return (
                <div key={connection.installationId} className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
                  <div className="flex items-center gap-3">
                    <div className="flex size-9 items-center justify-center rounded-lg bg-secondary">
                      <GithubIcon className="size-4" />
                    </div>
                    <div className="flex flex-col">
                      <span className="font-medium">{connection.accountLogin}</span>
                      <span className="text-sm text-muted-foreground">
                        {count} {count === 1 ? "repository" : "repositories"}
                        {connection.lastSyncedAt ? `, checked ${relativeTime(connection.lastSyncedAt)}` : ""}
                      </span>
                    </div>
                  </div>
                  <div className="flex gap-2">
                    <Button variant="outline" size="sm" onClick={() => void sync(connection.installationId)} disabled={syncing === connection.installationId}>
                      <RefreshCw className={syncing === connection.installationId ? "animate-spin" : undefined} />
                      Sync
                    </Button>
                    <Button variant="ghost" size="sm" asChild>
                      <a href={`https://github.com/settings/installations/${connection.installationId}`} target="_blank" rel="noreferrer">
                        Settings
                        <ExternalLink />
                      </a>
                    </Button>
                  </div>
                </div>
              );
            })}
          </Card>
          {linkExistingUrl ? (
            <Card className="p-5 sm:p-6">
              <p className="text-sm font-medium">Already installed the app on another account?</p>
              <LinkExisting linkUrl={linkExistingUrl} />
            </Card>
          ) : null}
        </div>
      )}
    </div>
  );
}

function LinkExisting({ linkUrl }: { linkUrl: string }) {
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const installation = value.trim();
    if (!installation) {
      setError("Enter the installation URL or its number.");
      return;
    }
    const url = new URL(linkUrl, window.location.origin);
    url.searchParams.set("installationId", installation);
    url.searchParams.set("returnTo", "/#/github");
    window.location.assign(url.href);
  }

  return (
    <form className="mt-4 flex w-full max-w-lg flex-col gap-2 text-left sm:flex-row sm:items-start" onSubmit={submit}>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <Input
          aria-label="Installation URL or ID"
          placeholder="Installation URL or ID"
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            setError(null);
          }}
        />
        {error ? <p className="text-xs text-destructive">{error}</p> : null}
      </div>
      <Button type="submit" variant="outline" className="h-10">
        Link existing
      </Button>
    </form>
  );
}
