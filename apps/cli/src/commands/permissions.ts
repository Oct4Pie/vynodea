// SPDX-License-Identifier: Apache-2.0
import path from "node:path";
import { Command } from "commander";
import { formatRule, parseRule } from "@vynodea/server";
import { askHidden, readStdinLine } from "../prompts.js";
import { CliError, createCliRuntimeController, findByPrefix, printColumnTable, printJson, resolveWorkspaceId } from "../shared.js";
import { print, printNote, printSuccess } from "../terminal.js";

export function registerPermissionCommands(program: Command): void {
  const allow = program
    .command("allow")
    .description("Folders agents may open without asking")
    .addHelpText(
      "after",
      `
Agents can ask to open any other folder; you approve each one.

Examples:
  vynodea allow add ~/code
  vynodea allow list
  vynodea allow remove ~/code`
    )
    .action(listRoots);

  allow.command("list").alias("ls").description("List allowed folders").option("--json", "Print JSON").action(listRoots);

  allow
    .command("add <dir>")
    .description("Allow agents to open folders under this one")
    .action(async (dir: string) => {
      const roots = await createCliRuntimeController().addAllowedRoot(path.resolve(dir));
      printSuccess(`Allowed. ${roots.length} folder${roots.length === 1 ? "" : "s"} in the list.`);
    });

  allow
    .command("remove <dir>")
    .alias("rm")
    .description("Remove a folder from the list")
    .action(async (dir: string) => {
      await createCliRuntimeController().removeAllowedRoot(path.resolve(dir));
      printSuccess("Removed.");
    });

  const permissions = program
    .command("permissions")
    .description("Rules for commands and file access")
    .addHelpText(
      "after",
      `
Rules look like exec(npm test*), read(~/.ssh/**) or write(**/.env*).
deny beats ask, and ask beats allow. A command no rule matches runs.
Rules live in $VYNODEA_HOME/permissions.json. After editing it by hand, run
vynodea permissions reseal.

Examples:
  vynodea permissions
  vynodea permissions add allow "exec(npm test*)"
  vynodea permissions add deny "write(**/migrations/**)" --workspace app
  vynodea permissions remove rule_1a2b
  vynodea permissions lock-bypass`
    )
    .action(listRules);

  permissions.command("list").alias("ls").description("List rules").option("--json", "Print JSON").action(listRules);

  permissions
    .command("add <effect> <rule>")
    .description("Add a rule: allow, ask or deny")
    .option("--workspace <workspace>", "Only for this workspace")
    .action(async (effect: string, text: string, options: { workspace?: string }) => {
      const controller = createCliRuntimeController();
      const workspaceId = options.workspace ? await resolveWorkspaceId(controller, options.workspace) : undefined;
      const rule = await controller.addRule({ ...parseRule(effect, text), workspaceId });
      printSuccess(`Added ${formatRule(rule)} (${rule.id}).`);
    });

  permissions
    .command("keep-defaults <state>")
    .description("In bypass, keep the built-in deny rules (on) or drop them (off)")
    .action(async (state: string) => {
      if (state !== "on" && state !== "off") throw new CliError("Use on or off.");
      await createCliRuntimeController().setKeepDefaultDenies(state === "on");
      printSuccess(state === "on" ? "Built-in deny rules apply in bypass too." : "In bypass, only rules you added apply.");
    });

  permissions
    .command("lock-bypass")
    .description("Stop anyone from turning on bypass until the lock is removed")
    .option("--password-stdin", "Read the approval password from stdin")
    .action(async (options: { passwordStdin?: boolean }) => {
      const password = options.passwordStdin ? await readStdinLine() : await askHidden("Approval password");
      const lock = await createCliRuntimeController().lockBypass({ password, source: "CLI" });
      printSuccess(`Bypass is locked (by ${lock.by}). Remove the lock with \`vynodea permissions unlock-bypass\`.`);
    });

  permissions
    .command("unlock-bypass")
    .description("Remove the bypass lock")
    .option("--password-stdin", "Read the approval password from stdin")
    .action(async (options: { passwordStdin?: boolean }) => {
      const password = options.passwordStdin ? await readStdinLine() : await askHidden("Approval password");
      await createCliRuntimeController().unlockBypass({ password });
      printSuccess("Bypass lock removed.");
    });

  permissions
    .command("reseal")
    .description("Accept the current permission settings after they were changed outside Vynodea")
    .option("--password-stdin", "Read the approval password from stdin")
    .action(async (options: { passwordStdin?: boolean }) => {
      const controller = createCliRuntimeController();
      const before = await controller.policyIntegrity();
      if (before.ok) {
        print("Settings match their signature. Nothing to do.");
        return;
      }
      printNote("Check `vynodea permissions`, `vynodea allow` and `vynodea ws` first: resealing accepts them as they are.");
      const password = options.passwordStdin ? await readStdinLine() : await askHidden("Approval password");
      await controller.resealPolicy(password);
      printSuccess("Settings signed again.");
    });

  permissions
    .command("remove <id>")
    .alias("rm")
    .description("Remove a rule")
    .action(async (input: string) => {
      const controller = createCliRuntimeController();
      const rule = findByPrefix(await controller.listRules(), input, "rule", "vynodea permissions");
      await controller.removeRule(rule.id);
      printSuccess(`Removed ${formatRule(rule)}.`);
    });
}

async function listRoots(options: { json?: boolean }): Promise<void> {
  const roots = await createCliRuntimeController().allowedRoots();
  if (options.json) {
    printJson(roots);
    return;
  }
  if (!roots.length) {
    print("No allowed folders. Agents must ask before opening any folder.");
    printNote("Add one with `vynodea allow add <dir>`.");
    return;
  }
  for (const root of roots) print(root);
}

async function listRules(options: { json?: boolean }): Promise<void> {
  const controller = createCliRuntimeController();
  const [rules, workspaces] = await Promise.all([controller.listRules(), controller.listWorkspaces()]);
  if (options.json) {
    printJson(rules);
    return;
  }
  if (!rules.length) {
    print("No rules. Every command runs without asking.");
    return;
  }
  const names = new Map(workspaces.map((workspace) => [workspace.id, workspace.name]));
  const order = { deny: 0, ask: 1, allow: 2 };
  printColumnTable(
    ["ID", "EFFECT", "RULE", "SCOPE"],
    [...rules]
      .sort((a, b) => order[a.effect] - order[b.effect])
      .map((rule) => [rule.id, rule.effect, `${rule.tool}(${rule.pattern})`, rule.workspaceId ? names.get(rule.workspaceId) ?? rule.workspaceId : "all"])
  );
}
