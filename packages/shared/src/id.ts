/**
 * Generate a prefixed unique ID (e.g., "ws_a1b2c3d4e5f6g7h8").
 */
export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
}
