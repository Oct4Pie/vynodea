// SPDX-License-Identifier: Apache-2.0
import type { ConnectionBundle, LocalSetupRequest } from "./shared";
import { CopyButton, EmptyState } from "./shared";
import { shellQuote } from "./shared";

interface ConnectionPanelProps {
  selectedBundle: ConnectionBundle | null;
  localSetup: LocalSetupRequest;
  localConfigured: boolean;
  isConfiguring: boolean;
  onConfigureLocal: (runtimeId: string) => void;
}

export function ConnectionPanel({
  selectedBundle,
  localSetup,
  localConfigured,
  isConfiguring,
  onConfigureLocal,
}: ConnectionPanelProps) {
  return (
    <div className="panel connection-panel">
      <div className="panel-header">
        <h2>Connection Bundle</h2>
        <span className="badge">{selectedBundle ? selectedBundle.slug : "none"}</span>
      </div>
      {selectedBundle ? (
        <div className="bundle">
          <label>
            Agent URL
            <div className="copy-wrapper">
              <input readOnly value={selectedBundle.mcpUrl} />
              <CopyButton text={selectedBundle.mcpUrl} label="Agent URL copied!" />
            </div>
          </label>
          <label>
            Recommended command
            <div className="copy-wrapper">
              <input
                readOnly
                value={localSetup ? "vynodea remote connect" : selectedBundle.vynodeaCommand.map(shellQuote).join(" ")}
              />
              <CopyButton
                text={localSetup ? "vynodea remote connect" : selectedBundle.vynodeaCommand.map(shellQuote).join(" ")}
                label="Command copied!"
              />
            </div>
          </label>
          <details>
            <summary>Advanced connection details</summary>
            <label>
              Low-level command
              <textarea readOnly value={selectedBundle.vynodeaCommand.map(shellQuote).join(" ")} />
            </label>
            <label>
              Runtime env
              <textarea
                readOnly
                value={Object.entries(selectedBundle.env).map(([key, value]) => `${key}=${value}`).join("\n")}
              />
            </label>
            <label>
              Connector token
              <textarea readOnly value={selectedBundle.connectorToken} />
            </label>
          </details>
          {localSetup && !localConfigured ? (
            <button
              type="button"
              className="btn-primary"
              disabled={isConfiguring}
              onClick={() => onConfigureLocal(selectedBundle.runtimeId)}
            >
              Configure this machine
            </button>
          ) : null}
        </div>
      ) : (
        <EmptyState
          icon="🔌"
          title="No runtime selected"
          description="Select a runtime or create one to view connection details."
        />
      )}
    </div>
  );
}
