#!/usr/bin/env node
import { Command, Option } from "commander";
import { execa } from "execa";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import net from "node:net";
import path from "node:path";
import { createRuntimeController, loadConfig, runDashboardServer, runHttpMcpServer, runStdioMcpServer } from "@vynodea/server";
import { doctorCloudProfile, loadCloudProfile, startCloudLogin, startCloudProfile, waitForCloudProfileReady, type CloudDoctorCheck } from "./cloudProfile.js";
import { bootstrapProjectCloudflare, ConnectorTokenRejectedError, startCloudflareExposure } from "./cloudflare.js";
import { connectRemote, loadConnectionProfile, startProxy } from "./proxy.js";
import {
  bold,
  brightCyan,
  brightGreen,
  brightRed,
  brightWhite,
  brightYellow,
  dim,
  gray,
  green,
  print,
  printCheck,
  printCode,
  printError,
  printHeader,
  printInfo,
  printNote,
  printPair,
  printSuccess,
  printTable,
  printWarning,
  red,
  reset,
  separator,
  style,
  yellow
} from "./terminal.js";

const program = new Command();

program.name("vynodea").description("Safe workspace runtime for AI-assisted development.").version("0.1.0");
program.showHelpAfterError();
program.showSuggestionAfterError();

function hiddenOption(flags: string, description: string, defaultValue?: string): Option {
  const option = new Option(flags, description).hideHelp();
  if (defaultValue !== undefined) option.default(defaultValue);
  return option;
}

type DashboardCliHandle = {
  url: string;
  existing: boolean;
  close(): Promise<void>;
};

type CloudStartCliOptions = {
  profile?: string;
  host: string;
  port: string;
  cloudflaredBin: string;
  tunnelProtocol?: "auto" | "http2" | "quic";
  logLevel?: string;
  runtimeLogLevel?: string;
  autoupdate?: boolean;
  repair?: boolean;
  dashboard?: boolean;
  dashboardHost: string;
  dashboardPort: string;
  dashboardToken?: string;
  openDashboard?: boolean;
};

type LoginCliOptions = {
  cloud?: boolean;
  controlUrl: string;
  profile: string;
  callbackPort?: string;
  open?: boolean;
};

type CliWorkspace = Awaited<ReturnType<ReturnType<typeof createRuntimeController>["status"]>>;
type CliService = Awaited<ReturnType<ReturnType<typeof createRuntimeController>["listServices"]>>[number];
function createCliRuntimeController(): ReturnType<typeof createRuntimeController> {
  process.env.VYNODEA_LOG_LEVEL ??= "error";
  return createRuntimeController();
}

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
    await runStdioMcpServer();
  });

program
  .command("doctor")
  .description("Check that your machine is ready to run Vynodea.")
  .option("--cloud", "Check the saved Vynodea Cloud profile and hosted route")
  .option("--profile <name>", "Cloud profile name")
  .option("--host <host>", "Loopback host for the local runtime", "127.0.0.1")
  .option("--port <port>", "Loopback port for the local runtime", "3939")
  .option("--remote <url>", "Check a remote HTTP endpoint instead of local prerequisites")
  .action(async (options: { cloud?: boolean; profile?: string; host: string; port: string; remote?: string }) => {
    if (options.cloud && options.remote) {
      throw new Error("Choose either --cloud or --remote, not both.");
    }
    if (options.cloud) {
      await printCloudDoctor({
        profile: options.profile,
        localHost: options.host,
        localPort: parseRequiredPortOption(options.port, "--port")
      });
      return;
    }
    if (options.remote) {
      const checks = await checkRemote(options.remote);
      printHeader("Remote MCP Check");
      for (const check of checks) {
        printCheck(check.level, check.label, check.detail);
      }
      separator();
      if (checks.some((check) => check.level === "fail")) process.exitCode = 1;
      return;
    }

    const config = loadConfig();
    printHeader("Local Prerequisites");
    const checks = [
      await checkCommand("node", ["--version"], "Node.js"),
      await checkCommand("pnpm", ["--version"], "pnpm"),
      await checkPlaywrightChromium(),
      await checkCommand("docker", ["--version"], "Docker CLI"),
      await checkCommand("docker", ["info", "--format", "{{.ServerVersion}}"], "Docker daemon"),
      await checkDockerSecurity(config.requireRootlessDocker),
      await checkWritable(config.dataDir, "Runtime data directory"),
      await checkPort(3939, "Local proxy port 3939")
    ];

    for (const check of checks) {
      printCheck(check.level, check.label, check.detail);
    }
    separator();
    print("");
    printHeader("MCP stdio config");
    printCode(`node ${fileURLToPath(import.meta.url)} mcp --stdio`);
    print("");

    if (checks.some((check) => check.level === "fail")) {
      process.exitCode = 1;
    }
  });

program
  .command("login")
  .description("Sign in to Vynodea Cloud and configure this machine.")
  .option("--cloud", "Use Vynodea Cloud hosted runtime setup")
  .addOption(hiddenOption("--control-url <url>", "Vynodea control plane URL", "https://vynodea.dev"))
  .addOption(hiddenOption("--profile <name>", "Local cloud profile name", "default"))
  .addOption(hiddenOption("--callback-port <port>", "Loopback setup callback port. Defaults to the first free port starting at 3950"))
  .addOption(new Option("--no-open", "Print the onboarding URL instead of opening a browser").hideHelp())
  .action(async (options: LoginCliOptions) => {
    await runCloudLogin(options);
  });

program
  .command("status")
  .description("Show local runtime status, or the cloud profile with --cloud.")
  .option("--cloud", "Show the current Vynodea Cloud connector profile")
  .option("--profile <name>", "Cloud profile name")
  .action(async (options: { cloud?: boolean; profile?: string }) => {
    if (options.cloud) {
      const profile = await loadCloudProfile(options.profile);
      printHeader("Cloud Profile");
      printTable([
        ["Name", profile.name],
        ["Control URL", profile.controlUrl],
        ["Public URL", profile.publicUrl],
        ["MCP URL", profile.mcpUrl],
        ["Register URL", profile.registerUrl],
        ["Connector Token", "<redacted>"],
        ["Created", profile.createdAt],
        ["Updated", profile.updatedAt]
      ]);
      print("");
      return;
    }
    await printLocalStatus();
  });

program
  .command("start")
  .description("Start the local workspace server. Add --cloud to connect through Vynodea Cloud.")
  .option("--cloud", "Start the hosted connector from the saved cloud profile")
  .option("--open-dashboard", "Dashboard: open in the browser")
  .addOption(new Option("--stdio", "Use standard input/output transport instead of HTTP").hideHelp())
  .addOption(hiddenOption("--profile <name>", "Cloud only: profile name"))
  .addOption(hiddenOption("--host <host>", "Loopback bind host for the local runtime", "127.0.0.1"))
  .addOption(hiddenOption("--port <port>", "Loopback bind port for the local runtime", "3939"))
  .addOption(hiddenOption("--cloudflared-bin <path>", "Cloud only: cloudflared executable path", "cloudflared"))
  .addOption(hiddenOption("--tunnel-protocol <protocol>", "Cloud only: cloudflared transport protocol: auto, http2, or quic. Defaults to http2 when Cloudflare WARP is detected"))
  .addOption(hiddenOption("--log-level <level>", "Cloud only: cloudflared log level"))
  .addOption(hiddenOption("--runtime-log-level <level>", "Runtime log level: error, warn, info, debug, verbose"))
  .addOption(new Option("--autoupdate", "Cloud only: allow cloudflared to manage its own updates").hideHelp())
  .addOption(new Option("--no-repair", "Cloud only: skip automatic token refresh when the saved connector token is rejected").hideHelp())
  .addOption(new Option("--no-dashboard", "Dashboard: do not start the local operator dashboard").hideHelp())
  .addOption(hiddenOption("--dashboard-host <host>", "Dashboard: bind host", "127.0.0.1"))
  .addOption(hiddenOption("--dashboard-port <port>", "Dashboard: port", "3941"))
  .addOption(hiddenOption("--dashboard-token <token>", "Dashboard: access token required for remote/non-loopback access"))
  .action(
    async (
      options: CloudStartCliOptions & {
        cloud?: boolean;
        stdio?: boolean;
      }
    ) => {
      if (options.runtimeLogLevel) process.env.VYNODEA_LOG_LEVEL = options.runtimeLogLevel;
      if (options.stdio) {
        if (options.cloud) throw new Error("Use either --stdio or --cloud, not both.");
        await runStdioMcpServer();
        return;
      }
      if (options.cloud) {
        await runCloudStart(options);
        return;
      }
      await runLocalStart(options);
    }
  );

program
  .command("connect", { hidden: true })
  .argument("<remote-url>", "Remote MCP endpoint, for example https://runtime.example.com/mcp")
  .description("Connect to a remote MCP server and save the profile for local proxy use.")
  .option("--name <name>", "Connection profile name", "default")
  .option("--callback-port <port>", "Callback port for authorization. Defaults to the first free port starting at 3940")
  .option("--scope <scope...>", "Scopes to request. Defaults to what the server advertises.")
  .option("--no-open", "Print the authorization URL instead of opening a browser.")
  .action(async (remoteUrl: string, options: { name: string; callbackPort?: string; scope?: string[]; open?: boolean }) => {
    const profile = await connectRemote({
      remoteUrl,
      name: options.name,
      callbackPort: parsePortOption(options.callbackPort, "--callback-port"),
      scopes: options.scope,
      openBrowser: options.open
    });
    printSuccess(`Connected profile '${profile.name}' to ${profile.remoteUrl}`);
  });

const connection = program.command("connection", { hidden: true }).description("Manage remote connection profiles.");

connection
  .command("current")
  .description("Show the active remote connection profile.")
  .action(async () => {
    const profile = await loadConnectionProfile();
    printHeader("Connection Profile");
    printTable([
      ["Name", profile.name],
      ["Remote URL", profile.remoteUrl],
      ["Resource", profile.resource],
      ["Issuer", profile.issuer],
      ["Client ID", profile.clientId],
      ["Scopes", profile.scopes.join(", ")],
      ["Created", profile.createdAt],
      ["Updated", profile.updatedAt]
    ]);
    print("");
  });

