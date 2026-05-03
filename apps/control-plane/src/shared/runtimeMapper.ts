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
    tunnelId: parsed.tunnelId,
    tunnelName: parsed.tunnelName,
    tunnelTarget: parsed.tunnelTarget,
    tunnelToken: parsed.tunnelToken,
    dnsRecordId: parsed.dnsRecordId ?? undefined,
    localService: parsed.localService,
    status: parsed.status,
    createdAt: parsed.createdAt,
    updatedAt: parsed.updatedAt,
    lastTokenRotatedAt: parsed.lastTokenRotatedAt ?? undefined,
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
    tunnelId: runtime.tunnelId,
    tunnelName: runtime.tunnelName,
    tunnelTarget: runtime.tunnelTarget,
    tunnelToken: runtime.tunnelToken,
    dnsRecordId: runtime.dnsRecordId ?? null,
    localService: runtime.localService,
    status: runtime.status,
    createdAt: runtime.createdAt,
    updatedAt: runtime.updatedAt,
    lastTokenRotatedAt: runtime.lastTokenRotatedAt ?? null,
    lastError: runtime.lastError ?? null
  });
}
