import { getTableColumns } from "drizzle-orm";
import { runtimeRegistrations } from "./schema.js";

export function runtimeRegistrationMigrationSignature(): Array<{ name: string; notNull: boolean; primary: boolean }> {
  return Object.values(getTableColumns(runtimeRegistrations)).map((column) => ({
    name: column.name,
    notNull: column.notNull,
    primary: column.primary
  }));
}
