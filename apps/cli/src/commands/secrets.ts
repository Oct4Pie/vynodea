import { Command } from "commander";
import { createCliRuntimeController } from "../shared.js";

export function registerSecretsCommands(program: Command): void {
  const secrets = program.command("secrets", { hidden: true }).description("Manage secrets for the active workspace.");

  secrets
    .command("list")
    .description("List secret names for the active workspace.")
    .action(async () => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.listSecrets(), null, 2));
    });

  secrets
    .command("set")
    .argument("<name>", "Secret name")
    .requiredOption("--value <value>", "Secret value")
    .requiredOption("--approval-id <approvalId>", "Approved secrets.set approval id")
    .description("Create or update a workspace secret.")
    .action(async (name: string, options: { value: string; approvalId: string }) => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.setSecret({ name, value: options.value, approvalId: options.approvalId }), null, 2));
    });

  secrets
    .command("delete")
    .argument("<name>", "Secret name")
    .option("--approval-id <approvalId>", "Approved secrets.delete approval id")
    .description("Delete a workspace secret.")
    .action(async (name: string, options: { approvalId?: string }) => {
      const controller = createCliRuntimeController();
      console.log(JSON.stringify(await controller.deleteSecret({ name, approvalId: options.approvalId }), null, 2));
    });

  secrets
    .command("use")
    .argument("<name>", "Secret name")
    .argument("<cmd>", "Command to run with the secret injected")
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
        options: { envName?: string; cwd?: string; timeoutMs?: string; maxOutputBytes?: string; service?: string }
      ) => {
        const controller = createCliRuntimeController();
        console.log(
          JSON.stringify(
            await controller.useSecret({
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
