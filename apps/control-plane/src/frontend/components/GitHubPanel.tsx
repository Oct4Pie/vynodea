// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import type { GitHubStatus } from "./shared";
import { EmptyState, SectionError, SkeletonList } from "./shared";
import { githubConnectionDetail, githubConnectionLabel } from "./shared";

type GitHubRepo = NonNullable<GitHubStatus>["repositories"][number];

interface GitHubPanelProps {
  githubStatus: GitHubStatus | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onSync: (installationId: string) => void;
  isSyncing: (installationId: string) => boolean;
}

export function GitHubPanel({
  githubStatus,
  loading,
  error,
  onRetry,
  onSync,
  isSyncing,
}: GitHubPanelProps) {
  const [showAllRepos, setShowAllRepos] = useState(false);
  const INITIAL_REPO_COUNT = 6;
  const repos = githubStatus?.repositories ?? [];
  const visibleRepos = showAllRepos ? repos : repos.slice(0, INITIAL_REPO_COUNT);

  if (loading && !githubStatus) {
    return (
      <div className="github-page">
        <div className="page-header">
          <h2>GitHub Integration</h2>
        </div>
        <SkeletonList count={2} />
      </div>
    );
  }

  return (
    <div className="github-page">
      <div className="page-header">
        <div className="page-header-row">
          <h2>GitHub Integration</h2>
          <span className={`badge ${githubStatus?.connections.length ? "badge-ok" : githubStatus?.central.configured ? "badge-info" : "badge-warn"}`}>
            <span className="status-icon" aria-hidden="true">
              {githubStatus?.connections.length ? "●" : githubStatus?.central.configured ? "○" : "⚠"}
            </span>
            {githubConnectionLabel(githubStatus)}
          </span>
        </div>
      </div>

      {error ? <SectionError message={error} onRetry={onRetry} /> : null}

      <div className="github-cards">
        <div className="panel">
          <div className="panel-header">
            <h3>Vynodea GitHub App</h3>
            <span className={`badge ${githubStatus?.central.configured ? "badge-ok" : "badge-warn"}`}>
              {githubStatus?.central.configured ? "ready" : "not configured"}
            </span>
          </div>
          <div className="github-card-body">
            <p className="meta">
              Install the official app to let runtimes import repositories, refresh source-backed workspaces, or publish pull requests.
            </p>
            <div className="button-row">
              {githubStatus?.central.appUrl || githubStatus?.central.installUrl ? (
                <a
                  className="button-link btn-primary"
                  href={githubStatus.central.appUrl ?? `${githubStatus.central.installUrl}?returnTo=${encodeURIComponent(window.location.pathname + window.location.search)}`}
                >
                  Open GitHub App
                </a>
              ) : null}
              {githubStatus?.central.appSlug ? <span className="badge">{githubStatus.central.appSlug}</span> : null}
            </div>
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <h3>Custom GitHub App</h3>
            <span className={`badge ${githubStatus?.custom.enabled ? "badge-info" : ""}`}>
              {githubStatus?.custom.enabled ? "available locally" : "disabled"}
            </span>
          </div>
          <div className="github-card-body">
            <p className="meta">
              Advanced users who need GitHub can configure their own app in the local runtime dashboard. The private key stays on that machine.
            </p>
            <code>http://127.0.0.1:3941/#github</code>
          </div>
        </div>
      </div>

      <div className="github-lists-grid">
        <div className="panel">
          <div className="panel-header">
            <h3>Installations</h3>
            <span className="badge">{githubStatus?.connections.length ?? 0}</span>
          </div>
          <div className="list">
            {(githubStatus?.connections ?? []).map((connection: GitHubStatus["connections"][number]) => (
              <article className="item" key={connection.id}>
                <div className="row">
                  <strong>{connection.accountLogin}</strong>
                  <span className={`badge ${connection.status === "active" ? "badge-ok" : "badge-warn"}`}>{connection.status}</span>
                </div>
                <span className="meta">{githubConnectionDetail(connection)}</span>
                <div className="button-row">
                  <button
                    type="button"
                    className="btn-sm"
                    disabled={isSyncing(connection.installationId)}
                    onClick={() => onSync(connection.installationId)}
                  >
                    {isSyncing(connection.installationId) ? "Syncing..." : "Sync repositories"}
                  </button>
                </div>
              </article>
            ))}
            {!githubStatus?.connections.length ? (
              <EmptyState
                icon="🔗"
                title="No installations"
                description="Install the GitHub App to connect repositories."
              />
            ) : null}
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <h3>Repositories</h3>
            <span className="badge">{repos.length}</span>
          </div>
          <div className="list">
            {visibleRepos.map((repo: GitHubRepo) => (
              <article className="item" key={repo.id}>
                <div className="row">
                  <strong>{repo.fullName}</strong>
                  <span className="badge">{repo.private ? "private" : "public"}</span>
                </div>
                <span className="meta">{repo.defaultBranch}</span>
              </article>
            ))}
            {repos.length > INITIAL_REPO_COUNT && !showAllRepos ? (
              <button type="button" className="show-more-btn" onClick={() => setShowAllRepos(true)}>
                Show {repos.length - INITIAL_REPO_COUNT} more repositories
              </button>
            ) : null}
            {showAllRepos && repos.length > INITIAL_REPO_COUNT ? (
              <button type="button" className="show-more-btn" onClick={() => setShowAllRepos(false)}>
                Show fewer
              </button>
            ) : null}
            {!repos.length ? (
              <EmptyState
                icon="📦"
                title="No repositories"
                description="Local and template workspaces still work without GitHub."
              />
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
