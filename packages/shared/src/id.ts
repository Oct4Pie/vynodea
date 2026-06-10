/**
 * Generate a prefixed unique ID (e.g., "ws_a1b2c3d4e5f6g7h8").
 */
export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}

/**
 * Single-responsibility utility: builds a consistent colon-delimited
 * action lock key used to deduplicate in-flight actions across both
 * dashboards and the MCP tool layer.
 *
 * Convention: `domain:entity:action:...ids`
 *   e.g. `"workspace:create:myProject"`
 *        `"runtime:abc123:configure"`
 *        `"process:stop:workspaceId:processId"`
 *
 * Empty / falsy parts are silently dropped so callers don't need guards.
 */
export function lockKey(...parts: unknown[]): string {
  return parts
    .map((p) => String(p ?? "").trim())
    .filter(Boolean)
    .join(":");
}
