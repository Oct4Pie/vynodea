// SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { RuntimeController } from "../runtimeController.js";
import { NotFoundError, PolicyDeniedError, RuntimeError } from "@vynodea/shared";
import { z } from "zod";
import { currentActor } from "../actorContext.js";
import { serialized } from "../helpers/sharedHelpers.js";

export interface Task {
  id: string;
  workspaceId: string;
  title: string;
  description?: string;
  status: "todo" | "in_progress" | "done";
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
  createdBy?: string;
  updatedBy?: string;
  owner?: string;
}

const taskSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  title: z.string(),
  description: z.string().optional(),
  status: z.enum(["todo", "in_progress", "done"]),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().optional(),
  createdBy: z.string().optional(),
  updatedBy: z.string().optional(),
  owner: z.string().optional()
});

export class TaskManager {
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(private readonly controller: RuntimeController) {}

  private async tasksFile(workspaceId?: string): Promise<{ workspaceId: string; file: string }> {
    if (!workspaceId) throw new PolicyDeniedError("workspaceId is required.");
    const state = await this.controller.store.read();
    const workspace = state.workspaces.find((item) => item.id === workspaceId);
    if (!workspace) throw new NotFoundError("Workspace not found.");
    return { workspaceId: workspace.id, file: path.join(workspace.rootPath, ".runtime", "tasks.json") };
  }

  private async read(file: string): Promise<Task[]> {
    try {
      const raw = await fs.readFile(file, "utf8");
      return z.array(taskSchema).catch([]).parse(JSON.parse(raw));
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) return [];
      throw error;
    }
  }

  private async write(file: string, tasks: Task[]): Promise<void> {
    await fs.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(tasks, null, 2));
    await fs.rename(tmp, file);
  }

  // Read, change and write under one lock so concurrent agents don't drop each other's tasks.
  private async change<T>(workspaceId: string | undefined, fn: (tasks: Task[], workspaceId: string) => T): Promise<T> {
    const target = await this.tasksFile(workspaceId);
    return serialized(this.locks, target.file, async () => {
      const tasks = await this.read(target.file);
      const result = fn(tasks, target.workspaceId);
      await this.write(target.file, tasks);
      return result;
    });
  }

  private id(): string {
    return `task_${Math.random().toString(36).slice(2, 10)}`;
  }

  async create(input: { workspaceId?: string; title: string; description?: string; status?: Task["status"] }): Promise<Task> {
    const task = await this.change(input.workspaceId, (tasks, workspaceId) => {
      const now = new Date().toISOString();
      const agent = agentId();
      const created: Task = {
        id: this.id(),
        workspaceId,
        title: input.title.trim(),
        description: input.description?.trim() || undefined,
        status: input.status ?? "todo",
        createdAt: now,
        updatedAt: now,
        completedAt: input.status === "done" ? now : undefined,
        createdBy: agent,
        updatedBy: agent,
        owner: agent
      };
      tasks.push(created);
      return created;
    });
    this.controller.logger.info("Task created", { workspaceId: task.workspaceId, taskId: task.id, title: task.title });
    return task;
  }

  async list(input: { workspaceId?: string; status?: Task["status"] }): Promise<Task[]> {
    const tasks = await this.read((await this.tasksFile(input.workspaceId)).file);
    if (input.status) return tasks.filter((t) => t.status === input.status);
    return tasks;
  }

  async update(input: { workspaceId?: string; taskId: string; title?: string; description?: string; status?: Task["status"]; claim?: boolean }): Promise<Task> {
    const task = await this.change(input.workspaceId, (tasks) => {
      const found = tasks.find((t) => t.id === input.taskId);
      if (!found) throw new RuntimeError(`Task not found: ${input.taskId}`, "NOT_FOUND", 404);
      if (input.title !== undefined) found.title = input.title.trim();
      if (input.description !== undefined) found.description = input.description?.trim() || undefined;
      if (input.status !== undefined) {
        found.status = input.status;
        if (input.status === "done") found.completedAt = new Date().toISOString();
        else found.completedAt = undefined;
      }
      found.updatedAt = new Date().toISOString();
      found.updatedBy = agentId();
      if (input.claim) found.owner = agentId();
      return found;
    });
    this.controller.logger.info("Task updated", { workspaceId: input.workspaceId, taskId: task.id, status: task.status });
    return task;
  }

  // Claiming marks the task in progress and makes the caller its owner, so other agents see who works on it.
  async claim(input: { workspaceId?: string; taskId: string }): Promise<Task> {
    return this.update({ ...input, status: "in_progress", claim: true });
  }

  async complete(input: { workspaceId?: string; taskId: string }): Promise<Task> {
    return this.update({ ...input, status: "done" });
  }

  async delete(input: { workspaceId?: string; taskId: string }): Promise<{ deletedTaskId: string }> {
    await this.change(input.workspaceId, (tasks) => {
      const index = tasks.findIndex((t) => t.id === input.taskId);
      if (index === -1) throw new RuntimeError(`Task not found: ${input.taskId}`, "NOT_FOUND", 404);
      tasks.splice(index, 1);
    });
    this.controller.logger.info("Task deleted", { workspaceId: input.workspaceId, taskId: input.taskId });
    return { deletedTaskId: input.taskId };
  }
}

function agentId(): string | undefined {
  const actor = currentActor();
  return actor.kind === "agent" ? actor.agentId : undefined;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && Reflect.get(error, "code") === code;
}
