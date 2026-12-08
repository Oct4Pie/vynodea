// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PolicyDeniedError, type ApprovalMode, type PermissionMode, type PermissionRule, type RiskLevel, type RuleEffect, type RuleTool, type Workspace } from "@vynodea/shared";
import { classifyCommandRisk } from "./riskClassifier.js";

export const DEFAULT_RULES: Array<Omit<PermissionRule, "id">> = [
  { effect: "deny", tool: "exec", pattern: "sudo *" },
  { effect: "deny", tool: "exec", pattern: "git push --force*" },
  { effect: "deny", tool: "exec", pattern: "git push -f*" },
  { effect: "deny", tool: "exec", pattern: "git push * --force*" },
  { effect: "deny", tool: "exec", pattern: "git push * -f*" },
  { effect: "ask", tool: "exec", pattern: "git push*" },
  { effect: "ask", tool: "exec", pattern: "rm -rf *" },
  { effect: "ask", tool: "exec", pattern: "rm -fr *" }
];

export const SECRET_PATHS = [
  "~/.ssh/**",
  "~/.aws/**",
  "~/.gnupg/**",
  "~/.config/gh/**",
  "~/.netrc",
  "~/.docker/**",
  "~/.kube/**",
  "~/Library/Keychains/**",
  "**/.env*"
];

// Templates like .env.example are committed on purpose and hold no secrets.
const ENV_TEMPLATE = /\/\.env\.(example|sample|template)$/;

const BUILD_DIRS = new Set(["node_modules", "dist", "build", "out", "coverage", ".next", ".nuxt", ".turbo", ".cache", ".parcel-cache", "target", "__pycache__", ".pytest_cache", ".venv"]);

const precedence: Record<RuleEffect, number> = { allow: 0, ask: 1, deny: 2 };

export interface RuleMatch {
  effect: RuleEffect;
  rule: string;
}

export interface CommandDecision {
  match?: RuleMatch;
  risk: RiskLevel;
}

export function permissionMode(workspace: Pick<Workspace, "permissionMode">): PermissionMode {
  return workspace.permissionMode ?? "workspace-write";
}

export function approvalMode(workspace: Pick<Workspace, "approvalMode">): ApprovalMode {
  return workspace.approvalMode ?? "ask-risky";
}

export function formatRule(rule: Pick<PermissionRule, "effect" | "tool" | "pattern">): string {
  return `${rule.effect} ${rule.tool}(${rule.pattern})`;
}

export function parseRule(effect: string, text: string): Omit<PermissionRule, "id"> {
  if (effect !== "allow" && effect !== "ask" && effect !== "deny") {
    throw new PolicyDeniedError("Rule effect must be allow, ask or deny.");
  }
  const match = /^(exec|read|write)\((.+)\)$/s.exec(text.trim());
  if (!match?.[1] || !match[2]?.trim()) {
    throw new PolicyDeniedError("Write rules like exec(npm test*), read(~/.ssh/**) or write(**/.env*).");
  }
  const tool: RuleTool = match[1] === "exec" ? "exec" : match[1] === "read" ? "read" : "write";
  return { effect, tool, pattern: match[2].trim() };
}

export function decideCommand(rules: PermissionRule[], command: string): CommandDecision {
  const execRules = rules.filter((rule) => rule.tool === "exec");
  const segments = splitCommand(command);
  let strongest: RuleMatch | undefined;
  let allowed: RuleMatch | undefined;
  const unmatched: string[] = [];
  for (const segment of segments) {
    const match = strongestMatch(execRules.filter((rule) => commandPattern(rule.pattern).test(segment)));
    const effective = match?.effect === "ask" && isBuildCleanup(segment) && askRuleIsRm(match.rule)
      ? { effect: "allow" as const, rule: "build output cleanup" }
      : match;
    if (!effective) {
      unmatched.push(segment);
      continue;
    }
    if (effective.effect === "allow") allowed ??= effective;
    else if (!strongest || precedence[effective.effect] > precedence[strongest.effect]) strongest = effective;
  }
  if (strongest) return { match: strongest, risk: strongest.effect === "deny" ? "blocked" : "high" };
  if (!unmatched.length && allowed) return { match: allowed, risk: "safe" };
  const risk = unmatched.length === segments.length ? classifyCommandRisk(command) : maxRisk(unmatched.map(classifyCommandRisk));
  return { risk };
}

export function decidePath(
  rules: PermissionRule[],
  // dataDir is only set for opened folders; it turns on the secret-path defaults.
  input: { path: string; access: "read" | "write"; folder: string; dataDir?: string }
): RuleMatch | undefined {
  const match = strongestMatch(
    rules.filter((rule) => rule.tool === input.access && pathPattern(rule.pattern, input.folder).test(input.path))
  );
  if (match) return match;
  if (input.access !== "read" || input.dataDir === undefined) return undefined;
  if (isInside(input.path, input.dataDir)) return { effect: "deny", rule: "default: Vynodea data folder" };
  const secret = SECRET_PATHS.find((pattern) => pathPattern(pattern, input.folder).test(input.path));
  if (secret && !ENV_TEMPLATE.test(input.path)) return { effect: "deny", rule: `default: read(${secret})` };
  return undefined;
}