program
  .command("proxy", { hidden: true })
  .description("Start a local proxy to the current remote MCP connection (no authentication required).")
  .option("--profile <name>", "Connection profile name")
  .option("--local-host <host>", "Local bind host", "127.0.0.1")
  .option("--local-port <port>", "Local bind port", "3939")
  .action(async (options: { profile?: string; localHost: string; localPort: string }) => {
    const localPort = parseRequiredPortOption(options.localPort, "--local-port");
    const handle = await startProxy({
      profileName: options.profile,
      localHost: options.localHost,
      localPort
    });
    printSuccess(`Local MCP proxy listening at ${handle.url}`);
    printNote("Press Ctrl-C to stop it.");
    await new Promise<void>((resolve) => {
      const shutdown = () => {
        void handle.close().finally(resolve);
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
  });

const expose = program.command("expose", { hidden: true }).description("Expose the runtime to the internet through a supported provider.");
expose.showHelpAfterError();
expose.showSuggestionAfterError();

expose
  .command("expose [provider]", { hidden: true })
  .allowUnknownOption(true)
  .allowExcessArguments(true)
  .action((provider?: string) => {
    const suffix = provider === "cloudflare" ? " cloudflare" : provider ? ` ${provider}` : "";
    console.error(`It looks like \`expose\` was typed twice.`);
    console.error(`Use: vynodea expose${suffix}`);
    if (provider === "cloudflare") {
      console.error("For the hosted flow, the friendlier command is: vynodea start --cloud");
    }
    process.exitCode = 1;
  });

const cloud = program.command("cloud", { hidden: true }).description("Compatibility aliases for Vynodea Cloud commands.");
cloud.showHelpAfterError();
cloud.showSuggestionAfterError();

cloud
  .command("login")
  .description("Alias for `vynodea login --cloud`.")
  .option("--control-url <url>", "Vynodea control plane URL", "https://vynodea.dev")
  .option("--profile <name>", "Local cloud profile name", "default")
  .option("--callback-port <port>", "Loopback setup callback port. Defaults to the first free port starting at 3950")
  .option("--no-open", "Print the onboarding URL instead of opening a browser")
  .action(async (options: LoginCliOptions) => {
    await runCloudLogin({ ...options, cloud: true });
  });

cloud
  .command("current")
  .description("Alias for `vynodea status --cloud`.")
  .option("--profile <name>", "Local cloud profile name")
  .action(async (options: { profile?: string }) => {
    const profile = await loadCloudProfile(options.profile);
    printHeader("Cloud Profile");
    printTable([
      ["Name", profile.name],
      ["Control URL", profile.controlUrl],
      ["Public URL", profile.publicUrl],
      ["MCP URL", profile.mcpUrl],
      ["Register URL", profile.registerUrl],
      ["Connector Token", "<redacted>"],
      ["Created", profile.createdAt],
      ["Updated", profile.updatedAt]
    ]);
    print("");
  });

cloud
  .command("doctor")
  .description("Alias for `vynodea doctor --cloud`.")
  .option("--profile <name>", "Local cloud profile name")
  .option("--local-host <host>", "Loopback host for the local runtime", "127.0.0.1")
  .option("--local-port <port>", "Loopback port for the local runtime", "3939")
  .action(async (options: { profile?: string; localHost: string; localPort: string }) => {
    await printCloudDoctor({
      profileName: options.profile,
      localHost: options.localHost,
      localPort: parseRequiredPortOption(options.localPort, "--local-port")
    });
  });

cloud
  .command("start")
  .description("Alias for `vynodea start --cloud`.")
  .option("--profile <name>", "Local cloud profile name")
  .option("--local-host <host>", "Loopback bind host for the local runtime", "127.0.0.1")
  .option("--local-port <port>", "Loopback bind port for the local runtime", "3939")
  .option("--cloudflared-bin <path>", "cloudflared executable path", "cloudflared")
  .option("--tunnel-protocol <protocol>", "cloudflared transport protocol: auto, http2, or quic. Defaults to http2 when Cloudflare WARP is detected")
  .option("--log-level <level>", "cloudflared log level")
  .option("--runtime-log-level <level>", "Runtime log level: error, warn, info, debug, verbose")
  .option("--autoupdate", "Allow cloudflared to manage its own updates")
  .option("--no-repair", "Do not open the browser to refresh a rejected saved connector token")
  .option("--no-dashboard", "Do not start the local operator dashboard")
  .option("--dashboard-host <host>", "Local dashboard bind host", "127.0.0.1")
  .option("--dashboard-port <port>", "Local dashboard port", "3941")
  .option("--dashboard-token <token>", "Dashboard access token required for remote/non-loopback access")
  .option("--open-dashboard", "Open the local dashboard in the browser")
  .action(
    async (options: {
      profile?: string;
      localHost: string;
      localPort: string;
      cloudflaredBin: string;
      tunnelProtocol?: "auto" | "http2" | "quic";
      logLevel?: string;
      runtimeLogLevel?: string;
      autoupdate?: boolean;
      repair?: boolean;
      dashboard?: boolean;
      dashboardHost: string;
      dashboardPort: string;
      dashboardToken?: string;
      openDashboard?: boolean;
    }) => {
      await runCloudStart({
        profile: options.profile,
        host: options.localHost,
        port: options.localPort,
        cloudflaredBin: options.cloudflaredBin,
        tunnelProtocol: options.tunnelProtocol,
        logLevel: options.logLevel,
        runtimeLogLevel: options.runtimeLogLevel,
        autoupdate: options.autoupdate,
        repair: options.repair,
        dashboard: options.dashboard,
        dashboardHost: options.dashboardHost,
        dashboardPort: options.dashboardPort,
        dashboardToken: options.dashboardToken,
        openDashboard: options.openDashboard
      });
    }
  );

expose
  .command("cloudflare")
  .description("Start the runtime and expose it through a Cloudflare Tunnel.")
  .option("--hostname <hostname>", "Public Cloudflare hostname, for example runtime.example.com")
  .option("--bootstrap-secret <secret>", "Setup secret for local authentication mode")
  .option("--auth <mode>", "Authentication mode: central or local. Defaults to central for hosted connector/bring-your-own token mode and local otherwise")
  .option("--central-issuer <url>", "Central authentication issuer URL", "https://vynodea.dev")
  .option("--central-jwks-uri <url>", "Public key endpoint for central authentication. Defaults to <issuer>/oauth/jwks")
  .option("--quick", "Use a random trycloudflare.com quick tunnel for temporary trials")
  .option("--register <url>", "Vynodea control plane URL for registering a quick tunnel")
  .option("--connector-token <token>", "Connector token from your Vynodea connection bundle")
  .option("--token <token>", "Cloudflare Tunnel token for bring-your-own tunnel mode")
  .option("--runtime-log-level <level>", "Runtime log level: error, warn, info, debug, verbose")
  .option("--tunnel <nameOrUuid>", "Locally-managed Cloudflare Tunnel name or UUID")
  .option("--project-local", "Create and reuse a project-local .cloudflared/ setup under the current working directory")
  .option("--tunnel-name <name>", "Tunnel name to use when bootstrapping project-local Cloudflare config")
  .option("--overwrite-dns", "Overwrite the Cloudflare DNS route during project-local bootstrap")
  .option("--config-path <path>", "Existing cloudflared config file to run instead of generating one")
  .option("--credentials-file <path>", "Locally-managed Cloudflare Tunnel credentials JSON path")
  .option("--public-url <url>", "Public runtime origin. Defaults to https://<hostname>")
  .option("--local-host <host>", "Loopback bind host for the local runtime", "127.0.0.1")
  .option("--local-port <port>", "Loopback bind port for the local runtime", "3939")
  .option("--cloudflared-bin <path>", "cloudflared executable path", "cloudflared")
  .option("--tunnel-protocol <protocol>", "cloudflared transport protocol: auto, http2, or quic. Defaults to http2 when Cloudflare WARP is detected")
  .option("--log-level <level>", "cloudflared log level")
  .option("--autoupdate", "Allow cloudflared to manage its own updates")
  .action(
    async (options: {
      hostname?: string;
      bootstrapSecret?: string;
      auth?: "central" | "local";
      centralIssuer?: string;
      centralJwksUri?: string;
      quick?: boolean;
      register?: string;
      connectorToken?: string;
      token?: string;
      tunnel?: string;
      projectLocal?: boolean;
      tunnelName?: string;
      overwriteDns?: boolean;
      configPath?: string;
      credentialsFile?: string;
      publicUrl?: string;
      localHost: string;
      localPort: string;
      cloudflaredBin: string;
      tunnelProtocol?: "auto" | "http2" | "quic";
      logLevel?: string;
      runtimeLogLevel?: string;
      autoupdate?: boolean;
    }) => {
      if (options.runtimeLogLevel) process.env.VYNODEA_LOG_LEVEL = options.runtimeLogLevel;
      const localPort = parseRequiredPortOption(options.localPort, "--local-port");
      if (options.quick && options.projectLocal) {
        throw new Error("Choose either --quick or --project-local, not both.");
      }
      if (options.projectLocal && !options.hostname) {
        throw new Error("Project-local Cloudflare bootstrap requires --hostname.");
      }
      const exposureOptions = options.projectLocal
        ? await bootstrapProjectCloudflare({
            hostname: options.hostname!,
            publicUrl: options.publicUrl,
            bootstrapSecret: options.bootstrapSecret,
            authMode: options.auth,
            centralIssuer: options.centralIssuer,
            centralJwksUri: options.centralJwksUri,
            localHost: options.localHost,
            localPort,
            cloudflaredBin: options.cloudflaredBin,
            tunnelProtocol: options.tunnelProtocol,
            logLevel: options.logLevel,
            noAutoupdate: !options.autoupdate,
            tunnelName: options.tunnelName,
            overwriteDns: options.overwriteDns
          })
        : {
            quick: options.quick,
            hostname: options.hostname,
            publicUrl: options.publicUrl,
            localHost: options.localHost,
            localPort,
            bootstrapSecret: options.bootstrapSecret,
            authMode: options.auth,
            centralIssuer: options.centralIssuer,
            centralJwksUri: options.centralJwksUri,
            registerUrl: options.register,
            connectorToken: options.connectorToken,
            cloudflaredBin: options.cloudflaredBin,
            tunnelProtocol: options.tunnelProtocol,
            logLevel: options.logLevel,
            noAutoupdate: !options.autoupdate,
            token: options.token,
            tunnel: options.tunnel,
            configPath: options.configPath,
            credentialsFile: options.credentialsFile
          };
      const handle = await startCloudflareExposure(exposureOptions);
      printSuccess(`MCP runtime listening locally at ${handle.localUrl}/mcp`);
      printPair("Cloudflare public origin", handle.publicUrl, brightCyan);
      printPair("OAuth metadata", `${handle.publicUrl}/.well-known/oauth-protected-resource`, brightCyan);
      printPair("Runtime log", loadConfig().runtimeLogPath, gray);
      const tunnelMode = options.quick
        ? "quick tunnel"
        : options.token
          ? "BYO token"
          : options.projectLocal
            ? "project-local bootstrap"
            : options.configPath
              ? "existing local config"
              : "generated local config";
      printPair("Tunnel mode", tunnelMode, brightWhite);
      if (options.quick && options.register) printPair("Registered with", options.register, gray);
      if (options.quick && !options.register) printNote("This URL is ephemeral and intended for short-lived trials.");
      if (handle.tunnel.configPath) printPair("Config file", handle.tunnel.configPath, gray);
      printPair("OAuth mode", options.auth ?? (options.register ? "central" : options.token ? "central" : "local"), brightWhite);
      const stop = async (exitCode = 0) => {
        process.exitCode = exitCode;
        process.off("SIGINT", onSigint);
        process.off("SIGTERM", onSigterm);
        await handle.close();
      };
      const onSigint = () => void stop(0);
      const onSigterm = () => void stop(0);
      process.once("SIGINT", onSigint);
      process.once("SIGTERM", onSigterm);
      try {
        await handle.tunnel.exited;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(message);
        await stop(1);
        return;
      }
      await stop(0);
    }
  );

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
      ["Workspaces", "vynodea workspace ..."],
      ["GitHub automation", "vynodea github ..."],
      ["Secrets", "vynodea secrets ..."],
      ["Templates", "vynodea template ..."],
      ["MCP stdio", "vynodea mcp --stdio"]
    ]);
    print("");
    printNote("These commands are kept for scripts and power users. Most setup is easier in `vynodea dashboard --open`.");
  });

const runtime = program.command("runtime").alias("rt").description("Manage local workspace runtimes and services.");

