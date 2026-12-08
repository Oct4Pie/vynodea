// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { loadConfig, onboardingState } from "@vynodea/server";
import { createCliRuntimeController, isDashboardHealthy, loadCloudProfileIfPresent, printJson } from "../shared.js";
import { brightCyan, brightGreen, brightRed, brightWhite, brightYellow, gray, print, style } from "../terminal.js";

type RunningState = {
  pid: number;
  mcpUrl: string;
  dashboardUrl?: string;
  remoteUrl?: string;
  bypass?: { until?: string };
  startedAt: string;
};

export type StatusSummary = {
  version: string;
  onboarded: boolean;
  runtime: { running: boolean; mcpUrl?: string; dashboardUrl?: string; pid?: number };
  remote: { state: "not set up" | "signed in" | "connected"; mcpUrl?: string };
  approvals: { pending: number };
  workspaces: { total: number; running: number };
  agents: number;
  folders: Array<{ name: string; path: string; mode: string }>;
  bypass: Array<{ name: string; until?: string }>;
  problems: string[];
  paths: { dataDir: string; runtimeLog: string; auditLog: string };
};

function runningStatePath(): string {
  return path.join(loadConfig().dataDir, "running.json");
}

export function writeRunningState(state: Omit<RunningState, "pid" | "startedAt">): void {
  const value: RunningState = { pid: process.pid, startedAt: new Date().toISOString(), ...state };
  fs.writeFileSync(runningStatePath(), `${JSON.stringify(value, null, 2)}\n`);
}

export function clearRunningState(): void {
  try {
    const current = JSON.parse(fs.readFileSync(runningStatePath(), "utf8")) as RunningState;
    if (current.pid === process.pid) fs.rmSync(runningStatePath(), { force: true });
  } catch {
    // Nothing to clear.
  }
}

export async function readRunningState(): Promise<RunningState | undefined> {
  let state: RunningState;
  try {
    state = JSON.parse(fs.readFileSync(runningStatePath(), "utf8")) as RunningState;
  } catch {
    return undefined;
  }
  try {
    process.kill(state.pid, 0);
  } catch {
    return undefined;
  }
  const healthy = await isDashboardHealthy(new URL(state.mcpUrl).origin);
  return healthy ? state : undefined;
}

function activeBypass(workspace: { bypassGrant?: { until?: string } }): boolean {
  return Boolean(workspace.bypassGrant && (!workspace.bypassGrant.until || Date.parse(workspace.bypassGrant.until) > Date.now()));
}

export async function collectStatus(version: string): Promise<StatusSummary> {
  const config = loadConfig();
  const controller = createCliRuntimeController();
  const [running, profile, approvals, workspaces, integrity, agents] = await Promise.all([
    readRunningState(),
    loadCloudProfileIfPresent(),
    controller.listApprovals(),
    controller.listWorkspaces(),
    controller.policyIntegrity(),
    controller.listAgents()
  ]);
  const remoteState = running?.remoteUrl ? "connected" : profile ? "signed in" : "not set up";
  return {
    version,
    onboarded: onboardingState(config).completed,
    runtime: running
      ? { running: true, mcpUrl: running.mcpUrl, dashboardUrl: running.dashboardUrl, pid: running.pid }
      : { running: false },
    remote: { state: remoteState, mcpUrl: running?.remoteUrl ?? profile?.mcpUrl },
    approvals: { pending: approvals.filter((approval) => approval.status === "pending").length },
    workspaces: { total: workspaces.length, running: workspaces.filter((workspace) => workspace.status === "running").length },
    agents: agents.length,
    folders: workspaces
      .filter((workspace) => workspace.folderPath)
      .map((workspace) => ({ name: workspace.name, path: workspace.folderPath ?? "", mode: activeBypass(workspace) ? "bypass" : workspace.permissionMode ?? "workspace-write" })),
    bypass: [
      ...(running?.bypass ? [{ name: "every workspace (vynodea start --bypass)", until: running.bypass.until }] : []),
      ...workspaces
        .filter(activeBypass)
        .map((workspace) => ({ name: workspace.name, until: workspace.bypassGrant?.until }))
    ],
    problems: integrity.problems,
    paths: { dataDir: config.dataDir, runtimeLog: config.runtimeLogPath, auditLog: config.auditLogPath }
  };
}

function row(label: string, value: string, color: string): void {
  print(`  ${label.padEnd(13)}${style(value, color)}`);
}

