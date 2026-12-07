// SPDX-License-Identifier: Apache-2.0
import type { InferResponseType } from "hono/client";
import type { api } from "./api";

export type AuthStatus = InferResponseType<typeof api.api.auth.me.$get>;
export type Summary = InferResponseType<typeof api.api.summary.$get>;
export type RuntimeRegistration = InferResponseType<typeof api.api.runtimes.$post>;
export type ConnectionBundle = InferResponseType<(typeof api.api.runtimes)[":id"]["connection-bundle"]["$get"]>;
export type GitHubStatus = InferResponseType<typeof api.api.github.status.$get>;
export type SessionInfo = InferResponseType<typeof api.api.auth.sessions.$get>[number];
export type OAuthClientInfo = InferResponseType<typeof api.api.oauth.clients.$get>[number];

export interface ToastMessage {
  id: number;
  message: string;
  type: "success" | "error" | "warning" | "info";
}

export interface ConfirmPrompt {
  title: string;
  message: string;
  confirmLabel: string;
  tone?: "danger" | "primary";
  onConfirm: () => void;
}

export type ConnectionState = "missing" | "not-connected" | "stale" | "connected" | "error";
export type RuntimeListItem = NonNullable<Summary>["runtimes"][number];
export type LocalSetupRequest = { setupUrl: string; nonce: string; profileName: string; runtimeSlug?: string } | null;

export type Route =
  | { page: "home" }
  | { page: "runtimes" }
  | { page: "runtime-detail"; id: string }
  | { page: "runtime-create" }
  | { page: "github" }
  | { page: "account" }
  | { page: "settings" }
  | { page: "admin" }
  | { page: "reset-password"; token: string }
  | { page: "verify-email"; token: string };

export interface PendingOAuthRequest {
  returnTo: string;
  clientLabel: string;
  redirectHost: string;
  redirectUri: string;
  resourceLabel: string;
  state?: string;
}
