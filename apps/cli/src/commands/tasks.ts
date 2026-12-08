// SPDX-License-Identifier: Apache-2.0
import { Command, Option } from "commander";
import { createCliRuntimeController, findByPrefix, findWorkspace, printFittedTable, printJson } from "../shared.js";
import { ago, bold, print, printTable, shortId, style } from "../terminal.js";

type Controller = ReturnType<typeof createCliRuntimeController>;
type TaskStatus = "todo" | "in_progress" | "done";

async function allTasks(controller: Controller, workspaceSelector?: string) {
  const workspaces = await controller.listWorkspaces();
  const selected = workspaceSelector ? [findWorkspace(workspaces, workspaceSelector)] : workspaces;
  const lists = await Promise.all(
    selected.map(async (workspace) => (await controller.taskList({ workspaceId: workspace.id })).map((task) => ({ ...task, workspaceName: workspace.name })))
  );
  return lists.flat().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function registerTaskCommands(program: Command): void {
  const tasks = program
    .command("tasks")
    .description("See the tasks agents are tracking")
    .option("-w, --workspace <workspace>", "Only this workspace")
    .addOption(new Option("--status <status>", "Only this status").choices(["todo", "in_progress", "done"]))
    .option("--all", "Include done tasks")
    .option("--json", "Print JSON")
    .addHelpText(
      "after",
      `
Agents keep these with the task_manage tool. Done tasks are hidden unless you pass --all.

Examples:
  vynodea tasks
  vynodea tasks --workspace demo --all
  vynodea tasks show 3k9x`
    )
    .action(async (options: { workspace?: string; status?: TaskStatus; all?: boolean; json?: boolean }) => {
      const controller = createCliRuntimeController();
      const items = (await allTasks(controller, options.workspace)).filter((task) =>
        options.status ? task.status === options.status : options.all || task.status !== "done"
      );
      if (options.json) {
        printJson(items);
        return;
      }
      if (!items.length) {
        print(options.all || options.status ? "No tasks." : "No open tasks. Pass --all to include done ones.");
        return;
      }
      printFittedTable(
        ["ID", "STATUS", "WORKSPACE", "UPDATED", "TITLE"],
        items.map((task) => [shortId(task.id), task.status, task.workspaceName, ago(task.updatedAt), task.title])
      );
    });

  tasks
    .command("show <id>")
    .description("Show one task in full")
    .option("--json", "Print JSON")
    .action(async (id: string, options: { json?: boolean }) => {
      const task = findByPrefix(await allTasks(createCliRuntimeController()), id, "task", "vynodea tasks --all");
      if (options.json) {
        printJson(task);
        return;
      }
      print(style(task.title, bold));
      printTable([
        ["ID", task.id],
        ["Status", task.status],
        ["Workspace", task.workspaceName],
        ["Created", ago(task.createdAt)],
        ["Updated", ago(task.updatedAt)],
        ...(task.completedAt ? [["Done", ago(task.completedAt)] as [string, string]] : [])
      ]);
      if (task.description) {
        print("");
        print(task.description);
      }
    });
}
