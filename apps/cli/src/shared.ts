import { Option } from "commander";
import { execa } from "execa";
import { constants as fsConstants, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import net from "node:net";
import path from "node:path";
import { browserInstallCommand, createRuntimeController, dashboardKeyId, dashboardLoginUrl, loadApprovalSettings, loadConfig, runDashboardServer } from "@vynodea/server";
import { callRoute, cloudProfileSlug, connectorRoutes, formatBytes, type CloudProfile, type ConnectorGithubRepository, type GithubTokenPurpose, type JsonObject } from "@vynodea/shared";
import { loadCloudProfile, startCloudLogin, type CloudDoctorCheck } from "./cloudProfile.js";
import { loadConnectionProfile } from "./proxy.js";
import { askHidden, isInteractive, readStdinLine } from "./prompts.js";
import {
  bold,
  dim,
  gray,
  style,
  brightYellow,
  brightWhite,
  brightCyan,
  print,
  printHeader,
  printTable,
  printNote,
  printPair,
  printSuccess,
  printWarning,
  printError,
  truncate
} from "./terminal.js";

export type DashboardCliHandle = {
  url: string;
  loginUrl: string;
  existing: boolean;
  close(): Promise<void>;
};

export type CloudStartCliOptions = {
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

export type LoginCliOptions = {
  controlUrl: string;
  profile: string;
  callbackPort?: string;
  open?: boolean;
};

export type CliWorkspace = Awaited<ReturnType<ReturnType<typeof createRuntimeController>["status"]>>;
export type CliService = Awaited<ReturnType<ReturnType<typeof createRuntimeController>["listServices"]>>[number];
export type RuntimeController = ReturnType<typeof createRuntimeController>;
export type GithubRepoSource = Awaited<ReturnType<RuntimeController["listGithubRepositories"]>>[number];
export type CloudGithubTokenPurpose = GithubTokenPurpose;
export type CloudGithubRepository = ConnectorGithubRepository;

export function hiddenOption(flags: string, description: string, defaultValue?: string): Option {
  const option = new Option(flags, description).hideHelp();
  if (defaultValue !== undefined) option.default(defaultValue);
  return option;
}

export function createCliRuntimeController(): ReturnType<typeof createRuntimeController> {
  process.env.VYNODEA_LOG_LEVEL ??= "error";
  return createRuntimeController();
}

// Asks for the approval password only when one is set.
export async function approvalPassword(fromStdin?: boolean): Promise<string | undefined> {
  if (fromStdin) return readStdinLine();
  if (!loadApprovalSettings(loadConfig()).passwordSet) return undefined;
  if (!isInteractive()) throw new CliError("No terminal to ask for the approval password.", "Pipe it in with --password-stdin.");
  return askHidden("Approval password");
}

export async function resolveWorkspaceId(controller: ReturnType<typeof createRuntimeController>, selector: string | undefined): Promise<string> {
  if (!selector) throw new CliError("Name a workspace.", "Run `vynodea ws` to see them.");
  return findWorkspace(await controller.listWorkspaces(), selector).id;
}

export function findWorkspace<T extends { id: string; name: string; slug: string }>(workspaces: T[], selector: string): T {
  const lower = selector.toLowerCase();
  const exact = workspaces.find((item) => item.id === selector || item.name.toLowerCase() === lower || item.slug === lower);
  if (exact) return exact;
  return findByPrefix(workspaces, selector, "workspace", "vynodea ws");
}

export class CliError extends Error {
  constructor(
    message: string,
    readonly fix?: string
  ) {
    super(message);
  }
}

// Ids look like "appr_d160e7cc73ff4cbd"; people copy the short form from tables, with or without the type prefix.
export function findByPrefix<T extends { id: string }>(items: T[], input: string, label: string, listCommand: string): T {
  const needle = input.trim().toLowerCase();
  const exact = items.find((item) => item.id === needle);
  if (exact) return exact;
  const matches = needle
    ? items.filter((item) => item.id.startsWith(needle) || item.id.slice(item.id.indexOf("_") + 1).startsWith(needle))
    : [];
  if (matches.length === 1) return matches[0];
  if (!matches.length) throw new CliError(`No ${label} matches "${input}".`, `Run \`${listCommand}\` to see them.`);
  throw new CliError(`"${input}" matches ${matches.length} ${label}s.`, "Type more of the id.");
}

export function cliVersion(): string {
  const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../package.json");
  return (JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string }).version;
}

export function stdioCommand(argv1 = process.argv[1] ?? ""): { command: string; args: string[] } {
  if (path.basename(argv1) === "vynodea") return { command: "vynodea", args: ["mcp", "--stdio"] };
  const entry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "index.js");
  return { command: "node", args: [entry, "mcp", "--stdio"] };
}

