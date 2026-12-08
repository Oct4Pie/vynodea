// SPDX-License-Identifier: Apache-2.0
import { Command } from "commander";
import { confirm, isInteractive } from "../prompts.js";
import { CliError, createCliRuntimeController, printColumnTable, printJson, printServiceTable, resolveWorkspaceId, type CliWorkspace } from "../shared.js";
import { ago, print, printNote, printSuccess, printTable, shortId } from "../terminal.js";

export function registerWorkspacesCommand(program: Command): void {
  const ws = program
    .command("workspaces")
    .alias("ws")
    .description("List and manage workspaces")
    .option("--json", "Print JSON")
    .addHelpText(
      "after",
      `
A workspace can be named by its name or any unique id prefix.

Examples:
  vynodea ws
  vynodea ws create demo --template blank-fullstack
  vynodea ws show demo
  vynodea ws delete demo`
    )
    .action(listWorkspaces);

  ws.command("list").alias("ls").description("List workspaces").option("--json", "Print JSON").action(listWorkspaces);

  ws.command("show <workspace>")
    .description("Show a workspace and its services")
    .option("--json", "Print JSON")
    .action(async (selector: string, options: { json?: boolean }) => {
      const controller = createCliRuntimeController();
      const workspace = await controller.status(await resolveWorkspaceId(controller, selector));
      const [services, tasks, approvals] = await Promise.all([
        controller.listServices({ workspaceId: workspace.id }).catch(() => []),
        controller.taskList({ workspaceId: workspace.id }),
        controller.listApprovals()
      ]);
      if (options.json) {
        printJson({ workspace, services, tasks });
        return;
      }
      const pending = approvals.filter((item) => item.workspaceId === workspace.id && item.status === "pending").length;
      const openTasks = tasks.filter((task) => task.status !== "done").length;
      printTable([
        ["Name", workspace.name],
        ["ID", workspace.id],
        ["Status", workspace.status],
        ["Runtime", workspace.runtimeProvider],
        ["Network", workspace.networkPolicy],
        ["Source", workspace.source ? `${workspace.source.fullName} (${workspace.source.workBranch})` : "-"],
        ["Files", workspace.repoPath],
        ["Created", ago(workspace.createdAt)],
        ["Last used", ago(workspace.lastUsedAt)],
        ["Tasks", `${openTasks} open, ${tasks.length - openTasks} done`],
        ["Approvals", `${pending} pending`]
      ]);
      print("");
      printServiceTable(services);
    });

  ws.command("create <name>")
    .description("Create a workspace")
    .option("--template <name>", "Start from a template (see `vynodea template list`)")
    .option("--project <name>", "Project name")
    .option("--json", "Print JSON")
    .action(async (name: string, options: { template?: string; project?: string; json?: boolean }) => {
      const controller = createCliRuntimeController();
      const workspace = await controller.createWorkspace({ name, projectName: options.project, template: options.template });
      if (options.json) printJson(workspace);
      else printSuccess(`Created ${workspace.name} (${shortId(workspace.id)}) at ${workspace.repoPath}`);
    });

  ws.command("start <workspace>")
    .description("Start a workspace container")
    .action(async (selector: string) => {
      const controller = createCliRuntimeController();
      const workspace = await controller.startWorkspace(await resolveWorkspaceId(controller, selector));
      printSuccess(`Started ${workspace.name}.`);
    });

  ws.command("stop <workspace>")
    .description("Stop a workspace container")
    .action(async (selector: string) => {
      const controller = createCliRuntimeController();
      const workspace = await controller.stopWorkspace(await resolveWorkspaceId(controller, selector));
      printSuccess(`Stopped ${workspace.name}.`);
    });

  ws.command("delete <workspace>")
    .alias("rm")
    .description("Delete a workspace and its files")
    .option("-y, --yes", "Don't ask for confirmation")
    .action(async (selector: string, options: { yes?: boolean }) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, selector);
      const workspace = await controller.status(workspaceId);
      if (!options.yes) {
        if (!isInteractive()) throw new CliError(`Refusing to delete ${workspace.name} without confirmation.`, "Pass --yes.");
        print(`This deletes ${workspace.name}, its container and everything in ${workspace.repoPath}.`);
        if (!(await confirm(`Delete ${workspace.name}?`, false))) {
          print("Nothing deleted.");
          return;
        }
      }
      await controller.deleteWorkspace({ workspaceId });
      printSuccess(`Deleted ${workspace.name}.`);
    });

  ws.command("storage <workspace>")
    .description("Show disk usage and quota")
    .action(async (selector: string) => {
      const controller = createCliRuntimeController();
      printJson(await controller.storageStatus({ workspaceId: await resolveWorkspaceId(controller, selector) }));
    });

  ws.command("snapshots <workspace>")
    .description("List snapshots")
    .action(async (selector: string) => {
      const controller = createCliRuntimeController();
      printJson(await controller.snapshots({ workspaceId: await resolveWorkspaceId(controller, selector) }));
    });

  ws.command("snapshot <workspace>")
    .description("Create a snapshot")
    .option("--label <label>", "Snapshot label")
    .action(async (selector: string, options: { label?: string }) => {
      const controller = createCliRuntimeController();
      printJson(await controller.createSnapshot({ workspaceId: await resolveWorkspaceId(controller, selector), label: options.label }));
    });

  ws.command("restore <workspace> [snapshotId]")
    .description("Restore a snapshot, the latest by default")
    .requiredOption("--approval-id <approvalId>", "Approved workspace.restore approval id")
    .action(async (selector: string, snapshotId: string | undefined, options: { approvalId: string }) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, selector);
      printJson(await controller.restoreSnapshot({ workspaceId, snapshotId, approvalId: options.approvalId }));
    });
}

async function listWorkspaces(options: { json?: boolean }): Promise<void> {
  const controller = createCliRuntimeController();
  const workspaces: CliWorkspace[] = await Promise.all(
    (await controller.listWorkspaces()).map((workspace) => controller.status(workspace.id).catch(() => workspace))
  );
  if (options.json) {
    printJson(workspaces);
    return;
  }
  if (!workspaces.length) {
    print("No workspaces yet.");
    printNote("Agents create them through MCP, or run `vynodea ws create <name>`.");
    return;
  }
  printColumnTable(
    ["NAME", "STATUS", "NETWORK", "LAST USED", "ID"],
    workspaces
      .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt))
      .map((workspace) => [workspace.name, workspace.status, workspace.networkPolicy, ago(workspace.lastUsedAt), shortId(workspace.id)])
  );
}

export function registerTemplateCommands(program: Command): void {
  program
    .command("template")
    .description("List workspace templates")
    .command("list")
    .description("List available workspace templates")
    .action(async () => {
      const controller = createCliRuntimeController();
      printJson(await controller.listTemplates());
    });
}
