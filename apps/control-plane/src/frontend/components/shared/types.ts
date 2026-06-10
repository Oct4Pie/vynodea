// SPDX-License-Identifier: Apache-2.0
import type { InferResponseType } from "hono/client";
import type { ControlPlaneApi } from "../../../shared/api";
import { hc } from "hono/client";

const api = hc<ControlPlaneApi>("/");

export type AuthStatus = InferResponseType<typeof api.api.auth.me.$get>;
export type Summary = InferResponseType<typeof api.api.summary.$get>;
export type RuntimeRegistration = InferResponseType<typeof api.api.runtimes.$post>;
export type ConnectionBundle = InferResponseType<(typeof api.api.runtimes)[":id"]["connection-bundle"]["$get"]>;
export type GitHubStatus = InferResponseType<typeof api.api.github.status.$get>;
export type SessionInfo = { id: string; createdAt: string; expiresAt: string; lastSeenAt: string; current: boolean };
export type OAuthClientInfo = { clientId: string; clientName: string; createdAt: string };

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
  | { page: "settings" };

export interface PendingOAuthRequest {
  returnTo: string;
  clientLabel: string;
  redirectHost: string;
  redirectUri: string;
  resourceLabel: string;
  state?: string;
}
