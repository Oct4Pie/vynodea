// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import type { Approval, RiskLevel } from "./types.js";

export const APPROVAL_CATEGORIES = [
  "commands",
  "file_access",
  "file_delete",
  "git_discard",
  "host_access",
  "network",
  "workspace_delete",
  "snapshot_restore",
  "secrets"
] as const;

export type ApprovalCategory = (typeof APPROVAL_CATEGORIES)[number];

export const APPROVAL_ACTIONS = {
  "exec.run": "commands",
  "exec.start": "commands",
  "fs.read": "file_access",
  "fs.write": "file_access",
  "fs.delete": "file_delete",
  "git.restore": "git_discard",
  "git.stash_pop": "git_discard",
  "git.stash_drop": "git_discard",
  "workspace.create": "host_access",
  "workspace.setRuntimeProvider": "host_access",
  "workspace.openFolder": "host_access",
  "workspace.setPermissionMode": "host_access",
  "workspace.setApprovalMode": "host_access",
  "workspace.setAccessDirs": "host_access",
  "workspace.setNetworkPolicy": "network",
  "workspace.deleteWorkspace": "workspace_delete",
  "workspace.archiveWorkspace": "workspace_delete",
  "workspace.restoreSnapshot": "snapshot_restore",
  "workspace.restoreCheckpoint": "snapshot_restore",
  "secrets.set": "secrets",
  "secrets.delete": "secrets"
} as const satisfies Record<string, ApprovalCategory>;

export type ApprovalAction = keyof typeof APPROVAL_ACTIONS;

export const approvalActionSchema = z.enum(Object.keys(APPROVAL_ACTIONS) as [ApprovalAction, ...ApprovalAction[]]);

export const approvalCategoryLabels: Record<ApprovalCategory, { label: string; description: string }> = {
  commands: { label: "Commands", description: "Shell commands. The command risk level below decides which ones count." },
  file_access: { label: "File access", description: "Reads and edits that a rule or the workspace approval setting asks about." },
  file_delete: { label: "Recursive deletes", description: "Deleting directories inside a workspace." },
  git_discard: { label: "Discard git changes", description: "git restore, stash pop and stash drop." },
  host_access: { label: "Host access", description: "Opening folders on this machine and changing what agents may do there." },
  network: { label: "Network policy", description: "Loosening a workspace network policy." },
  workspace_delete: { label: "Delete workspaces", description: "Deleting or archiving a workspace." },
  snapshot_restore: { label: "Restore snapshots", description: "Replacing workspace files with a snapshot or checkpoint." },
  secrets: { label: "Secrets", description: "Setting or deleting workspace secrets." }
};

export const approvalPreferenceSchema = z.enum(["ask", "allow", "block"]);
export type ApprovalPreference = z.infer<typeof approvalPreferenceSchema>;

export const commandThresholdSchema = z.enum(["medium", "high", "blocked"]);
export type CommandThreshold = z.infer<typeof commandThresholdSchema>;

// file_access was added later; settings saved before it existed still parse.
export const approvalCategoriesSchema = z.object({
  ...(Object.fromEntries(APPROVAL_CATEGORIES.map((category) => [category, approvalPreferenceSchema])) as Record<ApprovalCategory, typeof approvalPreferenceSchema>),
  file_access: approvalPreferenceSchema.default("ask")
});

export const approvalPolicySchema = z.object({
  enabled: z.boolean(),
  commandThreshold: commandThresholdSchema,
  categories: approvalCategoriesSchema,
  agentsMayRespond: z.boolean(),
  expiryMinutes: z.number().int().min(1).max(1440)
});

export type ApprovalPolicy = z.infer<typeof approvalPolicySchema>;

export const approvalPolicyPresets = {
  recommended: {
    enabled: true,
    commandThreshold: "high",
    categories: {
      commands: "ask",
      file_access: "ask",
      file_delete: "ask",
      git_discard: "ask",
      host_access: "ask",
      network: "ask",
      workspace_delete: "ask",
      snapshot_restore: "ask",
      secrets: "ask"
    },
    agentsMayRespond: false,
    expiryMinutes: 15
  },
  strict: {
    enabled: true,
    commandThreshold: "medium",
    categories: {
      commands: "ask",
      file_access: "ask",
      file_delete: "ask",
      git_discard: "ask",
      host_access: "block",
      network: "ask",
      workspace_delete: "ask",
      snapshot_restore: "ask",
      secrets: "ask"
    },
    agentsMayRespond: false,
    expiryMinutes: 10
  },
  relaxed: {
    enabled: true,
    commandThreshold: "blocked",
    categories: {
      commands: "ask",
      file_access: "ask",
      file_delete: "allow",
      git_discard: "allow",
      host_access: "ask",
      network: "ask",
      workspace_delete: "ask",
      snapshot_restore: "allow",
      secrets: "ask"
    },
    agentsMayRespond: false,
    expiryMinutes: 30
  }
} as const satisfies Record<string, ApprovalPolicy>;

export type ApprovalPolicyPreset = keyof typeof approvalPolicyPresets;

export const DEFAULT_APPROVAL_POLICY: ApprovalPolicy = approvalPolicyPresets.recommended;

export type ApprovalDecision = "allow" | "ask" | "deny";

const riskRank: Record<RiskLevel, number> = { safe: 0, medium: 1, high: 2, blocked: 3 };

export function decideApproval(policy: ApprovalPolicy, action: ApprovalAction, risk: RiskLevel): ApprovalDecision {
  if (!policy.enabled || risk === "safe") return "allow";
  const preference = policy.categories[APPROVAL_ACTIONS[action]];
  if (APPROVAL_ACTIONS[action] === "commands" && riskRank[risk] < riskRank[policy.commandThreshold]) return "allow";
  if (preference === "allow") return "allow";
  if (preference === "block") return "deny";
  return "ask";
}

export const onboardingStateSchema = z.object({
  completed: z.boolean(),
  completedAt: z.string().optional(),
  passwordSet: z.boolean(),
  policy: approvalPolicySchema
});

export type OnboardingState = z.infer<typeof onboardingStateSchema>;

export const completeOnboardingSchema = z.object({
  password: z.string().min(8).max(256),
  currentPassword: z.string().optional(),
  policy: approvalPolicySchema
});

export const updateApprovalPolicySchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8).max(256).optional(),
  policy: approvalPolicySchema
});

export const approvalResponseSchema = z.object({
  password: z.string().min(1),
  allowRoot: z.boolean().optional()
});

// One plain line for what an approval would allow, shared by the CLI and the dashboard.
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
    case "fs.read":
      return `Read ${value("path")}`;
    case "fs.write":
      return `Edit ${value("path")}`;
    case "fs.delete":
      return `Delete ${value("path")} and everything in it`;
    case "git.restore":
      return `Discard changes to ${value("path")}`;
    case "workspace.create":
      return `Create workspace ${value("name")} on the host`;
    case "workspace.openFolder":
      return `Open folder ${value("path")}`;
    case "workspace.setApprovalMode":
      return `Set approvals to ${value("approvalMode")}`;
    case "workspace.setAccessDirs":
      return `Allow extra folders: ${[...stringList(approval.request.readableDirs), ...stringList(approval.request.writableDirs)].join(", ")}`;
    case "workspace.restoreCheckpoint":
      return `Restore checkpoint ${value("checkpointId")}`;
    case "workspace.setRuntimeProvider":
      return `Move the workspace to the ${value("runtimeProvider")} runtime`;
    case "workspace.setPermissionMode":
      return `Set mode to ${value("permissionMode")}`;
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

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