runtime
  .command("list")
  .aliases(["ls", "ps"])
  .description("List local workspace runtimes.")
  .option("--json", "Print JSON output")
  .action(async (options: { json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaces = await Promise.all((await controller.listWorkspaces()).map((workspace) => controller.status(workspace.id).catch(() => workspace)));
    if (options.json) {
      console.log(JSON.stringify(workspaces, null, 2));
      return;
    }
    printRuntimeTable(workspaces);
  });

runtime
  .command("status")
  .argument("[workspace]", "Workspace id, name, or slug. Defaults to active workspace")
  .description("Show runtime and service status.")
  .option("--json", "Print JSON output")
  .action(async (workspaceSelector: string | undefined, options: { json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
    const workspace = await controller.status(workspaceId);
    const services = await controller.listServices({ workspaceId: workspace.id });
    if (options.json) {
      console.log(JSON.stringify({ workspace, services }, null, 2));
      return;
    }
    printRuntimeStatus(workspace, services);
  });

runtime
  .command("start")
  .argument("[workspace]", "Workspace id, name, or slug. Defaults to active workspace")
  .description("Start a workspace runtime.")
  .option("--json", "Print JSON output")
  .action(async (workspaceSelector: string | undefined, options: { json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
    const workspace = await controller.startWorkspace(workspaceId);
    if (options.json) console.log(JSON.stringify(workspace, null, 2));
    else printSuccess(`Started ${workspace.name} (${workspace.id}).`);
  });

runtime
  .command("stop")
  .argument("[workspace]", "Workspace id, name, or slug. Defaults to active workspace")
  .description("Stop a workspace runtime.")
  .option("--json", "Print JSON output")
  .action(async (workspaceSelector: string | undefined, options: { json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
    const workspace = await controller.stopWorkspace(workspaceId);
    if (options.json) console.log(JSON.stringify(workspace, null, 2));
    else printSuccess(`Stopped ${workspace.name} (${workspace.id}).`);
  });

runtime
  .command("restart")
  .argument("[workspace]", "Workspace id, name, or slug. Defaults to active workspace")
  .description("Restart a workspace runtime.")
  .option("--json", "Print JSON output")
  .action(async (workspaceSelector: string | undefined, options: { json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
    await controller.stopWorkspace(workspaceId);
    const workspace = await controller.startWorkspace(workspaceId);
    if (options.json) console.log(JSON.stringify(workspace, null, 2));
    else printSuccess(`Restarted ${workspace.name} (${workspace.id}).`);
  });

runtime
  .command("recreate")
  .argument("[workspace]", "Workspace id, name, or slug. Defaults to active workspace")
  .description("Recreate the dev container from the current workspace image/cache.")
  .option("--json", "Print JSON output")
  .action(async (workspaceSelector: string | undefined, options: { json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
    const workspace = await controller.recreateWorkspace({ workspaceId });
    if (options.json) console.log(JSON.stringify(workspace, null, 2));
    else printSuccess(`Recreated ${workspace.name} (${workspace.id}).`);
  });

runtime
  .command("services")
  .argument("[workspace]", "Workspace id, name, or slug. Defaults to active workspace")
  .description("List services for a workspace runtime.")
  .option("--json", "Print JSON output")
  .action(async (workspaceSelector: string | undefined, options: { json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
    const services = await controller.listServices({ workspaceId });
    if (options.json) {
      console.log(JSON.stringify(services, null, 2));
      return;
    }
    printServiceTable(services);
  });

const runtimeService = runtime.command("service").description("Manage a service inside a workspace runtime.");

runtimeService
  .command("start")
  .argument("[service]", "Service name", "dev")
  .description("Start a runtime service.")
  .option("--workspace <workspace>", "Workspace id, name, or slug. Defaults to active workspace")
  .option("--json", "Print JSON output")
  .action(async (service: string, options: { workspace?: string; json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, options.workspace);
    const services = await controller.startService({ workspaceId, service });
    if (options.json) console.log(JSON.stringify(services, null, 2));
    else printServiceTable(services);
  });

runtimeService
  .command("stop")
  .argument("[service]", "Service name", "dev")
  .description("Stop a runtime service.")
  .option("--workspace <workspace>", "Workspace id, name, or slug. Defaults to active workspace")
  .option("--json", "Print JSON output")
  .action(async (service: string, options: { workspace?: string; json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, options.workspace);
    const services = await controller.stopService({ workspaceId, service });
    if (options.json) console.log(JSON.stringify(services, null, 2));
    else printServiceTable(services);
  });

runtimeService
  .command("restart")
  .argument("[service]", "Service name", "dev")
  .description("Restart a runtime service.")
  .option("--workspace <workspace>", "Workspace id, name, or slug. Defaults to active workspace")
  .option("--json", "Print JSON output")
  .action(async (service: string, options: { workspace?: string; json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, options.workspace);
    const services = await controller.restartService({ workspaceId, service });
    if (options.json) console.log(JSON.stringify(services, null, 2));
    else printServiceTable(services);
  });

runtime
  .command("logs")
  .argument("[service]", "Service name", "dev")
  .description("Show runtime service logs.")
  .option("--workspace <workspace>", "Workspace id, name, or slug. Defaults to active workspace")
  .option("--tail <lines>", "Number of log lines to show", "200")
  .action(async (service: string, options: { workspace?: string; tail: string }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, options.workspace);
    const tail = parsePositiveIntegerOption(options.tail, "--tail");
    console.log(await controller.serviceLogs({ workspaceId, service, tail }));
  });

runtime
  .command("exec")
  .argument("<cmd...>", "Command to run inside the runtime. Use -- before commands with flags.")
  .description("Run a command inside a runtime service container.")
  .option("--workspace <workspace>", "Workspace id, name, or slug. Defaults to active workspace")
  .option("--service <service>", "Service name", "dev")
  .option("--cwd <path>", "Workspace-relative working directory")
  .option("--timeout-ms <ms>", "Command timeout in milliseconds", "120000")
  .option("--max-output-bytes <bytes>", "Maximum captured output bytes", "200000")
  .option("--approval-id <approvalId>", "Approved exec.run approval id for high-risk commands")
  .option("--json", "Print JSON output")
  .action(async (cmdParts: string[], options: { workspace?: string; service: string; cwd?: string; timeoutMs: string; maxOutputBytes: string; approvalId?: string; json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, options.workspace);
    const result = await controller.exec({
      workspaceId,
      cmd: cmdParts.join(" "),
      cwd: options.cwd,
      service: options.service,
      timeoutMs: parsePositiveIntegerOption(options.timeoutMs, "--timeout-ms"),
      maxOutputBytes: parsePositiveIntegerOption(options.maxOutputBytes, "--max-output-bytes"),
      approvalId: options.approvalId
    });
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      if (result.stdout) process.stdout.write(result.stdout.endsWith("\n") ? result.stdout : `${result.stdout}\n`);
      if (result.stderr) process.stderr.write(result.stderr.endsWith("\n") ? result.stderr : `${result.stderr}\n`);
      if (result.timedOut) printWarning("Command timed out.");
    }
    process.exitCode = result.exitCode;
  });

const runtimeProfile = runtime.command("profile").description("Inspect or update the active workspace runtime profile.");

runtimeProfile
  .command("show")
  .argument("[workspace]", "Workspace id, name, or slug. Defaults to active workspace")
  .option("--json", "Print JSON output")
  .action(async (workspaceSelector: string | undefined, options: { json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
    const workspace = await controller.status(workspaceId);
    const profile = workspaceProfileSummary(workspace);
    if (options.json) console.log(JSON.stringify(profile, null, 2));
    else printTable(Object.entries(profile).map(([key, value]) => [key, Array.isArray(value) ? value.join(", ") : typeof value === "object" ? JSON.stringify(value) : String(value ?? "")]));
  });

runtimeProfile
  .command("images")
  .description("List server-supported runtime image presets.")
  .option("--json", "Print JSON output")
  .action(async (options: { json?: boolean }) => {
    const controller = createCliRuntimeController();
    const presets = controller.listRuntimeImagePresets();
    if (options.json) {
      console.log(JSON.stringify(presets, null, 2));
      return;
    }
    printRuntimeImagePresetTable(presets);
  });

runtimeProfile
  .command("set")
  .argument("[workspace]", "Workspace id, name, or slug. Defaults to active workspace")
  .option("--image <image>", "Container image override")
  .option("--network <policy>", "Network policy: dev, open, deps, or offline")
  .option("--env <KEY=VALUE...>", "Runtime environment variables")
  .option("--preset <name...>", "Setup package presets")
  .option("--package <name...>", "Additional apt package names installed by the runtime setup step")
  .option("--setup-secret <name...>", "Secret names to inject into setup")
  .option("--approval-id <approvalId>", "Approval id for high-risk network changes")
  .option("--json", "Print JSON output")
  .action(async (workspaceSelector: string | undefined, options: { image?: string; network?: string; env?: string[]; preset?: string[]; package?: string[]; setupSecret?: string[]; approvalId?: string; json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
    const workspace = await controller.updateWorkspaceProfile({
      workspaceId,
      runtimeImage: options.image,
      networkPolicy: options.network as any,
      runtimeEnv: options.env ? parseCliEnv(options.env) : undefined,
      setupPackagePresets: options.preset,
      setupPackages: options.package,
      setupSecretNames: options.setupSecret,
      approvalId: options.approvalId
    });
    if (options.json) console.log(JSON.stringify(workspace, null, 2));
    else printSuccess(`Updated runtime profile for ${workspace.name} (${workspace.id}).`);
  });

const runtimeSetup = runtime.command("setup").description("Manage workspace setup scripts and cached setup images.");

runtimeSetup
  .command("presets")
  .description("List server-supported setup package presets.")
  .option("--json", "Print JSON output")
  .action(async (options: { json?: boolean }) => {
    const controller = createCliRuntimeController();
    const presets = controller.listSetupPackagePresets();
    if (options.json) {
      console.log(JSON.stringify(presets, null, 2));
      return;
    }
    printSetupPackagePresetTable(presets);
  });

runtimeSetup
  .command("templates")
  .description("List server-supported setup script templates.")
  .option("--json", "Print JSON output")
  .action(async (options: { json?: boolean }) => {
    const controller = createCliRuntimeController();
    const templates = controller.listSetupScriptTemplates();
    if (options.json) {
      console.log(JSON.stringify(templates, null, 2));
      return;
    }
    printSetupScriptTemplateTable(templates);
  });

runtimeSetup
  .command("run")
  .argument("[workspace]", "Workspace id, name, or slug. Defaults to active workspace")
  .description("Run the workspace setup script now.")
  .option("--json", "Print JSON output")
  .action(async (workspaceSelector: string | undefined, options: { json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
    const result = await controller.runWorkspaceSetup({ workspaceId, force: true });
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      if (result.stdout) process.stdout.write(result.stdout.endsWith("\n") ? result.stdout : `${result.stdout}\n`);
      if (result.stderr) process.stderr.write(result.stderr.endsWith("\n") ? result.stderr : `${result.stderr}\n`);
      if (result.logPath) printPair("Log", result.logPath, gray);
      printPair("Exit code", String(result.exitCode), result.exitCode === 0 ? brightGreen : brightRed);
    }
    process.exitCode = result.exitCode;
  });

runtimeSetup
  .command("log")
  .argument("[workspace]", "Workspace id, name, or slug. Defaults to active workspace")
  .description("Print the latest workspace setup log.")
  .option("--max-bytes <bytes>", "Maximum log bytes to print", "200000")
  .option("--json", "Print JSON output")
  .action(async (workspaceSelector: string | undefined, options: { maxBytes: string; json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
    const result = await controller.workspaceSetupLog({ workspaceId, maxBytes: parsePositiveIntegerOption(options.maxBytes, "--max-bytes") });
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else {
      if (result.logPath) printPair("Log", result.logPath, gray);
      process.stdout.write(result.content.endsWith("\n") ? result.content : `${result.content}\n`);
    }
  });

runtimeSetup
  .command("clear-cache")
  .argument("[workspace]", "Workspace id, name, or slug. Defaults to active workspace")
  .description("Remove the cached setup image for a workspace.")
  .option("--json", "Print JSON output")
  .action(async (workspaceSelector: string | undefined, options: { json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
    const workspace = await controller.clearWorkspaceSetupCache({ workspaceId });
    if (options.json) console.log(JSON.stringify(workspace, null, 2));
    else printSuccess(`Cleared setup cache for ${workspace.name} (${workspace.id}).`);
  });

runtimeSetup
  .command("cache-list")
  .description("List setup cache images for all workspaces.")
  .option("--json", "Print JSON output")
  .action(async (options: { json?: boolean }) => {
    const controller = createCliRuntimeController();
    const caches = await controller.listWorkspaceSetupCaches();
    if (options.json) {
      console.log(JSON.stringify(caches, null, 2));
      return;
    }
    printSetupCacheTable(caches);
  });

runtimeSetup
  .command("cache-prune")
  .description("Prune stale and orphaned setup cache images.")
  .option("--all", "Prune every setup cache image, including active caches")
  .option("--json", "Print JSON output")
  .action(async (options: { all?: boolean; json?: boolean }) => {
    const controller = createCliRuntimeController();
    const result = await controller.pruneWorkspaceSetupCaches({ mode: options.all ? "all" : "stale" });
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    printSetupCacheTable(result.removed);
    printSuccess(`Pruned ${result.removed.length} setup cache image${result.removed.length === 1 ? "" : "s"}.`);
  });

runtimeSetup
  .command("doctor")
  .argument("[workspace]", "Workspace id, name, or slug. Defaults to active workspace")
  .description("Check Docker, workspace setup, package-manager PATH, and setup cache health.")
  .option("--json", "Print JSON output")
  .action(async (workspaceSelector: string | undefined, options: { json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
    const result = await controller.workspaceSetupDoctor({ workspaceId });
    if (options.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    printHeader("Runtime Setup Doctor");
    for (const check of result.checks) printCheck(check.level, check.label, check.detail);
    if (result.workspace) {
      print("");
      printTable([
        ["Workspace", `${result.workspace.name} (${result.workspace.id})`],
        ["Status", result.workspace.status],
        ["Image", result.workspace.runtimeImage ?? "default"],
        ["Network", result.workspace.networkPolicy],
        ["Setup", result.workspace.setupScriptEnabled ? "auto" : result.workspace.setupScript ? "manual" : "not configured"],
        ["Setup cache", `${result.workspace.setupCacheEnabled === false ? "disabled" : "enabled"} / ${result.workspace.setupCacheStatus ?? "empty"}`],
        ["Runtime profile", result.workspace.runtimeProfileStatus ?? "applied"]
      ]);
    }
    if (result.nextActions.length) {
      print("");
      printHeader("Next Actions");
      for (const action of result.nextActions) printNote(action);
    }
    if (result.checks.some((check) => check.level === "fail")) process.exitCode = 1;
  });

const runtimeMaintenance = runtime.command("maintenance").description("Manage workspace maintenance scripts that run before commands/processes.");

runtimeMaintenance
  .command("set")
  .argument("[workspace]", "Workspace id, name, or slug. Defaults to active workspace")
  .option("--script <script>", "Maintenance shell script")
  .option("--file <path>", "Read maintenance shell script from a file")
  .option("--enabled", "Run maintenance automatically before workspace commands")
  .option("--disabled", "Save the script but do not run it automatically")
  .option("--failure-policy <policy>", "continue or fail", "continue")
  .option("--json", "Print JSON output")
  .action(async (workspaceSelector: string | undefined, options: { script?: string; file?: string; enabled?: boolean; disabled?: boolean; failurePolicy: string; json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
    if (options.enabled && options.disabled) throw new Error("Choose either --enabled or --disabled.");
    const script = options.file ? await fs.readFile(options.file, "utf8") : options.script ?? "";
    const failurePolicy = options.failurePolicy === "fail" ? "fail" : "continue";
    const workspace = await controller.updateWorkspaceMaintenance({
      workspaceId,
      script,
      enabled: options.enabled ? true : options.disabled ? false : Boolean(script),
      failurePolicy
    });
    if (options.json) console.log(JSON.stringify(workspace, null, 2));
    else printSuccess(`Updated maintenance script for ${workspace.name} (${workspace.id}).`);
  });

runtimeMaintenance
  .command("run")
  .argument("[workspace]", "Workspace id, name, or slug. Defaults to active workspace")
  .option("--json", "Print JSON output")
  .action(async (workspaceSelector: string | undefined, options: { json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
    const result = await controller.runWorkspaceMaintenance({ workspaceId, force: true });
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else {
      if (result.stdout) process.stdout.write(result.stdout.endsWith("\n") ? result.stdout : `${result.stdout}\n`);
      if (result.stderr) process.stderr.write(result.stderr.endsWith("\n") ? result.stderr : `${result.stderr}\n`);
      if (result.logPath) printPair("Log", result.logPath, gray);
      printPair("Exit code", String(result.exitCode), result.exitCode === 0 ? brightGreen : brightRed);
    }
    process.exitCode = result.exitCode;
  });

runtimeMaintenance
  .command("log")
  .argument("[workspace]", "Workspace id, name, or slug. Defaults to active workspace")
  .option("--max-bytes <bytes>", "Maximum log bytes to print", "200000")
  .option("--json", "Print JSON output")
  .action(async (workspaceSelector: string | undefined, options: { maxBytes: string; json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
    const result = await controller.workspaceMaintenanceLog({ workspaceId, maxBytes: parsePositiveIntegerOption(options.maxBytes, "--max-bytes") });
    if (options.json) console.log(JSON.stringify(result, null, 2));
    else {
      if (result.logPath) printPair("Log", result.logPath, gray);
      process.stdout.write(result.content.endsWith("\n") ? result.content : `${result.content}\n`);
    }
  });

runtime
  .command("cleanup")
  .description("Cleanup runtime process records and Docker resources.")
  .option("--processes", "Reconcile active workspace process records")
  .option("--orphans", "List orphaned Docker containers, networks, and volumes")
  .option("--prune-orphans", "Remove orphaned Docker containers, networks, and volumes")
  .option("--json", "Print JSON output")
  .action(async (options: { processes?: boolean; orphans?: boolean; pruneOrphans?: boolean; json?: boolean }) => {
    const controller = createCliRuntimeController();
    const includeProcesses = Boolean(options.processes || (!options.orphans && !options.pruneOrphans));
    const includeOrphans = Boolean(options.orphans || options.pruneOrphans || !options.processes);
    const processCleanup = includeProcesses ? await controller.cleanupProcesses() : null;
    const orphanCleanup = includeOrphans
      ? options.pruneOrphans
        ? await controller.pruneRuntimeOrphanResources()
        : await controller.listRuntimeOrphanResources()
      : null;
    if (options.json) {
      console.log(JSON.stringify({ processCleanup, orphanCleanup }, null, 2));
      return;
    }
    if (processCleanup) printProcessCleanupResult(processCleanup);
    if (orphanCleanup) {
      if (processCleanup) print("");
      printRuntimeOrphanTable(options.pruneOrphans ? orphanCleanup.removed : orphanCleanup.resources, options.pruneOrphans ? "Removed Orphan Resources" : "Orphan Resources");
      if (options.pruneOrphans) printSuccess(`Pruned ${orphanCleanup.removed.length} orphaned runtime resource${orphanCleanup.removed.length === 1 ? "" : "s"}.`);
    }
  });

runtime
  .command("shell")
  .argument("[workspace]", "Workspace id, name, or slug. Defaults to active workspace")
  .description("Open an interactive shell in a runtime service container.")
  .option("--service <service>", "Service name", "dev")
  .action(async (workspaceSelector: string | undefined, options: { service: string }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, workspaceSelector);
    const workspace = await controller.status(workspaceId);
    if (workspace.status !== "running" && options.service === "dev") {
      await controller.startWorkspace(workspace.id);
    } else if (workspace.status !== "running") {
      throw new Error("Workspace is not running. Start it before opening a sidecar service shell.");
    }
    await execa("docker", ["exec", "-it", runtimeContainerName(workspace, options.service), "bash"], { stdio: "inherit" });
  });

const gitCli = program.command("git").description("Manage Git state for the active workspace.");
const gitStashCli = gitCli.command("stash").description("Save, inspect, apply, and drop workspace stashes.");

gitStashCli
  .command("push")
  .alias("save")
  .option("--workspace <workspace>", "Workspace id, name, or slug. Defaults to active workspace")
  .option("--message <message>", "Stash message")
  .option("--include-untracked", "Include untracked files")
  .option("--json", "Print JSON output")
  .description("Create a git stash for the workspace.")
  .action(async (options: { workspace?: string; message?: string; includeUntracked?: boolean; json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, options.workspace);
    const stash = await controller.gitStash({ workspaceId, message: options.message, includeUntracked: options.includeUntracked });
    if (options.json) console.log(JSON.stringify(stash, null, 2));
    else printSuccess(`Saved ${stash.ref}: ${stash.message}`);
  });

gitStashCli
  .command("list")
  .alias("ls")
  .option("--workspace <workspace>", "Workspace id, name, or slug. Defaults to active workspace")
  .option("--json", "Print JSON output")
  .description("List git stashes for the workspace.")
  .action(async (options: { workspace?: string; json?: boolean }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, options.workspace);
    const stashes = await controller.gitStashList({ workspaceId });
    if (options.json) console.log(JSON.stringify(stashes, null, 2));
    else printGitStashes(stashes);
  });

gitStashCli
  .command("show")
  .argument("[ref]", "Stash ref", "stash@{0}")
  .option("--workspace <workspace>", "Workspace id, name, or slug. Defaults to active workspace")
  .option("--max-bytes <bytes>", "Maximum output bytes", "1000000")
  .description("Show a stash patch.")
  .action(async (ref: string, options: { workspace?: string; maxBytes: string }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, options.workspace);
    process.stdout.write(await controller.gitStashShow({ workspaceId, ref, maxBytes: parsePositiveIntegerOption(options.maxBytes, "--max-bytes") }));
  });

gitStashCli
  .command("pop")
  .argument("[ref]", "Stash ref", "stash@{0}")
  .option("--workspace <workspace>", "Workspace id, name, or slug. Defaults to active workspace")
  .description("Apply and remove a git stash.")
  .action(async (ref: string, options: { workspace?: string }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, options.workspace);
    process.stdout.write(await controller.gitStashPop({ workspaceId, ref }));
  });

gitStashCli
  .command("drop")
  .argument("[ref]", "Stash ref", "stash@{0}")
  .option("--workspace <workspace>", "Workspace id, name, or slug. Defaults to active workspace")
  .description("Delete a git stash without applying it.")
  .action(async (ref: string, options: { workspace?: string }) => {
    const controller = createCliRuntimeController();
    const workspaceId = await resolveWorkspaceId(controller, options.workspace);
    process.stdout.write(await controller.gitStashDrop({ workspaceId, ref }));
  });

const template = program.command("template", { hidden: true }).description("Manage workspace templates.");

template
  .command("list")
  .description("List available workspace templates.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.listTemplates(), null, 2));
  });

const workspace = program.command("workspace", { hidden: true }).description("Manage local workspaces.");

workspace
  .command("list")
  .description("List workspaces.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.listWorkspaces(), null, 2));
  });

workspace
  .command("create")
  .argument("<name>", "Workspace name")
  .option("--project <name>", "Project name")
  .option("--template <name>", "Template name")
  .description("Create a workspace.")
  .action(async (name: string, options: { project?: string; template?: string }) => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.createWorkspace({ name, projectName: options.project, template: options.template }), null, 2));
  });

workspace
  .command("switch")
  .argument("<workspace>", "Workspace id, name, or slug")
  .description("Switch the active workspace.")
  .action(async (workspaceIdOrName: string) => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.switchWorkspace(workspaceIdOrName), null, 2));
  });

workspace
  .command("current")
  .description("Show the active workspace.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.currentWorkspace(), null, 2));
  });

workspace
  .command("status")
  .description("Show active workspace status.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.status(), null, 2));
  });

