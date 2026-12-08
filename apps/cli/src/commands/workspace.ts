// SPDX-License-Identifier: Apache-2.0
import { Command } from "commander";
import { execa } from "execa";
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

export function registerWorkspaceCommands(program: Command): void {
  const template = program.command("template", { hidden: true }).description("Manage workspace templates.");

  template
    .command("list")
    .description("List available workspace templates.")
    .action(async () => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.listTemplates(), null, 2));
    });

  const workspace = program.command("workspace", { hidden: true }).description("Manage local workspaces.");

  workspace
    .command("list")
    .description("List workspaces.")
    .action(async () => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.listWorkspaces(), null, 2));
    });

  workspace
    .command("create")
    .argument("<name>", "Workspace name")
    .option("--project <name>", "Project name")
    .option("--template <name>", "Template name")
    .description("Create a workspace.")
    .action(async (name: string, options: { project?: string; template?: string }) => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.createWorkspace({ name, projectName: options.project, template: options.template }), null, 2));
    });

  workspace
    .command("show")
    .argument("<workspace>", "Workspace id, name, or slug")
    .description("Show a workspace.")
    .action(async (workspaceIdOrName: string) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, workspaceIdOrName);
      console.log(JSON.stringify(await controller.status(workspaceId), null, 2));
    });

  workspace
    .command("status")
    .argument("<workspace>", "Workspace id, name, or slug")
    .description("Show workspace status.")
    .action(async (workspaceSelector: string) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
      console.log(JSON.stringify(await controller.status(workspaceId), null, 2));
    });

  workspace
    .command("storage")
    .argument("<workspace>", "Workspace id, name, or slug")
    .description("Show storage usage for a workspace.")
    .action(async (workspaceSelector: string) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
      console.log(JSON.stringify(await controller.storageStatus({ workspaceId }), null, 2));
    });

  workspace
    .command("start")
    .argument("<workspace>", "Workspace id, name, or slug")
    .description("Start a workspace container.")
    .action(async (workspaceSelector: string) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
      console.log(JSON.stringify(await controller.startWorkspace(workspaceId), null, 2));
    });

  workspace
    .command("stop")
    .argument("<workspace>", "Workspace id, name, or slug")
    .description("Stop a workspace container.")
    .action(async (workspaceSelector: string) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
      console.log(JSON.stringify(await controller.stopWorkspace(workspaceId), null, 2));
    });

  workspace
    .command("snapshots")
    .argument("<workspace>", "Workspace id, name, or slug")
    .description("List snapshots for a workspace.")
    .action(async (workspaceSelector: string) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
      console.log(JSON.stringify(await controller.snapshots({ workspaceId }), null, 2));
    });

  workspace
    .command("snapshot")
    .argument("<workspace>", "Workspace id, name, or slug")
    .description("Create a snapshot for a workspace.")
    .option("--label <label>", "Optional snapshot label")
    .action(async (workspaceSelector: string, options: { label?: string }) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
      console.log(JSON.stringify(await controller.createSnapshot({ workspaceId, label: options.label }), null, 2));
    });

  workspace
    .command("restore")
    .description("Restore a workspace from a snapshot. Defaults to the latest snapshot.")
    .argument("<workspace>", "Workspace id, name, or slug")
    .argument("[snapshotId]", "Snapshot id to restore")
    .requiredOption("--approval-id <approvalId>", "Approved workspace.restore approval id")
    .action(async (workspaceSelector: string, snapshotId: string | undefined, options: { approvalId: string }) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
      console.log(JSON.stringify(await controller.restoreSnapshot({ workspaceId, snapshotId, approvalId: options.approvalId }), null, 2));
    });

  workspace
    .command("shell")
    .argument("<workspace>", "Workspace id, name, or slug")
    .description("Open a shell in a workspace container.")
    .action(async (workspaceSelector: string) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
      const workspace = await controller.status(workspaceId);
      if (workspace.status !== "running") {
        await controller.startWorkspace(workspace.id);
      }
      await execa("docker", ["exec", "-it", workspace.containerName ?? `vynodea_${workspace.id}_dev`, "bash"], { stdio: "inherit" });
    });
}
