import { Command, Option } from "commander";
import { loadConfig, onboardingState, runHttpMcpServer } from "@vynodea/server";
import {
  doctorCloudProfile,
  loadCloudProfile,
  startCloudLogin,
  startCloudProfile,
  waitForCloudProfileReady
} from "../cloudProfile.js";
import {
  bootstrapProjectCloudflare,
  ConnectorTokenRejectedError,
  startCloudflareExposure
} from "../cloudflare.js";
import { connectRemote, loadConnectionProfile, startProxy } from "../proxy.js";
import { offerOnboarding } from "./approvals.js";
import { clearRunningState, printStatus, writeRunningState } from "./status.js";
import {
  checkCommand,
  checkDockerSecurity,
  checkPlaywrightChromium,
  checkPort,
  checkRemote,
  checkWritable,
  CliError,
  cliVersion,
  hiddenOption,
  isDashboardHealthy,
  loadCloudProfileIfPresent,
  parsePortOption,
  parsePositiveIntegerOption,
  parseRequiredPortOption,
  printJson,
  closeHandles,
  stdioCommand,
  waitForShutdown,
  startDashboardForCli,
  type DashboardCliHandle,
  type CloudStartCliOptions,
  type LoginCliOptions,
  refreshOutdatedRuntimeProfileIfNeeded,
  runtimeSlugFromPublicUrl
} from "../shared.js";
import {
  brightCyan,
  brightRed,
  brightWhite,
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
  printCheck
} from "../terminal.js";

async function runCloudLogin(options: LoginCliOptions): Promise<void> {
  if (!options.cloud) {
    printInfo("Signing in to Vynodea Remote. Use `vynodea remote login` in scripts when you want to be explicit.");
  }
  const profile = await startCloudLogin({
    controlUrl: options.controlUrl,
    profileName: options.profile,
    callbackPort: parsePortOption(options.callbackPort, "--callback-port"),
    openBrowser: options.open
  });
  printSuccess(`Configured Vynodea Remote profile '${profile.name}'.`);
  printPair("Remote MCP URL", profile.mcpUrl, brightCyan);
  printNote("Next: run `vynodea remote connect` to connect this machine.");
}

async function runLocalStart(options: CloudStartCliOptions): Promise<void> {
  await offerOnboarding();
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

  writeRunningState({ mcpUrl: runtime.url, dashboardUrl: dashboard?.url });
  printSuccess(`Runtime listening at ${runtime.url}`);
  if (dashboard) {
    printPair("Dashboard", dashboard.existing ? `${dashboard.url} (already running)` : dashboard.url);
    printPair("Sign in", dashboard.loginUrl);
  }
  printPair("Runtime log", loadConfig().runtimeLogPath, gray);
  print("");
  printNote(`Point an HTTP client at ${runtime.url}, or a stdio client at \`${stdioCommandLine()}\`.`);
  printNote("Answer agent requests with `vynodea approvals` in another terminal. Ctrl-C stops the runtime.");

  await waitForShutdown(async () => {
    clearRunningState();
    await closeHandles(dashboard, runtime);
  });
}

function stdioCommandLine(): string {
  const { command, args } = stdioCommand();
  return [command, ...args].join(" ");
}

