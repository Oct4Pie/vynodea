// SPDX-License-Identifier: Apache-2.0
import type { InferResponseType } from "hono/client";
import type { api } from "./api";

export type AuthStatus = InferResponseType<typeof api.api.auth.me.$get>;
export type Summary = InferResponseType<typeof api.api.summary.$get>;
export type ConnectionBundle = InferResponseType<(typeof api.api.runtimes)[":id"]["connection-bundle"]["$get"]>;
export type GitHubStatus = InferResponseType<typeof api.api.github.status.$get>;
export type SessionInfo = InferResponseType<typeof api.api.auth.sessions.$get>[number];
export type OAuthClientInfo = InferResponseType<typeof api.api.oauth.clients.$get>[number];
export type RuntimeListItem = NonNullable<Summary>["runtimes"][number];

export type LocalSetupRequest = { setupUrl: string; nonce: string; challenge?: string; profileName: string; runtimeSlug?: string } | null;

export type Route =
  | { page: "home" }
  | { page: "runtime-detail"; id: string }
  | { page: "runtime-create" }
  | { page: "clients" }
  | { page: "github" }
  | { page: "account" }
  | { page: "admin" }
  | { page: "signin" }
  | { page: "signup" }
  | { page: "forgot" }
  | { page: "reset-password"; token: string }
  | { page: "verify-email"; token: string };

export type RuntimeState = "connected" | "waiting" | "offline";

export interface PendingOAuthRequest {
  returnTo: string;
  clientLabel: string;
  redirectUri: string;
  state?: string;
}
