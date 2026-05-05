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
  users: import("../shared/types.js").ControlPlaneUser[];
  sessions: import("../shared/types.js").ControlPlaneSession[];
  passwordCredentials: import("../shared/types.js").PasswordCredential[];
  oauthStates: import("../shared/types.js").OAuthState[];
  mcpOAuthClients: import("../shared/types.js").McpOAuthClient[];
  mcpOAuthAuthorizationCodes: import("../shared/types.js").McpOAuthAuthorizationCode[];
  mcpOAuthRefreshTokens: import("../shared/types.js").McpOAuthRefreshToken[];
}