workspace
  .command("storage")
  .description("Show storage usage for the active workspace.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.storageStatus(), null, 2));
  });

workspace
  .command("start")
  .description("Start the active workspace container.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.startWorkspace(), null, 2));
  });

workspace
  .command("stop")
  .description("Stop the active workspace container.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.stopWorkspace(), null, 2));
  });

workspace
  .command("snapshots")
  .description("List snapshots for the active workspace.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.snapshots(), null, 2));
  });

workspace
  .command("snapshot")
  .description("Create a snapshot for the active workspace.")
  .option("--label <label>", "Optional snapshot label")
  .action(async (options: { label?: string }) => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.createSnapshot({ label: options.label }), null, 2));
  });

workspace
  .command("restore")
  .description("Restore the active workspace from a snapshot. Defaults to the latest snapshot.")
  .argument("[snapshotId]", "Snapshot id to restore")
  .requiredOption("--approval-id <approvalId>", "Approved workspace.restore approval id")
  .action(async (snapshotId: string | undefined, options: { approvalId: string }) => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.restoreSnapshot({ snapshotId, approvalId: options.approvalId }), null, 2));
  });

workspace
  .command("shell")
  .description("Open a shell in the active workspace container.")
  .action(async () => {
    const controller = createRuntimeController();
    const current = await controller.status();
    if (current.status !== "running") {
      await controller.startWorkspace(current.id);
    }
    await execa("docker", ["exec", "-it", current.containerName ?? `vynodea_${current.id}_dev`, "bash"], { stdio: "inherit" });
  });

const github = program.command("github", { hidden: true }).description("Manage GitHub repositories linked to workspaces.");

github
  .command("connect")
  .description("Show the GitHub App connection flow.")
  .option("--cloud", "Use the central Vynodea GitHub App for the saved cloud profile")
  .option("--self-hosted", "Use a custom GitHub App configured on this machine")
  .option("--profile <name>", "Local cloud profile name")
  .action(async (options: { cloud?: boolean; selfHosted?: boolean; profile?: string }) => {
    if (options.cloud && options.selfHosted) throw new Error("Choose either --cloud or --self-hosted, not both.");
    if (!options.selfHosted) {
      const profile = await loadCloudProfile(options.profile).catch((error: unknown) => {
        if (options.cloud) throw error;
        return undefined;
      });
      if (!profile) {
        printWarning("No Vynodea Cloud profile is configured on this machine.");
        printPair("Recommended", "vynodea login --cloud", brightCyan);
        printPair("Self-hosted", "vynodea github connect --self-hosted", brightWhite);
        return;
      }
      const url = `${profile.controlUrl}/api/github/install/start?returnTo=/`;
      printSuccess("Use the central Vynodea GitHub App for this account.");
      printPair("GitHub App", url, brightCyan);
      printNote("Open the URL and install the app on selected repos. Repositories appear in the dashboard automatically.");
      return;
    }
    printSuccess("Use a custom self-hosted GitHub App on this machine.");
    printPair("Dashboard", "http://127.0.0.1:3941/#github", brightCyan);
    printNote("Run `vynodea start` if the dashboard is not already running, then open Self-host or custom GitHub App.");
  });

