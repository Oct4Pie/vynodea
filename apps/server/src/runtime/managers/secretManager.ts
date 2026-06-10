// SPDX-License-Identifier: Apache-2.0
import {
  type SecretMetadata,
  NotFoundError,
  PolicyDeniedError,
  type ExecResult,
  type RuntimeState,
  type Workspace
} from "@vynodea/shared";
import type { RuntimeController } from "../runtimeController.js";
import {
  assertSecretName,
  assertEnvName,
  redactSecretValue,
  redactSecretValues,
  markSetupCacheStale
} from "../helpers/sharedHelpers.js";

export class SecretManager {
  constructor(private readonly controller: RuntimeController) {}

  private findWorkspace(state: RuntimeState, workspaceId?: string): Workspace {
    if (!workspaceId) throw new PolicyDeniedError("workspaceId is required.");
    const workspace = state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) throw new NotFoundError("Workspace not found.");
    return workspace;
  }

  async listSecrets(input: { workspaceId?: string } = {}): Promise<SecretMetadata[]> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    return this.controller.secrets.list(workspace.id);
  }

  async setSecret(input: { workspaceId?: string; name: string; value: string; approvalId?: string }): Promise<SecretMetadata> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    assertSecretName(input.name);
    await this.controller.approval.requireApprovalForRisk({
      approvalId: input.approvalId,
      action: "secrets.set",
      risk: "high",
      workspaceId: workspace.id,
      request: { name: input.name }
    });
    const metadata = await this.controller.secrets.set(workspace.id, input.name, input.value);
    if ((workspace.setupSecretNames ?? []).includes(input.name)) {
      markSetupCacheStale(workspace, `setup secret ${input.name} changed`);
      await this.controller.store.write(state);
    }
    this.controller.logger.info("Workspace secret updated", { workspaceId: workspace.id, name: input.name });
    return metadata;
  }

  async deleteSecret(input: { workspaceId?: string; name: string; approvalId?: string }): Promise<{ ok: true; workspaceId: string; name: string; removed: boolean }> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    assertSecretName(input.name);
    await this.controller.approval.requireApprovalForRisk({
      approvalId: input.approvalId,
      action: "secrets.delete",
      risk: "high",
      workspaceId: workspace.id,
      request: { name: input.name }
    });
    const removed = await this.controller.secrets.delete(workspace.id, input.name);
    if ((workspace.setupSecretNames ?? []).includes(input.name)) {
      workspace.setupSecretNames = (workspace.setupSecretNames ?? []).filter((name: string) => name !== input.name);
      markSetupCacheStale(workspace, `setup secret ${input.name} deleted`);
      workspace.lastUsedAt = new Date().toISOString();
      await this.controller.store.write(state);
    }
    this.controller.logger.info("Workspace secret deleted", { workspaceId: workspace.id, name: input.name, removed });
    return { ok: true, workspaceId: workspace.id, name: input.name, removed };
  }

  async useSecret(input: {
    workspaceId?: string;
    name: string;
    envName?: string;
    cmd: string;
    cwd?: string;
    timeoutMs?: number;
    maxOutputBytes?: number;
    service?: string;
    approvalId?: string;
  }): Promise<ExecResult & { usedSecrets: string[] }> {
    const state = await this.controller.store.read();
    const workspace = this.findWorkspace(state, input.workspaceId);
    assertSecretName(input.name);
    const envName = input.envName ?? input.name;
    assertEnvName(envName);
    const secret = await this.controller.secrets.get(workspace.id, input.name);
    if (!secret) throw new NotFoundError(`Secret not found: ${input.name}`);
    const result = await this.controller.exec({
      workspaceId: workspace.id,
      cmd: input.cmd,
      cwd: input.cwd,
      timeoutMs: input.timeoutMs,
      maxOutputBytes: input.maxOutputBytes,
      service: input.service,
      approvalId: input.approvalId,
      env: { [envName]: secret.value }
    });
    return {
      ...result,
      stdout: redactSecretValue(result.stdout, secret.value),
      stderr: redactSecretValue(result.stderr, secret.value),
      usedSecrets: [input.name]
    };
  }

  async workspaceSetupEnv(workspace: Workspace, env: Record<string, string>): Promise<Record<string, string>> {
    const setupSecrets: Record<string, string> = {};
    for (const name of workspace.setupSecretNames ?? []) {
      assertSecretName(name);
      const secret = await this.controller.secrets.get(workspace.id, name);
      if (secret) setupSecrets[name] = secret.value;
    }
    return {
      ...workspace.runtimeEnv,
      ...setupSecrets,
      ...env
    };
  }

  async workspaceSetupSecretValues(workspace: Workspace): Promise<string[]> {
    const values: string[] = [];
    for (const name of workspace.setupSecretNames ?? []) {
      assertSecretName(name);
      const secret = await this.controller.secrets.get(workspace.id, name);
      if (secret?.value) values.push(secret.value);
    }
    return values;
  }
}
