// SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { auditResultSchema, type AuditLogEntry, type RiskLevel } from "@vynodea/shared";
import { z } from "zod";

const riskLevelSchema = z.enum(["safe", "medium", "high", "blocked"]);
const auditLogEntrySchema = z.object({
  timestamp: z.string(),
  clientId: z.string(),
  agentId: z.string().optional(),
  projectId: z.string().optional(),
  workspaceId: z.string().optional(),
  tool: z.string(),
  argsHash: z.string(),
  risk: riskLevelSchema,
  result: auditResultSchema,
  error: z.string().optional(),
  approvalId: z.string().optional(),
  rule: z.string().optional(),
  bypass: z.boolean().optional(),
  mode: z.enum(["read-only", "workspace-write", "full-access", "bypass"]).optional()
});

export class AuditLogger {
  constructor(private readonly auditLogPath: string) {}

  async record(input: Omit<AuditLogEntry, "timestamp" | "argsHash" | "clientId"> & { args: unknown; clientId?: string }): Promise<void> {
    await fs.mkdir(path.dirname(this.auditLogPath), { recursive: true });
    const entry: AuditLogEntry = {
      timestamp: new Date().toISOString(),
      clientId: input.clientId ?? "local-stdio",
      agentId: input.agentId,
      projectId: input.projectId,
      workspaceId: input.workspaceId,
      tool: input.tool,
      argsHash: hashArgs(input.args),
      risk: input.risk,
      result: input.result,
      // The start of the error is enough to tell what failed; command output can hold anything.
      error: input.error && input.error.length > 500 ? `${input.error.slice(0, 500)}...` : input.error,
      approvalId: input.approvalId,
      rule: input.rule,
      bypass: input.bypass,
      mode: input.mode
    };
    await fs.appendFile(this.auditLogPath, `${JSON.stringify(entry)}\n`, "utf8");
  }

  async list(input: { limit?: number; result?: AuditLogEntry["result"]; risk?: RiskLevel; tool?: string; workspaceId?: string } = {}): Promise<AuditLogEntry[]> {
    const limit = input.limit ?? 100;
    const tool = input.tool ? exposedToolName(input.tool) : undefined;
    try {
      const raw = await fs.readFile(this.auditLogPath, "utf8");
      return raw
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(parseAuditLogLine)
        .filter((entry) => entry !== undefined)
        .map((entry) => ({ ...entry, tool: exposedToolName(entry.tool) }))
        .filter((entry) => (input.result ? entry.result === input.result : true))
        .filter((entry) => (input.risk ? entry.risk === input.risk : true))
        .filter((entry) => (tool ? entry.tool.includes(tool) : true))
        .filter((entry) => (input.workspaceId ? entry.workspaceId === input.workspaceId : true))
        .slice(-limit)
        .reverse();
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) return [];
      throw error;
    }
  }
}

// Older entries stored internal names like browser.manage.
function exposedToolName(name: string): string {
  return name.replaceAll(".", "_");
}

function parseAuditLogLine(line: string): AuditLogEntry | undefined {
  const parsed = auditLogEntrySchema.safeParse(JSON.parse(line));
  return parsed.success ? parsed.data : undefined;
}

function hasErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && Reflect.get(error, "code") === code;
}

export function hashArgs(args: unknown): string {
  const json = JSON.stringify(args ?? {});
  return `sha256:${crypto.createHash("sha256").update(json).digest("hex")}`;
}
