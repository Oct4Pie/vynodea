import { Command } from "commander";
import { execa } from "execa";
import fs from "node:fs/promises";
import {
  createCliRuntimeController,
  resolveWorkspaceId,
  printRuntimeTable,
  printRuntimeStatus,
  printServiceTable,
  workspaceProfileSummary,
  printRuntimeImagePresetTable,
  parseCliEnv,
  printSetupPackagePresetTable,
  printSetupScriptTemplateTable,
  parsePositiveIntegerOption,
  printSetupCacheTable,
  printProcessCleanupResult,
  printRuntimeOrphanTable,
  runtimeContainerName
} from "../shared.js";
import {
  brightGreen,
  brightRed,
  gray,
  printPair,
  printSuccess,
  printWarning,
  printCheck,
  printHeader,
  printNote,
  printTable,
  print
} from "../terminal.js";

export function registerRuntimeCommands(program: Command): void {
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
        networkPolicy: parseNetworkPolicyOption(options.network),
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
}

function parseNetworkPolicyOption(value: string | undefined): "offline" | "deps" | "dev" | "open" | undefined {
  if (value === undefined) return undefined;
  const val = value.toLowerCase();
  if (val === "offline" || val === "deps" || val === "dev" || val === "open") {
    return val;
  }
  throw new Error(`Invalid network policy: "${value}". Supported policies: dev, open, deps, offline`);
}
