// SPDX-License-Identifier: Apache-2.0
import type { AuthRepository, McpOAuthPruneResult, McpOAuthRepository } from "./repository.js";

export const UNUSED_OAUTH_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;

export async function pruneExpiredState(
  repository: McpOAuthRepository & Pick<AuthRepository, "pruneEmailTokens">,
  now = new Date()
): Promise<McpOAuthPruneResult & { emailTokens: number }> {
  const oauth = await repository.pruneMcpOAuthState({
    now: now.toISOString(),
    unusedClientCreatedBefore: new Date(now.getTime() - UNUSED_OAUTH_CLIENT_TTL_MS).toISOString()
  });
  return { ...oauth, emailTokens: await repository.pruneEmailTokens(now.toISOString()) };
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
