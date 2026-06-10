// SPDX-License-Identifier: Apache-2.0
import { newRuntimeRegistrationRecordSchema, runtimeRegistrationRecordSchema, type NewRuntimeRegistrationRecord, type RuntimeRegistrationRecord } from "./schema.js";
import type { RuntimeRegistration } from "./types.js";

export function runtimeFromRecord(record: RuntimeRegistrationRecord): RuntimeRegistration {
  const parsed = runtimeRegistrationRecordSchema.parse(record);
  return {
    id: parsed.id,
    userId: parsed.userId,
    slug: parsed.slug,
    hostname: parsed.hostname,
    publicUrl: parsed.publicUrl,
    connectorTokenHash: parsed.connectorTokenHash,
    targetUrl: parsed.targetUrl ?? undefined,
    targetUpdatedAt: parsed.targetUpdatedAt ?? undefined,
    localService: parsed.localService,
    status: parsed.status,
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt,
    lastError: parsed.lastError ?? undefined
  };
}

export function runtimeToRecord(runtime: RuntimeRegistration): NewRuntimeRegistrationRecord {
  return newRuntimeRegistrationRecordSchema.parse({
    id: runtime.id,
    userId: runtime.userId,
    slug: runtime.slug,
    hostname: runtime.hostname,
    publicUrl: runtime.publicUrl,
    connectorTokenHash: runtime.connectorTokenHash,
    targetUrl: runtime.targetUrl ?? null,
    targetUpdatedAt: runtime.targetUpdatedAt ?? null,
    localService: runtime.localService,
    status: runtime.status,
    createdAt: runtime.createdAt,
    updatedAt: runtime.updatedAt,
    lastError: runtime.lastError ?? null
  });
}
