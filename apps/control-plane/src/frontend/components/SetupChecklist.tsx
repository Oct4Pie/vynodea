// SPDX-License-Identifier: Apache-2.0
import type { AuthStatus, ConnectionState, LocalSetupRequest, RuntimeListItem } from "./shared";
import { StatusBadge } from "./shared";
import { connectionLabel, connectorDetail, localSetupDetail } from "./shared";

interface SetupChecklistProps {
  auth: AuthStatus;
  selectedRuntime: RuntimeListItem | undefined;
  connectionState: ConnectionState;
  localSetup: LocalSetupRequest;
  localConfigured: boolean;
  runtimeCount: number;
}

export function SetupChecklist({
  auth,
  selectedRuntime,
  connectionState,
  localSetup,
  localConfigured,
  runtimeCount,
}: SetupChecklistProps) {
  return (
    <div className="panel setup-panel">
      <div className="panel-header">
        <h2>Getting Started</h2>
        <StatusBadge state={connectionState} label={connectionLabel(connectionState)} />
      </div>
      <ol className="steps">
        <li className="step done">
          <div className="step-content">
            <strong>Sign in</strong>
            <span>{auth.user?.email ?? auth.user?.name}</span>
          </div>
        </li>
        <li className={`step ${selectedRuntime ? "done" : "current"}`}>
          <div className="step-content">
            <strong>Reserve runtime URL</strong>
            <span>{selectedRuntime ? selectedRuntime.publicUrl : "Choose a slug to get your stable URL."}</span>
          </div>
        </li>
        <li className={`step ${localSetup ? (localConfigured ? "done" : "current") : ""}`}>
          <div className="step-content">
            <strong>Configure local machine</strong>
            <span>{localSetupDetail(localSetup, localConfigured, selectedRuntime, runtimeCount)}</span>
          </div>
        </li>
        <li className={`step ${connectionState === "connected" ? "done" : selectedRuntime ? "current" : ""}`}>
          <div className="step-content">
            <strong>Start connector</strong>
            <span>{connectorDetail(selectedRuntime)}</span>
          </div>
        </li>
        <li className={`step ${connectionState === "connected" ? "done" : ""}`}>
          <div className="step-content">
            <strong>Use in your client</strong>
            <span>{selectedRuntime ? `${selectedRuntime.publicUrl}/mcp` : "The client URL appears after setup."}</span>
          </div>
        </li>
      </ol>
    </div>
  );
}
