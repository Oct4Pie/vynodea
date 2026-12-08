#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { Command } from "commander";
import { runAsOperator } from "@vynodea/server";
import { registerAppCommands } from "./commands/apps.js";
import { registerApprovalCommands } from "./commands/approvals.js";
import { registerAuditCommand } from "./commands/audit.js";
import { registerCloudCommands } from "./commands/cloud.js";
import { registerDashboardCommands } from "./commands/dashboard.js";
import { registerGitCommands } from "./commands/git.js";
import { registerPermissionCommands } from "./commands/permissions.js";
import { registerRuntimeCommands } from "./commands/runtime.js";
import { registerSecretsCommands } from "./commands/secrets.js";
import { printHome } from "./commands/status.js";
import { registerTaskCommands } from "./commands/tasks.js";
import { registerTemplateCommands, registerWorkspacesCommand } from "./commands/workspace.js";
import { CliError, cliVersion } from "./shared.js";
import { bold, brightRed, colorEnabled, reset } from "./terminal.js";

const version = cliVersion();
const verbose = process.argv.includes("--verbose");
const argv = process.argv.filter((arg) => arg !== "--verbose");

const program = new Command();

// Commander's default adds "[options]" to every row, which is noise in a list of commands.
function subcommandTerm(command: Command): string {
  const alias = command.aliases()[0];
  const args = command.registeredArguments.map((arg) => {
    const name = `${arg.name()}${arg.variadic ? "..." : ""}`;
    return arg.required ? `<${name}>` : `[${name}]`;
  });
  return [`${command.name()}${alias ? `|${alias}` : ""}`, ...args].join(" ");
}

program
  .name("vynodea")
  .description("Workspaces for MCP coding agents, in your folders or in containers, with approvals and an audit log.")
  .version(version, "-V, --version", "Show the version")
  .helpOption("-h, --help", "Show help")
  .configureHelp({ subcommandTerm })
  .helpCommand("help [command]", "Show help for a command")
  .showHelpAfterError("Add --help to see usage.")
  .showSuggestionAfterError()
  .enablePositionalOptions()
  .addHelpText(
    "after",
    `
Run \`vynodea\` with no arguments for a status summary and what to do next.
Add --verbose to any command to see full error details.`
  );

registerAppCommands(program);
registerApprovalCommands(program);
registerCloudCommands(program);
registerDashboardCommands(program);
registerGitCommands(program);
registerPermissionCommands(program);
registerRuntimeCommands(program);
registerSecretsCommands(program);
registerWorkspacesCommand(program);
registerTemplateCommands(program);
registerTaskCommands(program);
registerAuditCommand(program);

program
  .command("mcp")
  .description("Run the MCP server over stdio")
  .option("--stdio", "Use standard input/output transport")
  .option("--runtime-log-level <level>", "Runtime log level: error, warn, info, debug, verbose")
  .action(async (options: { stdio?: boolean; runtimeLogLevel?: string }) => {
    if (!options.stdio) {
      throw new CliError("`vynodea mcp` only speaks stdio.", "Use `vynodea mcp --stdio`, or `vynodea start` for HTTP.");
    }
    if (options.runtimeLogLevel) process.env.VYNODEA_LOG_LEVEL = options.runtimeLogLevel;
    const { runStdioMcpServer } = await import("@vynodea/server");
    await runStdioMcpServer();
  });

const helpGroups: Array<[string, string[]]> = [
  ["Getting started:", ["doctor", "onboard", "start", "status"]],
  ["Daily use:", ["approvals", "workspaces", "apps", "allow", "permissions", "tasks", "audit", "dashboard"]],
  ["Remote access:", ["remote", "tunnel"]],
  ["Advanced:", ["runtime", "git", "github", "secrets", "template", "connect", "connection", "proxy", "mcp"]]
];
const order = helpGroups.flatMap(([, names]) => names);
const rank = (command: Command) => {
  const index = order.indexOf(command.name());
  return index === -1 ? order.length : index;
};
(program.commands as Command[]).sort((a, b) => rank(a) - rank(b));
for (const [group, names] of helpGroups) {
  for (const command of program.commands) {
    if (names.includes(command.name())) command.helpGroup(group);
  }
}
// Subcommands copied the first help command when they were created; this one is only for the root list.
program.commandsGroup("Advanced:").helpCommand("help [command]", "Show help for a command");

function fixFor(error: unknown): string | undefined {
  if (error instanceof CliError) return error.fix;
  const code = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
  const message = error instanceof Error ? error.message : String(error);
  if (code === "EADDRINUSE") return "Vynodea may already be running (see `vynodea status`), or pick another port with --port.";
  if (/Cannot connect to the Docker daemon|spawn docker ENOENT|docker: command not found/iu.test(message)) {
    return "Start Docker and try again. `vynodea doctor` shows what is missing.";
  }
  if (/^Workspace not found/u.test(message)) return "Run `vynodea ws` to see workspaces.";
  return undefined;
}

function reportError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  const color = colorEnabled(process.stderr);
  console.error(color ? `${brightRed}${bold}Error:${reset} ${message}` : `Error: ${message}`);
  const fix = fixFor(error);
  if (fix) console.error(fix);
  const logLevel = process.env.VYNODEA_LOG_LEVEL?.toLowerCase();
  if ((verbose || logLevel === "debug" || logLevel === "verbose") && error instanceof Error && error.stack) {
    console.error("");
    console.error(error.stack);
  }
}

const run = async () => {
  if (argv.length <= 2) await printHome(version);
  else await program.parseAsync(argv);
};

runAsOperator(run).catch((error: unknown) => {
  reportError(error);
  process.exit(1);
});
