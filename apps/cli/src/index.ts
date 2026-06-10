#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { Command } from "commander";
import { registerCloudCommands } from "./commands/cloud.js";
import { registerDashboardCommands } from "./commands/dashboard.js";
import { registerGitCommands } from "./commands/git.js";
import { registerRuntimeCommands } from "./commands/runtime.js";
import { registerSecretsCommands } from "./commands/secrets.js";
import { registerWorkspaceCommands } from "./commands/workspace.js";
import { bold, brightRed, style } from "./terminal.js";

const program = new Command();

program
  .name("vynodea")
  .description("Safe workspace runtime for AI-assisted development.")
  .version("0.1.0");

program.showHelpAfterError();
program.showSuggestionAfterError();

// Register all modular commands
registerCloudCommands(program);
registerDashboardCommands(program);
registerGitCommands(program);
registerRuntimeCommands(program);
registerSecretsCommands(program);
registerWorkspaceCommands(program);

// Keep the standard mcp server startup command directly in index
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

program.parseAsync().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(style(`Error: ${message}`, brightRed, bold));
  process.exit(1);
});
