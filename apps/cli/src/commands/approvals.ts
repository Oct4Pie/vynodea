// SPDX-License-Identifier: Apache-2.0
import { Command, Option } from "commander";
import { completeOnboarding, createRuntimeController, loadConfig, onboardingState, updateApprovalPolicy } from "@vynodea/server";
import {
  APPROVAL_CATEGORIES,
  approvalCategoryLabels,
  approvalPolicyPresets,
  commandThresholdSchema,
  type ApprovalPolicy,
  type ApprovalPolicyPreset,
  type ApprovalPreference,
  type CommandThreshold
} from "@vynodea/shared";
import { ask, askHidden, choose, confirm, isInteractive, readStdinLine } from "../prompts.js";
import { gray, print, style, printHeader, printInfo, printNote, printPair, printSuccess, printTable, printWarning } from "../terminal.js";

const presetNames = Object.keys(approvalPolicyPresets) as ApprovalPolicyPreset[];

export function registerApprovalCommands(program: Command): void {
  program
    .command("onboard")
    .description("Set the approval password and choose which agent actions need approval.")
    .addOption(new Option("--preset <preset>", "Use a preset without prompting").choices(presetNames))
    .option("--password-stdin", "Read the approval password from stdin (non-interactive)")
    .action(async (options: { preset?: ApprovalPolicyPreset; passwordStdin?: boolean }) => {
      if (options.preset || options.passwordStdin) {
        if (!options.preset || !options.passwordStdin) throw new Error("Non-interactive onboarding needs both --preset and --password-stdin.");
        const password = await readStdinLine();
        const state = completeOnboarding(loadConfig(), { password, currentPassword: password, policy: approvalPolicyPresets[options.preset] });
        printSuccess(`Approvals configured with the ${options.preset} preset.`);
        printPolicy(state.policy);
        return;
      }
      await runInteractiveOnboarding();
    });

  const approvals = program.command("approvals").description("Review and answer approval requests from agents.");

  approvals
    .command("list")
    .description("List approval requests.")
    .option("--all", "Include resolved and expired requests")
    .action(async (options: { all?: boolean }) => {
      const items = await createRuntimeController().listApprovals();
      const visible = options.all ? items : items.filter((item) => item.status === "pending");
      if (!visible.length) {
        printInfo(options.all ? "No approval requests." : "No pending approvals.");
        return;
      }
      for (const item of visible) {
        printHeader(`${item.id}  ${item.status}`);
        printTable([
          ["Action", item.action],
          ["Risk", item.risk],
          ["Workspace", item.workspaceId ?? "-"],
          ["Request", JSON.stringify(item.request)],
          ["Expires", item.expiresAt]
        ]);
      }
    });

  for (const decision of ["approve", "deny"] as const) {
    approvals
      .command(`${decision} <approvalId>`)
      .description(decision === "approve" ? "Approve a pending request." : "Deny a pending request.")
      .option("--password-stdin", "Read the approval password from stdin")
      .action(async (approvalId: string, options: { passwordStdin?: boolean }) => {
        const password = options.passwordStdin ? await readStdinLine() : await askHidden("Approval password");
        const approval = await createRuntimeController().respondApproval({ approvalId, decision: decision === "approve" ? "approved" : "denied", password });
        printSuccess(`${approval.id} ${approval.status}. The agent can retry with this approvalId until ${approval.expiresAt}.`);
      });
  }
}

export async function offerOnboarding(): Promise<void> {
  const state = onboardingState(loadConfig());
  if (state.completed) return;
  if (!isInteractive()) {
    printWarning("Approvals are on but not configured. Run `vynodea onboard` or open the dashboard to set an approval password.");
    return;
  }
  printNote("Approvals are on by default. Set a password now so you can approve agent requests.");
  if (await confirm("Set up approvals now?", true)) await runInteractiveOnboarding();
}

async function runInteractiveOnboarding(): Promise<void> {
  if (!isInteractive()) throw new Error("Run `vynodea onboard` in a terminal, or pass --preset and --password-stdin.");
  const config = loadConfig();
  const state = onboardingState(config);
  printHeader("Approval setup");
  let currentPassword: string | undefined;
  if (state.passwordSet) currentPassword = await askHidden("Current approval password");

  const password = await newPassword(state.completed);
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
  const expiry = Number(await ask("Approval lifetime in minutes", String(policy.expiryMinutes)));
  if (Number.isInteger(expiry) && expiry >= 1 && expiry <= 1440) policy.expiryMinutes = expiry;

  printPolicy(policy);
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
}

async function newPassword(optional: boolean): Promise<string | undefined> {
  for (;;) {
    const first = await askHidden(optional ? "New approval password (leave empty to keep)" : "Approval password (min 8 characters)");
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
  printPair("Approvals", policy.enabled ? "on" : "off");
  printPair("Commands ask at", policy.commandThreshold);
  printTable(APPROVAL_CATEGORIES.map((category): [string, string] => [approvalCategoryLabels[category].label, policy.categories[category]]));
  printPair("Agents may approve", policy.agentsMayRespond ? "yes" : "no");
  printPair("Approval lifetime", `${policy.expiryMinutes} min`);
}
