// SPDX-License-Identifier: Apache-2.0
import type { AuthStatus, ConnectionBundle, ConnectionState, LocalSetupRequest, PendingOAuthRequest, RuntimeListItem, Summary } from "./shared";
import { CopyButton, EmptyState, SectionError, SkeletonPanel } from "./shared";
import { cancelPendingOAuth, navigate, runtimeConnectionState } from "./shared";
import { SetupChecklist } from "./SetupChecklist";
import { ConnectionPanel } from "./ConnectionPanel";

interface HomePageProps {
  auth: AuthStatus;
  summary: Summary | null;
  summaryLoading: boolean;
  summaryError: string | null;
  selectedBundle: ConnectionBundle | null;
  localSetup: LocalSetupRequest;
  localConfigured: boolean;
  pendingOAuth: PendingOAuthRequest | null;
  isActionPending: (key: string) => boolean;
  onLoadSummary: () => void;
  onConfigureRuntime: (runtimeId: string) => void;
}

export function HomePage({
  auth,
  summary,
  summaryLoading,
  summaryError,
  selectedBundle,
  localSetup,
  localConfigured,
  pendingOAuth,
  isActionPending,
  onLoadSummary,
  onConfigureRuntime,
}: HomePageProps) {
  const runtimes = summary?.runtimes ?? [];
  const selectedRuntime = selectedBundle
    ? runtimes.find((r) => r.id === selectedBundle.runtimeId) ?? runtimes[0]
    : runtimes[0];
  const connectionState: ConnectionState = selectedRuntime
    ? runtimeConnectionState(selectedRuntime)
    : "missing";

  return (
    <div className="home-page">
      {/* Pending OAuth banner */}
      {pendingOAuth ? (
        <div className="panel oauth-panel">
          <div>
            <div className="eyebrow">Authorization</div>
            <h2>Continue connecting {pendingOAuth.clientLabel}</h2>
            <p>
              {pendingOAuth.clientLabel} is asking to use <code>{pendingOAuth.resourceLabel}</code> with your Vynodea account.
            </p>
            <div className="oauth-scopes">
              <span className="oauth-scope-badge">mcp:read</span>
              <span className="oauth-scope-badge">mcp:write</span>
              <span className="oauth-scope-badge">runtime:connect</span>
            </div>
            <p className="meta">Callback: {pendingOAuth.redirectHost}</p>
          </div>
          <div className="button-row">
            <button type="button" className="btn-primary" onClick={() => window.location.assign(pendingOAuth.returnTo)}>
              Approve &amp; Continue
            </button>
            <button type="button" onClick={() => cancelPendingOAuth(pendingOAuth)}>
              Deny
            </button>
          </div>
        </div>
      ) : null}

      {summaryError ? (
        <SectionError message={summaryError} onRetry={onLoadSummary} />
      ) : null}

      {summaryLoading && !summary ? (
        <SkeletonPanel />
      ) : runtimes.length === 0 ? (
        <GettingStartedGuide />
      ) : (
        <>
          {/* Quick access hero */}
          {selectedRuntime ? (
            <div className="panel hero-panel">
              <div>
                <h2>Your runtime is ready</h2>
                <p>
                  Use <code>{selectedRuntime.publicUrl}</code> as the stable public home for this machine.
                </p>
                <p className="meta">
                  {summary?.routing.runtimeWildcard ? `Runtime hosts: ${summary.routing.runtimeWildcard}` : ""}
                </p>
              </div>
              <div className="provision-form">
                <label>
                  Agent URL
                  <div className="copy-wrapper">
                    <input readOnly value={`${selectedRuntime.publicUrl}/mcp`} />
                    <CopyButton text={`${selectedRuntime.publicUrl}/mcp`} label="Agent URL copied!" />
                  </div>
                </label>
                <label>
                  Start command
                  <div className="copy-wrapper">
                    <input readOnly value="vynodea start --cloud" />
                    <CopyButton text="vynodea start --cloud" label="Command copied!" />
                  </div>
                </label>
              </div>
            </div>
          ) : null}

          <SetupChecklist
            auth={auth}
            selectedRuntime={selectedRuntime}
            connectionState={connectionState}
            localSetup={localSetup}
            localConfigured={localConfigured}
            runtimeCount={runtimes.length}
          />

          {selectedRuntime ? (
            <ConnectionPanel
              selectedBundle={selectedBundle}
              localSetup={localSetup}
              localConfigured={localConfigured}
              isConfiguring={isActionPending(`runtime:${selectedRuntime.id}:configure`)}
              onConfigureLocal={onConfigureRuntime}
            />
          ) : null}
        </>
      )}
    </div>
  );
}

function GettingStartedGuide() {
  return (
    <div className="getting-started">
      <div className="panel getting-started-panel">
        <div className="getting-started-content">
          <span className="getting-started-icon" aria-hidden="true">🚀</span>
          <h2>Welcome to Vynodea Cloud</h2>
          <p>
            Get a stable public URL for your MCP server in three steps.
            Your runtime URL stays the same even when your machine reconnects.
          </p>
          <ol className="getting-started-steps">
            <li>
              <strong>Reserve a runtime URL</strong>
              <span>Pick a slug to get your unique endpoint</span>
            </li>
            <li>
              <strong>Start the connector</strong>
              <span>Run <code>vynodea start --cloud</code> on your machine</span>
            </li>
            <li>
              <strong>Connect your client</strong>
              <span>Point any MCP client to your public URL</span>
            </li>
          </ol>
          <button
            type="button"
            className="btn-primary"
            onClick={() => navigate({ page: "runtime-create" })}
          >
            Create your first runtime
          </button>
        </div>
      </div>
    </div>
  );
}
