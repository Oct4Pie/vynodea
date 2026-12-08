// SPDX-License-Identifier: Apache-2.0
import { z } from "zod/v4";
import { defineRoute } from "./http.js";
import { runtimeStatusSchema } from "./remote.js";

export const ADMIN_PAGE_SIZE = 50;

const okSchema = z.object({ ok: z.literal(true) });

export const serviceSettingsSchema = z.object({
  signupsOpen: z.boolean(),
  relayPaused: z.boolean(),
  // null means the deploy default (VYNODEA_MAX_RUNTIMES_PER_USER, 5 if unset).
  maxRuntimesPerUser: z.number().int().min(1).max(100).nullable()
});

export const adminUserSchema = z.object({
  id: z.string(),
  email: z.string().optional(),
  name: z.string(),
  createdAt: z.string(),
  emailVerified: z.boolean(),
  termsAcceptedAt: z.string().optional(),
  runtimes: z.number(),
  lastActiveAt: z.string().optional(),
  suspendedAt: z.string().optional(),
  suspensionReason: z.string().optional()
});

export const adminRuntimeSchema = z.object({
  id: z.string(),
  slug: z.string(),
  publicUrl: z.string(),
  userId: z.string(),
  ownerEmail: z.string().optional(),
  status: runtimeStatusSchema,
  lastSeenAt: z.string().optional(),
  createdAt: z.string(),
  requestsToday: z.number(),
  requestsWeek: z.number()
});

export const adminAuditEntrySchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  adminEmail: z.string(),
  action: z.string(),
  target: z.string(),
  reason: z.string().optional()
});

export const adminOverviewSchema = z.object({
  users: z.number(),
  runtimes: z.number(),
  connectedRuntimes: z.number(),
  requestsToday: z.number(),
  requestsWeek: z.number(),
  settings: serviceSettingsSchema,
  audit: z.array(adminAuditEntrySchema)
});

export const adminListQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  offset: z.coerce.number().int().min(0).default(0)
});

const pageOf = <T extends z.ZodType>(item: T) => z.object({ items: z.array(item), total: z.number() });

export const adminRoutes = {
  overview: defineRoute({ method: "GET", path: "/api/admin/overview", response: adminOverviewSchema }),
  users: defineRoute({ method: "GET", path: "/api/admin/users", query: adminListQuerySchema, response: pageOf(adminUserSchema) }),
  runtimes: defineRoute({ method: "GET", path: "/api/admin/runtimes", query: adminListQuerySchema, response: pageOf(adminRuntimeSchema) }),
  suspendUser: defineRoute({
    method: "POST",
    path: "/api/admin/users/:id/suspend",
    body: z.object({ reason: z.string().trim().min(1).max(500) }),
    response: okSchema
  }),
  unsuspendUser: defineRoute({ method: "POST", path: "/api/admin/users/:id/unsuspend", response: okSchema }),
  revokeSessions: defineRoute({ method: "POST", path: "/api/admin/users/:id/revoke-sessions", response: okSchema }),
  disconnectRuntime: defineRoute({ method: "POST", path: "/api/admin/runtimes/:id/disconnect", response: okSchema }),
  deleteRuntime: defineRoute({ method: "POST", path: "/api/admin/runtimes/:id/delete", response: okSchema }),
  updateSettings: defineRoute({ method: "POST", path: "/api/admin/settings", body: serviceSettingsSchema.partial(), response: serviceSettingsSchema })
} as const;

export type ServiceSettings = z.output<typeof serviceSettingsSchema>;
export type AdminUser = z.output<typeof adminUserSchema>;
export type AdminRuntime = z.output<typeof adminRuntimeSchema>;
export type AdminAuditEntry = z.output<typeof adminAuditEntrySchema>;
export type AdminOverview = z.output<typeof adminOverviewSchema>;
