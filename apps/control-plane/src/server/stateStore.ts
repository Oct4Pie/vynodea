import fs from "node:fs/promises";
import path from "node:path";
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