// Seatbelt matches the same regexes against real paths, so path rules hold for commands too.
export function pathRuleRegex(pattern: string, folder: string): string {
  return pathPattern(pattern, folder).source;
}

export function expandHome(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/")) return path.join(os.homedir(), input.slice(2));
  return input;
}

export function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function splitCommand(command: string): string[] {
  const segments: string[] = [];
  const nested = [...command.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)].map((match) => match[1] ?? match[2] ?? "");
  let current = "";
  let quote: string | undefined;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] ?? "";
    if (quote) {
      if (char === quote) quote = undefined;
      current += char;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === ";" || char === "\n" || char === "|" || char === "&") {
      segments.push(current);
      current = "";
      if ((char === "|" || char === "&") && command[index + 1] === char) index += 1;
      continue;
    }
    current += char;
  }
  segments.push(current);
  return [...segments, ...nested.flatMap(splitCommand)].map(normalizeSegment).filter(Boolean);
}

function normalizeSegment(segment: string): string {
  let value = segment.trim().replace(/\s+/g, " ").replace(/^[({]\s*/, "").replace(/\s*[)}]$/, "");
  for (;;) {
    const next = value.replace(/^(env\s+)?[A-Za-z_][A-Za-z0-9_]*=("[^"]*"|'[^']*'|\S*)\s+/, "");
    if (next === value) return value;
    value = next;
  }
}

function commandPattern(pattern: string): RegExp {
  const body = pattern.trim().replace(/\s+/g, " ");
  const trailingArgs = body.endsWith(" *");
  const core = trailingArgs ? body.slice(0, -2) : body;
  const source = core.split("*").map(escapeRegex).join(".*");
  return new RegExp(`^${source}${trailingArgs ? "( .*)?" : ""}$`);
}

// Relative patterns are relative to the workspace folder; ** at the start matches anywhere.
function pathPattern(pattern: string, folder: string): RegExp {
  let value = expandHome(pattern.trim());
  if (!value.startsWith("/") && !value.startsWith("**")) value = `${folder}/${value.replace(/^\.\//, "")}`;
  if (path.isAbsolute(value)) value = canonicalPrefix(value);
  let source = "";
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index] ?? "";
    if (value.startsWith("**/", index)) {
      source += "(.*/)?";
      index += 2;
    } else if (value.startsWith("/**", index) && index + 3 === value.length) {
      source += "(/.*)?";
      index += 2;
    } else if (value.startsWith("**", index)) {
      source += ".*";
      index += 1;
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += escapeRegex(char);
    }
  }
  return new RegExp(`^${source}$`);
}

// /tmp is /private/tmp on macOS; rules are compared with real paths.
function canonicalPrefix(pattern: string): string {
  const literal = pattern.split(/[*?]/)[0] ?? "";
  const dir = literal.endsWith("/") ? literal.slice(0, -1) : path.dirname(literal);
  if (!dir || dir === "/") return pattern;
  try {
    const real = fs.realpathSync(dir);
    return real === dir ? pattern : `${real}${pattern.slice(dir.length)}`;
  } catch {
    return pattern;
  }
}

function strongestMatch(rules: Array<Pick<PermissionRule, "effect" | "tool" | "pattern">>): RuleMatch | undefined {
  let best: RuleMatch | undefined;
  for (const rule of rules) {
    if (!best || precedence[rule.effect] > precedence[best.effect]) best = { effect: rule.effect, rule: formatRule(rule) };
  }
  return best;
}

function askRuleIsRm(rule: string): boolean {
  return /^ask exec\(rm /.test(rule);
}

function isBuildCleanup(segment: string): boolean {
  const parts = segment.split(" ");
  if (parts[0] !== "rm") return false;
  const targets = parts.slice(1).filter((part) => !part.startsWith("-"));
  return targets.length > 0 && targets.every((target) => {
    const name = target.replace(/^\.\//, "").replace(/\/+$/, "").split("/").at(-1) ?? "";
    return !target.includes("..") && !target.startsWith("/") && !target.startsWith("~") && BUILD_DIRS.has(name);
  });
}

const riskRank: Record<RiskLevel, number> = { safe: 0, medium: 1, high: 2, blocked: 3 };

function maxRisk(levels: RiskLevel[]): RiskLevel {
  return levels.reduce<RiskLevel>((current, level) => (riskRank[level] > riskRank[current] ? level : current), "safe");
}

function escapeRegex(value: string): string {
  return value.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}