github
  .command("sync", { hidden: true })
  .description("Advanced: reconcile repositories from a connected GitHub App.")
  .option("--cloud", "Import repos from the central Vynodea GitHub App for the saved cloud profile")
  .option("--self-hosted", "Import repos from the custom GitHub App configured on this machine")
  .option("--profile <name>", "Local cloud profile name")
  .action(async (options: { cloud?: boolean; selfHosted?: boolean; profile?: string }) => {
    if (await shouldUseCloudGithub(options)) {
      await syncCloudGithubRepositories(options.profile);
      return;
    }
    const controller = createRuntimeController();
    const repos = await controller.listGithubAppRepositories();
    for (const repo of repos) {
      await controller.addGithubRepository({
        fullName: repo.fullName,
        cloneUrl: repo.cloneUrl,
        defaultBranch: repo.defaultBranch,
        installationId: repo.installationId,
        visibility: repo.private ? "private" : "public"
      });
    }
    printSuccess(`Imported ${repos.length} repo source${repos.length === 1 ? "" : "s"} from the local GitHub App.`);
  });

github
  .command("list")
  .description("List GitHub repo sources.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.listGithubRepositories(), null, 2));
  });

github
  .command("add")
  .argument("<fullName>", "GitHub repository full name, for example owner/repo")
  .option("--clone-url <url>", "Clone URL. Defaults to https://github.com/<owner>/<repo>.git")
  .option("--default-branch <branch>", "Default branch", "main")
  .option("--target-branch <branch>", "Target branch for prepared workspaces")
  .option("--installation-id <id>", "GitHub App installation id metadata used for PR publishing")
  .description("Add or update a repo source that can be turned into a workspace.")
  .action(async (fullName: string, options: { cloneUrl?: string; defaultBranch?: string; targetBranch?: string; installationId?: string }) => {
    const controller = createRuntimeController();
    console.log(
      JSON.stringify(
        await controller.addGithubRepository({
          fullName,
          cloneUrl: options.cloneUrl,
          defaultBranch: options.defaultBranch,
          targetBranch: options.targetBranch,
          installationId: options.installationId
        }),
        null,
        2
      )
    );
  });

const githubRepo = github.command("repo", { hidden: true }).description("Compatibility aliases for GitHub repository sources.");

githubRepo
  .command("list")
  .description("List GitHub repo sources.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.listGithubRepositories(), null, 2));
  });

githubRepo
  .command("add")
  .argument("<fullName>", "GitHub repository full name, for example owner/repo")
  .option("--clone-url <url>", "Clone URL. Defaults to https://github.com/<owner>/<repo>.git")
  .option("--default-branch <branch>", "Default branch", "main")
  .option("--target-branch <branch>", "Target branch for prepared workspaces")
  .option("--installation-id <id>", "GitHub App installation id metadata")
  .description("Add or update a repo source that can be turned into a workspace.")
  .action(async (fullName: string, options: { cloneUrl?: string; defaultBranch?: string; targetBranch?: string; installationId?: string }) => {
    const controller = createRuntimeController();
    console.log(
      JSON.stringify(
        await controller.addGithubRepository({
          fullName,
          cloneUrl: options.cloneUrl,
          defaultBranch: options.defaultBranch,
          targetBranch: options.targetBranch,
          installationId: options.installationId
        }),
        null,
        2
      )
    );
  });

github
  .command("prepare")
  .argument("<repo>", "Repo source id or owner/repo")
  .option("--workspace <name>", "Workspace name")
  .option("--project <name>", "Project name")
  .option("--target-branch <branch>", "Target branch")
  .option("--auth-token <token>", "Short-lived app-layer token used for this clone only")
  .option("--cloud", "Use a short-lived token from the central Vynodea GitHub App")
  .option("--self-hosted", "Use custom self-hosted GitHub credentials on this machine")
  .option("--profile <name>", "Local cloud profile name")
  .description("Create a workspace from a GitHub repo and remove remote references for safe use.")
  .action(async (repo: string, options: { workspace?: string; project?: string; targetBranch?: string; authToken?: string; cloud?: boolean; selfHosted?: boolean; profile?: string }) => {
    const controller = createRuntimeController();
    const isFullName = repo.includes("/");
    const authToken = options.authToken ?? ((await shouldUseCloudGithub(options)) ? await cloudGithubTokenForRepo(controller, repo, options.profile, "clone") : undefined);
    console.log(
      JSON.stringify(
        await controller.prepareGithubWorkspace({
          repoSourceId: isFullName ? undefined : repo,
          fullName: isFullName ? repo : undefined,
          workspaceName: options.workspace,
          projectName: options.project,
          targetBranch: options.targetBranch,
          authToken
        }),
        null,
        2
      )
    );
  });

github
  .command("refresh")
  .option("--workspace <id>", "Workspace id. Defaults to active workspace")
  .option("--local-changes <mode>", "How to handle local changes: fail, stash, discard, or draft", "fail")
  .option("--auth-token <token>", "Short-lived app-layer token used for this fetch only")
  .option("--cloud", "Use a short-lived token from the central Vynodea GitHub App")
  .option("--self-hosted", "Use custom self-hosted GitHub credentials on this machine")
  .option("--profile <name>", "Local cloud profile name")
  .description("Reset a GitHub-backed workspace to the latest source branch.")
  .action(async (options: { workspace?: string; localChanges: string; authToken?: string; cloud?: boolean; selfHosted?: boolean; profile?: string }) => {
    const controller = createRuntimeController();
    const authToken = options.authToken ?? ((await shouldUseCloudGithub(options)) ? await cloudGithubTokenForWorkspace(controller, options.workspace, options.profile, "clone") : undefined);
    console.log(JSON.stringify(await controller.refreshGithubWorkspace({ workspaceId: options.workspace, authToken, localChanges: parseLocalChangesMode(options.localChanges) }), null, 2));
  });

github
  .command("source-status")
  .option("--workspace <id>", "Workspace id. Defaults to active workspace")
  .option("--json", "Print JSON output")
  .description("Show GitHub source, refresh safety, stashes, and PR draft state for a workspace.")
  .action(async (options: { workspace?: string; json?: boolean }) => {
    const controller = createRuntimeController();
    const status = await controller.sourceStatus({ workspaceId: options.workspace });
    if (options.json) console.log(JSON.stringify(status, null, 2));
    else printSourceStatus(status);
  });

const githubPrDraft = github.command("pr-draft").description("Manage local PR drafts.");

githubPrDraft
  .command("list")
  .option("--workspace <id>", "Workspace id. Defaults to active workspace")
  .option("--all", "List drafts for all workspaces")
  .description("List local and published PR draft records.")
  .action(async (options: { workspace?: string; all?: boolean }) => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.listPullRequestDrafts({ workspaceId: options.workspace, all: options.all }), null, 2));
  });

githubPrDraft
  .command("show")
  .argument("<draftId>", "Internal PR draft id")
  .description("Show one PR draft including its stored diff.")
  .action(async (draftId: string) => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.getPullRequestDraft({ draftId }), null, 2));
  });

githubPrDraft
  .command("delete")
  .argument("<draftId>", "Internal PR draft id")
  .description("Delete a local PR draft record and stored diff. Published GitHub PRs are not deleted.")
  .action(async (draftId: string) => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.deletePullRequestDraft({ draftId }), null, 2));
  });

githubPrDraft
  .command("update")
  .argument("<draftId>", "Internal PR draft id")
  .option("--title <title>", "Update draft title")
  .option("--description <description>", "Update draft description")
  .option("--branch <branch>", "Update suggested PR branch name")
  .option("--target-branch <branch>", "Update target branch")
  .option("--path <path...>", "Workspace-relative paths to include. Omit to keep existing scope.")
  .description("Refresh a local PR draft's stored diff from current workspace changes.")
  .action(async (draftId: string, options: { title?: string; description?: string; branch?: string; targetBranch?: string; path?: string[] }) => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.updatePullRequestDraft({
      draftId,
      title: options.title,
      description: options.description,
      branchName: options.branch,
      targetBranch: options.targetBranch,
      paths: options.path
    }), null, 2));
  });

githubPrDraft
  .command("create")
  .requiredOption("--title <title>", "Draft title")
  .option("--description <description>", "Draft description", "")
  .option("--workspace <id>", "Workspace id. Defaults to active workspace")
  .option("--branch <branch>", "Suggested PR branch name")
  .option("--target-branch <branch>", "Target branch")
  .option("--source-repo <repo>", "Source repo label, for example owner/repo")
  .option("--path <path...>", "Workspace-relative paths to include")
  .description("Create a local PR draft from the workspace diff.")
  .action(async (options: { title: string; description: string; workspace?: string; branch?: string; targetBranch?: string; sourceRepo?: string; path?: string[] }) => {
    const controller = createRuntimeController();
    console.log(
      JSON.stringify(
        await controller.draftPullRequest({
          workspaceId: options.workspace,
          title: options.title,
          description: options.description,
          branchName: options.branch,
          targetBranch: options.targetBranch,
          sourceRepo: options.sourceRepo,
          paths: options.path
        }),
        null,
        2
      )
    );
  });

github
  .command("publish-pr")
  .argument("<draftId>", "Internal PR draft id")
  .option("--ready", "Create a normal PR instead of a GitHub draft PR")
  .option("--installation-token <token>", "Short-lived installation token for this publish only")
  .option("--cloud", "Use a short-lived token from the central Vynodea GitHub App")
  .option("--self-hosted", "Use custom self-hosted GitHub credentials on this machine")
  .option("--profile <name>", "Local cloud profile name")
  .description("Publish a PR draft to GitHub using app credentials.")
  .action(async (draftId: string, options: { ready?: boolean; installationToken?: string; cloud?: boolean; selfHosted?: boolean; profile?: string }) => {
    const controller = createRuntimeController();
    const installationToken = options.installationToken ?? ((await shouldUseCloudGithub(options)) ? await cloudGithubTokenForPrDraft(controller, draftId, options.profile) : undefined);
    console.log(
      JSON.stringify(
        await controller.publishPullRequestDraft({
          draftId,
          githubDraft: !options.ready,
          installationToken
        }),
        null,
        2
      )
    );
  });

const secrets = program.command("secrets", { hidden: true }).description("Manage secrets for the active workspace.");

secrets
  .command("list")
  .description("List secret names for the active workspace.")
  .action(async () => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.listSecrets(), null, 2));
  });

secrets
  .command("set")
  .argument("<name>", "Secret name")
  .requiredOption("--value <value>", "Secret value")
  .requiredOption("--approval-id <approvalId>", "Approved secrets.set approval id")
  .description("Create or update a workspace secret.")
  .action(async (name: string, options: { value: string; approvalId: string }) => {
    const controller = createRuntimeController();
    console.log(JSON.stringify(await controller.setSecret({ name, value: options.value, approvalId: options.approvalId }), null, 2));
  });

