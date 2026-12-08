// SPDX-License-Identifier: Apache-2.0
import { Command, Option } from "commander";
import type { ApprovalMode, PermissionMode, WorkspaceAccess } from "@vynodea/shared";
import { confirm, isInteractive } from "../prompts.js";
import path from "node:path";
import { CliError, createCliRuntimeController, findByPrefix, printColumnTable, printJson, printServiceTable, resolveWorkspaceId, type CliWorkspace } from "../shared.js";
import { ago, print, printNote, printSuccess, printTable, printWarning, shortId } from "../terminal.js";
import { parseDuration } from "@vynodea/server";
import { confirmBypass } from "./bypass.js";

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
  vynodea ws open ~/code/app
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
      const [services, tasks, approvals, agents] = await Promise.all([
        controller.listServices({ workspaceId: workspace.id }).catch(() => []),
        controller.taskList({ workspaceId: workspace.id }),
        controller.listApprovals(),
        controller.listAgents({ workspaceId: workspace.id })
      ]);
      if (options.json) {
        printJson({ workspace, services, tasks, agents });
        return;
      }
      const pending = approvals.filter((item) => item.workspaceId === workspace.id && item.status === "pending").length;
      const openTasks = tasks.filter((task) => task.status !== "done").length;
      printTable([
        ["Name", workspace.name],
        ["ID", workspace.id],
        ["Status", workspace.status],
        ["Source", workspace.source ? `${workspace.source.fullName} (${workspace.source.workBranch})` : "-"],
        ["Files", workspace.repoPath],
        ...accessRows(workspace.access),
        ["Created", ago(workspace.createdAt)],
        ["Last used", ago(workspace.lastUsedAt)],
        ["Tasks", `${openTasks} open, ${tasks.length - openTasks} done`],
        ["Approvals", `${pending} pending`]
      ]);
      print("");
      printServiceTable(services);
      if (agents.length) {
        print("");
        printTable(agents.map((agent) => [agent.id, `${agent.client}, active ${ago(agent.lastActive)}${agent.task ? `, on ${agent.task.title}` : ""}`]));
      }
    });

  ws.command("create <name>")
    .description("Create a workspace")
    .option("--template <name>", "Start from a template (see `vynodea template list`)")
    .option("--project <name>", "Project name")
    .option("--docker", "Run commands in a Docker container (default)")
    .option("--machine", "Run commands on this machine")
    .addOption(new Option("--mode <mode>", "What commands may do").choices(permissionModes).default("workspace-write"))
    .option("--json", "Print JSON")
    .action(async (name: string, options: { template?: string; project?: string; docker?: boolean; machine?: boolean; mode: PermissionMode; json?: boolean }) => {
      const controller = createCliRuntimeController();
      const runtimeProvider = environment(options, "docker");
      const workspace = await controller.createWorkspace({ name, projectName: options.project, template: options.template, runtimeProvider, permissionMode: options.mode });
      if (options.json) printJson(workspace);
      else printSuccess(`Created ${workspace.name} (${shortId(workspace.id)}) at ${workspace.repoPath}`);
    });

  ws.command("open [path]")
    .description("Let agents work in an existing folder, in place")
    .option("--name <name>", "Workspace name (default: the folder name)")
    .addOption(new Option("--mode <mode>", "What commands may do").choices(permissionModes).default("workspace-write"))
    .addOption(new Option("--approvals <policy>", "When to ask you").choices(approvalModes).default("rules-only"))
    .option("--network", "Let commands use the network (on by default with --docker)")
    .option("--docker", "Run commands in a Docker container with the folder mounted")
    .option("--machine", "Run commands on this machine (default)")
    .option("--json", "Print JSON")
    .addHelpText(
      "after",
      `
The folder is used as is: nothing is copied, and removing the workspace later keeps the folder.

Modes, the same on this machine and in Docker:
  read-only        commands can read but not write
  workspace-write  commands can write only inside the folder and temp (default)
  full-access      no OS sandbox or a relaxed container, network on; rules and approvals still apply

Examples:
  vynodea ws open
  vynodea ws open ~/code/app --mode read-only
  vynodea ws open ~/code/app --network
  vynodea ws open ~/code/app --docker --mode read-only`
    )
    .action(async (folder: string | undefined, options: { name?: string; mode: PermissionMode; approvals: ApprovalMode; network?: boolean; docker?: boolean; machine?: boolean; json?: boolean }) => {
      const controller = createCliRuntimeController();
      const workspace = await controller.openFolder({
        path: folder ?? process.cwd(),
        cwd: process.cwd(),
        name: options.name,
        permissionMode: options.mode,
        approvalMode: options.approvals,
        network: options.network,
        docker: environment(options, "device") === "docker"
      });
      if (options.json) {
        printJson(workspace);
        return;
      }
      if (workspace.reused) printNote(`${workspace.folderPath} is already open as ${workspace.name}.`);
      else printSuccess(`Opened ${workspace.folderPath} as ${workspace.name} (${shortId(workspace.id)}).`);
      printTable(accessRows(await controller.workspaceAccess(workspace.id)));
    });

  ws.command("access <workspace>")
    .description("Show or change what agents may do in a workspace")
    .addOption(new Option("--mode <mode>", "What commands may do").choices(permissionModes))
    .addOption(new Option("--approvals <policy>", "When to ask you").choices(approvalModes))
    .addOption(new Option("--network <state>", "Network for commands").choices(["on", "off"]))
    .option("--read <dir...>", "Extra folders agents may read (replaces the list)")
    .option("--write <dir...>", "Extra folders agents may write (replaces the list)")
    .option("--restrict-reads", "Let sandboxed commands read only the folder, extra folders, temp and toolchain paths")
    .option("--no-restrict-reads", "Let sandboxed commands read anywhere except secret paths")
    .option("--json", "Print JSON")
    .action(async (selector: string, options: { mode?: PermissionMode; approvals?: ApprovalMode; network?: "on" | "off"; read?: string[]; write?: string[]; restrictReads?: boolean; json?: boolean }) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, selector);
      const changing = options.mode || options.approvals || options.network || options.read || options.write || options.restrictReads !== undefined;
      if (changing) {
        await controller.updateWorkspaceAccess({
          workspaceId,
          permissionMode: options.mode,
          approvalMode: options.approvals,
          network: options.network ? options.network === "on" : undefined,
          readableDirs: options.read?.map((dir) => path.resolve(dir)),
          writableDirs: options.write?.map((dir) => path.resolve(dir)),
          restrictReads: options.restrictReads
        });
      }
      const access = await controller.workspaceAccess(workspaceId);
      if (options.json) printJson(access);
      else printTable(accessRows(access));
    });

  ws.command("mode <workspace> <mode>")
    .description("Set what commands may do: read-only, workspace-write, full-access or bypass")
    .option("--for <duration>", "With bypass: turn it off again after this long, like 30m or 2h")
    .addHelpText(
      "after",
      `
Modes mean the same on this machine and in Docker. In Docker a change replaces the container; files and caches stay.
bypass means full-access with no approval prompts. Only your own deny rules still apply.
Only you can turn it on, here or in the dashboard; agents can't. It asks for the approval password if you set one.
Any other mode turns bypass off.

Examples:
  vynodea ws mode app read-only
  vynodea ws mode app bypass --for 2h`
    )
    .action(async (selector: string, mode: string, options: { for?: string }) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, selector);
      if (mode === "bypass") {
        const forMs = options.for ? parseDuration(options.for) : undefined;
        const workspace = await controller.status(workspaceId);
        const password = await confirmBypass(workspace.name);
        const updated = await controller.enableBypass({ workspaceId, forMs, password });
        printWarning(`Bypass is on for ${updated.name}${updated.bypassGrant?.until ? ` until ${new Date(updated.bypassGrant.until).toLocaleString()}` : ""}. Turn it off with \`vynodea ws mode ${updated.name} workspace-write\`.`);
        return;
      }
      if (!permissionModes.includes(mode as PermissionMode)) {
        throw new CliError(`Unknown mode: ${mode}`, "Use read-only, workspace-write, full-access or bypass.");
      }
      await controller.disableBypass({ workspaceId });
      const workspace = await controller.updateWorkspaceAccess({ workspaceId, permissionMode: mode as PermissionMode });
      printSuccess(`${workspace.name} is now ${mode}.`);
    });

  ws.command("checkpoints <workspace>")
    .description("List or restore the checkpoints taken before agent writes")
    .option("--restore <id>", "Restore the folder to this checkpoint")
    .option("--create", "Take a checkpoint now (git repos only)")
    .option("--json", "Print JSON")
    .action(async (selector: string, options: { restore?: string; create?: boolean; json?: boolean }) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, selector);
      if (options.create) {
        const checkpoint = await controller.createCheckpoint({ workspaceId });
        if (options.json) printJson(checkpoint);
        else printSuccess(`Took checkpoint ${checkpoint.id}.`);
        return;
      }
      const checkpoints = await controller.listCheckpoints({ workspaceId });
      if (options.restore) {
        const checkpoint = findByPrefix(checkpoints, options.restore, "checkpoint", `vynodea ws checkpoints ${selector}`);
        const result = await controller.restoreCheckpoint({ workspaceId, checkpointId: checkpoint.id });
        if (options.json) {
          printJson(result);
          return;
        }
        printSuccess(`Restored ${checkpoint.id}: ${result.restoredFiles.length} files restored, ${result.removedFiles.length} removed.`);
        if (result.before) printNote(`The state before the restore is saved as ${result.before}.`);
        if (result.note) printNote(result.note);
        return;
      }
      if (options.json) {
        printJson(checkpoints);
        return;
      }
      if (!checkpoints.length) {
        print("No checkpoints yet. One is taken before the first write of each agent session.");
        return;
      }
      printColumnTable(
        ["ID", "KIND", "TAKEN", "FILES"],
        checkpoints.map((checkpoint) => [
          checkpoint.id,
          checkpoint.kind,
          ago(checkpoint.createdAt),
          checkpoint.kind === "git" ? "whole tree" : String(checkpoint.files?.length ?? 0)
        ])
      );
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
    .description("Delete a workspace and its files (an opened folder is kept)")
    .option("-y, --yes", "Don't ask for confirmation")
    .action(async (selector: string, options: { yes?: boolean }) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, selector);
      const workspace = await controller.status(workspaceId);
      if (!options.yes) {
        if (!isInteractive()) throw new CliError(`Refusing to delete ${workspace.name} without confirmation.`, "Pass --yes.");
        if (workspace.folderPath) print(`This removes ${workspace.name} from Vynodea. ${workspace.folderPath} stays as it is.`);
        else print(`This deletes ${workspace.name}, its container and everything in ${workspace.repoPath}.`);
        if (!(await confirm(workspace.folderPath ? `Remove ${workspace.name}?` : `Delete ${workspace.name}?`, false))) {
          print("Nothing deleted.");
          return;
        }
      }
      await controller.deleteWorkspace({ workspaceId });
      printSuccess(workspace.folderPath ? `Removed ${workspace.name}. Folder kept: ${workspace.folderPath}` : `Deleted ${workspace.name}.`);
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
    printNote("Run `vynodea ws open` in a project folder, or `vynodea ws create <name>` for a container.");
    return;
  }
  printColumnTable(
    ["NAME", "STATUS", "MODE", "NETWORK", "LAST USED", "ID"],
    workspaces
      .sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt))
      .map((workspace) => [
        workspace.name,
        workspace.status,
        workspace.access?.mode ?? "-",
        workspace.access ? (workspace.access.network ? "on" : "off") : "-",
        ago(workspace.lastUsedAt),
        shortId(workspace.id)
      ])
  );
}

