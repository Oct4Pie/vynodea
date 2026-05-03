import fs from "node:fs/promises";
import path from "node:path";
import type { RuntimeRepository } from "../shared/repository.js";
import type { RuntimeRegistration } from "../shared/types.js";
import type { ControlPlaneState } from "./types.js";

const emptyState: ControlPlaneState = {
  runtimes: []
};

export class ControlPlaneStateStore {
  constructor(private readonly statePath: string) {}

  async read(): Promise<ControlPlaneState> {
    try {
      const raw = await fs.readFile(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<ControlPlaneState>;
      return {
        runtimes: parsed.runtimes ?? []
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...emptyState };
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

export class JsonRuntimeRepository implements RuntimeRepository {
  private readonly store: ControlPlaneStateStore;

  constructor(statePath: string) {
    this.store = new ControlPlaneStateStore(statePath);
  }

  async listRuntimes(): Promise<RuntimeRegistration[]> {
    return (await this.store.read()).runtimes;
  }

  async findRuntime(runtimeIdOrSlug: string): Promise<RuntimeRegistration | undefined> {
    return (await this.store.read()).runtimes.find((runtime) => runtime.id === runtimeIdOrSlug || runtime.slug === runtimeIdOrSlug);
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
}