secrets
  .command("delete")
  .argument("<name>", "Secret name")
  .option("--approval-id <approvalId>", "Approved secrets.delete approval id")
  .description("Delete a workspace secret.")
  .action(async (name: string, options: { approvalId?: string }) => {
    const controller = createRuntimeController();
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
      const controller = createRuntimeController();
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

program
  .command("serve", { hidden: true })
  .description("Start the HTTP server.")
  .option("--http", "Start the HTTP transport")
  .option("--host <host>", "Bind host")
  .option("--port <port>", "Bind port")
  .option("--token <token>", "Bearer token for HTTP requests")
  .option("--oauth", "Enable remote authentication")
  .option("--auth <mode>", "Authentication mode: local or central", "local")
  .option("--public-url <url>", "Public base URL used in authentication metadata")
  .option("--issuer <url>", "Authentication issuer URL. Defaults to --public-url")
  .option("--jwks-uri <url>", "Public key endpoint for central mode. Defaults to <issuer>/oauth/jwks")
  .option("--resource <url>", "Protected resource URL. Defaults to <public-url>/mcp")
  .option("--bootstrap-secret <secret>", "Setup secret required on the authentication page")
  .option("--runtime-log-level <level>", "Runtime log level: error, warn, info, debug, verbose")
  .action(async (options: { http?: boolean; host?: string; port?: string; token?: string; oauth?: boolean; auth?: string; publicUrl?: string; issuer?: string; jwksUri?: string; resource?: string; bootstrapSecret?: string; runtimeLogLevel?: string }) => {
    if (!options.http) {
      throw new Error("Use --http to start the Streamable HTTP transport.");
    }
    if (options.host) process.env.VYNODEA_HTTP_HOST = options.host;
    if (options.port) process.env.VYNODEA_HTTP_PORT = String(parseRequiredPortOption(options.port, "--port"));
    if (options.token) process.env.VYNODEA_HTTP_TOKEN = options.token;
    if (options.oauth) process.env.VYNODEA_OAUTH_ENABLED = "true";
    if (options.auth) process.env.VYNODEA_OAUTH_MODE = options.auth;
    if (options.publicUrl) process.env.VYNODEA_PUBLIC_URL = options.publicUrl;
    if (options.issuer) process.env.VYNODEA_OAUTH_ISSUER = options.issuer;
    if (options.jwksUri) process.env.VYNODEA_OAUTH_JWKS_URI = options.jwksUri;
    if (options.resource) process.env.VYNODEA_MCP_RESOURCE = options.resource;
    if (options.bootstrapSecret) process.env.VYNODEA_OAUTH_BOOTSTRAP_SECRET = options.bootstrapSecret;
    if (options.runtimeLogLevel) process.env.VYNODEA_LOG_LEVEL = options.runtimeLogLevel;
    const handle = await runHttpMcpServer();
    printSuccess(`MCP Streamable HTTP listening at ${handle.url}`);
    printPair("Runtime log", loadConfig().runtimeLogPath, gray);
    if (options.oauth) {
      const publicUrl = (process.env.VYNODEA_PUBLIC_URL ?? handle.url.replace(/\/mcp$/, "")).replace(/\/$/, "");
      printPair("OAuth metadata", `${publicUrl}/.well-known/oauth-protected-resource`, brightCyan);
      printPair("OAuth DCR endpoint", `${publicUrl}/oauth/register`, brightCyan);
    }
    await new Promise<void>((resolve) => {
      const shutdown = () => {
        void handle.close().finally(resolve);
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
  });

async function runCloudLogin(options: LoginCliOptions): Promise<void> {
  if (!options.cloud) {
    printInfo("Signing in to Vynodea Cloud. Use `vynodea login --cloud` in scripts when you want to be explicit.");
  }
  const profile = await startCloudLogin({
    controlUrl: options.controlUrl,
    profileName: options.profile,
    callbackPort: parsePortOption(options.callbackPort, "--callback-port"),
    openBrowser: options.open
  });
  printSuccess(`Configured Vynodea Cloud profile '${profile.name}'.`);
  printPair("Remote MCP URL", profile.mcpUrl, brightCyan);
  printNote("Next: run `vynodea start --cloud` to connect this machine.");
}

async function runLocalStart(options: CloudStartCliOptions): Promise<void> {
  const localPort = parseRequiredPortOption(options.port, "--port");
  process.env.VYNODEA_HTTP_HOST = options.host;
  process.env.VYNODEA_HTTP_PORT = String(localPort);

  const runtime = await runHttpMcpServer();
  let dashboard: DashboardCliHandle | undefined;
  try {
    dashboard = await startDashboardForCli({
      enabled: options.dashboard !== false,
      host: options.dashboardHost,
      port: parseRequiredPortOption(options.dashboardPort, "--dashboard-port"),
      token: options.dashboardToken,
      open: options.openDashboard
    });
  } catch (error) {
    await runtime.close();
    throw error;
  }

  printSuccess(`MCP runtime listening locally at ${runtime.url}`);
  if (dashboard) {
    printInfo(dashboard.existing ? `Dashboard already running at ${dashboard.url}` : `Dashboard listening at ${dashboard.url}`);
  } else {
    printNote("Dashboard disabled.");
  }
  printPair("Runtime log", loadConfig().runtimeLogPath, gray);
  printNote("Press Ctrl-C to stop it.");

  await waitForShutdown(async () => {
    await closeHandles(dashboard, runtime);
  });
}

async function runCloudStart(options: CloudStartCliOptions): Promise<void> {
  if (options.runtimeLogLevel) process.env.VYNODEA_LOG_LEVEL = options.runtimeLogLevel;
  const localPort = parseRequiredPortOption(options.port, "--port");
  if (options.repair !== false) await refreshOutdatedRuntimeProfileIfNeeded(options.profile);
  const startInput = {
    profileName: options.profile,
    localHost: options.host,
    localPort,
    cloudflaredBin: options.cloudflaredBin,
    tunnelProtocol: options.tunnelProtocol,
    logLevel: options.logLevel,
    noAutoupdate: !options.autoupdate
  };
  let handle;
  try {
    handle = await startCloudProfile(startInput);
  } catch (error) {
    if (!(error instanceof ConnectorTokenRejectedError) || options.repair === false) throw error;
    const profile = await loadCloudProfile(options.profile);
    console.error(style(`${error.message}`, brightRed, bold) + "\n");
    printWarning("Opening Vynodea to refresh this machine. Complete the browser setup, then this command will retry automatically.");
    await startCloudLogin({
      controlUrl: profile.controlUrl,
      profileName: profile.name,
      runtimeSlug: runtimeSlugFromPublicUrl(profile.publicUrl)
    });
    handle = await startCloudProfile(startInput);
  }

  let dashboard: DashboardCliHandle | undefined;
  try {
    dashboard = await startDashboardForCli({
      enabled: options.dashboard !== false,
      host: options.dashboardHost,
      port: parseRequiredPortOption(options.dashboardPort, "--dashboard-port"),
      token: options.dashboardToken,
      open: options.openDashboard
    });
  } catch (error) {
    await handle.close();
    throw error;
  }

  printSuccess(`MCP runtime listening locally at ${handle.localUrl}/mcp`);
  printPair("Remote MCP URL", `${handle.publicUrl}/mcp`, brightCyan);
  if (dashboard) {
    printInfo(dashboard.existing ? `Dashboard already running at ${dashboard.url}` : `Dashboard listening at ${dashboard.url}`);
  } else {
    printNote("Dashboard disabled.");
  }
  printPair("Runtime log", loadConfig().runtimeLogPath, gray);
  printInfo("Waiting for the remote route to become reachable...");
  const readiness = await waitForCloudProfileReady({
    profileName: options.profile,
    localHost: options.host,
    localPort
  });
  if (readiness.ready) {
    printSuccess("Connector is reachable. Press Ctrl-C to stop it.");
  } else {
    printConnectorReadinessWarning(readiness.checks);
  }

  let stopped = false;
  const stop = async (exitCode = 0) => {
    if (stopped) return;
    stopped = true;
    process.exitCode = exitCode;
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    await closeHandles(dashboard, handle);
  };
  const onSigint = () => void stop(0);
  const onSigterm = () => void stop(0);
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);
  try {
    await handle.tunnel.exited;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    await stop(1);
    return;
  }
  await stop(0);
}

async function printCloudDoctor(input: { profile?: string; profileName?: string; localHost: string; localPort: number }): Promise<void> {
  const checks = await doctorCloudProfile({
    profileName: input.profile ?? input.profileName,
    localHost: input.localHost,
    localPort: input.localPort
  });
  printHeader("Cloud Connector Check");
  for (const check of checks) {
    printCheck(check.level, check.label, check.detail, check.fix?.replaceAll("vynodea cloud start", "vynodea start --cloud"));
  }
  separator();
  if (checks.some((check) => check.level === "fail")) {
    printWarning("Cloud connector is not fully ready yet. Start it with `vynodea start --cloud`, then run `vynodea doctor --cloud` again.");
    process.exitCode = 1;
  } else {
    printSuccess("Cloud connector looks ready.");
  }
  print("");
}

async function printLocalStatus(): Promise<void> {
  const config = loadConfig();
  const controller = createRuntimeController();
  const [workspaces, approvals, githubRepos] = await Promise.all([
    controller.listWorkspaces(),
    controller.listApprovals(),
    controller.listGithubRepositories()
  ]);
  const currentWorkspace = await controller.currentWorkspace().catch(() => undefined);
  printHeader("Local Runtime Status");
  printTable([
    ["Data directory", config.dataDir],
    ["Runtime log", config.runtimeLogPath],
    ["Audit log", config.auditLogPath],
    ["Dashboard", "http://127.0.0.1:3941"]
  ]);
  print("");
  printPair("Workspaces", String(workspaces.length), brightWhite);
  if (currentWorkspace) {
    printPair("  Active", currentWorkspace.name, brightGreen);
    printPair("  Status", currentWorkspace.status, gray);
    printPair("  Path", currentWorkspace.repoPath, gray);
  }
  printPair("Pending approvals", String(approvals.filter((approval) => approval.status === "pending").length), brightYellow);
  printPair("GitHub repo sources", String(githubRepos.length), brightWhite);
  print("");
}

async function resolveWorkspaceId(controller: ReturnType<typeof createRuntimeController>, selector: string | undefined): Promise<string | undefined> {
  if (!selector) return undefined;
  const workspaces = await controller.listWorkspaces();
  const workspace = workspaces.find((item) => item.id === selector || item.name === selector || item.slug === selector);
  if (!workspace) throw new Error(`Workspace not found: ${selector}`);
  return workspace.id;
}

function printRuntimeStatus(workspace: CliWorkspace, services: CliService[]): void {
  printHeader("Runtime Status");
  printTable([
    ["Name", workspace.name],
    ["ID", workspace.id],
    ["Status", workspace.status],
    ["Provider", workspace.runtimeProvider],
    ["Network policy", workspace.networkPolicy],
    ["Setup", workspace.setupScriptEnabled ? "auto" : workspace.setupScript ? "manual" : "not configured"],
    ["Setup status", workspace.setupLastStatus ?? "not run"],
    ["Setup cache", `${workspace.setupCacheEnabled === false ? "disabled" : "enabled"} / ${workspace.setupCacheStatus ?? "empty"}`],
    ["Setup stale reason", workspace.setupCacheStaleReason ?? ""],
    ["Maintenance", workspace.maintenanceScriptEnabled ? `auto / ${workspace.maintenanceFailurePolicy ?? "continue"}` : workspace.maintenanceScript ? "manual" : "not configured"],
    ["Maintenance status", workspace.maintenanceLastStatus ?? "not run"],
    ["Path", workspace.repoPath]
  ]);
  if (workspace.source) {
    print("");
    printTable([
      ["GitHub source", workspace.source.fullName],
      ["Target branch", workspace.source.targetBranch],
      ["Work branch", workspace.source.workBranch]
    ]);
  }
  print("");
  printServiceTable(services);
}

function workspaceProfileSummary(workspace: CliWorkspace): Record<string, unknown> {
  return {
    workspace: workspace.name,
    id: workspace.id,
    image: workspace.runtimeImage ?? "default",
    runtimeProfileStatus: workspace.runtimeProfileStatus ?? "applied",
    network: workspace.networkPolicy,
    env: workspace.runtimeEnv ?? {},
    setupPackagePresets: workspace.setupPackagePresets ?? [],
    setupPackages: workspace.setupPackages ?? [],
    setupSecretNames: workspace.setupSecretNames ?? [],
    setupCache: `${workspace.setupCacheEnabled === false ? "disabled" : "enabled"} / ${workspace.setupCacheStatus ?? "empty"}`,
    setupCacheStaleReason: workspace.setupCacheStaleReason ?? "",
    maintenance: workspace.maintenanceScriptEnabled ? "auto" : workspace.maintenanceScript ? "manual" : "not configured",
    maintenanceFailurePolicy: workspace.maintenanceFailurePolicy ?? "continue"
  };
}

function printSourceStatus(status: Record<string, any>): void {
  printHeader("Workspace Source Status");
  printTable([
    ["Workspace", status.workspaceId],
    ["Repository", status.repository ?? "none"],
    ["Target branch", status.targetBranch ?? "none"],
    ["Work branch", status.workBranch ?? "none"],
    ["Local HEAD", status.localHead ?? ""],
    ["Source base", status.sourceBaseSha ?? ""],
    ["Latest source", status.remoteMainHead ?? status.sourceHeadSha ?? ""],
    ["Ahead / behind", `${status.aheadBy ?? 0} / ${status.behindBy ?? 0}`],
    ["Local changes", String((status.uncommittedTrackedFiles ?? []).length + (status.untrackedFiles ?? []).length)],
    ["Runtime artifacts", status.runtimeArtifactsIgnored ? "local-only and ignored" : "visible to git"],
    ["Stashes", String((status.stashes ?? []).length)],
    ["PR drafts", `${(status.draftPRs ?? []).length} local / ${(status.publishedPRs ?? []).length} published`],
    ["Safe to refresh", status.safeToRefresh ? "yes" : "no"],
    ["Recommended", status.recommendedNextAction ?? ""]
  ]);
}

function printGitStashes(stashes: Array<Record<string, any>>): void {
  if (!stashes.length) {
    printNote("No git stashes found.");
    return;
  }
  printColumnTable(
    ["REF", "MESSAGE"],
    stashes.map((stash) => [String(stash.ref ?? ""), String(stash.message ?? "")])
  );
}

function printSetupCacheTable(caches: Array<Record<string, any>>): void {
  if (!caches.length) {
    printNote("No setup cache images found.");
    return;
  }
  for (const cache of caches) {
    printTable([
      ["Workspace", cache.workspaceName ?? cache.workspaceId ?? "orphaned"],
      ["Status", `${cache.status ?? "unknown"}${cache.active ? " / active" : ""}`],
      ["Size", typeof cache.sizeBytes === "number" ? formatBytes(cache.sizeBytes) : "unknown"],
      ["Image", cache.image ?? ""]
    ]);
    if (cache.staleReason) printPair("Reason", cache.staleReason, gray);
    print("");
  }
}

function printSetupPackagePresetTable(presets: Array<Record<string, any>>): void {
  if (!presets.length) {
    printNote("No setup package presets are available.");
    return;
  }
  printColumnTable(
    ["NAME", "LABEL", "PACKAGES"],
    presets.map((preset) => [
      String(preset.name ?? ""),
      String(preset.label ?? ""),
      Array.isArray(preset.packages) ? preset.packages.join(", ") : ""
    ])
  );
}

function printRuntimeImagePresetTable(presets: Array<Record<string, any>>): void {
  if (!presets.length) {
    printNote("No runtime image presets are available.");
    return;
  }
  printColumnTable(
    ["NAME", "LABEL", "IMAGE"],
    presets.map((preset) => [
      String(preset.name ?? ""),
      String(preset.label ?? ""),
      String(preset.image ?? "")
    ])
  );
}

function printSetupScriptTemplateTable(templates: Array<Record<string, any>>): void {
  if (!templates.length) {
    printNote("No setup script templates are available.");
    return;
  }
  printColumnTable(
    ["NAME", "LABEL", "SCRIPT"],
    templates.map((template) => [
      String(template.name ?? ""),
      String(template.label ?? ""),
      String(template.script ?? "").split(/\r?\n/)[0] ?? ""
    ])
  );
}

function printProcessCleanupResult(result: Record<string, any>): void {
  printHeader("Process Cleanup");
  printTable([
    ["Workspace", String(result.workspaceId ?? "")],
    ["Stopped", String(result.stoppedProcessIds?.length ?? 0)],
    ["Marked unknown", String(result.markedUnknownProcessIds?.length ?? 0)],
    ["Closed previews", String(result.closedPreviewIds?.length ?? 0)],
    ["Still running", String(result.remainingRunningProcessIds?.length ?? 0)]
  ]);
}

function printRuntimeOrphanTable(resources: Array<Record<string, any>>, title = "Orphan Resources"): void {
  printHeader(title);
  if (!resources.length) {
    printNote("No orphaned runtime resources found.");
    return;
  }
  printColumnTable(
    ["TYPE", "NAME", "WORKSPACE", "STATUS"],
    resources.map((resource) => [
      String(resource.type ?? ""),
      String(resource.name ?? ""),
      String(resource.workspaceId ?? ""),
      String(resource.status ?? "")
    ])
  );
}

function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let amount = bytes;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit += 1;
  }
  return `${amount.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function parseLocalChangesMode(value: string): "fail" | "stash" | "discard" | "draft" {
  if (value === "fail" || value === "stash" || value === "discard" || value === "draft") return value;
  throw new Error(`Invalid --local-changes value: ${value}`);
}

function parseCliEnv(entries: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of entries) {
    const index = entry.indexOf("=");
    if (index <= 0) throw new Error(`Invalid --env value: ${entry}`);
    env[entry.slice(0, index)] = entry.slice(index + 1);
  }
  return env;
}

function printRuntimeTable(workspaces: CliWorkspace[]): void {
  if (!workspaces.length) {
    printNote("No workspaces yet. Create one with `vynodea workspace create <name>`.");
    return;
  }
  printColumnTable(
    ["NAME", "ID", "STATUS", "NETWORK", "PROVIDER", "PATH"],
    workspaces.map((workspace) => [
      workspace.name,
      workspace.id,
      workspace.status,
      workspace.networkPolicy,
      workspace.runtimeProvider,
      workspace.repoPath
    ])
  );
}

function printServiceTable(services: CliService[]): void {
  if (!services.length) {
    printNote("No services found for this runtime.");
    return;
  }
  printColumnTable(
    ["NAME", "ROLE", "STATUS", "IMAGE", "PORTS"],
    services.map((service) => [service.name, service.role, service.status, service.image, formatServicePorts(service)])
  );
}

function printColumnTable(headers: string[], rows: string[][]): void {
  const widths = headers.map((header, index) => Math.max(header.length, ...rows.map((row) => row[index]?.length ?? 0)));
  const render = (values: string[]) => values.map((value, index) => value.padEnd(widths[index])).join("  ");
  console.log(`  ${style(render(headers), dim, bold)}`);
  for (const row of rows) {
    console.log(`  ${render(row)}`);
  }
}

function formatServicePorts(service: CliService): string {
  if (!service.ports.length) return "-";
  return service.ports
    .map((port) => (port.host && port.hostPort ? `${port.host}:${port.hostPort}->${port.containerPort}` : String(port.containerPort)))
    .join(", ");
}

function runtimeContainerName(workspace: CliWorkspace, service: string): string {
  return service === "dev" ? workspace.containerName ?? `vynodea_${workspace.id}_dev` : `vynodea_${workspace.id}_${service}`;
}

async function startDashboardForCli(input: {
  enabled?: boolean;
  host: string;
  port: number;
  token?: string;
  open?: boolean;
}): Promise<DashboardCliHandle | undefined> {
  if (input.enabled === false) return undefined;
  if (input.token) process.env.VYNODEA_DASHBOARD_TOKEN = input.token;

  for (let offset = 0; offset < 20; offset += 1) {
    const port = input.port + offset;
    const healthUrl = localDashboardUrl(input.host, port);
    if (await isDashboardHealthy(healthUrl)) {
      if (input.open) await openUrl(healthUrl);
      return {
        url: healthUrl,
        existing: true,
        close: async () => {}
      };
    }
    try {
      const handle = await runDashboardServer({ host: input.host, port });
      if (input.open) await openUrl(handle.url);
      return {
        ...handle,
        existing: false
      };
    } catch (error) {
      if (!isAddressInUse(error) || offset === 19) throw error;
    }
  }
  throw new Error(`Could not find an available dashboard port near ${input.port}.`);
}

async function isDashboardHealthy(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(600) });
    return response.ok;
  } catch {
    return false;
  }
}

function localDashboardUrl(host: string, port: number): string {
  const connectHost = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;
  const displayHost = connectHost.includes(":") && !connectHost.startsWith("[") ? `[${connectHost}]` : connectHost;
  return `http://${displayHost}:${port}`;
}

function isAddressInUse(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "EADDRINUSE";
}

async function waitForShutdown(close: () => Promise<void>): Promise<void> {
  await new Promise<void>((resolve) => {
    const shutdown = () => {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      void close().finally(resolve);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });
}

async function closeHandles(...handles: Array<{ close(): Promise<void> } | undefined>): Promise<void> {
  for (const handle of handles) {
    if (handle) await handle.close();
  }
}

async function openUrl(url: string): Promise<void> {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  await execa(command, args, { reject: false, detached: true, stdio: "ignore" });
}

program.parseAsync().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(style(`Error: ${message}`, brightRed, bold));
  process.exit(1);
});

function parsePortOption(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  return parseRequiredPortOption(value, flag);
}

function parseRequiredPortOption(value: string, flag: string): number {
  const trimmed = value.trim();
  const port = Number(trimmed);
  if (!/^\d+$/u.test(trimmed) || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`${flag} must be a TCP port number between 1 and 65535.`);
  }
  return port;
}

