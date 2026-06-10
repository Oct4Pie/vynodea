// SPDX-License-Identifier: Apache-2.0
import type { RiskLevel } from "@vynodea/shared";

const blockedPatterns = [
  /\bdocker\b/,
  /\bpodman\b/,
  /\bmount\b/,
  /\bnsenter\b/,
  /\bsudo\b/,
  /--privileged\b/,
  /\bnetwork\s+host\b/,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}/
];

const highPatterns = [
  /\brm\s+(-[rfRiIvV]*[rf][rfRiIvV]*|-.*\s+-.*)\s+(\/|\*|\.|\.\.|~)/,
  /\brm\s+(-[rfRiIvV]*[rf][rfRiIvV]*|-.*\s+-.*)\b/,
  /\bcurl\b.+\|\s*(sh|bash)\b/,
  /\bwget\b.+\|\s*(sh|bash)\b/,
  /\bgit\s+push\b/,
  /\bchmod\s+-R\s+777\b/,
  /\bgit\s+reset\s+--hard\b/,
  /\bgit\s+clean\s+-fd/
];

const mediumPatterns = [
  /\b(npm|pnpm|yarn)\s+(install|add|remove)\b/,
  /\b(pip|uv|poetry)\s+(install|add|remove)\b/,
  /\bcargo\s+add\b/,
  /\bgo\s+get\b/
];

export function classifyCommandRisk(command: string): RiskLevel {
  if (blockedPatterns.some((pattern) => pattern.test(command))) return "blocked";
  if (highPatterns.some((pattern) => pattern.test(command))) return "high";
  if (mediumPatterns.some((pattern) => pattern.test(command))) return "medium";
  return "safe";
}
