import type { ControlPlaneRuntimeConfig } from "../shared/types.js";
export type { ConnectionBundle, ControlPlaneSummary, RuntimeRegistration, RuntimeStatus, TunnelProvider, TunnelProvisionInput, TunnelProvisionResult } from "../shared/types.js";

export interface ControlPlaneConfig extends ControlPlaneRuntimeConfig {
  host: string;
  port: number;
  dataDir: string;
  statePath: string;
}

export interface ControlPlaneState {
  runtimes: import("../shared/types.js").RuntimeRegistration[];
}