function parsePositiveIntegerOption(value: string, flag: string): number {
  const trimmed = value.trim();
  const parsed = Number(trimmed);
  if (!/^\d+$/u.test(trimmed) || !Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} must be a positive integer.`);
  }
  return parsed;
}

async function checkCommand(command: string, args: string[], label: string): Promise<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> {
  const result = await execa(command, args, { reject: false, timeout: 10_000 });
  return {
    level: result.exitCode === 0 ? "ok" : "fail",
    label,
    detail: result.exitCode === 0 ? (result.stdout || result.stderr).trim() : (result.stderr || result.shortMessage || "command failed").trim()
  };
}

async function checkRemote(remote: string): Promise<Array<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }>> {
  const mcpUrl = normalizeMcpUrl(remote);
  const origin = new URL(mcpUrl);
  const checks: Array<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> = [];

  const health = await fetchCheck(new URL("/health", origin), "Remote health endpoint");
  checks.push(health);

  const protectedResourceUrl = new URL("/.well-known/oauth-protected-resource", origin);
  const protectedResource = await fetchJsonCheck(protectedResourceUrl, "Protected resource metadata");
  checks.push(protectedResource.check);

  const issuer = protectedResource.body?.authorization_servers?.[0];
  if (typeof issuer === "string") {
    const metadata = await fetchJsonCheck(new URL("/.well-known/oauth-authorization-server", issuer), "Authorization server metadata");
    checks.push(metadata.check);
    checks.push({
      level: metadata.body?.authorization_endpoint && metadata.body?.token_endpoint ? "ok" : "fail",
      label: "OAuth endpoints",
      detail: metadata.body?.token_endpoint ? "authorization and token endpoints advertised" : "missing authorization or token endpoint"
    });
    checks.push({
      level: metadata.body?.registration_endpoint ? "ok" : "fail",
      label: "Dynamic client registration",
      detail: metadata.body?.registration_endpoint ?? "registration endpoint not advertised"
    });
  } else {
    checks.push({ level: "fail", label: "Authorization server metadata", detail: "protected resource metadata has no authorization_servers entry" });
  }

  const unauthorized = await fetch(mcpUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}"
  }).catch((error: unknown) => error);
  if (unauthorized instanceof Response) {
    checks.push({
      level: unauthorized.status === 401 && /Bearer/i.test(unauthorized.headers.get("www-authenticate") ?? "") ? "ok" : "fail",
      label: "MCP auth challenge",
      detail: `HTTP ${unauthorized.status}${unauthorized.headers.get("www-authenticate") ? ` ${unauthorized.headers.get("www-authenticate")}` : ""}`
    });
  } else {
    checks.push({ level: "fail", label: "MCP auth challenge", detail: unauthorized instanceof Error ? unauthorized.message : String(unauthorized) });
  }

  return checks;
}

function printConnectorReadinessWarning(checks: CloudDoctorCheck[]): void {
  const firstProblem = checks.find((check) => check.level !== "ok");
  printWarning("Connector is still running locally, but the hosted route is not reachable yet.");
  if (firstProblem) {
    printError(`${firstProblem.label}${firstProblem.detail ? ` — ${firstProblem.detail}` : ""}`);
    if (firstProblem.fix) printNote(`Fix: ${firstProblem.fix}`);
  }
  printNote("If this repeats while Cloudflare WARP is enabled, allow outbound TCP 7844 to Cloudflare Tunnel or exclude the Tunnel destinations from WARP Split Tunnels.");
  printNote("Press Ctrl-C to stop it, or leave it running and retry `vynodea doctor --cloud` in another terminal.");
}

function normalizeMcpUrl(value: string): string {
  const url = new URL(value);
  if (url.pathname === "/" || url.pathname === "") url.pathname = "/mcp";
  return url.href;
}

async function fetchCheck(url: URL, label: string): Promise<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> {
  try {
    const response = await fetch(url);
    return { level: response.ok ? "ok" : "fail", label, detail: `HTTP ${response.status}` };
  } catch (error) {
    return { level: "fail", label, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function fetchJsonCheck(url: URL, label: string): Promise<{ check: { level: "ok" | "warn" | "fail"; label: string; detail?: string }; body?: any }> {
  try {
    const response = await fetch(url);
    if (!response.ok) return { check: { level: "fail", label, detail: `HTTP ${response.status}` } };
    const body = await response.json();
    return { check: { level: "ok", label, detail: url.href }, body };
  } catch (error) {
    return { check: { level: "fail", label, detail: error instanceof Error ? error.message : String(error) } };
  }
}

async function checkWritable(dir: string, label: string): Promise<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> {
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.access(dir, fsConstants.W_OK);
    return { level: "ok", label, detail: dir };
  } catch (error) {
    return { level: "fail", label, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function checkPort(port: number, label: string): Promise<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", (error) => resolve({ level: "fail", label, detail: error.message }));
    server.once("listening", () => {
      server.close(() => resolve({ level: "ok", label, detail: "available" }));
    });
    server.listen(port, "127.0.0.1");
  });
}

async function checkPlaywrightChromium(): Promise<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const result = await execa(
    "node",
    [
      "-e",
      "import('playwright').then(async ({ chromium }) => { const browser = await chromium.launch({ headless: true }); await browser.close(); console.log('chromium launch ok'); })"
    ],
    {
      cwd: path.join(repoRoot, "apps/server"),
      reject: false,
      timeout: 15_000
    }
  );
  if (result.exitCode === 0) return { level: "ok", label: "Playwright Chromium", detail: result.stdout.trim() };
  return {
    level: "warn",
    label: "Playwright Chromium",
    detail: "browser tools need: pnpm --filter @vynodea/server exec playwright install chromium"
  };
}

async function checkDockerSecurity(requireRootlessDocker: boolean): Promise<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> {
  const result = await execa("docker", ["info", "--format", "{{json .}}"], { reject: false, timeout: 10_000 });
  if (result.exitCode !== 0) {
    return { level: "fail", label: "Docker security profile", detail: (result.stderr || result.shortMessage || "docker info failed").trim() };
  }
  try {
    const info = JSON.parse(result.stdout) as { SecurityOptions?: string[]; Rootless?: boolean };
    const rootless = Boolean(info.Rootless);
    const security = info.SecurityOptions ?? [];
    const seccomp = security.some((item) => item.includes("seccomp"));
    const apparmor = security.some((item) => item.includes("apparmor"));
    const detail = `rootless=${rootless ? "yes" : "no"}, seccomp=${seccomp ? "yes" : "no"}, apparmor=${apparmor ? "yes" : "no"}`;
    if (requireRootlessDocker && !rootless) {
      return { level: "fail", label: "Docker security profile", detail };
    }
    if (!rootless) {
      return { level: "warn", label: "Docker security profile", detail };
    }
    return { level: "ok", label: "Docker security profile", detail };
  } catch (error) {
    return { level: "fail", label: "Docker security profile", detail: error instanceof Error ? error.message : String(error) };
  }
}

function redactProfile(profile: Awaited<ReturnType<typeof loadConnectionProfile>>): Record<string, unknown> {
  return {
    ...profile,
    accessToken: profile.accessToken ? "<redacted>" : undefined,
    refreshToken: profile.refreshToken ? "<redacted>" : undefined,
    clientSecret: profile.clientSecret ? "<redacted>" : undefined
  };
}

async function loadCloudProfileIfPresent(profileName?: string): Promise<Awaited<ReturnType<typeof loadCloudProfile>> | undefined> {
  try {
    return await loadCloudProfile(profileName);
  } catch {
    return undefined;
  }
}

type RuntimeController = ReturnType<typeof createRuntimeController>;
type GithubRepoSource = Awaited<ReturnType<RuntimeController["listGithubRepositories"]>>[number];
type CloudGithubTokenPurpose = "clone" | "pull_request";

async function shouldUseCloudGithub(options: { cloud?: boolean; selfHosted?: boolean; profile?: string }): Promise<boolean> {
  if (options.cloud && options.selfHosted) throw new Error("Choose either --cloud or --self-hosted, not both.");
  if (options.selfHosted) return false;
  if (options.cloud) return true;
  return Boolean(await loadCloudProfileIfPresent(options.profile));
}

async function syncCloudGithubRepositories(profileName: string | undefined): Promise<void> {
  const profile = await loadCloudProfile(profileName);
  const repos = await fetchCloudGithubRepositories(profile);
  const controller = createRuntimeController();
  for (const repo of repos) {
    const fullName = String(repo.fullName ?? "");
    if (!fullName) continue;
    await controller.addGithubRepository({
      fullName,
      cloneUrl: typeof repo.cloneUrl === "string" ? repo.cloneUrl : undefined,
      defaultBranch: typeof repo.defaultBranch === "string" ? repo.defaultBranch : undefined,
      installationId: typeof repo.installationId === "string" ? repo.installationId : undefined,
      visibility: repo.private === true ? "private" : "public"
    });
  }
  printSuccess(`Imported ${repos.length} repo source${repos.length === 1 ? "" : "s"} from Vynodea Cloud.`);
  if (repos.length) {
    printTable(
      repos.slice(0, 8).map((repo) => [String(repo.fullName ?? "unknown"), String(repo.defaultBranch ?? "main")]),
      dim,
      brightWhite
    );
    if (repos.length > 8) printNote(`+${repos.length - 8} more`);
  }
}

async function cloudGithubTokenForRepo(controller: RuntimeController, repo: string, profileName: string | undefined, purpose: CloudGithubTokenPurpose): Promise<string> {
  const source = await resolveGithubSource(controller, repo, profileName);
  return cloudGithubInstallationToken(profileName, source, purpose);
}

async function cloudGithubTokenForWorkspace(controller: RuntimeController, workspaceId: string | undefined, profileName: string | undefined, purpose: CloudGithubTokenPurpose): Promise<string> {
  const workspace = await controller.status(workspaceId);
  const fullName = workspace.source?.fullName;
  if (!fullName) throw new Error("This workspace is not linked to a GitHub repo.");
  return cloudGithubTokenForRepo(controller, fullName, profileName, purpose);
}

async function cloudGithubTokenForPrDraft(controller: RuntimeController, draftId: string, profileName: string | undefined): Promise<string> {
  const draft = await controller.getPullRequestDraft({ draftId });
  if (!draft.sourceRepo) throw new Error("This PR draft is not linked to a GitHub repo.");
  return cloudGithubTokenForRepo(controller, draft.sourceRepo, profileName, "pull_request");
}

async function resolveGithubSource(controller: RuntimeController, repo: string, profileName: string | undefined): Promise<GithubRepoSource> {
  const sources = await controller.listGithubRepositories();
  const local = sources.find((source) => source.id === repo || source.fullName.toLowerCase() === repo.toLowerCase());
  if (local) return local;
  if (!repo.includes("/")) throw new Error(`GitHub repo source not found: ${repo}`);
  const profile = await loadCloudProfile(profileName);
  const cloudRepos = await fetchCloudGithubRepositories(profile);
  const cloudRepo = cloudRepos.find((source) => String(source.fullName ?? "").toLowerCase() === repo.toLowerCase());
  if (!cloudRepo) throw new Error(`Cloud GitHub App does not list ${repo}. Run vynodea github connect --cloud and install the app on that repo.`);
  return controller.addGithubRepository({
    fullName: String(cloudRepo.fullName),
    cloneUrl: typeof cloudRepo.cloneUrl === "string" ? cloudRepo.cloneUrl : undefined,
    defaultBranch: typeof cloudRepo.defaultBranch === "string" ? cloudRepo.defaultBranch : undefined,
    installationId: typeof cloudRepo.installationId === "string" ? cloudRepo.installationId : undefined,
    visibility: cloudRepo.private === true ? "private" : "public"
  });
}

async function fetchCloudGithubRepositories(profile: Awaited<ReturnType<typeof loadCloudProfile>>): Promise<Array<Record<string, unknown>>> {
  const slug = runtimeSlugFromPublicUrl(profile.publicUrl);
  if (!slug) throw new Error(`Could not infer runtime slug from ${profile.publicUrl}. Run vynodea login --cloud again.`);
  const response = await fetch(`${profile.controlUrl}/api/connectors/${encodeURIComponent(slug)}/github/repositories`, {
    headers: { authorization: `Bearer ${profile.connectorToken}` }
  });
  const body = (await response.json().catch(() => ({}))) as { repositories?: Array<Record<string, unknown>>; error?: string };
  if (!response.ok) throw new Error(body.error ?? `GitHub repository sync failed with HTTP ${response.status}`);
  return Array.isArray(body.repositories) ? body.repositories : [];
}

async function cloudGithubInstallationToken(profileName: string | undefined, source: GithubRepoSource, purpose: CloudGithubTokenPurpose): Promise<string> {
  if (!source.installationId) throw new Error(`${source.fullName} does not have a GitHub App installation id. Open the dashboard GitHub screen and reconnect the repository.`);
  const profile = await loadCloudProfile(profileName);
  const slug = runtimeSlugFromPublicUrl(profile.publicUrl);
  if (!slug) throw new Error(`Could not infer runtime slug from ${profile.publicUrl}. Run vynodea login --cloud again.`);
  const response = await fetch(`${profile.controlUrl}/api/connectors/${encodeURIComponent(slug)}/github/installations/${encodeURIComponent(source.installationId)}/access-token`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${profile.connectorToken}`,
      "content-type": "application/json"
    },
    body: JSON.stringify({ fullName: source.fullName, purpose })
  });
  const body = (await response.json().catch(() => ({}))) as { token?: string; error?: string };
  if (!response.ok || !body.token) throw new Error(body.error ?? `Could not mint GitHub token: HTTP ${response.status}`);
  return body.token;
}

