// SPDX-License-Identifier: Apache-2.0
import type { ConnectionState } from "./types";

const config: Record<ConnectionState, { icon: string; className: string }> = {
  connected: { icon: "●", className: "badge-ok" },
  "not-connected": { icon: "○", className: "" },
  stale: { icon: "⚠", className: "badge-warn" },
  error: { icon: "✕", className: "badge-danger" },
  missing: { icon: "○", className: "" },
};

export function StatusBadge({ state, label }: { state: ConnectionState; label: string }) {
  const { icon, className } = config[state] ?? config.missing;
  return (
    <span className={`badge status-badge ${className}`}>
      <span className="status-dot" aria-hidden="true">{icon}</span>
      {label}
    </span>
  );
}
