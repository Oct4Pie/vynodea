// SPDX-License-Identifier: Apache-2.0
import { Command, Option } from "commander";
import { completeOnboarding, loadConfig, onboardingState, updateApprovalPolicy } from "@vynodea/server";
import {
  APPROVAL_CATEGORIES,
  approvalCategoryLabels,
  approvalPolicyPresets,
  commandThresholdSchema,
  type Approval,
  type ApprovalPolicy,
  type ApprovalPolicyPreset,
  type ApprovalPreference,
  type CommandThreshold
} from "@vynodea/shared";
import { ask, askHidden, choose, confirm, isInteractive, readStdinLine } from "../prompts.js";
import { CliError, createCliRuntimeController, findByPrefix, printFittedTable, printJson } from "../shared.js";
import {
  ago,
  bold,
  gray,
  print,
  printHeader,
  printInfo,
  printNote,
  printSuccess,
  printTable,
  printWarning,
  shortId,
  style,
  timeLeft
} from "../terminal.js";

const presetNames = Object.keys(approvalPolicyPresets) as ApprovalPolicyPreset[];

const presetHelp: Record<ApprovalPolicyPreset | "custom", string> = {
  recommended: "ask before high-risk commands and every risky category",
  strict: "ask before medium-risk commands too, block host access",
  relaxed: "ask only for blocked-level commands; allow deletes, git discards and restores",
  custom: "pick each rule yourself"
};

type Controller = ReturnType<typeof createCliRuntimeController>;

export function registerApprovalCommands(program: Command): void {
  program
    .command("onboard")
    .description("Set the approval password and what needs approval")
    .addOption(new Option("--preset <preset>", "Use a preset without prompting").choices(presetNames))
    .option("--password-stdin", "Read the password from stdin (with --preset)")
    .addHelpText(
      "after",
      `
Examples:
  vynodea onboard
  echo "$PASSWORD" | vynodea onboard --preset recommended --password-stdin`
    )
    .action(async (options: { preset?: ApprovalPolicyPreset; passwordStdin?: boolean }) => {
      if (options.preset || options.passwordStdin) {
        if (!options.preset || !options.passwordStdin) {
          throw new CliError("Non-interactive onboarding needs both --preset and --password-stdin.");
        }
        const password = await readStdinLine();
        const state = completeOnboarding(loadConfig(), { password, currentPassword: password, policy: approvalPolicyPresets[options.preset] });
        printSuccess(`Approvals set up with the ${options.preset} preset.`);
        printPolicy(state.policy);
        return;
      }
      await runInteractiveOnboarding();
    });

  const approvals = program
    .command("approvals")
    .description("Approve or deny what agents asked to do")
    .option("--json", "Print pending approvals as JSON")
    .addHelpText(
      "after",
      `
In a terminal, running it with no subcommand lets you pick requests from a list.
Ids can be shortened to any unique prefix.

Examples:
  vynodea approvals
  vynodea approvals approve 7bb2
  echo "$PASSWORD" | vynodea approvals deny 7bb2 --password-stdin`
    )
    .action(async (options: { json?: boolean }) => {
      if (options.json || !isInteractive()) {
        await listApprovals({ json: options.json });
        return;
      }
      await reviewApprovals();
    });

  approvals
    .command("list")
    .alias("ls")
    .description("List pending approvals")
    .option("--all", "Include answered, used and expired ones")
    .option("--json", "Print JSON")
    .action(listApprovals);

  approvals
    .command("show <id>")
    .description("Show one approval in full")
    .option("--json", "Print JSON")
    .action(async (id: string, options: { json?: boolean }) => {
      const controller = createCliRuntimeController();
      const approval = findByPrefix(await controller.listApprovals(), id, "approval", "vynodea approvals list --all");
      if (options.json) {
        printJson(approval);
        return;
      }
      printApproval(approval, await workspaceNames(controller));
    });

  for (const decision of ["approve", "deny"] as const) {
    approvals
      .command(`${decision} <id>`)
      .description(decision === "approve" ? "Approve a pending request" : "Deny a pending request")
      .option("--password-stdin", "Read the approval password from stdin")
      .action(async (id: string, options: { passwordStdin?: boolean }) => {
        requireOnboarding();
        const controller = createCliRuntimeController();
        const pending = (await controller.listApprovals()).filter((item) => item.status === "pending");
        const approval = findByPrefix(pending, id, "pending approval", "vynodea approvals");
        const password = options.passwordStdin ? await readStdinLine() : await promptPassword();
        await answer(controller, approval, decision, password);
      });
  }
}

