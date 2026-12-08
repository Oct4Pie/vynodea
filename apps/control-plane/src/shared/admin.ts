// SPDX-License-Identifier: Apache-2.0
import { ADMIN_PAGE_SIZE, CONNECTOR_STALE_AFTER_MS, generateId, type AdminOverview } from "@vynodea/shared";
import { badRequest, notFound, type ControlPlaneService } from "./controlPlane.js";
import type { AdminRepository, AuthRepository, RuntimeRepository } from "./repository.js";
import type { AdminRuntime, AdminUser, ControlPlaneUser, ServiceSettings } from "./types.js";

const AUDIT_LOG_LIMIT = 50;
const DAY_MS = 24 * 60 * 60 * 1000;

export const defaultServiceSettings: ServiceSettings = { signupsOpen: true, relayPaused: false, maxRuntimesPerUser: null };

const settingKeys = { signupsOpen: "signups_open", relayPaused: "relay_paused", maxRuntimesPerUser: "max_runtimes_per_user" } as const;

export function settingsFromRows(rows: Array<{ key: string; value: string }>): ServiceSettings {
  const values = new Map(rows.map((row) => [row.key, row.value]));
  const flag = (key: string, fallback: boolean) => (values.has(key) ? values.get(key) === "true" : fallback);
  const limit = Number(values.get(settingKeys.maxRuntimesPerUser));
  return {
    signupsOpen: flag(settingKeys.signupsOpen, defaultServiceSettings.signupsOpen),
    relayPaused: flag(settingKeys.relayPaused, defaultServiceSettings.relayPaused),
    maxRuntimesPerUser: Number.isInteger(limit) && limit > 0 ? limit : null
  };
}

export function settingsToRows(settings: ServiceSettings): Array<{ key: string; value: string }> {
  return [
    { key: settingKeys.signupsOpen, value: String(settings.signupsOpen) },
    { key: settingKeys.relayPaused, value: String(settings.relayPaused) },
    { key: settingKeys.maxRuntimesPerUser, value: settings.maxRuntimesPerUser === null ? "" : String(settings.maxRuntimesPerUser) }
  ];
}

export function usageDay(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export function usageWindow(now = new Date()): { today: string; weekStart: string } {
  return { today: usageDay(now), weekStart: usageDay(new Date(now.getTime() - 6 * DAY_MS)) };
}

export function daysAgo(days: number, now = new Date()): string {
  return usageDay(new Date(now.getTime() - days * DAY_MS));
}

export class ControlPlaneAdminService {
  constructor(
    private readonly repository: AdminRepository & AuthRepository & RuntimeRepository,
    private readonly service: ControlPlaneService
  ) {}

  async overview(): Promise<AdminOverview> {
    const now = new Date();
    const counts = await this.repository.adminCounts({
      ...usageWindow(now),
      connectedSince: new Date(now.getTime() - CONNECTOR_STALE_AFTER_MS).toISOString()
    });
    return {
      ...counts,
      settings: await this.repository.getServiceSettings(),
      audit: await this.repository.listAdminAuditEntries(AUDIT_LOG_LIMIT)
    };
  }

  listUsers(query: { q?: string; offset: number }): Promise<{ items: AdminUser[]; total: number }> {
    return this.repository.listUsersForAdmin({ search: query.q?.toLowerCase() || undefined, offset: query.offset, limit: ADMIN_PAGE_SIZE });
  }

  listRuntimes(query: { q?: string; offset: number }): Promise<{ items: AdminRuntime[]; total: number }> {
    return this.repository.listRuntimesForAdmin({
      search: query.q?.toLowerCase() || undefined,
      offset: query.offset,
      limit: ADMIN_PAGE_SIZE,
      ...usageWindow()
    });
  }

  async suspendUser(admin: ControlPlaneUser, userId: string, reason: string): Promise<void> {
    const user = await this.requireUser(userId);
    if (user.id === admin.id) throw badRequest("You cannot suspend your own account.");
    if (user.suspendedAt) throw badRequest("User is already suspended.");
    const now = new Date().toISOString();
    await this.repository.updateUserSuspension(user.id, { suspendedAt: now, reason }, now);
    await this.repository.deleteSessionsForUser(user.id);
    await this.audit(admin, "user.suspend", userLabel(user), reason);
  }

  async unsuspendUser(admin: ControlPlaneUser, userId: string): Promise<void> {
    const user = await this.requireUser(userId);
    if (!user.suspendedAt) throw badRequest("User is not suspended.");
    await this.repository.updateUserSuspension(user.id, undefined, new Date().toISOString());
    await this.audit(admin, "user.unsuspend", userLabel(user));
  }

  async revokeSessions(admin: ControlPlaneUser, userId: string): Promise<void> {
    const user = await this.requireUser(userId);
    await this.repository.deleteSessionsForUser(user.id);
    await this.audit(admin, "user.revoke_sessions", userLabel(user));
  }

  async disconnectRuntime(admin: ControlPlaneUser, runtimeId: string): Promise<void> {
    const runtime = await this.requireRuntime(runtimeId);
    const now = new Date().toISOString();
    await this.repository.revokeRuntimeConnectorTokens(runtime.id, now);
    await this.repository.updateRuntime({
      ...runtime,
      connectorTokenHash: "",
      status: "reserved",
      targetUrl: undefined,
      targetUpdatedAt: undefined,
      lastError: "Disconnected by an admin. Run `vynodea remote login` to reconnect.",
      updatedAt: now
    });
    await this.audit(admin, "runtime.disconnect", runtime.slug);
  }

  async deleteRuntime(admin: ControlPlaneUser, runtimeId: string): Promise<void> {
    const runtime = await this.requireRuntime(runtimeId);
    await this.service.revokeRuntime(runtime.userId, runtime.id);
    await this.audit(admin, "runtime.delete", runtime.slug);
  }

  async updateSettings(admin: ControlPlaneUser, patch: Partial<ServiceSettings>): Promise<ServiceSettings> {
    const next = { ...(await this.repository.getServiceSettings()), ...patch };
    await this.repository.setServiceSettings(next, new Date().toISOString());
    const target = Object.entries(patch)
      .map(([key, value]) => `${key}=${String(value)}`)
      .join(", ");
    await this.audit(admin, "settings.update", target || "none");
    return next;
  }

  private async requireUser(userId: string): Promise<ControlPlaneUser> {
    const user = await this.repository.findUserById(userId);
    if (!user) throw notFound("User not found.");
    return user;
  }

  private async requireRuntime(runtimeId: string) {
    const runtime = await this.repository.findRuntimeById(runtimeId);
    if (!runtime || runtime.status === "revoked") throw notFound("Runtime not found.");
    return runtime;
  }

  private async audit(admin: ControlPlaneUser, action: string, target: string, reason?: string): Promise<void> {
    await this.repository.createAdminAuditEntry({
      id: generateId("audit"),
      createdAt: new Date().toISOString(),
      adminEmail: admin.email ?? admin.id,
      action,
      target,
      reason
    });
  }
}

function userLabel(user: ControlPlaneUser): string {
  return user.email ?? user.id;
}
