// SPDX-License-Identifier: Apache-2.0

export interface RateLimiter {
  limit(key: string): Promise<boolean>;
}

export interface ControlPlaneRateLimiters {
  auth: RateLimiter;
  oauthRegister: RateLimiter;
  oauthToken: RateLimiter;
  connectorTarget: RateLimiter;
  runtimeHealth: RateLimiter;
  runtimeMcp: RateLimiter;
}

export const rateLimitPolicies = {
  auth: { limit: 10, periodSeconds: 60 },
  oauthRegister: { limit: 10, periodSeconds: 60 },
  oauthToken: { limit: 30, periodSeconds: 60 },
  connectorTarget: { limit: 10, periodSeconds: 60 },
  runtimeHealth: { limit: 120, periodSeconds: 60 },
  runtimeMcp: { limit: 1000, periodSeconds: 10 }
} as const satisfies Record<keyof ControlPlaneRateLimiters, { limit: number; periodSeconds: number }>;

export class MemoryRateLimiter implements RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number
  ) {}

  async limit(key: string): Promise<boolean> {
    const now = Date.now();
    const entry = this.windows.get(key);
    if (!entry || now >= entry.resetAt) {
      if (this.windows.size > 10_000) this.prune(now);
      this.windows.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }
    if (entry.count >= this.maxRequests) return false;
    entry.count += 1;
    return true;
  }

  private prune(now: number): void {
    for (const [key, entry] of this.windows) {
      if (now >= entry.resetAt) this.windows.delete(key);
    }
  }
}

export function memoryRateLimiters(): ControlPlaneRateLimiters {
  const make = (policy: { limit: number; periodSeconds: number }) => new MemoryRateLimiter(policy.limit, policy.periodSeconds * 1000);
  return {
    auth: make(rateLimitPolicies.auth),
    oauthRegister: make(rateLimitPolicies.oauthRegister),
    oauthToken: make(rateLimitPolicies.oauthToken),
    connectorTarget: make(rateLimitPolicies.connectorTarget),
    runtimeHealth: make(rateLimitPolicies.runtimeHealth),
    runtimeMcp: make(rateLimitPolicies.runtimeMcp)
  };
}
