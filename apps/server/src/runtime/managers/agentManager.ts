// SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import path from "node:path";
import type { AgentPresence, Workspace } from "@vynodea/shared";
import type { RuntimeController } from "../runtimeController.js";
import type { AgentRecord } from "../stateStore.js";
import { currentActor, noteWarning } from "../actorContext.js";

const ACTIVE_MS = 10 * 60_000;
const RECENT_FILES_MS = 30 * 60_000;
const TOUCH_EVERY_MS = 10_000;

export type AgentIdentity = Pick<AgentRecord, "id" | "clientName" | "clientVersion" | "clientId" | "startedAt">;

export function newAgentId(): string {
  return `agt_${crypto.randomBytes(4).toString("hex").slice(0, 6)}`;
}

// Agents are rows in the database because stdio agents, the dashboard and the CLI
// run in separate processes. What an agent last read stays in this process.
export class AgentManager {
  private readonly own = new Map<string, AgentRecord>();
  private readonly seen = new Map<string, Map<string, number>>();

  constructor(private readonly controller: RuntimeController) {}

  async touch(identity: AgentIdentity, workspaceId?: string): Promise<void> {
    const record = this.own.get(identity.id);
    const now = Date.now();
    const sameWorkspace = !workspaceId || workspaceId === record?.workspaceId;
    if (record && sameWorkspace && now - Date.parse(record.lastActiveAt) < TOUCH_EVERY_MS) return;
    const next: AgentRecord = {
      ...identity,
      workspaceId: workspaceId ?? record?.workspaceId,
      lastActiveAt: new Date(now).toISOString(),
      files: record?.files ?? []
    };
    this.own.set(identity.id, next);
    await this.controller.store.saveAgent(next);
  }

  async leave(agentId: string): Promise<void> {
    const record = this.own.get(agentId);
    if (!record) return;
    record.workspaceId = undefined;
    await this.controller.store.saveAgent(record);
  }

  // The row stays so its recent files still count for overlap warnings.
  async end(agentId: string): Promise<void> {
    await this.leave(agentId);
    this.own.delete(agentId);
    this.seen.delete(agentId);
  }

  read(workspace: Workspace, file: string): void {
    const agentId = callerId();
    if (agentId) this.seenBy(agentId).set(fileKey(workspace, file), Date.now());
  }

  // Records files the calling agent changed and warns when another agent changed one
  // of them after this agent last read or wrote it.
  async wrote(workspace: Workspace, files: string[]): Promise<void> {
    const agentId = callerId();
    const record = agentId ? this.own.get(agentId) : undefined;
    if (!agentId || !record) return;
    const now = Date.now();
    const at = new Date(now).toISOString();
    const paths = files.map((file) => relativePath(workspace, file));
    const seen = this.seenBy(agentId);
    const others = (await this.controller.store.listAgents()).filter((agent) => agent.id !== agentId);
    for (const file of paths) {
      const since = seen.get(fileKey(workspace, file)) ?? 0;
      for (const other of others) {
        const change = other.files.find((item) => item.workspaceId === workspace.id && item.path === file && Date.parse(item.at) > since);
        if (change) noteWarning(`${file} was changed by ${other.id} (${other.clientName ?? "unknown client"}) at ${change.at}, after you last read or wrote it.`);
      }
      seen.set(fileKey(workspace, file), now);
    }
    const kept = record.files.filter((item) => now - Date.parse(item.at) < RECENT_FILES_MS && !(item.workspaceId === workspace.id && paths.includes(item.path)));
    record.files = [...paths.map((file) => ({ workspaceId: workspace.id, path: file, at })), ...kept].slice(0, 50);
    record.lastActiveAt = at;
    await this.controller.store.saveAgent(record);
  }

  async active(workspaceId?: string, exceptId?: string): Promise<AgentPresence[]> {
    const now = Date.now();
    const agents = (await this.controller.store.listAgents()).filter(
      (agent) => agent.id !== exceptId && agent.workspaceId && (!workspaceId || agent.workspaceId === workspaceId) && now - Date.parse(agent.lastActiveAt) < ACTIVE_MS
    );
    if (!agents.length) return [];
    const state = await this.controller.store.read();
    const tasks = new Map<string, Awaited<ReturnType<RuntimeController["taskList"]>>>();
    for (const id of new Set(agents.map((agent) => agent.workspaceId ?? ""))) {
      tasks.set(id, await this.controller.taskManager.list({ workspaceId: id }).catch(() => []));
    }
    return agents.map((agent) => {
      const task = tasks.get(agent.workspaceId ?? "")?.find((item) => item.status === "in_progress" && item.owner === agent.id);
      return {
        id: agent.id,
        client: agent.clientName ?? "unknown",
        clientVersion: agent.clientVersion,
        clientId: agent.clientId,
        workspaceId: agent.workspaceId,
        since: agent.startedAt,
        lastActive: agent.lastActiveAt,
        task: task ? { id: task.id, title: task.title } : null,
        recentFiles: agent.files
          .filter((item) => item.workspaceId === agent.workspaceId && now - Date.parse(item.at) < RECENT_FILES_MS)
          .slice(0, 10)
          .map((item) => item.path),
        processes: state.processes
          .filter((item) => item.agentId === agent.id && item.status === "running")
          .map((item) => ({ id: item.id, command: item.cmd }))
      };
    });
  }

  private seenBy(agentId: string): Map<string, number> {
    let seen = this.seen.get(agentId);
    if (!seen) this.seen.set(agentId, (seen = new Map()));
    return seen;
  }
}

function callerId(): string | undefined {
  const actor = currentActor();
  return actor.kind === "agent" ? actor.agentId : undefined;
}

function relativePath(workspace: Workspace, file: string): string {
  return path.isAbsolute(file) ? path.relative(workspace.repoPath, file).split(path.sep).join("/") : file;
}

function fileKey(workspace: Workspace, file: string): string {
  return `${workspace.id}:${relativePath(workspace, file)}`;
}
