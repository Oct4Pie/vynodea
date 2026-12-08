import { Command, Option } from "commander";
import { deviceSandboxAvailability, loadConfig, onboardingState, parseDuration, runHttpMcpServer } from "@vynodea/server";
import { confirmBypass } from "./bypass.js";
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
  createCliRuntimeController,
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
  printClientSetup,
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

async function runLocalStart(options: CloudStartCliOptions & { bypass?: boolean; for?: string }): Promise<void> {
  await offerOnboarding();
  let bypass: { until?: string } | undefined;
  if (options.bypass) {
    const forMs = options.for ? parseDuration(options.for) : undefined;
    const password = await confirmBypass("every workspace");
    bypass = await createCliRuntimeController().enableRuntimeBypass({ forMs, password });
  }
  if (options.runtimeLogLevel) process.env.VYNODEA_LOG_LEVEL = options.runtimeLogLevel;
  process.env.VYNODEA_CONSOLE_LOG_LEVEL ??= options.runtimeLogLevel ?? "warn";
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

  writeRunningState({ mcpUrl: runtime.url, dashboardUrl: dashboard?.url, bypass });
  printSuccess(`Runtime listening at ${runtime.url}`);
  if (bypass) printWarning(`Bypass is on for every workspace${bypass.until ? ` until ${new Date(bypass.until).toLocaleString()}` : " until the runtime stops"}: no sandbox, no approvals.`);
  if (dashboard) {
    printPair("Dashboard", dashboard.existing ? `${dashboard.url} (already running)` : dashboard.url);
    printPair("Sign in", dashboard.loginUrl);
  }
  printPair("Runtime log", loadConfig().runtimeLogPath, gray);
  print("");
  print("  Add Vynodea to your agent:");
  printClientSetup();
  print("");
  printNote(`HTTP clients can use ${runtime.url}. Requests that need your OK show up in the dashboard and in \`vynodea approvals\`.`);
  printNote("Ctrl-C stops the runtime.");

  await waitForShutdown(async () => {
    clearRunningState();
    await closeHandles(dashboard, runtime);
  });
}

