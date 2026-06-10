// SPDX-License-Identifier: Apache-2.0
import { Command } from "commander";
import { execa } from "execa";
import { createCliRuntimeController, resolveWorkspaceId } from "../shared.js";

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
