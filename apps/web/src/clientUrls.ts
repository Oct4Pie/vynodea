// SPDX-License-Identifier: Apache-2.0
import type { JsonRecord } from "./types.js";

export function localMcpUrl(summary: JsonRecord | null | undefined): string | null {
  return typeof summary?.runtime?.mcpUrl === "string" ? summary.runtime.mcpUrl : null;
}

export function remoteMcpUrl(summary: JsonRecord | null | undefined): string | null {
  const publicUrl = summary?.runtime?.publicUrl;
  if (typeof publicUrl !== "string" || !publicUrl.startsWith("https://")) return null;
  return `${publicUrl.replace(/\/$/, "")}/mcp`;
}

export function preferredClientUrl(summary: JsonRecord | null | undefined): string | null {
  return remoteMcpUrl(summary) || localMcpUrl(summary);
}
