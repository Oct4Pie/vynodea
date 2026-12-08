// SPDX-License-Identifier: Apache-2.0
import { Command, Option } from "commander";
import { AuditLogger, loadConfig } from "@vynodea/server";
import { createCliRuntimeController, findWorkspace, parsePositiveIntegerOption, printFittedTable, printJson } from "../shared.js";
import { ago, print, printNote, shortId } from "../terminal.js";

export function registerAuditCommand(program: Command): void {
  program
    .command("audit")
    .description("Show recent tool calls from agents")
    .option("-w, --workspace <workspace>", "Only this workspace")
    .option("--tool <name>", "Only tools whose name contains this")
    .addOption(new Option("--result <result>", "Only this result").choices(["success", "failed", "timed_out", "error", "denied"]))
    .option("-n, --limit <count>", "How many entries", "20")
    .option("--json", "Print JSON")
    .addHelpText(
      "after",
      `
Examples:
  vynodea audit
  vynodea audit --workspace demo --tool exec
  vynodea audit --result denied -n 50`
    )
    .action(async (options: { workspace?: string; tool?: string; result?: "success" | "failed" | "timed_out" | "error" | "denied"; limit: string; json?: boolean }) => {
      const controller = createCliRuntimeController();
      const workspaces = await controller.listWorkspaces();
      const names = new Map(workspaces.map((workspace) => [workspace.id, workspace.name]));
      const entries = await new AuditLogger(loadConfig().auditLogPath).list({
        limit: parsePositiveIntegerOption(options.limit, "--limit"),
        tool: options.tool,
        result: options.result,
        workspaceId: options.workspace ? findWorkspace(workspaces, options.workspace).id : undefined
      });
      if (options.json) {
        printJson(entries);
        return;
      }
      if (!entries.length) {
        print("No matching audit entries.");
        return;
      }
      const rows = entries.map((entry) => [
        ago(entry.timestamp),
        entry.tool,
        entry.workspaceId ? (names.get(entry.workspaceId) ?? shortId(entry.workspaceId)) : "-",
        entry.risk,
        entry.result,
        entry.clientId,
        entry.error ?? (entry.approvalId ? `approval ${shortId(entry.approvalId)}` : "")
      ]);
      printFittedTable(["WHEN", "TOOL", "WORKSPACE", "RISK", "RESULT", "CLIENT", "DETAIL"], rows);
      print("");
      printNote(`Newest first. Full log: ${loadConfig().auditLogPath}`);
    });
}
