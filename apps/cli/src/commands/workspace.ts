import { Command } from "commander";
import { execa } from "execa";
import { createCliRuntimeController } from "../shared.js";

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
    .command("switch")
    .argument("<workspace>", "Workspace id, name, or slug")
    .description("Switch the active workspace.")
    .action(async (workspaceIdOrName: string) => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.switchWorkspace(workspaceIdOrName), null, 2));
    });

  workspace
    .command("current")
    .description("Show the active workspace.")
    .action(async () => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.currentWorkspace(), null, 2));
    });

  workspace
    .command("status")
    .description("Show active workspace status.")
    .action(async () => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.status(), null, 2));
    });

  workspace
    .command("storage")
    .description("Show storage usage for the active workspace.")
    .action(async () => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.storageStatus(), null, 2));
    });

  workspace
    .command("start")
    .description("Start the active workspace container.")
    .action(async () => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.startWorkspace(), null, 2));
    });

  workspace
    .command("stop")
    .description("Stop the active workspace container.")
    .action(async () => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.stopWorkspace(), null, 2));
    });

  workspace
    .command("snapshots")
    .description("List snapshots for the active workspace.")
    .action(async () => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.snapshots(), null, 2));
    });

  workspace
    .command("snapshot")
    .description("Create a snapshot for the active workspace.")
    .option("--label <label>", "Optional snapshot label")
    .action(async (options: { label?: string }) => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.createSnapshot({ label: options.label }), null, 2));
    });

  workspace
    .command("restore")
    .description("Restore the active workspace from a snapshot. Defaults to the latest snapshot.")
    .argument("[snapshotId]", "Snapshot id to restore")
    .requiredOption("--approval-id <approvalId>", "Approved workspace.restore approval id")
    .action(async (snapshotId: string | undefined, options: { approvalId: string }) => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.restoreSnapshot({ snapshotId, approvalId: options.approvalId }), null, 2));
    });

  workspace
    .command("shell")
    .description("Open a shell in the active workspace container.")
    .action(async () => {
      const controller = createCliRuntimeController();
      const current = await controller.status();
      if (current.status !== "running") {
        await controller.startWorkspace(current.id);
      }
      await execa("docker", ["exec", "-it", current.containerName ?? `vynodea_${current.id}_dev`, "bash"], { stdio: "inherit" });
    });
}
