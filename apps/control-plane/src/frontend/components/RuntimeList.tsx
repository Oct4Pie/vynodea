// SPDX-License-Identifier: Apache-2.0
import type { ConnectionBundle, LocalSetupRequest, RuntimeListItem, Summary } from "./shared";
import { EmptyState, SkeletonList, StatusBadge } from "./shared";
import { connectionLabel, navigate, relativeTime, runtimeConnectionState } from "./shared";
import { useLiveTime } from "./shared";

interface RuntimeListProps {
  summary: Summary | null;
  runtimes: RuntimeListItem[];
  loading: boolean;
  localSetup: LocalSetupRequest;
  localConfigured: boolean;
  isActionPending: (key: string) => boolean;
  onLoadBundle: (runtimeId: string) => void;
  onConfigureRuntime: (runtimeId: string) => void;
  onRotateToken: (runtimeId: string) => void;
  onRevokeRuntime: (runtimeId: string) => void;
}

export function RuntimeList({
  summary,
  runtimes,
  loading,
  localSetup,
  localConfigured,
  isActionPending,
  onLoadBundle,
  onConfigureRuntime,
  onRotateToken,
  onRevokeRuntime,
}: RuntimeListProps) {
  useLiveTime(15_000);

  return (
    <div className="runtime-list-page">
      <div className="page-header">
        <div className="page-header-row">
          <h2>Runtimes</h2>
          {summary ? (
            <span className="runtime-limit">
              {runtimes.length}/{summary.maxRuntimesPerUser} used
            </span>
          ) : null}
        </div>
        {runtimes.length < (summary?.maxRuntimesPerUser ?? 5) ? (
          <button
            type="button"
            className="btn-primary"
            onClick={() => navigate({ page: "runtime-create" })}
          >
            + New Runtime
          </button>
        ) : null}
      </div>

      {summary ? (
        <div className="runtime-limit-bar">
          <div
            className={`runtime-limit-fill${
              runtimes.length >= summary.maxRuntimesPerUser
                ? " limit-full"
                : runtimes.length >= summary.maxRuntimesPerUser - 1
                  ? " limit-warning"
                  : ""
            }`}
            style={{ width: `${Math.min(100, (runtimes.length / summary.maxRuntimesPerUser) * 100)}%` }}
          />
        </div>
      ) : null}

      {loading && !runtimes.length ? (
        <SkeletonList count={3} />
      ) : runtimes.length ? (
        <div className="list">
          {runtimes.map((runtime) => (
            <RuntimeCard
              key={runtime.id}
              runtime={runtime}
              localSetup={localSetup}
              localConfigured={localConfigured}
              isConfiguring={isActionPending(`runtime:${runtime.id}:configure`)}
              isBundleLoading={isActionPending(`bundle:load:${runtime.id}`)}
              isRotating={isActionPending(`runtime:${runtime.id}:rotate-token`)}
              isRevoking={isActionPending(`runtime:${runtime.id}:revoke`)}
              onConfigure={() => onConfigureRuntime(runtime.id)}
              onLoadBundle={() => onLoadBundle(runtime.id)}
              onRotateToken={() => onRotateToken(runtime.id)}
              onRevoke={() => onRevokeRuntime(runtime.id)}
            />
          ))}
        </div>
      ) : (
        <EmptyState
          icon="🚀"
          title="No runtimes yet"
          description="Reserve your first runtime URL to get a stable public endpoint for your MCP server."
          action={
            <button
              type="button"
              className="btn-primary"
              onClick={() => navigate({ page: "runtime-create" })}
            >
              Create your first runtime
            </button>
          }
        />
      )}
    </div>
  );
}

// ─── RuntimeCard ─────────────────────────────────────────────────────────────

function RuntimeCard({
  runtime,
  localSetup,
  localConfigured,
  isConfiguring,
  isBundleLoading,
  isRotating,
  isRevoking,
  onConfigure,
  onLoadBundle,
  onRotateToken,
  onRevoke,
}: {
  runtime: RuntimeListItem;
  localSetup: LocalSetupRequest;
  localConfigured: boolean;
  isConfiguring: boolean;
  isBundleLoading: boolean;
  isRotating: boolean;
  isRevoking: boolean;
  onConfigure: () => void;
  onLoadBundle: () => void;
  onRotateToken: () => void;
  onRevoke: () => void;
}) {
  const state = runtimeConnectionState(runtime);

  return (
    <article className="runtime-card">
      <div className="row">
        <a
          href={`#/runtimes/${runtime.id}`}
          className="runtime-card-title"
          onClick={(e) => {
            e.preventDefault();
            navigate({ page: "runtime-detail", id: runtime.id });
          }}
        >
          <strong>{runtime.slug}</strong>
        </a>
        <StatusBadge state={state} label={connectionLabel(state)} />
      </div>
      <a href={runtime.publicUrl} target="_blank" rel="noreferrer" className="runtime-url">
        {runtime.publicUrl}
      </a>
      <code className="runtime-target">{runtime.targetUrl ?? "not connected yet"}</code>
      <span className="meta">{runtime.localService}</span>
      {state === "connected" && runtime.targetUpdatedAt ? (
        <span className="runtime-last-seen">Last seen: {relativeTime(runtime.targetUpdatedAt)}</span>
      ) : state === "stale" ? (
        <span className="runtime-action-needed badge badge-warn">⚠ Action needed — connector is stale</span>
      ) : null}
      {runtime.lastError && (runtime.status === "error" || state === "error") ? (
        <div className="runtime-error" role="alert">
          <span aria-hidden="true">✕</span> {runtime.lastError}
        </div>
      ) : null}
      {localSetup && !localConfigured ? (
        <div className="button-row">
          <button type="button" className="btn-primary btn-sm" disabled={isConfiguring} onClick={onConfigure}>
            Configure this machine
          </button>
        </div>
      ) : null}
      <div className="runtime-card-actions">
        <button type="button" className="btn-sm" disabled={isBundleLoading} onClick={onLoadBundle}>
          Connection details
        </button>
        <button type="button" className="btn-sm btn-danger" disabled={isRotating} onClick={onRotateToken}>
          Rotate token
        </button>
        <button type="button" className="btn-sm btn-danger" disabled={isRevoking} onClick={onRevoke}>
          Revoke
        </button>
      </div>
    </article>
  );
}
