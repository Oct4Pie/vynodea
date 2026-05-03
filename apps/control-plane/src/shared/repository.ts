import type { RuntimeRegistration } from "./types.js";

export interface RuntimeRepository {
  listRuntimes(): Promise<RuntimeRegistration[]>;
  findRuntime(runtimeIdOrSlug: string): Promise<RuntimeRegistration | undefined>;
  findActiveRuntimeBySlug(slug: string): Promise<RuntimeRegistration | undefined>;
  createRuntime(runtime: RuntimeRegistration): Promise<void>;
  updateRuntime(runtime: RuntimeRegistration): Promise<void>;
}