async function runCloudStart(options: CloudStartCliOptions): Promise<void> {
  await offerOnboarding();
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
    printWarning("Opening Vynodea Remote to refresh this machine. Complete the browser setup, then this command will retry automatically.");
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

  writeRunningState({ mcpUrl: `${handle.localUrl}/mcp`, dashboardUrl: dashboard?.url, remoteUrl: `${handle.publicUrl}/mcp` });
  printSuccess(`MCP runtime listening locally at ${handle.localUrl}/mcp`);
  printPair("Remote MCP URL", `${handle.publicUrl}/mcp`, brightCyan);
  if (dashboard) {
    printInfo(dashboard.existing ? `Dashboard already running at ${dashboard.url}` : `Dashboard listening at ${dashboard.url}`);
    printPair("Sign in", dashboard.loginUrl);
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
    const firstProblem = readiness.checks.find((check) => check.level !== "ok");
    printWarning("Connector is still running locally, but the hosted route is not reachable yet.");
    if (firstProblem) {
      printError(`${firstProblem.label}${firstProblem.detail ? `: ${firstProblem.detail}` : ""}`);
      if (firstProblem.fix) printNote(`Fix: ${firstProblem.fix}`);
    }
    printNote("If this repeats while Cloudflare WARP is enabled, allow outbound TCP 7844 to Cloudflare Tunnel or exclude the Tunnel destinations from WARP Split Tunnels.");
    printNote("Press Ctrl-C to stop it, or leave it running and retry `vynodea remote doctor` in another terminal.");
  }

  let stopped = false;
  const stop = async (exitCode = 0) => {
    if (stopped) return;
    stopped = true;
    process.exitCode = exitCode;
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    clearRunningState();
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
  printHeader("Vynodea Remote check");
  for (const check of checks) {
    printCheck(check.level, check.label, check.detail, check.fix);
  }
  print("");
  if (checks.some((check) => check.level === "fail")) {
    printWarning("Not ready. Fix the first failure above, then run `vynodea remote doctor` again.");
    process.exitCode = 1;
  } else {
    printSuccess("Vynodea Remote looks ready.");
  }
}

async function printCloudStatus(profileName: string | undefined, options: { json?: boolean } = {}): Promise<void> {
  const profile = profileName ? await loadCloudProfile(profileName) : await loadCloudProfileIfPresent();
  if (options.json) {
    printJson(profile ? { ...profile, connectorToken: "<redacted>" } : null);
    return;
  }
  if (!profile) {
    print("Not signed in to Vynodea Remote.");
    print("");
    print("Next:");
    print(`  ${style("vynodea remote login", brightCyan)}  Sign in and get a public URL for this machine`);
    return;
  }
  printTable([
    ["Profile", profile.name],
    ["MCP URL", profile.mcpUrl],
    ["Public URL", profile.publicUrl],
    ["Control URL", profile.controlUrl],
    ["Updated", profile.updatedAt]
  ]);
  print("");
  printNote("Run `vynodea remote connect` to bring it online, or `vynodea remote doctor` to check the route.");
}

type DoctorCheck = { level: "ok" | "warn" | "fail"; label: string; detail?: string; fix?: string };

async function printLocalDoctor(port: number): Promise<void> {
  const config = loadConfig();
  const withFix = (check: DoctorCheck, fix: string): DoctorCheck => {
    if (check.level === "ok") return check;
    return { ...check, detail: check.detail?.split("\n")[0], fix };
  };
  const onboarding = onboardingState(config);
  const portCheck = await checkRuntimePort(port);
  const checks: DoctorCheck[] = [
    withFix(await checkCommand("node", ["--version"], "Node.js"), "Install Node 22 or newer."),
    withFix(await checkCommand("docker", ["--version"], "Docker CLI"), "Install Docker Desktop, Colima or OrbStack."),
    withFix(await checkCommand("docker", ["info", "--format", "{{.ServerVersion}}"], "Docker daemon"), "Start Docker, for example `colima start` or open Docker Desktop."),
    await checkDockerSecurity(config.requireRootlessDocker),
    await checkPlaywrightChromium(),
    withFix(await checkWritable(config.dataDir, "Data directory"), "Set VYNODEA_HOME to a writable directory."),
    portCheck,
    onboarding.completed
      ? { level: "ok", label: "Approval password", detail: "set" }
      : { level: "warn", label: "Approval password", detail: "not set", fix: "Run `vynodea onboard`." }
  ];

  printHeader("This machine");
  for (const check of checks) printCheck(check.level, check.label, check.detail, check.fix);

  const { command, args } = stdioCommand();
  printHeader("Client config");
  printPair("HTTP", `http://127.0.0.1:${port}/mcp`);
  printPair("stdio", [command, ...args].join(" "));
  print("");

  if (checks.some((check) => check.level === "fail")) {
    printWarning("Fix the failures above, then run `vynodea doctor` again.");
    process.exitCode = 1;
  } else if (!onboarding.completed) {
    printNote("Next: `vynodea onboard`, then `vynodea start`.");
  } else if (portCheck.detail === runningDetail) {
    printSuccess("Ready. The runtime is already running.");
  } else {
    printNote("Next: `vynodea start`.");
  }
}

const runningDetail = "in use by a running Vynodea runtime";

async function checkRuntimePort(port: number): Promise<DoctorCheck> {
  const label = `Port ${port}`;
  const check = await checkPort(port, label);
  if (check.level === "ok") return check;
  if (await isDashboardHealthy(`http://127.0.0.1:${port}`)) return { level: "ok", label, detail: runningDetail };
  return { level: "fail", label, detail: "in use by another program", fix: "Free the port, or use `vynodea start --port <port>`." };
}

async function printRemoteDoctor(remote: string): Promise<void> {
  if (!URL.canParse(remote)) {
    throw new CliError(`"${remote}" is not a URL.`, "Pass the full MCP URL, for example https://alice-rt.vynodea.dev/mcp.");
  }
  const checks = await checkRemote(remote);
  printHeader("Remote MCP check");
  for (const check of checks) printCheck(check.level, check.label, check.detail);
  print("");
  if (checks.some((check) => check.level === "fail")) {
    printWarning("Not ready. Fix the first failure above and run the check again.");
    process.exitCode = 1;
  } else {
    printSuccess("Ready for remote MCP clients.");
  }
}

interface CloudConnectCliOptions {
  profile?: string;
  host?: string;
  port?: string;
  localHost?: string;
  localPort?: string;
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
}

async function runCloudConnect(options: CloudConnectCliOptions): Promise<void> {
  await runCloudStart({
    profile: options.profile,
    host: options.host ?? options.localHost ?? "127.0.0.1",
    port: options.port ?? options.localPort ?? "3939",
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

interface CloudflareTunnelCliOptions {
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
}

function registerCloudflareTunnelCommand(parent: Command, description: string): void {
  parent
    .command("cloudflare")
    .description(description)
    .option("--hostname <hostname>", "Public hostname, for example runtime.example.com")
    .option("--bootstrap-secret <secret>", "Secret that protects the OAuth sign-in page")
    .option("--tunnel <name>", "Use an existing tunnel (name or UUID)")
    .option("--credentials-file <path>", "Credentials JSON for --tunnel")
    .option("--config-path <path>", "Run your own cloudflared config as is")
    .option("--token <token>", "Run a tunnel from a Cloudflare tunnel token")
    .option("--prune-stale", "Delete inactive vynodea- tunnels before creating one")
    .option("--prune-stale-days <days>", "Age for --prune-stale", "30")
    .option("--tunnel-protocol <protocol>", "auto, http2 or quic (http2 when WARP is on)")
    .option("--local-port <port>", "Local runtime port", "3939")
    .addOption(hiddenOption("--auth <mode>", "Authentication mode: central or local"))
    .addOption(hiddenOption("--central-issuer <url>", "Central authentication issuer URL", "https://vynodea.dev"))
    .addOption(hiddenOption("--central-jwks-uri <url>", "Public key endpoint for central authentication"))
    .addOption(new Option("--quick", "Use a random trycloudflare.com URL").hideHelp())
    .addOption(hiddenOption("--register <url>", "Vynodea control plane URL for registering a quick tunnel"))
    .addOption(hiddenOption("--connector-token <token>", "Connector token from your Vynodea connection bundle"))
    .addOption(hiddenOption("--runtime-log-level <level>", "Runtime log level: error, warn, info, debug, verbose"))
    .addOption(new Option("--project-local", "Create and reuse .cloudflared/ in the current directory").hideHelp())
    .addOption(hiddenOption("--tunnel-name <name>", "Tunnel name for a project-local setup"))
    .addOption(new Option("--overwrite-dns", "Overwrite the DNS route during project-local setup").hideHelp())
    .addOption(hiddenOption("--public-url <url>", "Public runtime origin. Defaults to https://<hostname>"))
    .addOption(hiddenOption("--local-host <host>", "Local runtime bind host", "127.0.0.1"))
    .addOption(hiddenOption("--cloudflared-bin <path>", "cloudflared executable path", "cloudflared"))
    .addOption(hiddenOption("--log-level <level>", "cloudflared log level"))
    .addOption(new Option("--autoupdate", "Let cloudflared update itself").hideHelp())
    .addHelpText(
      "after",
      `
Examples:
  vynodea tunnel cloudflare --hostname runtime.example.com --bootstrap-secret <secret>
  vynodea tunnel cloudflare --tunnel my-tunnel --credentials-file ~/.cloudflared/<id>.json`
    )
    .action(runCloudflareTunnel);
}

async function runCloudflareTunnel(options: CloudflareTunnelCliOptions): Promise<void> {
  if (options.runtimeLogLevel) process.env.VYNODEA_LOG_LEVEL = options.runtimeLogLevel;
  const localPort = parseRequiredPortOption(options.localPort, "--local-port");
  const projectLocal =
    options.projectLocal === true ||
    (!options.quick && !options.token && !options.tunnel && !options.credentialsFile && !options.configPath && Boolean(options.hostname));
  if (options.quick && projectLocal) {
    throw new Error("Choose either --quick or --project-local, not both.");
  }
  if (projectLocal && !options.hostname) {
    throw new Error("Project-local Cloudflare bootstrap requires --hostname.");
  }
  if (!projectLocal && options.pruneStale) {
    throw new Error("--prune-stale is only supported with --project-local.");
  }
  const exposureOptions = projectLocal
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
      : projectLocal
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

function registerRemoteCommandGroup(group: Command, options: { compatibilityAlias: boolean }): void {
  const describe = (name: string, text: string) => (options.compatibilityAlias ? `Compatibility alias for \`vynodea remote ${name}\`.` : text);

  group
    .command("login")
    .description(describe("login", "Sign in and get a public URL for this machine"))
    .option("--control-url <url>", "Vynodea control plane URL", "https://vynodea.dev")
    .option("--profile <name>", "Profile name", "default")
    .addOption(hiddenOption("--callback-port <port>", "Loopback setup callback port. Defaults to the first free port starting at 3950"))
    .option("--no-open", "Print the sign-in URL instead of opening a browser")
    .action(async (input: LoginCliOptions) => {
      await runCloudLogin({ ...input, cloud: true });
    });

  group
    .command("status")
    .description(describe("status", "Show the saved profile and public URL"))
    .option("--profile <name>", "Profile name")
    .option("--json", "Print JSON")
    .action(async (input: { profile?: string; json?: boolean }) => {
      await printCloudStatus(input.profile, input);
    });

  group
    .command("current", { hidden: true })
    .description("Compatibility alias for `vynodea remote status`.")
    .option("--profile <name>", "Profile name")
    .action(async (input: { profile?: string }) => {
      await printCloudStatus(input.profile);
    });

  group
    .command("doctor")
    .description(describe("doctor", "Check the saved profile and the public route"))
    .option("--profile <name>", "Profile name")
    .addOption(hiddenOption("--host <host>", "Loopback host for the local runtime", "127.0.0.1"))
    .option("--port <port>", "Local runtime port", "3939")
    .addOption(hiddenOption("--local-host <host>", "Compatibility alias for --host"))
    .addOption(hiddenOption("--local-port <port>", "Compatibility alias for --port"))
    .action(async (input: { profile?: string; host?: string; port?: string; localHost?: string; localPort?: string }) => {
      await printCloudDoctor({
        profileName: input.profile,
        localHost: input.host ?? input.localHost ?? "127.0.0.1",
        localPort: parseRequiredPortOption(input.port ?? input.localPort ?? "3939", input.port ? "--port" : "--local-port")
      });
    });

  addConnectOptions(
    group.command("connect").description(describe("connect", "Start the local runtime and connect it to Vynodea Remote")),
    false
  ).action(async (input: CloudConnectCliOptions) => {
    await runCloudConnect(input);
  });

  addConnectOptions(group.command("start", { hidden: true }).description("Compatibility alias for `vynodea remote connect`."), true).action(
    async (input: CloudConnectCliOptions) => {
      await runCloudConnect(input);
    }
  );

  if (!options.compatibilityAlias) {
    group.addHelpText(
      "after",
      `
Examples:
  vynodea remote login
  vynodea remote connect
  vynodea remote doctor`
    );
  }
}

function addConnectOptions(command: Command, legacyHostFlags: boolean): Command {
  if (legacyHostFlags) {
    command
      .addOption(hiddenOption("--local-host <host>", "Loopback bind host for the local runtime", "127.0.0.1"))
      .addOption(hiddenOption("--local-port <port>", "Loopback bind port for the local runtime", "3939"));
  } else {
    command.addOption(hiddenOption("--host <host>", "Loopback bind host for the local runtime", "127.0.0.1")).option("--port <port>", "Local runtime port", "3939");
  }
  return command
    .option("--profile <name>", "Profile name")
    .option("--open-dashboard", "Open the dashboard in the browser")
    .option("--no-dashboard", "Don't start the dashboard")
    .addOption(hiddenOption("--cloudflared-bin <path>", "cloudflared executable path", "cloudflared"))
    .addOption(hiddenOption("--tunnel-protocol <protocol>", "cloudflared transport protocol: auto, http2, or quic"))
    .addOption(hiddenOption("--log-level <level>", "cloudflared log level"))
    .addOption(hiddenOption("--runtime-log-level <level>", "Runtime log level: error, warn, info, debug, verbose"))
    .addOption(new Option("--autoupdate", "Let cloudflared update itself").hideHelp())
    .addOption(new Option("--no-repair", "Don't open the browser to refresh a rejected connector token").hideHelp())
    .addOption(hiddenOption("--dashboard-host <host>", "Dashboard bind host", "127.0.0.1"))
    .addOption(hiddenOption("--dashboard-port <port>", "Dashboard port", "3941"))
    .addOption(hiddenOption("--dashboard-token <token>", "Dashboard access token for non-loopback access"));
}

export function registerCloudCommands(program: Command): void {
  program
    .command("doctor")
    .description("Check that Docker, Node and ports are ready")
    .addOption(new Option("--cloud", "Compatibility: use `vynodea remote doctor`.").hideHelp())
    .addOption(hiddenOption("--profile <name>", "Remote profile name"))
    .addOption(hiddenOption("--host <host>", "Loopback host for the local runtime", "127.0.0.1"))
    .addOption(hiddenOption("--port <port>", "Loopback port for the local runtime", "3939"))
    .option("--remote <url>", "Check a public MCP URL instead of this machine")
    .addHelpText(
      "after",
      `
Examples:
  vynodea doctor
  vynodea doctor --remote https://alice-rt.vynodea.dev/mcp`
    )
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
      if (options.remote) await printRemoteDoctor(options.remote);
      else await printLocalDoctor(parseRequiredPortOption(options.port, "--port"));
    });

  program
    .command("login", { hidden: true })
    .description("Compatibility alias for `vynodea remote login`.")
    .addOption(new Option("--cloud", "Compatibility flag for older scripts.").hideHelp())
    .addOption(hiddenOption("--control-url <url>", "Vynodea control plane URL", "https://vynodea.dev"))
    .addOption(hiddenOption("--profile <name>", "Local remote profile name", "default"))
    .addOption(hiddenOption("--callback-port <port>", "Loopback setup callback port. Defaults to the first free port starting at 3950"))
    .addOption(new Option("--no-open", "Print the onboarding URL instead of opening a browser").hideHelp())
    .action(async (options: LoginCliOptions) => {
      await runCloudLogin(options);
    });

  program
    .command("status")
    .description("Show what is running and what needs attention")
    .option("--json", "Print JSON")
    .addOption(new Option("--cloud", "Compatibility: use `vynodea remote status`.").hideHelp())
    .addOption(hiddenOption("--profile <name>", "Remote profile name"))
    .action(async (options: { cloud?: boolean; profile?: string; json?: boolean }) => {
      if (options.cloud) {
        await printCloudStatus(options.profile, options);
        return;
      }
      await printStatus(cliVersion(), options);
    });

  program
    .command("start")
    .description("Start the runtime and dashboard on this machine")
    .addOption(new Option("--cloud", "Compatibility: use `vynodea remote connect`.").hideHelp())
    .option("--open-dashboard", "Open the dashboard in the browser")
    .option("--no-dashboard", "Don't start the dashboard")
    .option("--port <port>", "Runtime port", "3939")
    .option("--dashboard-port <port>", "Dashboard port", "3941")
    .addOption(new Option("--stdio", "Use standard input/output transport instead of HTTP").hideHelp())
    .addOption(hiddenOption("--profile <name>", "Remote only: profile name"))
    .addOption(hiddenOption("--host <host>", "Loopback bind host for the local runtime", "127.0.0.1"))
    .addOption(hiddenOption("--cloudflared-bin <path>", "Remote only: cloudflared executable path", "cloudflared"))
    .addOption(hiddenOption("--tunnel-protocol <protocol>", "Remote only: cloudflared transport protocol: auto, http2, or quic"))
    .addOption(hiddenOption("--log-level <level>", "Remote only: cloudflared log level"))
    .addOption(hiddenOption("--runtime-log-level <level>", "Runtime log level: error, warn, info, debug, verbose"))
    .addOption(new Option("--autoupdate", "Remote only: allow cloudflared to manage its own updates").hideHelp())
    .addOption(new Option("--no-repair", "Remote only: skip automatic token refresh when the saved connector token is rejected").hideHelp())
    .addOption(hiddenOption("--dashboard-host <host>", "Dashboard: bind host", "127.0.0.1"))
    .addOption(hiddenOption("--dashboard-token <token>", "Dashboard: access token required for remote/non-loopback access"))
    .addHelpText(
      "after",
      `
Examples:
  vynodea start --open-dashboard
  vynodea start --no-dashboard --port 4000`
    )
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

  const tunnel = program
    .command("tunnel")
    .summary("Expose the local runtime through a user-owned tunnel")
    .description("Expose the local runtime through a user-owned tunnel, on your own domain.");
  registerCloudflareTunnelCommand(tunnel, "Start the runtime behind a user-owned Cloudflare Tunnel");

  const expose = program.command("expose", { hidden: true }).description("Compatibility alias for `vynodea tunnel`.");

  expose
    .command("expose [provider]", { hidden: true })
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action((provider?: string) => {
      const suffix = provider === "cloudflare" ? " cloudflare" : provider ? ` ${provider}` : "";
      console.error(`It looks like \`expose\` was typed twice.`);
      console.error(`Use: vynodea tunnel${suffix}`);
      if (provider === "cloudflare") {
        console.error("For Vynodea Remote hosted URLs, use: vynodea remote connect");
      }
      process.exitCode = 1;
    });

  registerCloudflareTunnelCommand(expose, "Compatibility alias for `vynodea tunnel cloudflare`.");

  const remote = program
    .command("remote")
    .summary("Manage Vynodea Remote hosted access")
    .description("Manage hosted access through vynodea.dev. This is not a Cloudflare account login.");
  registerRemoteCommandGroup(remote, { compatibilityAlias: false });

  const cloud = program.command("cloud", { hidden: true }).description("Compatibility alias for `vynodea remote`.");
  registerRemoteCommandGroup(cloud, { compatibilityAlias: true });
}