// One command per client, so a new user can copy the line for the agent they use.
export function clientSetupLines(): Array<[string, string]> {
  const { command, args } = stdioCommand();
  const server = [command, ...args].join(" ");
  return [
    ["Claude Code", `claude mcp add vynodea -- ${server}`],
    ["Codex", `codex mcp add vynodea -- ${server}`],
    ["Antigravity", `agy mcp add vynodea ${server}`],
    ["Other clients", `run \`${server}\` as a stdio MCP server`]
  ];
}

export function printClientSetup(): void {
  const lines = clientSetupLines();
  const width = Math.max(...lines.map(([name]) => name.length));
  for (const [name, line] of lines) print(`    ${name.padEnd(width)}  ${style(line, brightCyan)}`);
}

export function printGettingStarted(): void {
  print("");
  print(style("Next", bold));
  print("  1. Add Vynodea to your agent. It starts Vynodea itself:");
  printClientSetup();
  print("  2. Ask the agent to open your project folder (you approve it once), or run `vynodea ws open` in it.");
  print(style("     `vynodea allow ~/code` lets agents open folders under ~/code without asking.", gray));
  print(style("     New folders start in workspace-write: agents edit only inside the folder, in a sandbox.", gray));
  print("  3. Run `vynodea start` for the dashboard, where you see approvals and activity.");
  print(style("     For ChatGPT or claude.ai on the web, run `vynodea remote login` after that.", gray));
}

