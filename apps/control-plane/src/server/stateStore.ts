import fs from "node:fs/promises";
import path from "node:path";
import { publicUser } from "../shared/auth.js";
import type { AuthRepository, OAuthUserInput, RuntimeRepository } from "../shared/repository.js";
import type { AuthenticatedSession, ControlPlaneSession, ControlPlaneUser, OAuthState, RuntimeRegistration } from "../shared/types.js";
import type { ControlPlaneState } from "./types.js";

function freshEmptyState(): ControlPlaneState {
  return {
    runtimes: [],
    users: [],
    sessions: [],
    oauthStates: []
  };
}

export class ControlPlaneStateStore {
  constructor(private readonly statePath: string) {}

  async read(): Promise<ControlPlaneState> {
    try {
      const raw = await fs.readFile(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<ControlPlaneState>;
      return {
        runtimes: parsed.runtimes ?? [],
        users: parsed.users ?? [],
        sessions: parsed.sessions ?? [],
        oauthStates: parsed.oauthStates ?? []
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return freshEmptyState();
      throw error;
    }
  }

  async write(state: ControlPlaneState): Promise<void> {
    await fs.mkdir(path.dirname(this.statePath), { recursive: true });
    const tempPath = `${this.statePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tempPath, JSON.stringify(state, null, 2), { mode: 0o600 });
    await fs.rename(tempPath, this.statePath);
  }
}

export class JsonRuntimeRepository implements RuntimeRepository, AuthRepository {
  private readonly store: ControlPlaneStateStore;

  constructor(statePath: string) {
    this.store = new ControlPlaneStateStore(statePath);
  }

  async listRuntimesForUser(userId: string): Promise<RuntimeRegistration[]> {
    return (await this.store.read()).runtimes.filter((runtime) => runtime.userId === userId);
  }

  async countActiveRuntimes(): Promise<number> {
    return (await this.store.read()).runtimes.filter((runtime) => runtime.status !== "revoked").length;
  }

  async findRuntimeForUser(userId: string, runtimeIdOrSlug: string): Promise<RuntimeRegistration | undefined> {
    return (await this.store.read()).runtimes.find((runtime) => runtime.userId === userId && (runtime.id === runtimeIdOrSlug || runtime.slug === runtimeIdOrSlug));
  }

  async findActiveRuntimeBySlug(slug: string): Promise<RuntimeRegistration | undefined> {
    return (await this.store.read()).runtimes.find((runtime) => runtime.slug === slug && runtime.status !== "revoked");
  }

  async createRuntime(runtime: RuntimeRegistration): Promise<void> {
    const state = await this.store.read();
    state.runtimes.push(runtime);
    await this.store.write(state);
  }

  async updateRuntime(runtime: RuntimeRegistration): Promise<void> {
    const state = await this.store.read();
    const index = state.runtimes.findIndex((item) => item.id === runtime.id);
    if (index === -1) state.runtimes.push(runtime);
    else state.runtimes[index] = runtime;
    await this.store.write(state);
  }

  async upsertOAuthUser(input: OAuthUserInput): Promise<ControlPlaneUser> {
    const state = await this.store.read();
    const now = new Date().toISOString();
    const existing = state.users.find((user) => user.provider === input.provider && user.providerUserId === input.providerUserId);
    if (existing) {
      Object.assign(existing, {
        email: input.email,
        name: input.name,
        avatarUrl: input.avatarUrl,
        updatedAt: now
      });
      await this.store.write(state);
      return existing;
    }
    const user: ControlPlaneUser = {
      id: `user_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`,
      provider: input.provider,
      providerUserId: input.providerUserId,
      email: input.email,
      name: input.name,
      avatarUrl: input.avatarUrl,
      createdAt: now,
      updatedAt: now
    };
    state.users.push(user);
    await this.store.write(state);
    return user;
  }

  async createSession(input: ControlPlaneSession): Promise<void> {
    const state = await this.store.read();
    state.sessions.push(input);
    await this.store.write(state);
  }

  async findSessionByTokenHash(tokenHash: string, now: string): Promise<AuthenticatedSession | undefined> {
    const state = await this.store.read();
    const session = state.sessions.find((item) => item.tokenHash === tokenHash && item.expiresAt > now);
    if (!session) return undefined;
    const user = state.users.find((item) => item.id === session.userId);
    if (!user) return undefined;
    session.lastSeenAt = now;
    await this.store.write(state);
    return {
      session,
      user: publicUser(user)
    };
  }

  async deleteSessionByTokenHash(tokenHash: string): Promise<void> {
    const state = await this.store.read();
    state.sessions = state.sessions.filter((session) => session.tokenHash !== tokenHash);
    await this.store.write(state);
  }

  async createOAuthState(input: OAuthState): Promise<void> {
    const state = await this.store.read();
    state.oauthStates.push(input);
    await this.store.write(state);
  }

  async consumeOAuthState(stateId: string, provider: string, now: string): Promise<OAuthState | undefined> {
    const state = await this.store.read();
    const index = state.oauthStates.findIndex((item) => item.state === stateId && item.provider === provider && item.expiresAt > now);
    if (index === -1) return undefined;
    const [oauthState] = state.oauthStates.splice(index, 1);
    await this.store.write(state);
    return oauthState;
  }
}
