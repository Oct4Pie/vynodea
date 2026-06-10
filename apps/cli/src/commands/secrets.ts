// SPDX-License-Identifier: Apache-2.0
import { Command } from "commander";
import { createCliRuntimeController, resolveWorkspaceId } from "../shared.js";

export function registerSecretsCommands(program: Command): void {
  const secrets = program.command("secrets", { hidden: true }).description("Manage secrets for a workspace.");

  secrets
    .command("list")
    .requiredOption("--workspace <workspace>", "Workspace id, name, or slug")
    .description("List secret names for a workspace.")
    .action(async (options: { workspace?: string }) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, options.workspace);
      console.log(JSON.stringify(await controller.listSecrets({ workspaceId }), null, 2));
    });

  secrets
    .command("set")
    .argument("<name>", "Secret name")
    .requiredOption("--workspace <workspace>", "Workspace id, name, or slug")
    .requiredOption("--value <value>", "Secret value")
    .requiredOption("--approval-id <approvalId>", "Approved secrets.set approval id")
    .description("Create or update a workspace secret.")
    .action(async (name: string, options: { workspace?: string; value: string; approvalId: string }) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, options.workspace);
      console.log(JSON.stringify(await controller.setSecret({ workspaceId, name, value: options.value, approvalId: options.approvalId }), null, 2));
    });

  secrets
    .command("delete")
    .argument("<name>", "Secret name")
    .requiredOption("--workspace <workspace>", "Workspace id, name, or slug")
    .option("--approval-id <approvalId>", "Approved secrets.delete approval id")
    .description("Delete a workspace secret.")
    .action(async (name: string, options: { workspace?: string; approvalId?: string }) => {
      const controller = createCliRuntimeController();
      const workspaceId = await resolveWorkspaceId(controller, options.workspace);
      console.log(JSON.stringify(await controller.deleteSecret({ workspaceId, name, approvalId: options.approvalId }), null, 2));
    });

  secrets
    .command("use")
    .argument("<name>", "Secret name")
    .argument("<cmd>", "Command to run with the secret injected")
    .requiredOption("--workspace <workspace>", "Workspace id, name, or slug")
    .option("--env-name <envName>", "Environment variable name. Defaults to the secret name")
    .option("--cwd <cwd>", "Workspace-relative working directory")
    .option("--timeout-ms <timeoutMs>", "Command timeout in milliseconds")
    .option("--max-output-bytes <maxOutputBytes>", "Maximum captured output size in bytes")
    .option("--service <service>", "Workspace service container name")
    .description("Run a command with a workspace secret injected into the process environment.")
    .action(
      async (
        name: string,
        cmd: string,
        options: { workspace?: string; envName?: string; cwd?: string; timeoutMs?: string; maxOutputBytes?: string; service?: string }
      ) => {
        const controller = createCliRuntimeController();
        const workspaceId = await resolveWorkspaceId(controller, options.workspace);
        console.log(
          JSON.stringify(
            await controller.useSecret({
              workspaceId,
              name,
              cmd,
              envName: options.envName,
              cwd: options.cwd,
              timeoutMs: options.timeoutMs ? Number(options.timeoutMs) : undefined,
              maxOutputBytes: options.maxOutputBytes ? Number(options.maxOutputBytes) : undefined,
              service: options.service
            }),
            null,
            2
          )
        );
      }
    );
}