function printSummary(status: StatusSummary): void {
  const runtime = status.runtime.running ? `running at ${status.runtime.mcpUrl}` : "not running";
  row("Runtime", runtime, status.runtime.running ? brightGreen : brightYellow);
  if (status.runtime.dashboardUrl) row("Dashboard", status.runtime.dashboardUrl, brightWhite);
  const remote = status.remote.state === "connected" ? `connected at ${status.remote.mcpUrl}` : status.remote.state;
  row("Remote", remote, status.remote.state === "connected" ? brightGreen : gray);
  row("Approvals", `${status.approvals.pending} pending`, status.approvals.pending ? brightYellow : gray);
  row("Workspaces", `${status.workspaces.total} (${status.workspaces.running} running)`, brightWhite);
  row("Agents", `${status.agents} active`, status.agents ? brightWhite : gray);
  for (const item of status.bypass) {
    row("Bypass", `${item.name}: no sandbox, no approvals${item.until ? ` until ${new Date(item.until).toLocaleString()}` : ""}`, brightRed);
  }
  for (const problem of status.problems) row("Warning", problem, brightRed);
}

function printFolders(status: StatusSummary): void {
  if (!status.folders.length) return;
  print("");
  print("Open folders:");
  const width = Math.max(...status.folders.map((folder) => folder.name.length));
  for (const folder of status.folders) print(`  ${folder.name.padEnd(width)}  ${style(folder.path, brightWhite)}  ${style(folder.mode, gray)}`);
}

export function nextSteps(status: StatusSummary): Array<[string, string]> {
  if (!status.onboarded && status.problems.length) {
    return [
      ["vynodea onboard", "Set the approval rules again"],
      ["vynodea permissions reseal", "Accept the current settings if you changed them yourself"]
    ];
  }
  if (!status.onboarded) {
    return [
      ["vynodea onboard", "Choose which agent actions wait for your OK (2 minutes)"],
      ["vynodea doctor", "Check this machine and see how to add Vynodea to your agent"],
      ["vynodea start", "Start the dashboard"]
    ];
  }
  const steps: Array<[string, string]> = [];
  if (status.approvals.pending) {
    steps.push(["vynodea approvals", `Review ${status.approvals.pending} pending request${status.approvals.pending === 1 ? "" : "s"}`]);
  }
  if (!status.runtime.running) steps.push(["vynodea start", "Start the runtime and dashboard"]);
  else if (status.remote.state === "not set up") steps.push(["vynodea remote login", "Reach this machine from ChatGPT or claude.ai"]);
  else if (status.remote.state === "signed in") steps.push(["vynodea remote connect", "Connect this machine to Vynodea Remote"]);
  if (!status.folders.length) steps.push(["vynodea ws open", "Let agents work in the current folder"]);
  if (status.workspaces.total) steps.push(["vynodea ws", "List workspaces"]);
  return steps.slice(0, 3);
}

function printNextSteps(steps: Array<[string, string]>): void {
  print("");
  print("Next:");
  const width = Math.max(...steps.map(([command]) => command.length));
  for (const [command, why] of steps) print(`  ${style(command.padEnd(width), brightCyan)}  ${why}`);
}

export async function printHome(version: string): Promise<void> {
  const status = await collectStatus(version);
  if (!status.onboarded && status.problems.length) {
    print(`Vynodea ${version} settings were changed outside Vynodea, so the strict preset applies.`);
    for (const problem of status.problems) print(`  ${problem}`);
  } else if (!status.onboarded) {
    print(`Vynodea ${version} is not set up on this machine yet.`);
    print("It lets coding agents like Claude Code, Codex and ChatGPT work in your folders or in containers, with the access you choose.");
  } else {
    print(`Vynodea ${version}`);
    print("");
    printSummary(status);
    printFolders(status);
  }
  printNextSteps([...nextSteps(status), ["vynodea --help", "See all commands"]]);
}

export async function printStatus(version: string, options: { json?: boolean }): Promise<void> {
  const status = await collectStatus(version);
  if (options.json) {
    printJson(status);
    return;
  }
  printSummary(status);
  print("");
  row("Data", status.paths.dataDir, gray);
  row("Runtime log", status.paths.runtimeLog, gray);
  row("Audit log", status.paths.auditLog, gray);
  const steps = nextSteps(status);
  if (steps.length) printNextSteps(steps);
}
