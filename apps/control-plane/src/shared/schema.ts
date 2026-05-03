import { createInsertSchema, createSelectSchema } from "drizzle-zod";
import { sql } from "drizzle-orm";
import { sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { z } from "zod/v4";

export const runtimeStatusSchema = z.enum(["provisioned", "error", "revoked"]);
export const runtimeRegistrationActiveSlugIndexName = "runtime_registrations_slug_active_idx";

export const runtimeRegistrations = sqliteTable(
  "runtime_registrations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    slug: text("slug").notNull(),
    hostname: text("hostname").notNull(),
    publicUrl: text("public_url").notNull(),
    tunnelId: text("tunnel_id").notNull(),
    tunnelName: text("tunnel_name").notNull(),
    tunnelTarget: text("tunnel_target").notNull(),
    tunnelToken: text("tunnel_token").notNull(),
    dnsRecordId: text("dns_record_id"),
    localService: text("local_service").notNull(),
    status: text("status").$type<z.infer<typeof runtimeStatusSchema>>().notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    lastTokenRotatedAt: text("last_token_rotated_at"),
    lastError: text("last_error")
  },
  (table) => [uniqueIndex(runtimeRegistrationActiveSlugIndexName).on(table.slug).where(sql`${table.status} != 'revoked'`)]
);

export const runtimeRegistrationRecordSchema = createSelectSchema(runtimeRegistrations, {
  status: runtimeStatusSchema
});

export const newRuntimeRegistrationRecordSchema = createInsertSchema(runtimeRegistrations, {
  status: runtimeStatusSchema
});

export type RuntimeRegistrationRecord = typeof runtimeRegistrations.$inferSelect;
export type NewRuntimeRegistrationRecord = typeof runtimeRegistrations.$inferInsert;
