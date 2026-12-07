// SPDX-License-Identifier: Apache-2.0
export const SLUG_REGEX = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])?$/;

export function isValidSlug(slug: string): boolean {
  return SLUG_REGEX.test(slug);
}

export const RESERVED_SLUGS = new Set([
  "admin", "api", "app", "auth", "blog", "cdn", "dashboard", "docs",
  "email", "ftp", "help", "mail", "mcp", "oauth", "rt", "ssh",
  "status", "support", "www"
]);

export function isReservedSlug(slug: string): boolean {
  return RESERVED_SLUGS.has(slug);
}
