// SPDX-License-Identifier: Apache-2.0
import type { ConnectionBundle, LocalSetupRequest, RuntimeListItem } from "./shared";
import { CopyButton, EmptyState, SkeletonPanel, StatusBadge } from "./shared";
import { connectionLabel, navigate, relativeTime, runtimeConnectionState, shellQuote } from "./shared";
import { useLiveTime } from "./shared";

interface RuntimeDetailProps {
  runtimeId: string;
  runtimes: RuntimeListItem[];
  loading: boolean;
  selectedBundle: ConnectionBundle | null;
  localSetup: LocalSetupRequest;
  localConfigured: boolean;
  isActionPending: (key: string) => boolean;
  onLoadBundle: (runtimeId: string) => void;
  onConfigureRuntime: (runtimeId: string) => void;
  onRotateToken: (runtimeId: string) => void;
  onRevokeRuntime: (runtimeId: string) => void;
}

export function RuntimeDetail({
  runtimeId,
  runtimes,
  loading,
  selectedBundle,
  localSetup,
  localConfigured,
  isActionPending,
  onLoadBundle,
  onConfigureRuntime,
  onRotateToken,
  onRevokeRuntime,
}: RuntimeDetailProps) {
  useLiveTime(10_000);

  const runtime = runtimes.find((r) => r.id === runtimeId || r.slug === runtimeId);

  if (loading && !runtime) {
    return <SkeletonPanel />;
  }

  if (!runtime) {
    return (
      <EmptyState
        icon="🔍"
        title="Runtime not found"
        description="This runtime may have been revoked or doesn't exist."
        action={
          <button type="button" className="btn-primary" onClick={() => navigate({ page: "runtimes" })}>
            Back to Runtimes
          </button>
        }
      />
    );
  }

  const state = runtimeConnectionState(runtime);
  const bundle = selectedBundle?.runtimeId === runtime.id ? selectedBundle : null;

  return (
    <div className="runtime-detail-page">
      <div className="page-header">
        <div className="page-header-row">
          <h2>{runtime.slug}</h2>
          <StatusBadge state={state} label={connectionLabel(state)} />
        </div>
      </div>

      <div className="runtime-detail-grid">
        <div className="panel">
          <div className="panel-header">
            <h3>Overview</h3>
          </div>
          <div className="runtime-detail-info">
            <div className="detail-row">
              <span className="detail-label">Public URL</span>
              <div className="copy-wrapper">
                <a href={runtime.publicUrl} target="_blank" rel="noreferrer">{runtime.publicUrl}</a>
                <CopyButton text={runtime.publicUrl} label="URL copied!" />
              </div>
            </div>
            <div className="detail-row">
              <span className="detail-label">MCP Endpoint</span>
              <div className="copy-wrapper">
                <code>{runtime.publicUrl}/mcp</code>
                <CopyButton text={`${runtime.publicUrl}/mcp`} label="MCP URL copied!" />
              </div>
            </div>
            <div className="detail-row">
              <span className="detail-label">Target</span>
              <code>{runtime.targetUrl ?? "not connected"}</code>
            </div>
            <div className="detail-row">
              <span className="detail-label">Local Service</span>
              <code>{runtime.localService}</code>
            </div>
            {runtime.targetUpdatedAt ? (
              <div className="detail-row">
                <span className="detail-label">Last Seen</span>
                <span className="runtime-last-seen-live">{relativeTime(runtime.targetUpdatedAt)}</span>
              </div>
            ) : null}
            {state === "stale" ? (
              <div className="runtime-action-needed badge badge-warn" style={{ marginTop: "var(--space-sm)" }}>
                ⚠ Connector is stale — run <code>vynodea start --cloud</code> to reconnect
              </div>
            ) : null}
            {runtime.lastError && state === "error" ? (
              <div className="runtime-error" role="alert">
                <span aria-hidden="true">✕</span> {runtime.lastError}
              </div>
            ) : null}
          </div>
        </div>

        <div className="panel">
          <div className="panel-header">
            <h3>Connection Bundle</h3>
            {!bundle ? (
              <button
                type="button"
                className="btn-sm"
                disabled={isActionPending(`bundle:load:${runtime.id}`)}
                onClick={() => onLoadBundle(runtime.id)}
              >
                {isActionPending(`bundle:load:${runtime.id}`) ? "Loading..." : "Load details"}
              </button>
            ) : null}
          </div>
          {bundle ? (
            <div className="bundle">
              <label>
                Agent URL
                <div className="copy-wrapper">
                  <input readOnly value={bundle.mcpUrl} />
                  <CopyButton text={bundle.mcpUrl} label="Agent URL copied!" />
                </div>
              </label>
              <label>
                Start command
                <div className="copy-wrapper">
                  <input
                    readOnly
                    value={localSetup ? "vynodea start --cloud" : bundle.vynodeaCommand.map(shellQuote).join(" ")}
                  />
                  <CopyButton
                    text={localSetup ? "vynodea start --cloud" : bundle.vynodeaCommand.map(shellQuote).join(" ")}
                    label="Command copied!"
                  />
                </div>
              </label>
              <details>
                <summary>Advanced details</summary>
                <label>
                  Runtime env
                  <textarea
                    readOnly
                    value={Object.entries(bundle.env).map(([k, v]) => `${k}=${v}`).join("\n")}
                  />
                </label>
                <label>
                  Connector token
                  <textarea readOnly value={bundle.connectorToken} />
                </label>
              </details>
              {localSetup && !localConfigured ? (
                <button
                  type="button"
                  className="btn-primary"
                  disabled={isActionPending(`runtime:${runtime.id}:configure`)}
                  onClick={() => onConfigureRuntime(runtime.id)}
                >
                  Configure this machine
                </button>
              ) : null}
            </div>
          ) : (
            <div className="bundle-placeholder">
              <p className="meta">Click “Load details” to view the connection bundle and connector token.</p>
            </div>
          )}
        </div>

        <div className="panel">
          <div className="panel-header">
            <h3>Actions</h3>
          </div>
          <div className="runtime-actions-panel">
            <button
              type="button"
              className="btn-danger"
              disabled={isActionPending(`runtime:${runtime.id}:rotate-token`)}
              onClick={() => onRotateToken(runtime.id)}
            >
              Rotate connector token
            </button>
            <p className="meta">Invalidates the current token. Existing connectors will need to be reconfigured.</p>
            <button
              type="button"
              className="btn-danger"
              disabled={isActionPending(`runtime:${runtime.id}:revoke`)}
              onClick={() => onRevokeRuntime(runtime.id)}
            >
              Revoke runtime
            </button>
            <p className="meta">Permanently removes this runtime. The public URL will stop working.</p>
          </div>
        </div>
      </div>
    </div>
  );
}