export function printRuntimeStatus(workspace: CliWorkspace, services: CliService[]): void {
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

export function workspaceProfileSummary(workspace: CliWorkspace): JsonObject {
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

type CliPrintable = object;

export function printSourceStatus(status: CliPrintable): void {
  printHeader("Workspace Source Status");
  printTable([
    ["Workspace", String(field(status, "workspaceId") ?? "")],
    ["Repository", String(field(status, "repository") ?? "none")],
    ["Target branch", String(field(status, "targetBranch") ?? "none")],
    ["Work branch", String(field(status, "workBranch") ?? "none")],
    ["Local HEAD", String(field(status, "localHead") ?? "")],
    ["Source base", String(field(status, "sourceBaseSha") ?? "")],
    ["Latest source", String(field(status, "remoteMainHead") ?? field(status, "sourceHeadSha") ?? "")],
    ["Ahead / behind", `${field(status, "aheadBy") ?? 0} / ${field(status, "behindBy") ?? 0}`],
    ["Local changes", String(arrayLength(field(status, "uncommittedTrackedFiles")) + arrayLength(field(status, "untrackedFiles")))],
    ["Runtime artifacts", field(status, "runtimeArtifactsIgnored") ? "local-only and ignored" : "visible to git"],
    ["Stashes", String(arrayLength(field(status, "stashes")))],
    ["PR drafts", `${arrayLength(field(status, "draftPRs"))} local / ${arrayLength(field(status, "publishedPRs"))} published`],
    ["Safe to refresh", field(status, "safeToRefresh") ? "yes" : "no"],
    ["Recommended", String(field(status, "recommendedNextAction") ?? "")]
  ]);
}

export function printGitStashes(stashes: CliPrintable[]): void {
  if (!stashes.length) {
    printNote("No git stashes found.");
    return;
  }
  printColumnTable(
    ["REF", "MESSAGE"],
    stashes.map((stash) => [String(field(stash, "ref") ?? ""), String(field(stash, "message") ?? "")])
  );
}

export function printSetupCacheTable(caches: CliPrintable[]): void {
  if (!caches.length) {
    printNote("No setup cache images found.");
    return;
  }
  for (const cache of caches) {
    const sizeBytes = field(cache, "sizeBytes");
    printTable([
      ["Workspace", String(field(cache, "workspaceName") ?? field(cache, "workspaceId") ?? "orphaned")],
      ["Status", `${field(cache, "status") ?? "unknown"}${field(cache, "active") ? " / active" : ""}`],
      ["Size", typeof sizeBytes === "number" ? formatBytes(sizeBytes) : "unknown"],
      ["Image", String(field(cache, "image") ?? "")]
    ]);
    if (field(cache, "staleReason")) printPair("Reason", String(field(cache, "staleReason")), gray);
    print("");
  }
}

export function printSetupPackagePresetTable(presets: CliPrintable[]): void {
  if (!presets.length) {
    printNote("No setup package presets are available.");
    return;
  }
  printColumnTable(
    ["NAME", "LABEL", "PACKAGES"],
    presets.map((preset) => [
      String(field(preset, "name") ?? ""),
      String(field(preset, "label") ?? ""),
      stringArray(field(preset, "packages")).join(", ")
    ])
  );
}

export function printRuntimeImagePresetTable(presets: CliPrintable[]): void {
  if (!presets.length) {
    printNote("No runtime image presets are available.");
    return;
  }
  printColumnTable(
    ["NAME", "LABEL", "IMAGE"],
    presets.map((preset) => [
      String(field(preset, "name") ?? ""),
      String(field(preset, "label") ?? ""),
      String(field(preset, "image") ?? "")
    ])
  );
}

export function printSetupScriptTemplateTable(templates: CliPrintable[]): void {
  if (!templates.length) {
    printNote("No setup script templates are available.");
    return;
  }
  printColumnTable(
    ["NAME", "LABEL", "SCRIPT"],
    templates.map((template) => [
      String(field(template, "name") ?? ""),
      String(field(template, "label") ?? ""),
      String(field(template, "script") ?? "").split(/\r?\n/)[0] ?? ""
    ])
  );
}

export function printProcessCleanupResult(result: CliPrintable): void {
  printHeader("Process Cleanup");
  printTable([
    ["Workspace", String(field(result, "workspaceId") ?? "")],
    ["Stopped", String(arrayLength(field(result, "stoppedProcessIds")))],
    ["Marked unknown", String(arrayLength(field(result, "markedUnknownProcessIds")))],
    ["Closed previews", String(arrayLength(field(result, "closedPreviewIds")))],
    ["Still running", String(arrayLength(field(result, "remainingRunningProcessIds")))]
  ]);
}

function arrayLength(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function field(input: object, key: string): unknown {
  return key in input ? Reflect.get(input, key) : undefined;
}

export function printRuntimeOrphanTable(resources: CliPrintable[], title = "Orphan Resources"): void {
  printHeader(title);
  if (!resources.length) {
    printNote("No orphaned runtime resources found.");
    return;
  }
  printColumnTable(
    ["TYPE", "NAME", "WORKSPACE", "STATUS"],
    resources.map((resource) => [
      String(field(resource, "type") ?? ""),
      String(field(resource, "name") ?? ""),
      String(field(resource, "workspaceId") ?? ""),
      String(field(resource, "status") ?? "")
    ])
  );
}

export { formatBytes };

export function parseLocalChangesMode(value: string): "fail" | "stash" | "discard" | "draft" {
  if (value === "fail" || value === "stash" || value === "discard" || value === "draft") return value;
  throw new Error(`Invalid --local-changes value: ${value}`);
}

export function parseCliEnv(entries: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of entries) {
    const index = entry.indexOf("=");
    if (index <= 0) throw new Error(`Invalid --env value: ${entry}`);
    env[entry.slice(0, index)] = entry.slice(index + 1);
  }
  return env;
}

export function printRuntimeTable(workspaces: CliWorkspace[]): void {
  if (!workspaces.length) {
    printNote("No workspaces yet. Create one with `vynodea ws create <name>`.");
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

export function printServiceTable(services: CliService[]): void {
  if (!services.length) {
    printNote("No services found for this runtime.");
    return;
  }
  printColumnTable(
    ["NAME", "ROLE", "STATUS", "IMAGE", "PORTS"],
    services.map((service) => [service.name, service.role, service.status, service.image, formatServicePorts(service)])
  );
}

export function printColumnTable(headers: string[], rows: string[][]): void {
  const widths = headers.map((header, index) => Math.max(header.length, ...rows.map((row) => row[index]?.length ?? 0)));
  const render = (values: string[]) =>
    values
      .map((value, index) => (index === values.length - 1 ? value : value.padEnd(widths[index])))
      .join("  ")
      .trimEnd();
  console.log(`  ${style(render(headers), dim, bold)}`);
  for (const row of rows) {
    console.log(`  ${render(row)}`);
  }
}

// Cuts the last column to the terminal width so long commands or titles don't wrap the table.
export function printFittedTable(headers: string[], rows: string[][]): void {
  const last = headers.length - 1;
  const fixed = headers
    .slice(0, last)
    .reduce((sum, header, index) => sum + Math.max(header.length, ...rows.map((row) => row[index].length)) + 2, 2);
  const width = Math.max(30, (process.stdout.columns || 100) - fixed - 1);
  printColumnTable(
    headers,
    rows.map((row) => [...row.slice(0, last), truncate(row[last], width)])
  );
}

export function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

export function formatServicePorts(service: CliService): string {
  if (!service.ports.length) return "-";
  return service.ports
    .map((port) => (port.host && port.hostPort ? `${port.host}:${port.hostPort}->${port.containerPort}` : String(port.containerPort)))
    .join(", ");
}

export function runtimeContainerName(workspace: CliWorkspace, service: string): string {
  return service === "dev" ? workspace.containerName ?? `vynodea_${workspace.id}_dev` : `vynodea_${workspace.id}_${service}`;
}

export async function startDashboardForCli(input: {
  enabled?: boolean;
  host: string;
  port: number;
  token?: string;
  open?: boolean;
}): Promise<DashboardCliHandle | undefined> {
  if (input.enabled === false) return undefined;
  if (input.token) process.env.VYNODEA_DASHBOARD_TOKEN = input.token;
  const dataDir = loadConfig().dataDir;
  const keyId = dashboardKeyId(dataDir);

  for (let offset = 0; offset < 20; offset += 1) {
    const port = input.port + offset;
    const url = localDashboardUrl(input.host, port);
    const running = await dashboardKeyAt(url);
    if (running === keyId) {
      const loginUrl = dashboardLoginUrl(dataDir, url);
      if (input.open) await openUrl(loginUrl);
      return { url, loginUrl, existing: true, close: async () => {} };
    }
    // Another data folder's dashboard: our sign-in links wouldn't work there.
    if (running !== undefined) continue;
    try {
      const handle = await runDashboardServer({ host: input.host, port });
      try {
        const loginUrl = dashboardLoginUrl(dataDir, url);
        if (input.open) await openUrl(loginUrl);
        return { ...handle, url, loginUrl, existing: false };
      } catch (error) {
        await handle.close();
        throw error;
      }
    } catch (error) {
      if (!isAddressInUse(error) || offset === 19) throw error;
    }
  }
  throw new Error(`Could not find an available dashboard port near ${input.port}.`);
}

// The key id of the dashboard at url, "" for one too old to say, or undefined if none answers.
async function dashboardKeyAt(url: string): Promise<string | undefined> {
  try {
    const response = await fetch(`${url}/health`, { redirect: "error", signal: AbortSignal.timeout(600) });
    if (!response.ok) return undefined;
    const body = (await response.json().catch(() => ({}))) as { key?: unknown };
    return typeof body.key === "string" ? body.key : "";
  } catch {
    return undefined;
  }
}

export async function isDashboardHealthy(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(600) });
    return response.ok;
  } catch {
    return false;
  }
}

export function localDashboardUrl(host: string, port: number): string {
  const connectHost = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;
  const displayHost = connectHost.includes(":") && !connectHost.startsWith("[") ? `[${connectHost}]` : connectHost;
  return `http://${displayHost}:${port}`;
}

export function isAddressInUse(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "EADDRINUSE";
}

export async function waitForShutdown(close: () => Promise<void>): Promise<void> {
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

export async function closeHandles(...handles: Array<{ close(): Promise<void> } | undefined>): Promise<void> {
  for (const handle of handles) {
    if (handle) await handle.close();
  }
}

export async function openUrl(url: string): Promise<void> {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  await execa(command, args, { reject: false, detached: true, stdio: "ignore" });
}

export function parsePortOption(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  return parseRequiredPortOption(value, flag);
}

export function parseRequiredPortOption(value: string, flag: string): number {
  const trimmed = value.trim();
  const port = Number(trimmed);
  if (!/^\d+$/u.test(trimmed) || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`${flag} must be a TCP port number between 1 and 65535.`);
  }
  return port;
}

export function parsePositiveIntegerOption(value: string, flag: string): number {
  const trimmed = value.trim();
  const parsed = Number(trimmed);
  if (!/^\d+$/u.test(trimmed) || !Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${flag} must be a positive integer.`);
  }
  return parsed;
}

export async function checkCommand(command: string, args: string[], label: string): Promise<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> {
  const result = await execa(command, args, { reject: false, timeout: 10_000 });
  return {
    level: result.exitCode === 0 ? "ok" : "fail",
    label,
    detail: result.exitCode === 0 ? (result.stdout || result.stderr).trim() : (result.stderr || result.shortMessage || "command failed").trim()
  };
}

export async function checkRemote(remote: string): Promise<Array<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }>> {
  const mcpUrl = normalizeMcpUrl(remote);
  const origin = new URL(mcpUrl);
  const checks: Array<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> = [];

  const health = await fetchCheck(new URL("/health", origin), "Remote health endpoint");
  checks.push(health);

  const protectedResourceUrl = new URL("/.well-known/oauth-protected-resource", origin);
  const protectedResource = await fetchJsonCheck(protectedResourceUrl, "Protected resource metadata");
  checks.push(protectedResource.check);

  const issuer = stringArrayField(protectedResource.body, "authorization_servers")[0];
  if (typeof issuer === "string") {
    const metadata = await fetchJsonCheck(new URL("/.well-known/oauth-authorization-server", issuer), "Authorization server metadata");
    const authorizationEndpoint = stringField(metadata.body, "authorization_endpoint");
    const tokenEndpoint = stringField(metadata.body, "token_endpoint");
    const registrationEndpoint = stringField(metadata.body, "registration_endpoint");
    checks.push(metadata.check);
    checks.push({
      level: authorizationEndpoint && tokenEndpoint ? "ok" : "fail",
      label: "OAuth endpoints",
      detail: tokenEndpoint ? "authorization and token endpoints advertised" : "missing authorization or token endpoint"
    });
    checks.push({
      level: registrationEndpoint ? "ok" : "fail",
      label: "Dynamic client registration",
      detail: registrationEndpoint ?? "registration endpoint not advertised"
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

export function printConnectorReadinessWarning(checks: CloudDoctorCheck[]): void {
  const firstProblem = checks.find((check) => check.level !== "ok");
  printWarning("Connector is still running locally, but the hosted route is not reachable yet.");
  if (firstProblem) {
    printError(`${firstProblem.label}${firstProblem.detail ? `: ${firstProblem.detail}` : ""}`);
    if (firstProblem.fix) printNote(`Fix: ${firstProblem.fix}`);
  }
  printNote("If this repeats while Cloudflare WARP is enabled, allow outbound TCP 7844 to Cloudflare Tunnel or exclude the Tunnel destinations from WARP Split Tunnels.");
  printNote("Press Ctrl-C to stop it, or leave it running and retry `vynodea remote doctor` in another terminal.");
}

export function normalizeMcpUrl(value: string): string {
  const url = new URL(value);
  if (url.pathname === "/" || url.pathname === "") url.pathname = "/mcp";
  return url.href;
}

export async function fetchCheck(url: URL, label: string): Promise<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> {
  try {
    const response = await fetch(url);
    return { level: response.ok ? "ok" : "fail", label, detail: `HTTP ${response.status}` };
  } catch (error) {
    return { level: "fail", label, detail: error instanceof Error ? error.message : String(error) };
  }
}

export async function fetchJsonCheck(url: URL, label: string): Promise<{ check: { level: "ok" | "warn" | "fail"; label: string; detail?: string }; body?: unknown }> {
  try {
    const response = await fetch(url);
    if (!response.ok) return { check: { level: "fail", label, detail: `HTTP ${response.status}` } };
    const body = await response.json();
    return { check: { level: "ok", label, detail: url.href }, body };
  } catch (error) {
    return { check: { level: "fail", label, detail: error instanceof Error ? error.message : String(error) } };
  }
}

function objectField(input: unknown, key: string): unknown {
  return typeof input === "object" && input !== null && key in input ? Reflect.get(input, key) : undefined;
}

function stringField(input: unknown, key: string): string | undefined {
  const value = objectField(input, key);
  return typeof value === "string" ? value : undefined;
}

function booleanField(input: unknown, key: string): boolean | undefined {
  const value = objectField(input, key);
  return typeof value === "boolean" ? value : undefined;
}

function stringArrayField(input: unknown, key: string): string[] {
  const value = objectField(input, key);
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export async function checkWritable(dir: string, label: string): Promise<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> {
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.access(dir, fsConstants.W_OK);
    return { level: "ok", label, detail: dir };
  } catch (error) {
    return { level: "fail", label, detail: error instanceof Error ? error.message : String(error) };
  }
}

export async function checkPort(port: number, label: string): Promise<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", (error) => resolve({ level: "fail", label, detail: error.message }));
    server.once("listening", () => {
      server.close(() => resolve({ level: "ok", label, detail: "available" }));
    });
    server.listen(port, "127.0.0.1");
  });
}

export async function checkPlaywrightChromium(): Promise<{ level: "ok" | "warn" | "fail"; label: string; detail?: string; fix?: string }> {
  const serverDir = path.dirname(path.dirname(fileURLToPath(import.meta.resolve("@vynodea/server"))));
  const result = await execa(
    "node",
    // Same rule as the runtime: Chrome is tried only when the bundled Chromium is missing.
    [
      "-e",
      "import('playwright').then(async ({ chromium }) => { const browser = await chromium.launch({ headless: true }).catch((error) => { if (!/Executable doesn't exist|playwright install/.test(String(error))) throw error; return chromium.launch({ headless: true, channel: 'chrome' }); }); await browser.close(); }).catch((error) => { console.error(String(error.message ?? error).split('\\n')[0]); process.exit(1); })"
    ],
    { cwd: serverDir, reject: false, timeout: 15_000 }
  );
  if (result.exitCode === 0) return { level: "ok", label: "Browser for browser tools", detail: "Chromium or Chrome works" };
  const reason = result.stderr.trim().split("\n")[0] || result.shortMessage;
  return { level: "warn", label: "Browser for browser tools", detail: `No browser starts (${reason}). Only the browser tools need one.`, fix: `Run \`${browserInstallCommand()}\`.` };
}

export async function checkDockerSecurity(requireRootlessDocker: boolean): Promise<{ level: "ok" | "warn" | "fail"; label: string; detail?: string }> {
  const result = await execa("docker", ["info", "--format", "{{json .}}"], { reject: false, timeout: 10_000 });
  if (result.exitCode !== 0) {
    return { level: "fail", label: "Docker security profile", detail: (result.stderr || result.shortMessage || "docker info failed").trim() };
  }
  try {
    const info: unknown = JSON.parse(result.stdout);
    const rootless = booleanField(info, "Rootless") ?? false;
    const security = stringArrayField(info, "SecurityOptions");
    const seccomp = security.some((item) => item.includes("seccomp"));
    const apparmor = security.some((item) => item.includes("apparmor"));
    const detail = `rootless=${rootless ? "yes" : "no"}, seccomp=${seccomp ? "yes" : "no"}, apparmor=${apparmor ? "yes" : "no"}`;
    if (requireRootlessDocker && !rootless) {
      return { level: "fail", label: "Docker security profile", detail };
    }
    if (!rootless) {
      return { level: "ok", label: "Docker security profile", detail: "Docker runs as root, as Docker Desktop and Colima do. Workspace containers still run as a non-root user." };
    }
    return { level: "ok", label: "Docker security profile", detail };
  } catch (error) {
    return { level: "fail", label: "Docker security profile", detail: error instanceof Error ? error.message : String(error) };
  }
}

export function redactProfile(profile: Awaited<ReturnType<typeof loadConnectionProfile>>): JsonObject {
  return {
    ...profile,
    accessToken: profile.accessToken ? "<redacted>" : undefined,
    refreshToken: profile.refreshToken ? "<redacted>" : undefined,
    clientSecret: profile.clientSecret ? "<redacted>" : undefined
  };
}

export async function loadCloudProfileIfPresent(profileName?: string): Promise<Awaited<ReturnType<typeof loadCloudProfile>> | undefined> {
  try {
    return await loadCloudProfile(profileName);
  } catch {
    return undefined;
  }
}

export function shouldUseCloudGithub(options: { remote?: boolean; selfHosted?: boolean }): boolean {
  if (options.remote && options.selfHosted) throw new Error("Choose either --remote or --self-hosted, not both.");
  return options.remote === true;
}

export async function syncCloudGithubRepositories(profileName: string | undefined): Promise<void> {
  const profile = await loadCloudProfile(profileName);
  const repos = await fetchCloudGithubRepositories(profile);
  const controller = createRuntimeController();
  for (const repo of repos) {
    const fullName = repo.fullName;
    if (!fullName) continue;
    await controller.addGithubRepository({
      fullName,
      cloneUrl: repo.cloneUrl,
      defaultBranch: repo.defaultBranch,
      installationId: repo.installationId,
      visibility: repo.private === true ? "private" : "public"
    });
  }
  printSuccess(`Imported ${repos.length} repo source${repos.length === 1 ? "" : "s"} from Vynodea Remote.`);
  if (repos.length) {
    printTable(
      repos.slice(0, 8).map((repo) => [String(repo.fullName ?? "unknown"), String(repo.defaultBranch ?? "main")]),
      dim,
      brightWhite
    );
    if (repos.length > 8) printNote(`+${repos.length - 8} more`);
  }
}

export async function cloudGithubTokenForRepo(controller: RuntimeController, repo: string, profileName: string | undefined, purpose: CloudGithubTokenPurpose): Promise<string> {
  const source = await resolveGithubSource(controller, repo, profileName);
  return cloudGithubInstallationToken(profileName, source, purpose);
}

export async function cloudGithubTokenForWorkspace(controller: RuntimeController, workspaceId: string | undefined, profileName: string | undefined, purpose: CloudGithubTokenPurpose): Promise<string> {
  const workspace = await controller.status(workspaceId);
  const fullName = workspace.source?.fullName;
  if (!fullName) throw new Error("This workspace is not linked to a GitHub repo.");
  return cloudGithubTokenForRepo(controller, fullName, profileName, purpose);
}

export async function cloudGithubTokenForPrDraft(controller: RuntimeController, draftId: string, profileName: string | undefined): Promise<string> {
  const draft = await controller.getPullRequestDraft({ draftId });
  if (!draft.sourceRepo) throw new Error("This PR draft is not linked to a GitHub repo.");
  return cloudGithubTokenForRepo(controller, draft.sourceRepo, profileName, "pull_request");
}

export async function resolveGithubSource(controller: RuntimeController, repo: string, profileName: string | undefined): Promise<GithubRepoSource> {
  const sources = await controller.listGithubRepositories();
  const local = sources.find((source) => source.id === repo || source.fullName.toLowerCase() === repo.toLowerCase());
  if (local) return local;
  if (!repo.includes("/")) throw new Error(`GitHub repo source not found: ${repo}`);
  const profile = await loadCloudProfile(profileName);
  const cloudRepos = await fetchCloudGithubRepositories(profile);
  const cloudRepo = cloudRepos.find((source) => source.fullName.toLowerCase() === repo.toLowerCase());
  if (!cloudRepo) throw new Error(`The saved remote profile does not list ${repo}. Run vynodea github connect --remote and install the app on that repo.`);
  return controller.addGithubRepository({
    fullName: cloudRepo.fullName,
    cloneUrl: cloudRepo.cloneUrl,
    defaultBranch: cloudRepo.defaultBranch,
    installationId: cloudRepo.installationId,
    visibility: cloudRepo.private === true ? "private" : "public"
  });
}

export async function fetchCloudGithubRepositories(profile: CloudProfile): Promise<CloudGithubRepository[]> {
  const body = await callRoute(profile.registerUrl, connectorRoutes.githubRepositories, {
    params: { slug: cloudProfileSlug(profile) },
    bearer: profile.connectorToken,
    signal: AbortSignal.timeout(15_000)
  });
  return body.repositories;
}

export async function cloudGithubInstallationToken(profileName: string | undefined, source: GithubRepoSource, purpose: CloudGithubTokenPurpose): Promise<string> {
  if (!source.installationId) throw new Error(`${source.fullName} does not have a GitHub App installation id. Open the dashboard GitHub screen and reconnect the repository.`);
  const profile = await loadCloudProfile(profileName);
  const body = await callRoute(profile.registerUrl, connectorRoutes.githubToken, {
    params: { slug: cloudProfileSlug(profile), installationId: source.installationId },
    body: { fullName: source.fullName, purpose },
    bearer: profile.connectorToken,
    signal: AbortSignal.timeout(15_000)
  });
  return body.token;
}

export { runtimeSlugFromPublicUrl } from "@vynodea/shared";

export async function refreshOutdatedRuntimeProfileIfNeeded(profileName: string | undefined): Promise<void> {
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

export function outdatedRuntimeSlugFromProfile(publicUrl: string, controlUrl: string): string | undefined {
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
