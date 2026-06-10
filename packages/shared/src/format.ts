// SPDX-License-Identifier: Apache-2.0
/**
 * Format a byte count into a human-readable string (e.g., "1.5 MB").
 */
export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let amount = bytes;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit += 1;
  }
  return `${amount.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

/**
 * Extract a human-readable error message from an unknown error value.
 */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Single-responsibility error matcher: each rule decides whether it
 * applies to a raw error string and, if so, produces a friendly message.
 * Extend the registry array to add new patterns without touching
 * friendlyErrorMessage itself (Open/Closed Principle).
 */
export interface ErrorMatcher {
  /** Returns true when this rule should handle the raw error message. */
  matches(raw: string): boolean;
  /** Produces a user-friendly message. `raw` is guaranteed to have matched. */
  format(raw: string, context?: string): string;
}

const DEFAULT_MATCHERS: readonly ErrorMatcher[] = [
  // ── Network / connectivity ──
  {
    matches: (raw) => ["fetch failed", "ECONNREFUSED", "ENOTFOUND"].some((s) => raw.includes(s)),
    format: (_, ctx) => ctx ? `Could not connect to ${ctx}.` : "Could not connect to the server. Is it running?",
  },
  {
    matches: (raw) => ["Failed to fetch", "NetworkError"].some((s) => raw.includes(s)),
    format: () => "Network request failed. Check your connection.",
  },
  // ── HTTP status hints ──
  {
    matches: (raw) => ["401", "Unauthorized"].some((s) => raw.includes(s)),
    format: () => "Authentication required. Please sign in.",
  },
  {
    matches: (raw) => ["403", "Forbidden"].some((s) => raw.includes(s)),
    format: () => "You don't have permission to do that.",
  },
  {
    matches: (raw) => ["404", "Not Found"].some((s) => raw.includes(s)),
    format: () => "The requested resource was not found.",
  },
  {
    matches: (raw) => ["409", "Conflict"].some((s) => raw.includes(s)),
    format: () => "This action conflicts with the current state.",
  },
  {
    matches: (raw) => ["429", "Too Many Requests"].some((s) => raw.includes(s)),
    format: () => "Too many requests. Please try again shortly.",
  },
  {
    matches: (raw) => ["500", "Internal Server Error"].some((s) => raw.includes(s)),
    format: () => "The server encountered an error. Please try again.",
  },
  // ── Policy / permissions (pass through — already user-friendly) ──
  {
    matches: (raw) => ["Network policy", "Path traversal", "Absolute paths", "Unsafe"].some((s) => raw.includes(s)),
    format: (raw) => raw,
  },
  // ── Workspace / resource ──
  {
    matches: (raw) => raw.includes("Workspace not found"),
    format: () => "Workspace not found.",
  },
  {
    matches: (raw) => raw.includes("not running"),
    format: () => "The workspace is not running. Start it first.",
  },
  {
    matches: (raw) => ["Docker", "docker daemon", "Is the docker daemon"].some((s) => raw.includes(s)),
    format: () => "Docker is not available. Check that Docker is running.",
  },
];

/**
 * Convert a raw error into a user-friendly message suitable for toasts.
 *
 * Uses an extensible registry of ErrorMatcher rules (Open/Closed Principle):
 * add new patterns to DEFAULT_MATCHERS without modifying this function.
 *
 * Dependency Inversion: callers depend on this single abstraction rather
 * than on raw errorMessage() calls sprinkled throughout the codebase.
 */
export function friendlyErrorMessage(
  error: unknown,
  context?: string,
  matchers: readonly ErrorMatcher[] = DEFAULT_MATCHERS
): string {
  const raw = errorMessage(error);
  for (const m of matchers) {
    if (m.matches(raw)) return m.format(raw, context);
  }
  // Fallback — return raw message if it looks user-friendly, otherwise generic
  if (raw.length > 0 && raw.length < 120 && !raw.includes("Error:") && !raw.includes("{")) {
    return raw;
  }
  return context ? `An error occurred while accessing ${context}.` : "An unexpected error occurred.";
}

/**
 * Pluralize a word based on count (e.g., "1 workspace" vs "3 workspaces").
 */
export function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

/**
 * Format a date value into a locale string, with fallback for invalid dates.
 */
export function formatDate(value: unknown): string {
  if (!value) return "Not available yet";
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

/**
 * Format a relative time string (e.g., "5m ago", "2h ago").
 */
export function relativeTime(value: string | undefined): string {
  if (!value) return "never";
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return "unknown";
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}
