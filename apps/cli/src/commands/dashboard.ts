import { Command } from "commander";
import { loadConfig } from "@vynodea/server";
import { startDashboardForCli, parseRequiredPortOption, hiddenOption } from "../shared.js";
import { printInfo, printPair, printHeader, printTable, printNote, gray, print } from "../terminal.js";

export function registerDashboardCommands(program: Command): void {
  program
    .command("dashboard")
    .description("Start the local web dashboard.")
    .option("--open", "Open the dashboard in the browser")
    .option("--host <host>", "Loopback bind host", "127.0.0.1")
    .option("--port <port>", "Dashboard port", "3941")
    .addOption(hiddenOption("--token <token>", "Dashboard access token required for remote/non-loopback access"))
    .addOption(hiddenOption("--runtime-log-level <level>", "Runtime log level: error, warn, info, debug, verbose"))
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
      printInfo(handle.existing ? `Dashboard already running at ${handle.url}` : `Dashboard listening at ${handle.url}`);
      printPair("Sign in", handle.loginUrl);
      printPair("Runtime log", loadConfig().runtimeLogPath, gray);
      if (handle.existing) return;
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
    .description("Show advanced automation commands.")
    .action(() => {
      printHeader("Advanced Commands");
      printTable([
        ["Runtime controls", "vynodea runtime ..."],
        ["Vynodea Remote", "vynodea remote ..."],
        ["Workspaces", "vynodea workspace ..."],
        ["GitHub automation", "vynodea github ..."],
        ["Secrets", "vynodea secrets ..."],
        ["Templates", "vynodea template ..."],
        ["User-owned Cloudflare", "vynodea tunnel cloudflare --project-local ..."],
        ["MCP stdio", "vynodea mcp --stdio"]
      ]);
      print("");
      printNote("These commands are kept for scripts and power users. Most setup is easier in `vynodea dashboard --open`.");
    });
}
