import type { AuthenticatedSession, ControlPlaneSession, ControlPlaneUser, OAuthState, RuntimeRegistration } from "./types.js";

export interface OAuthUserInput {
  provider: "github" | "mock";
  providerUserId: string;
  email?: string;
  name: string;
  avatarUrl?: string;
}

export interface RuntimeRepository {
  listRuntimesForUser(userId: string): Promise<RuntimeRegistration[]>;
  countActiveRuntimes(): Promise<number>;
  findRuntimeForUser(userId: string, runtimeIdOrSlug: string): Promise<RuntimeRegistration | undefined>;
  findActiveRuntimeBySlug(slug: string): Promise<RuntimeRegistration | undefined>;
  createRuntime(runtime: RuntimeRegistration): Promise<void>;
  updateRuntime(runtime: RuntimeRegistration): Promise<void>;
}

export interface AuthRepository {
  upsertOAuthUser(input: OAuthUserInput): Promise<ControlPlaneUser>;
  createSession(input: ControlPlaneSession): Promise<void>;
  findSessionByTokenHash(tokenHash: string, now: string): Promise<AuthenticatedSession | undefined>;
  deleteSessionByTokenHash(tokenHash: string): Promise<void>;
  createOAuthState(input: OAuthState): Promise<void>;
  consumeOAuthState(state: string, provider: string, now: string): Promise<OAuthState | undefined>;
}