async function listApprovals(options: { all?: boolean; json?: boolean }): Promise<void> {
  const controller = createCliRuntimeController();
  const items = await controller.listApprovals();
  const visible = (options.all ? items : items.filter((item) => item.status === "pending")).sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt)
  );
  if (options.json) {
    printJson(visible);
    return;
  }
  if (!visible.length) {
    print(options.all ? "No approval requests yet." : "No pending approvals.");
    return;
  }
  printApprovalTable(visible, await workspaceNames(controller), { status: options.all });
  if (!options.all) {
    print("");
    printNote("Answer with `vynodea approvals approve <id>` or `vynodea approvals deny <id>`.");
  }
}

function printApprovalTable(items: Approval[], names: Map<string, string>, options: { status?: boolean; numbered?: boolean } = {}): void {
  const headers = ["ID", ...(options.status ? ["STATUS"] : []), "WORKSPACE", "RISK", "ASKED", "REQUEST"];
  const rows = items.map((item) => [
    shortId(item.id),
    ...(options.status ? [item.status] : []),
    workspaceLabel(item.workspaceId, names),
    item.risk,
    ago(item.createdAt),
    describeApproval(item)
  ]);
  if (options.numbered) {
    headers.unshift("#");
    rows.forEach((row, index) => row.unshift(String(index + 1)));
  }
  printFittedTable(headers, rows);
}

function printApproval(approval: Approval, names: Map<string, string>): void {
  print("");
  print(style(describeApproval(approval), bold));
  printTable([
    ["ID", approval.id],
    ["Status", approval.status],
    ["Workspace", workspaceLabel(approval.workspaceId, names)],
    ["Risk", approval.risk],
    ["Asked by", approval.clientId],
    ["Asked", ago(approval.createdAt)],
    [approval.status === "pending" ? "Expires" : "Valid until", `${timeLeft(approval.expiresAt)} (${approval.expiresAt})`],
    ["Request", JSON.stringify(approval.request)]
  ]);
}

export function describeApproval(approval: Pick<Approval, "action" | "request" | "reason">): string {
  const value = (key: string) => {
    const item = approval.request[key];
    return typeof item === "string" ? item : JSON.stringify(item ?? "");
  };
  switch (approval.action) {
    case "exec.run":
      return `Run: ${value("cmd")}`;
    case "exec.start":
      return `Start process: ${value("cmd")}`;
    case "fs.delete":
      return `Delete ${value("path")} and everything in it`;
    case "git.restore":
      return `Discard changes to ${value("path")}`;
    case "workspace.create":
      return `Create workspace ${value("name")} on the host`;
    case "workspace.setRuntimeProvider":
      return `Move the workspace to the ${value("runtimeProvider")} runtime`;
    case "workspace.setDeviceAccessMode":
      return `Set host access to ${value("deviceAccessMode")}`;
    case "workspace.setNetworkPolicy":
      return `Set network policy to ${value("policy")}`;
    case "workspace.deleteWorkspace":
      return "Delete the workspace";
    case "workspace.archiveWorkspace":
      return "Archive the workspace";
    case "workspace.restoreSnapshot":
      return `Restore snapshot ${value("snapshotId")}`;
    case "secrets.set":
      return `Set secret ${value("name")}`;
    case "secrets.delete":
      return `Delete secret ${value("name")}`;
    default:
      return approval.reason;
  }
}

async function workspaceNames(controller: Controller): Promise<Map<string, string>> {
  return new Map((await controller.listWorkspaces()).map((workspace) => [workspace.id, workspace.name]));
}

function workspaceLabel(workspaceId: string | undefined, names: Map<string, string>): string {
  if (!workspaceId) return "-";
  return names.get(workspaceId) ?? shortId(workspaceId);
}

function requireOnboarding(): void {
  if (!onboardingState(loadConfig()).passwordSet) {
    throw new CliError("No approval password is set yet.", "Run `vynodea onboard` first.");
  }
}

async function promptPassword(): Promise<string> {
  if (!isInteractive()) {
    throw new CliError("No terminal to ask for the approval password.", "Pipe it in with --password-stdin.");
  }
  return askHidden("Approval password");
}

async function answer(controller: Controller, approval: Approval, decision: "approve" | "deny", password: string): Promise<void> {
  const result = await controller.respondApproval({
    approvalId: approval.id,
    decision: decision === "approve" ? "approved" : "denied",
    password
  });
  if (decision === "approve") {
    printSuccess(`Approved ${shortId(result.id)}. The agent can retry the request; this expires ${timeLeft(result.expiresAt)}.`);
  } else {
    printSuccess(`Denied ${shortId(result.id)}.`);
  }
}

