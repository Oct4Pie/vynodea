#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Command } from "commander";
import { runAsOperator } from "@vynodea/server";
import { registerApprovalCommands } from "./commands/approvals.js";
import { registerCloudCommands } from "./commands/cloud.js";
import { registerDashboardCommands } from "./commands/dashboard.js";
import { registerGitCommands } from "./commands/git.js";
import { registerRuntimeCommands } from "./commands/runtime.js";
import { registerSecretsCommands } from "./commands/secrets.js";
import { registerWorkspaceCommands } from "./commands/workspace.js";
import { bold, brightRed, style } from "./terminal.js";

const pkg = JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../package.json"), "utf8"));

const program = new Command();

program
  .name("vynodea")
  .description("Safe workspace runtime for AI-assisted development.")
  .version(pkg.version);

program.showHelpAfterError();
program.showSuggestionAfterError();

registerApprovalCommands(program);
registerCloudCommands(program);
registerDashboardCommands(program);
registerGitCommands(program);
registerRuntimeCommands(program);
registerSecretsCommands(program);
registerWorkspaceCommands(program);

program
  .command("mcp", { hidden: true })
  .description("Start the Model Context Protocol server.")
  .option("--stdio", "Use standard input/output transport")
  .option("--runtime-log-level <level>", "Runtime log level: error, warn, info, debug, verbose")
  .action(async (options: { stdio?: boolean; runtimeLogLevel?: string }) => {
    if (!options.stdio) {
      throw new Error("Only --stdio is implemented in this MVP.");
    }
    if (options.runtimeLogLevel) process.env.VYNODEA_LOG_LEVEL = options.runtimeLogLevel;
    const { runStdioMcpServer } = await import("@vynodea/server");
    await runStdioMcpServer();
  });

runAsOperator(() => program.parseAsync()).catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(style(`Error: ${message}`, brightRed, bold));
  process.exit(1);
});
