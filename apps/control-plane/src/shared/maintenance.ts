// SPDX-License-Identifier: Apache-2.0
import { daysAgo } from "./admin.js";
import type { AuthRepository, McpOAuthPruneResult, McpOAuthRepository, RuntimeRepository, ServiceRepository } from "./repository.js";

export const UNUSED_OAUTH_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;
export const USAGE_RETENTION_DAYS = 90;

export async function pruneExpiredState(
  repository: McpOAuthRepository & Pick<AuthRepository, "pruneEmailTokens"> & Pick<ServiceRepository, "pruneRuntimeUsage"> & Pick<RuntimeRepository, "pruneSetupCodes">,
  now = new Date()
): Promise<McpOAuthPruneResult & { emailTokens: number; setupCodes: number; usageRows: number }> {
  const oauth = await repository.pruneMcpOAuthState({
    now: now.toISOString(),
    unusedClientCreatedBefore: new Date(now.getTime() - UNUSED_OAUTH_CLIENT_TTL_MS).toISOString()
  });
  return {
    ...oauth,
    emailTokens: await repository.pruneEmailTokens(now.toISOString()),
    setupCodes: await repository.pruneSetupCodes(now.toISOString()),
    usageRows: await repository.pruneRuntimeUsage(daysAgo(USAGE_RETENTION_DAYS, now))
  };
}

export function throttled(intervalMs: number, task: () => Promise<unknown>): () => Promise<void> {
  let lastRunAt = 0;
  return async () => {
    const now = Date.now();
    if (now - lastRunAt < intervalMs) return;
    lastRunAt = now;
    await task();
  };
}