function runtimeSlugFromPublicUrl(publicUrl: string): string | undefined {
  try {
    const [label] = new URL(publicUrl).hostname.split(".");
    const slug = label?.endsWith("-rt") ? label.slice(0, -"rt".length - 1) : label?.startsWith("rt-") ? label.slice("rt-".length) : label;
    return slug || undefined;
  } catch {
    return undefined;
  }
}

async function refreshOutdatedRuntimeProfileIfNeeded(profileName: string | undefined): Promise<void> {
  const profile = await loadCloudProfile(profileName);
  const outdatedSlug = outdatedRuntimeSlugFromProfile(profile.publicUrl, profile.controlUrl);
  if (!outdatedSlug) return;
  const controlHost = new URL(profile.controlUrl).hostname;
  console.error(style(`Vynodea runtime URLs now use https://${outdatedSlug}-rt.${controlHost}/mcp.`, brightYellow));
  console.error(style("Opening Vynodea to refresh this machine before starting the connector.", dim));
  await startCloudLogin({
    controlUrl: profile.controlUrl,
    profileName: profile.name,
    runtimeSlug: outdatedSlug
  });
}

function outdatedRuntimeSlugFromProfile(publicUrl: string, controlUrl: string): string | undefined {
  try {
    const publicHost = new URL(publicUrl).hostname.toLowerCase();
    const controlHost = new URL(controlUrl).hostname.toLowerCase();
    const suffix = `.${controlHost}`;
    if (!publicHost.endsWith(suffix)) return undefined;
    if (publicHost.endsWith(`-rt${suffix}`) && !publicHost.slice(0, -suffix.length).includes(".")) return undefined;
    const nestedSuffix = `.rt${suffix}`;
    const label = publicHost.slice(0, -suffix.length);
    const slug = publicHost.endsWith(nestedSuffix) ? publicHost.slice(0, -nestedSuffix.length) : label.startsWith("rt-") ? label.slice("rt-".length) : label;
    if (!slug || slug.includes(".") || slug === "rt" || !/^[a-z0-9-]+$/u.test(slug)) return undefined;
    return slug;
  } catch {
    return undefined;
  }
}
