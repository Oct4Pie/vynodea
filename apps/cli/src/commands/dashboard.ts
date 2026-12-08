import { Command } from "commander";
import { loadConfig } from "@vynodea/server";
import { startDashboardForCli, parseRequiredPortOption, hiddenOption } from "../shared.js";
import { printPair, printNote, gray, print, brightCyan, style } from "../terminal.js";

export function registerDashboardCommands(program: Command): void {
  program
    .command("dashboard")
    .description("Open the local web dashboard")
    .option("--open", "Open it in the browser")
    .option("--port <port>", "Dashboard port", "3941")
    .addOption(hiddenOption("--host <host>", "Loopback bind host", "127.0.0.1"))
    .addOption(hiddenOption("--token <token>", "Dashboard access token required for remote/non-loopback access"))
    .addOption(hiddenOption("--runtime-log-level <level>", "Runtime log level: error, warn, info, debug, verbose"))
    .addHelpText(
      "after",
      `
If \`vynodea start\` is running, this prints a fresh sign-in link for it.

Examples:
  vynodea dashboard --open`
    )
    .action(async (options: { host: string; port: string; token?: string; runtimeLogLevel?: string; open?: boolean }) => {
      if (options.token) process.env.VYNODEA_DASHBOARD_TOKEN = options.token;
      if (options.runtimeLogLevel) process.env.VYNODEA_LOG_LEVEL = options.runtimeLogLevel;
      const handle = await startDashboardForCli({
        enabled: true,
        host: options.host,
        port: parseRequiredPortOption(options.port, "--port"),
        token: options.token,
        open: options.open
      });
      if (!handle) throw new Error("Dashboard was not started.");
      printPair("Dashboard", handle.existing ? `${handle.url} (already running)` : handle.url);
      printPair("Sign in", handle.loginUrl);
      printPair("Runtime log", loadConfig().runtimeLogPath, gray);
      if (handle.existing) return;
      printNote("Ctrl-C stops the dashboard.");
      await new Promise<void>((resolve) => {
        const shutdown = () => {
          void handle.close().finally(resolve);
        };
        process.once("SIGINT", shutdown);
        process.once("SIGTERM", shutdown);
      });
    });

  program
    .command("advanced")
    .description("List commands kept for scripts and power users")
    .action(() => {
      const rows: Array<[string, string]> = [
        ["vynodea runtime ...", "Containers, services, setup scripts, exec, logs"],
        ["vynodea git stash ...", "Stashes inside a workspace"],
        ["vynodea workspace ...", "Old JSON-output workspace commands (snapshots, restore, storage)"],
        ["vynodea github ...", "GitHub repo sources, PR drafts, publishing"],
        ["vynodea secrets ...", "Workspace secrets"],
        ["vynodea template list", "Workspace templates"],
        ["vynodea mcp --stdio", "Run the MCP server over stdio"]
      ];
      const width = Math.max(...rows.map(([command]) => command.length));
      for (const [command, what] of rows) print(`  ${style(command.padEnd(width), brightCyan)}  ${what}`);
      print("");
      printNote("Each one takes --help. Most of this is easier in `vynodea dashboard --open`.");
    });
}
