// SPDX-License-Identifier: Apache-2.0
import { NotFoundError, PolicyDeniedError } from "@vynodea/shared";
import type { RuntimeController } from "../runtimeController.js";
import type { AppRecord } from "../stateStore.js";
import { currentActor } from "../actorContext.js";
import { AuditLogger } from "../../audit/auditLogger.js";

const SEEN_EVERY_MS = 30_000;

// Apps are OAuth clients. The user can limit each one to some workspaces. Local clients
// (stdio, loopback HTTP) have no client id and are never limited.
export class AppManager {
  private readonly seenAt = new Map<string, { at: number; name?: string }>();
  private readonly audit: AuditLogger;

  constructor(private readonly controller: RuntimeController) {
    this.audit = new AuditLogger(controller.config.auditLogPath);
  }

  async seen(clientId: string, name?: string): Promise<void> {
    const last = this.seenAt.get(clientId);
    const now = Date.now();
    if (last && now - last.at < SEEN_EVERY_MS && (!name || name === last.name)) return;
    this.seenAt.set(clientId, { at: now, name: name ?? last?.name });
    await this.controller.store.saveAppSeen(clientId, name, new Date(now).toISOString());
  }

  async list(): Promise<AppRecord[]> {
    return this.controller.store.listApps();
  }

  // The workspaces the calling app may use, or null for all of them.
  async callerLimit(): Promise<string[] | null> {
    const actor = currentActor();
    if (actor.kind !== "agent" || !actor.clientId) return null;
    return this.controller.store.appWorkspaceIds(actor.clientId);
  }

  async assertCanUse(workspaceId: string): Promise<void> {
    const limit = await this.callerLimit();
    if (limit && !limit.includes(workspaceId)) throw await this.limitError(limit);
  }

  async assertCanCreate(): Promise<void> {
    const limit = await this.callerLimit();
    if (limit) throw await this.limitError(limit);
  }

  // Drops items that belong to workspaces the calling app can't use.
  async visible<T>(items: T[], workspaceIdOf: (item: T) => string | undefined): Promise<T[]> {
    const limit = await this.callerLimit();
    if (!limit) return items;
    return items.filter((item) => {
      const id = workspaceIdOf(item);
      return id !== undefined && limit.includes(id);
    });
  }

  async setWorkspaces(clientId: string, workspaces: string[] | null): Promise<AppRecord> {
    if (currentActor().kind !== "operator") {
      throw new PolicyDeniedError("Only the user can change which workspaces an app may use, from the Vynodea dashboard or CLI.");
    }
    const app = (await this.list()).find((item) => item.clientId === clientId);
    if (!app) throw new NotFoundError("App not found.");
    const known = await this.controller.listWorkspaces();
    const ids = workspaces && [...new Set(workspaces.map((selector) => {
      const workspace = known.find((item) => item.id === selector || item.name === selector || item.slug === selector);
      if (!workspace) throw new NotFoundError(`Workspace not found: ${selector}`);
      return workspace.id;
    }))];
    await this.controller.store.setAppWorkspaces(clientId, ids);
    await this.audit.record({ tool: "app_workspaces", args: { clientId, workspaceIds: ids }, risk: "medium", result: "success", clientId: "operator" });
    return { ...app, workspaceIds: ids };
  }

  private async limitError(limit: string[]): Promise<PolicyDeniedError> {
    const names = (await this.controller.listWorkspaces()).filter((item) => limit.includes(item.id)).map((item) => item.name);
    const allowed = names.length ? `This app can only use these workspaces: ${names.join(", ")}.` : "This app can't use any workspace.";
    return new PolicyDeniedError(`${allowed} The user can change that in the Vynodea dashboard under Apps.`, "APP_WORKSPACE_LIMIT");
  }
}
