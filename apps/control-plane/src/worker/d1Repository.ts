import { and, desc, eq, ne, or } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { RuntimeRepository } from "../shared/repository.js";
import { runtimeRegistrations } from "../shared/schema.js";
import { runtimeFromRecord, runtimeToRecord } from "../shared/runtimeMapper.js";
import type { RuntimeRegistration } from "../shared/types.js";

export class D1RuntimeRepository implements RuntimeRepository {
  private readonly db;

  constructor(database: D1Database) {
    this.db = drizzle(database);
  }

  async listRuntimes(): Promise<RuntimeRegistration[]> {
    const rows = await this.db.select().from(runtimeRegistrations).orderBy(desc(runtimeRegistrations.createdAt));
    return rows.map(runtimeFromRecord);
  }

  async findRuntime(runtimeIdOrSlug: string): Promise<RuntimeRegistration | undefined> {
    const [row] = await this.db
      .select()
      .from(runtimeRegistrations)
      .where(or(eq(runtimeRegistrations.id, runtimeIdOrSlug), eq(runtimeRegistrations.slug, runtimeIdOrSlug)))
      .limit(1);
    return row ? runtimeFromRecord(row) : undefined;
  }

  async findActiveRuntimeBySlug(slug: string): Promise<RuntimeRegistration | undefined> {
    const [row] = await this.db
      .select()
      .from(runtimeRegistrations)
      .where(and(eq(runtimeRegistrations.slug, slug), ne(runtimeRegistrations.status, "revoked")))
      .limit(1);
    return row ? runtimeFromRecord(row) : undefined;
  }

  async createRuntime(runtime: RuntimeRegistration): Promise<void> {
    await this.db.insert(runtimeRegistrations).values(runtimeToRecord(runtime));
  }

  async updateRuntime(runtime: RuntimeRegistration): Promise<void> {
    await this.db.update(runtimeRegistrations).set(runtimeToRecord(runtime)).where(eq(runtimeRegistrations.id, runtime.id));
  }
}
