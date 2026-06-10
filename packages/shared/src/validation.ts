// SPDX-License-Identifier: Apache-2.0
/**
 * Canonical slug validation regex. Used for runtime slugs, workspace slugs, etc.
 * Rules: 3-63 chars, lowercase alphanumeric + hyphens, must start/end with alphanumeric.
 */
export const SLUG_REGEX = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/;

/**
 * Validate a slug string. Returns true if valid.
 */
export function isValidSlug(slug: string): boolean {
  return SLUG_REGEX.test(slug);
}

/**
 * Reserved slugs that cannot be used for runtimes.
 */
export const RESERVED_SLUGS = new Set([
  "admin", "api", "app", "auth", "blog", "cdn", "dashboard", "docs",
  "email", "ftp", "help", "mail", "mcp", "oauth", "rt", "ssh",
  "status", "support", "www"
]);

/**
 * Check if a slug is reserved.
 */
export function isReservedSlug(slug: string): boolean {
  return RESERVED_SLUGS.has(slug);
}
