import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { AuditLogEntry, RiskLevel } from "@vynodea/shared";

export class AuditLogger {
  constructor(private readonly auditLogPath: string) {}

  async record(input: Omit<AuditLogEntry, "timestamp" | "argsHash" | "clientId"> & { args: unknown; clientId?: string }): Promise<void> {
    await fs.mkdir(path.dirname(this.auditLogPath), { recursive: true });
    const entry: AuditLogEntry = {
      timestamp: new Date().toISOString(),
      clientId: input.clientId ?? "local-stdio",
      projectId: input.projectId,
      workspaceId: input.workspaceId,
      tool: input.tool,
      argsHash: hashArgs(input.args),
      risk: input.risk,
      result: input.result,
      error: input.error,
      approvalId: input.approvalId
    };
    await fs.appendFile(this.auditLogPath, `${JSON.stringify(entry)}\n`, "utf8");
  }

  async list(input: { limit?: number } = {}): Promise<AuditLogEntry[]> {
    const limit = input.limit ?? 100;
    try {
      const raw = await fs.readFile(this.auditLogPath, "utf8");
      return raw
        .trim()
        .split("\n")
        .filter(Boolean)
        .slice(-limit)
        .map((line) => JSON.parse(line) as AuditLogEntry)
        .reverse();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }
}

export function hashArgs(args: unknown): string {
  const json = JSON.stringify(args ?? {});
  return `sha256:${crypto.createHash("sha256").update(json).digest("hex")}`;
}

export function riskForTool(tool: string): RiskLevel {
  if (tool.startsWith("exec.")) return "medium";
  if (tool === "fs.write" || tool === "fs.patch" || tool === "fs.apply_patch") return "medium";
  return "safe";
}
