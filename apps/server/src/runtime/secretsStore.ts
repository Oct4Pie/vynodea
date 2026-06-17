// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import path from "node:path";
import type { SecretMetadata } from "@vynodea/shared";
import { z } from "zod";

interface StoredSecret extends SecretMetadata {
  value: string;
  createdAt: string;
}

const storedSecretSchema = z.object({
  workspaceId: z.string(),
  name: z.string(),
  value: z.string(),
  createdAt: z.string(),
  updatedAt: z.string()
});

export class SecretsStore {
  constructor(private readonly secretsPath: string) {}

  async list(workspaceId: string): Promise<SecretMetadata[]> {
    const data = await this.readAll();
    return data
      .filter((secret) => secret.workspaceId === workspaceId)
      .map(({ workspaceId: secretWorkspaceId, name, updatedAt }) => ({ workspaceId: secretWorkspaceId, name, updatedAt }))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  async get(workspaceId: string, name: string): Promise<StoredSecret | undefined> {
    return (await this.readAll()).find((secret) => secret.workspaceId === workspaceId && secret.name === name);
  }

  async set(workspaceId: string, name: string, value: string): Promise<SecretMetadata> {
    const data = await this.readAll();
    const now = new Date().toISOString();
    const existing = data.find((secret) => secret.workspaceId === workspaceId && secret.name === name);
    if (existing) {
      existing.value = value;
      existing.updatedAt = now;
    } else {
      data.push({
        workspaceId,
        name,
        value,
        createdAt: now,
        updatedAt: now
      });
    }
    await this.writeAll(data);
    return { workspaceId, name, updatedAt: now };
  }

  async delete(workspaceId: string, name: string): Promise<boolean> {
    const data = await this.readAll();
    const next = data.filter((secret) => !(secret.workspaceId === workspaceId && secret.name === name));
    if (next.length === data.length) return false;
    await this.writeAll(next);
    return true;
  }

  async deleteWorkspace(workspaceId: string): Promise<void> {
    const data = await this.readAll();
    const next = data.filter((secret) => secret.workspaceId !== workspaceId);
    if (next.length === data.length) return;
    await this.writeAll(next);
  }

  private async readAll(): Promise<StoredSecret[]> {
    try {
      const raw = await fs.readFile(this.secretsPath, "utf8");
      return z.array(storedSecretSchema).catch([]).parse(JSON.parse(raw));
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) return [];
      throw error;
    }
  }

  private async writeAll(data: StoredSecret[]): Promise<void> {
    await fs.mkdir(path.dirname(this.secretsPath), { recursive: true });
    await fs.writeFile(this.secretsPath, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await fs.chmod(this.secretsPath, 0o600).catch(() => undefined);
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && Reflect.get(error, "code") === code;
}
