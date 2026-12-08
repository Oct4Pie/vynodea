// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs/promises";
import path from "node:path";
import type { RuntimeController } from "../runtimeController.js";
import { NotFoundError, PolicyDeniedError, RuntimeError } from "@vynodea/shared";
import { z } from "zod";

export interface Task {
  id: string;
  workspaceId: string;
  title: string;
  description?: string;
  status: "todo" | "in_progress" | "done";
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

const taskSchema = z.object({
  id: z.string(),
  workspaceId: z.string(),
  title: z.string(),
  description: z.string().optional(),
  status: z.enum(["todo", "in_progress", "done"]),
  createdAt: z.string(),
  updatedAt: z.string(),
  completedAt: z.string().optional()
});

export class TaskManager {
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
    await fs.writeFile(file, JSON.stringify(tasks, null, 2));
  }

  private id(): string {
    return `task_${Math.random().toString(36).slice(2, 10)}`;
  }

  async create(input: { workspaceId?: string; title: string; description?: string; status?: Task["status"] }): Promise<Task> {
    const { workspaceId, file } = await this.tasksFile(input.workspaceId);
    const tasks = await this.read(file);
    const now = new Date().toISOString();
    const task: Task = {
      id: this.id(),
      workspaceId,
      title: input.title.trim(),
      description: input.description?.trim() || undefined,
      status: input.status ?? "todo",
      createdAt: now,
      updatedAt: now,
      completedAt: input.status === "done" ? now : undefined
    };
    tasks.push(task);
    await this.write(file, tasks);
    this.controller.logger.info("Task created", { workspaceId, taskId: task.id, title: task.title });
    return task;
  }

  async list(input: { workspaceId?: string; status?: Task["status"] }): Promise<Task[]> {
    const tasks = await this.read((await this.tasksFile(input.workspaceId)).file);
    if (input.status) return tasks.filter((t) => t.status === input.status);
    return tasks;
  }

  async update(input: { workspaceId?: string; taskId: string; title?: string; description?: string; status?: Task["status"] }): Promise<Task> {
    const { file } = await this.tasksFile(input.workspaceId);
    const tasks = await this.read(file);
    const index = tasks.findIndex((t) => t.id === input.taskId);
    if (index === -1) throw new RuntimeError(`Task not found: ${input.taskId}`, "NOT_FOUND", 404);
    const task = tasks[index];
    if (input.title !== undefined) task.title = input.title.trim();
    if (input.description !== undefined) task.description = input.description?.trim() || undefined;
    if (input.status !== undefined) {
      task.status = input.status;
      if (input.status === "done") task.completedAt = new Date().toISOString();
      else task.completedAt = undefined;
    }
    task.updatedAt = new Date().toISOString();
    await this.write(file, tasks);
    this.controller.logger.info("Task updated", { workspaceId: input.workspaceId, taskId: task.id, status: task.status });
    return task;
  }

  async complete(input: { workspaceId?: string; taskId: string }): Promise<Task> {
    return this.update({ ...input, status: "done" });
  }

  async delete(input: { workspaceId?: string; taskId: string }): Promise<{ deletedTaskId: string }> {
    const { file } = await this.tasksFile(input.workspaceId);
    const tasks = await this.read(file);
    const index = tasks.findIndex((t) => t.id === input.taskId);
    if (index === -1) throw new RuntimeError(`Task not found: ${input.taskId}`, "NOT_FOUND", 404);
    tasks.splice(index, 1);
    await this.write(file, tasks);
    this.controller.logger.info("Task deleted", { workspaceId: input.workspaceId, taskId: input.taskId });
    return { deletedTaskId: input.taskId };
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && Reflect.get(error, "code") === code;
}
