// SPDX-License-Identifier: Apache-2.0
import { PolicyDeniedError, type BypassGrant, type Workspace } from "@vynodea/shared";
import type { RuntimeController } from "../runtimeController.js";
import { currentActor } from "../actorContext.js";
import { AuditLogger } from "../../audit/auditLogger.js";
import { loadApprovalSettings, verifyApprovalPassword } from "../../policy/approvalSettings.js";
import { assertNotRoot, grantActive, runtimeBypassGrant, setRuntimeBypass } from "../../policy/permissions.js";
import { z } from "zod";
import os from "node:os";

const KEEP_DEFAULTS_KEY = "keep_default_denies";
const LOCK_KEY = "bypass_lock";

export interface BypassLock {
  by: string;
  at: string;
  reason?: string;
}

const lockSchema = z.object({ by: z.string(), at: z.string(), reason: z.string().optional() });

export class BypassManager {
  private readonly audit: AuditLogger;
  private readonly reported = new Set<string>();

  constructor(private readonly controller: RuntimeController) {
    this.audit = new AuditLogger(controller.config.auditLogPath);
  }

  async enable(input: { workspaceId?: string; forMs?: number; password: string }): Promise<Workspace> {
    this.assertUser(input.password);
    await this.assertUnlocked();
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    workspace.bypassGrant = grant(input.forMs);
    await this.controller.store.write(state);
    await this.record("bypass_on", workspace.id, { until: workspace.bypassGrant.until ?? null });
    this.controller.logger.warn("Bypass turned on", { workspaceId: workspace.id, until: workspace.bypassGrant.until });
    return workspace;
  }

  async disable(input: { workspaceId?: string }): Promise<Workspace> {
    this.assertOperator();
    const state = await this.controller.store.read();
    const workspace = this.controller.workspace.findWorkspace(state, input.workspaceId);
    if (!workspace.bypassGrant) return workspace;
    workspace.bypassGrant = undefined;
    await this.controller.store.write(state);
    await this.record("bypass_off", workspace.id, {});
    return workspace;
  }

  // Expiry already takes effect through grantActive; this clears the stale grant and logs it once.
  async sweep(workspace: Workspace): Promise<void> {
    if (!workspace.bypassGrant || grantActive(workspace.bypassGrant)) return;
    const state = await this.controller.store.read();
    const stored = state.workspaces.find((item) => item.id === workspace.id);
    workspace.bypassGrant = undefined;
    if (!stored?.bypassGrant) return;
    stored.bypassGrant = undefined;
    await this.controller.store.write(state);
    await this.record("bypass_expired", workspace.id, {});
  }

  async enableRuntime(input: { forMs?: number; password: string }): Promise<BypassGrant> {
    this.assertUser(input.password);
    await this.assertUnlocked();
    const value = grant(input.forMs);
    setRuntimeBypass(value);
    await this.record("bypass_on", undefined, { scope: "runtime", until: value.until ?? null });
    this.controller.logger.warn("Bypass turned on for every workspace", { until: value.until });
    return value;
  }

  runtimeGrant(): BypassGrant | undefined {
    return runtimeBypassGrant();
  }

  // Reports settings that fail their signature. Each problem goes to the audit log once per process.
  async integrity(): Promise<{ ok: boolean; problems: string[] }> {
    await this.controller.store.read();
    const problems: string[] = [];
    if (this.controller.store.policyTampered()) {
      problems.push("Permission settings were changed outside Vynodea. Every workspace is read-only with bypass off, and apps connected over OAuth can't use any workspace, until you check them and run `vynodea permissions reseal`.");
    }
    const rules = await this.controller.permissions.rulesProblem();
    if (rules) problems.push(rules);
    if (loadApprovalSettings(this.controller.config).tampered) {
      problems.push("Approval settings were changed outside Vynodea. The strict preset applies and nobody can answer approvals until you run `vynodea onboard` again.");
    }
    for (const problem of problems) {
      if (this.reported.has(problem)) continue;
      this.reported.add(problem);
      this.controller.logger.error("Policy signature mismatch", { problem });
      await this.audit.record({ tool: "policy_tampered", args: {}, risk: "high", result: "denied", error: problem, clientId: "runtime" });
    }
    return { ok: problems.length === 0, problems };
  }

  async reseal(password: string): Promise<void> {
    this.assertOperator();
    if (!verifyApprovalPassword(this.controller.config, password)) throw new PolicyDeniedError("Incorrect approval password.");
    await this.controller.permissions.resealRules();
    await this.controller.store.reseal();
    this.reported.clear();
    await this.record("policy_resealed", undefined, {});
  }

  async lockState(): Promise<BypassLock | undefined> {
    const raw = await this.controller.store.getSetting(LOCK_KEY);
    return raw ? lockSchema.catch({ by: "unknown", at: "" }).parse(JSON.parse(raw)) : undefined;
  }

  // Like Claude Code's disableBypassPermissionsMode: while set, nothing can turn bypass on.
  async lock(input: { password: string; source: string }): Promise<BypassLock> {
    this.assertUser(input.password);
    const lock = { by: `${os.userInfo().username} (${input.source})`, at: new Date().toISOString() };
    await this.controller.store.setSetting(LOCK_KEY, JSON.stringify(lock));
    await this.record("bypass_lock", undefined, { by: lock.by });
    return lock;
  }

  async unlock(input: { password: string }): Promise<void> {
    this.assertUser(input.password);
    if (this.controller.store.policyTampered()) {
      throw new PolicyDeniedError("Settings were changed outside Vynodea. Check them, then run `vynodea permissions reseal` before unlocking.");
    }
    await this.controller.store.setSetting(LOCK_KEY, undefined);
    await this.record("bypass_unlock", undefined, {});
  }

  private async assertUnlocked(): Promise<void> {
    const lock = await this.lockState();
    if (!lock) return;
    const reason = lock.reason ? ` ${lock.reason}` : "";
    const since = lock.at && Date.parse(lock.at) > 0 ? ` since ${lock.at}` : "";
    throw new PolicyDeniedError(`Bypass is locked by ${lock.by}${since}.${reason} To remove the lock, run \`vynodea permissions unlock-bypass\` (needs the approval password).`);
  }

  async keepDefaultDenies(): Promise<boolean> {
    return (await this.controller.store.getSetting(KEEP_DEFAULTS_KEY)) !== "false";
  }

  async setKeepDefaultDenies(keep: boolean): Promise<boolean> {
    this.assertOperator();
    await this.controller.store.setSetting(KEEP_DEFAULTS_KEY, String(keep));
    return keep;
  }

  private assertOperator(): void {
    if (currentActor().kind !== "operator") {
      throw new PolicyDeniedError("Only the user can change bypass, from the Vynodea CLI or dashboard.", "BYPASS_USER_ONLY");
    }
  }

  private assertUser(password: string): void {
    this.assertOperator();
    assertNotRoot("Bypass");
    if (!loadApprovalSettings(this.controller.config).passwordSet) {
      throw new PolicyDeniedError("Set an approval password first with `vynodea onboard`.");
    }
    if (!verifyApprovalPassword(this.controller.config, password)) throw new PolicyDeniedError("Incorrect approval password.");
  }

  private async record(tool: string, workspaceId: string | undefined, args: Record<string, string | null>): Promise<void> {
    await this.audit.record({ tool, args, workspaceId, risk: "high", result: "success", clientId: "operator" });
  }
}

function grant(forMs: number | undefined): BypassGrant {
  const since = new Date();
  return { since: since.toISOString(), until: forMs ? new Date(since.getTime() + forMs).toISOString() : undefined };
}