async function reviewApprovals(): Promise<void> {
  requireOnboarding();
  const controller = createCliRuntimeController();
  let password: string | undefined;
  for (;;) {
    const pending = (await controller.listApprovals())
      .filter((item) => item.status === "pending")
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (!pending.length) {
      print("No pending approvals.");
      return;
    }
    const names = await workspaceNames(controller);
    print(`${pending.length} pending approval${pending.length === 1 ? "" : "s"}`);
    print("");
    printApprovalTable(pending, names, { numbered: true });
    print("");
    const range = pending.length === 1 ? "1" : `1-${pending.length}`;
    const pick = await ask(`Pick ${range} to review, or press Enter to quit`);
    if (!pick) return;
    const approval = pending[Number(pick) - 1];
    if (!approval) {
      printWarning(`There is no request ${pick}.`);
      continue;
    }
    printApproval(approval, names);
    print("");
    const choice = await choose("Approve, deny or skip?", ["a", "d", "s"] as const, "s");
    if (choice !== "s") {
      password ??= await askHidden("Approval password");
      try {
        await answer(controller, approval, choice === "a" ? "approve" : "deny", password);
      } catch (error) {
        if (error instanceof Error && /password/iu.test(error.message)) password = undefined;
        printWarning(error instanceof Error ? error.message : String(error));
      }
    }
    print("");
  }
}

export async function offerOnboarding(): Promise<void> {
  const state = onboardingState(loadConfig());
  if (state.completed) return;
  if (!isInteractive()) {
    printWarning("No approval password yet, so risky agent requests can't be approved. Run `vynodea onboard`.");
    return;
  }
  printNote("Approvals are on by default. Set a password now so you can approve agent requests.");
  if (await confirm("Set up approvals now?", true)) await runInteractiveOnboarding();
}

async function runInteractiveOnboarding(): Promise<void> {
  if (!isInteractive()) {
    throw new CliError("Onboarding needs a terminal.", "Run `vynodea onboard` in a terminal, or pass --preset and --password-stdin.");
  }
  const config = loadConfig();
  const state = onboardingState(config);
  printHeader("Approval setup");
  printNote("Agents stop and wait when they try something risky. You answer with this password.");
  print("");
  let currentPassword: string | undefined;
  if (state.passwordSet) currentPassword = await askHidden("Current approval password");

  const password = await newPassword(state.completed);
  print("");
  for (const name of [...presetNames, "custom"] as const) print(`  ${name.padEnd(12)} ${style(presetHelp[name], gray)}`);
  const preset = await choose("Preset", [...presetNames, "custom"] as const, "recommended");
  let policy: ApprovalPolicy = preset === "custom" ? { ...state.policy } : { ...approvalPolicyPresets[preset] };

  if (preset === "custom") {
    policy.commandThreshold = await choose<CommandThreshold>("Ask for commands at or above risk", commandThresholdSchema.options, policy.commandThreshold);
    const categories = { ...policy.categories };
    for (const category of APPROVAL_CATEGORIES) {
      const { label, description } = approvalCategoryLabels[category];
      print(style(`  ${description}`, gray));
      categories[category] = await choose<ApprovalPreference>(label, ["ask", "allow", "block"], categories[category]);
    }
    policy = { ...policy, categories };
  }
  policy.agentsMayRespond = await confirm("Let agents approve requests over MCP if they know the password?", policy.agentsMayRespond);
  const expiry = Number(await ask("Minutes an approval stays valid", String(policy.expiryMinutes)));
  if (Number.isInteger(expiry) && expiry >= 1 && expiry <= 1440) policy.expiryMinutes = expiry;

  print("");
  printPolicy(policy);
  print("");
  if (!(await confirm("Save these settings?", true))) {
    printInfo("Nothing saved.");
    return;
  }
  if (state.completed && currentPassword) {
    updateApprovalPolicy(config, { currentPassword, newPassword: password, policy });
  } else {
    completeOnboarding(config, { password: password ?? currentPassword ?? "", currentPassword, policy });
  }
  printSuccess("Approval settings saved.");
  printNote("Next: `vynodea start` to run the runtime and dashboard.");
}

async function newPassword(optional: boolean): Promise<string | undefined> {
  for (;;) {
    const first = await askHidden(optional ? "New approval password (Enter to keep)" : "Approval password (8+ characters)");
    if (!first && optional) return undefined;
    if (first.length < 8) {
      printWarning("Use at least 8 characters.");
      continue;
    }
    if ((await askHidden("Repeat password")) === first) return first;
    printWarning("Passwords did not match.");
  }
}

function printPolicy(policy: ApprovalPolicy): void {
  printTable([
    ["Approvals", policy.enabled ? "on" : "off"],
    ["Commands ask at", `${policy.commandThreshold} risk`],
    ...APPROVAL_CATEGORIES.map((category): [string, string] => [approvalCategoryLabels[category].label, policy.categories[category]]),
    ["Agents may approve", policy.agentsMayRespond ? "yes" : "no"],
    ["Valid for", `${policy.expiryMinutes} min`]
  ]);
}
