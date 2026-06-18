import { Command, Option } from "commander";
import { createRuntimeController, loadConfig, runHttpMcpServer } from "@vynodea/server";
import {
  doctorCloudProfile,
  loadCloudProfile,
  startCloudLogin,
  startCloudProfile,
  waitForCloudProfileReady,
  type CloudDoctorCheck
} from "../cloudProfile.js";
import {
  bootstrapProjectCloudflare,
  ConnectorTokenRejectedError,
  startCloudflareExposure
} from "../cloudflare.js";
import { connectRemote, loadConnectionProfile, startProxy } from "../proxy.js";
import {
  hiddenOption,
  parsePortOption,
  parsePositiveIntegerOption,
  parseRequiredPortOption,
  closeHandles,
  waitForShutdown,
  startDashboardForCli,
  type DashboardCliHandle,
  type CloudStartCliOptions,
  type LoginCliOptions,
  refreshOutdatedRuntimeProfileIfNeeded,
  runtimeSlugFromPublicUrl,
  type CliWorkspace,
  type CliService
} from "../shared.js";
import {
  brightCyan,
  brightGreen,
  brightRed,
  brightWhite,
  brightYellow,
  gray,
  bold,
  style,
  print,
  printHeader,
  printTable,
  printSuccess,
  printPair,
  printNote,
  printInfo,
  printWarning,
  printError,
  printCheck,
  separator
} from "../terminal.js";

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
    // Note: printConnectorReadinessWarning is defined in shared.ts
    const firstProblem = readiness.checks.find((check) => check.level !== "ok");
    printWarning("Connector is still running locally, but the hosted route is not reachable yet.");
    if (firstProblem) {
      printError(`${firstProblem.label}${firstProblem.detail ? ` — ${firstProblem.detail}` : ""}`);
      if (firstProblem.fix) printNote(`Fix: ${firstProblem.fix}`);
    }
    printNote("If this repeats while Cloudflare WARP is enabled, allow outbound TCP 7844 to Cloudflare Tunnel or exclude the Tunnel destinations from WARP Split Tunnels.");
    printNote("Press Ctrl-C to stop it, or leave it running and retry `vynodea doctor --cloud` in another terminal.");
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
  printHeader("Local Runtime Status");
  printTable([
    ["Data directory", config.dataDir],
    ["Runtime log", config.runtimeLogPath],
    ["Audit log", config.auditLogPath],
    ["Dashboard", "http://127.0.0.1:3941"]
  ]);
  print("");
  printPair("Workspaces", String(workspaces.length), brightWhite);
  printPair("Pending approvals", String(approvals.filter((approval) => approval.status === "pending").length), brightYellow);
  printPair("GitHub repo sources", String(githubRepos.length), brightWhite);
  print("");
}

export function registerCloudCommands(program: Command): void {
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
        // Note: checkRemote is imported from shared
        const checks = await import("../shared.js").then(m => m.checkRemote(options.remote!));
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
      const shared = await import("../shared.js");
      const checks = [
        await shared.checkCommand("node", ["--version"], "Node.js"),
        await shared.checkCommand("pnpm", ["--version"], "pnpm"),
        await shared.checkPlaywrightChromium(),
        await shared.checkCommand("docker", ["--version"], "Docker CLI"),
        await shared.checkCommand("docker", ["info", "--format", "{{.ServerVersion}}"], "Docker daemon"),
        await shared.checkDockerSecurity(config.requireRootlessDocker),
        await shared.checkWritable(config.dataDir, "Runtime data directory"),
        await shared.checkPort(3939, "Local proxy port 3939")
      ];

      for (const check of checks) {
        printCheck(check.level, check.label, check.detail);
      }
      separator();
      printNote("");
      printHeader("MCP stdio config");
      const { fileURLToPath } = await import("node:url");
      printNote(`node ${fileURLToPath(import.meta.url)} mcp --stdio`);
      printNote("");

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
          const { runStdioMcpServer } = await import("@vynodea/server");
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
    .option("--prune-stale", "Before creating a project-local tunnel, delete inactive Vynodea Cloudflare tunnels from this account")
    .option("--prune-stale-days <days>", "Only prune inactive Vynodea tunnels older than this many days", "30")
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
        pruneStale?: boolean;
        pruneStaleDays: string;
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
        if (!options.projectLocal && options.pruneStale) {
          throw new Error("--prune-stale is only supported with --project-local.");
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
              overwriteDns: options.overwriteDns,
              pruneStale: options.pruneStale,
              pruneStaleDays: parsePositiveIntegerOption(options.pruneStaleDays, "--prune-stale-days")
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
}