async function runCloudStart(options: CloudStartCliOptions): Promise<void> {
  await offerOnboarding();
  if (options.runtimeLogLevel) process.env.VYNODEA_LOG_LEVEL = options.runtimeLogLevel;
  process.env.VYNODEA_CONSOLE_LOG_LEVEL ??= options.runtimeLogLevel ?? "warn";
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

async function printCloudDoctor(input: { profileName?: string; localHost: string; localPort: number }): Promise<void> {
  const checks = await doctorCloudProfile({
    profileName: input.profileName,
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
    await checkSandbox(),
    ...(await checkDocker(config.requireRootlessDocker)),
    await checkPlaywrightChromium(),
    withFix(await checkWritable(config.dataDir, "Data directory"), "Set VYNODEA_HOME to a writable directory."),
    portCheck,
    onboarding.completed
      ? { level: "ok", label: "Approvals", detail: onboarding.passwordSet ? "set up, with a password" : "set up" }
      : { level: "warn", label: "Approvals", detail: "not set up", fix: "Run `vynodea onboard`." }
  ];

  printHeader("This machine");
  for (const check of checks) printCheck(check.level, check.label, check.detail, check.fix);

  printHeader("Add Vynodea to your agent");
  printClientSetup();
  print("");
  printNote(`HTTP clients can use http://127.0.0.1:${port}/mcp while \`vynodea start\` runs.`);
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

async function checkSandbox(): Promise<DoctorCheck> {
  const sandbox = await deviceSandboxAvailability();
  if (sandbox.available) return { level: "ok", label: "Sandbox for folders", detail: "read-only and workspace-write folders run sandboxed" };
  return { level: "warn", label: "Sandbox for folders", detail: sandbox.reason, fix: "Folders on this machine can only use full-access. Use Docker workspaces for a sandbox." };
}

// Docker is only needed for Docker workspaces, so a missing Docker is a warning.
async function checkDocker(requireRootless: boolean): Promise<DoctorCheck[]> {
  const cli = await checkCommand("docker", ["--version"], "Docker");
  if (cli.level !== "ok") return [{ level: "warn", label: "Docker", detail: "not installed. Only Docker workspaces need it.", fix: "Install Docker Desktop, Colima or OrbStack if you want them." }];
  const daemon = await checkCommand("docker", ["info", "--format", "{{.ServerVersion}}"], "Docker running");
  if (daemon.level !== "ok") return [cli, { level: "warn", label: "Docker running", detail: "no. Only Docker workspaces need it.", fix: "Start Docker, for example `colima start` or open Docker Desktop." }];
  return [cli, daemon, await checkDockerSecurity(requireRootless)];
}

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
  host: string;
  port: string;
  cloudflaredBin: string;
  tunnelProtocol?: "auto" | "http2" | "quic";
  logLevel?: string;
  runtimeLogLevel?: string;
  autoupdate?: boolean;
}

function registerCloudflareTunnelCommand(parent: Command): void {
  parent
    .command("cloudflare")
    .description("Start the runtime behind a user-owned Cloudflare Tunnel")
    .option("--hostname <hostname>", "Public hostname, for example runtime.example.com")
    .option("--bootstrap-secret <secret>", "Secret that protects the OAuth sign-in page")
    .option("--tunnel <name>", "Use an existing tunnel (name or UUID)")
    .option("--credentials-file <path>", "Credentials JSON for --tunnel")
    .option("--config-path <path>", "Run your own cloudflared config as is")
    .option("--token <token>", "Run a tunnel from a Cloudflare tunnel token")
    .option("--prune-stale", "Delete inactive vynodea- tunnels before creating one")
    .option("--prune-stale-days <days>", "Age for --prune-stale", "30")
    .option("--tunnel-protocol <protocol>", "auto, http2 or quic (http2 when WARP is on)")
    .option("--port <port>", "Local runtime port", "3939")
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
    .addOption(hiddenOption("--host <host>", "Local runtime bind host", "127.0.0.1"))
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
  process.env.VYNODEA_CONSOLE_LOG_LEVEL ??= options.runtimeLogLevel ?? "warn";
  const localPort = parseRequiredPortOption(options.port, "--port");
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
        localHost: options.host,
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
        localHost: options.host,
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

function registerRemoteCommands(program: Command): void {
  const remote = program
    .command("remote")
    .summary("Manage Vynodea Remote hosted access")
    .description("Manage hosted access through vynodea.dev. This is not a Cloudflare account login.")
    .addHelpText(
      "after",
      `
Examples:
  vynodea remote login
  vynodea remote connect
  vynodea remote doctor`
    );

  remote
    .command("login")
    .description("Sign in and get a public URL for this machine")
    .option("--control-url <url>", "Vynodea control plane URL", "https://vynodea.dev")
    .option("--profile <name>", "Profile name", "default")
    .addOption(hiddenOption("--callback-port <port>", "Loopback setup callback port. Defaults to the first free port starting at 3950"))
    .option("--no-open", "Print the sign-in URL instead of opening a browser")
    .action(runCloudLogin);

  remote
    .command("status")
    .description("Show the saved profile and public URL")
    .option("--profile <name>", "Profile name")
    .option("--json", "Print JSON")
    .action(async (input: { profile?: string; json?: boolean }) => {
      await printCloudStatus(input.profile, input);
    });

  remote
    .command("doctor")
    .description("Check the saved profile and the public route")
    .option("--profile <name>", "Profile name")
    .addOption(hiddenOption("--host <host>", "Loopback host for the local runtime", "127.0.0.1"))
    .option("--port <port>", "Local runtime port", "3939")
    .action(async (input: { profile?: string; host: string; port: string }) => {
      await printCloudDoctor({
        profileName: input.profile,
        localHost: input.host,
        localPort: parseRequiredPortOption(input.port, "--port")
      });
    });

  remote
    .command("connect")
    .description("Start the local runtime and connect it to Vynodea Remote")
    .addOption(hiddenOption("--host <host>", "Loopback bind host for the local runtime", "127.0.0.1"))
    .option("--port <port>", "Local runtime port", "3939")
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
    .addOption(hiddenOption("--dashboard-token <token>", "Dashboard access token for non-loopback access"))
    .action(runCloudStart);
}

export function registerCloudCommands(program: Command): void {
  program
    .command("doctor")
    .description("Check that Docker, Node and ports are ready")
    .addOption(hiddenOption("--port <port>", "Loopback port for the local runtime", "3939"))
    .option("--remote <url>", "Check a public MCP URL instead of this machine")
    .addHelpText(
      "after",
      `
Examples:
  vynodea doctor
  vynodea doctor --remote https://alice-rt.vynodea.dev/mcp`
    )
    .action(async (options: { port: string; remote?: string }) => {
      if (options.remote) await printRemoteDoctor(options.remote);
      else await printLocalDoctor(parseRequiredPortOption(options.port, "--port"));
    });

  program
    .command("status")
    .description("Show what is running and what needs attention")
    .option("--json", "Print JSON")
    .action(async (options: { json?: boolean }) => {
      await printStatus(cliVersion(), options);
    });

  program
    .command("start")
    .description("Start the runtime and dashboard on this machine")
    .option("--open-dashboard", "Open the dashboard in the browser")
    .option("--no-dashboard", "Don't start the dashboard")
    .option("--port <port>", "Runtime port", "3939")
    .option("--dashboard-port <port>", "Dashboard port", "3941")
    .addOption(hiddenOption("--host <host>", "Loopback bind host for the local runtime", "127.0.0.1"))
    .addOption(hiddenOption("--runtime-log-level <level>", "Runtime log level: error, warn, info, debug, verbose"))
    .addOption(hiddenOption("--dashboard-host <host>", "Dashboard bind host", "127.0.0.1"))
    .addOption(hiddenOption("--dashboard-token <token>", "Dashboard access token required for remote/non-loopback access"))
    .option("--bypass", "No sandbox and no approvals for every workspace until the runtime stops")
    .option("--for <duration>", "With --bypass: end it after this long, like 30m or 2h")
    .addHelpText(
      "after",
      `
Examples:
  vynodea start --open-dashboard
  vynodea start --no-dashboard --port 4000`
    )
    .action(runLocalStart);

  program
    .command("connect")
    .argument("<remote-url>", "Remote MCP endpoint, for example https://runtime.example.com/mcp")
    .description("Sign in to a remote MCP server for `vynodea proxy`")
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

  const connection = program.command("connection").description("Show saved remote MCP connections");

  connection
    .command("current")
    .description("Show the active connection profile")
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
    .command("proxy")
    .description("Serve a remote MCP connection on localhost without OAuth")
    .option("--profile <name>", "Connection profile name")
    .option("--host <host>", "Local bind host", "127.0.0.1")
    .option("--port <port>", "Local bind port", "3939")
    .action(async (options: { profile?: string; host: string; port: string }) => {
      const localPort = parseRequiredPortOption(options.port, "--port");
      const handle = await startProxy({
        profileName: options.profile,
        localHost: options.host,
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
  registerCloudflareTunnelCommand(tunnel);
  registerRemoteCommands(program);
}