const permissionModes: PermissionMode[] = ["read-only", "workspace-write", "full-access"];
const approvalModes: ApprovalMode[] = ["rules-only", "ask-writes"];

function environment(options: { docker?: boolean; machine?: boolean }, fallback: "docker" | "device"): "docker" | "device" {
  if (options.docker && options.machine) throw new CliError("Pick one of --docker and --machine.");
  return options.docker ? "docker" : options.machine ? "device" : fallback;
}

export function accessRows(access: WorkspaceAccess | undefined): Array<[string, string]> {
  if (!access) return [];
  return [
    ["Environment", access.environment === "container" ? "Docker container" : "this machine"],
    ...(access.folder ? [["Folder", access.folder] as [string, string]] : []),
    ["Mode", access.bypass ? `bypass: no approvals${access.bypassUntil ? ` until ${new Date(access.bypassUntil).toLocaleString()}` : ""}` : access.mode],
    ["Approvals", access.approvals],
    ["Network", access.network && access.savedNetworkPolicy === "offline" ? "on (always in full-access and bypass)" : access.network ? "on" : "off"],
    ["Sandbox", access.sandbox.enforced ? "on" : access.sandbox.available ? "off" : `unavailable: ${access.sandbox.detail}`],
    ["Readable", access.readableRoots.join(", ") || "-"],
    ["Command reads", access.commandReads],
    ["Writable", access.writableRoots.join(", ") || "-"]
  ];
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
