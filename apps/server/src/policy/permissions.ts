// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PolicyDeniedError, type ApprovalMode, type BypassGrant, type PermissionMode, type PermissionRule, type RuleEffect, type RuleTool, type Workspace } from "@vynodea/shared";

export const DEFAULT_RULES: Array<Omit<PermissionRule, "id" | "builtIn">> = [
  { effect: "deny", tool: "exec", pattern: "sudo *" },
  { effect: "deny", tool: "exec", pattern: "git push --force*" },
  { effect: "deny", tool: "exec", pattern: "git push -f*" },
  { effect: "deny", tool: "exec", pattern: "git push * --force*" },
  { effect: "deny", tool: "exec", pattern: "git push * -f*" },
  { effect: "ask", tool: "exec", pattern: "git push*" },
  // Agent CLIs started in their own no-approval modes.
  { effect: "ask", tool: "exec", pattern: "claude *--dangerously-skip-permissions*" },
  { effect: "ask", tool: "exec", pattern: "claude *--permission-mode*bypassPermissions*" },
  { effect: "ask", tool: "exec", pattern: "codex *--dangerously-bypass-approvals-and-sandbox*" },
  { effect: "ask", tool: "exec", pattern: "codex *danger-full-access*" },
  { effect: "ask", tool: "exec", pattern: "agy *--dangerously-skip-permissions*" },
  { effect: "deny", tool: "read", pattern: "$VYNODEA_HOME/**" },
  { effect: "deny", tool: "write", pattern: "$VYNODEA_HOME/**" },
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
  message?: string;
}

export const DATA_FOLDER_DENIED = "Commands can't read or write the Vynodea data folder.";

export function permissionMode(workspace: Pick<Workspace, "permissionMode">): PermissionMode {
  return workspace.permissionMode ?? "workspace-write";
}

// Set by `vynodea start --bypass`; lives only as long as that process.
let runtimeBypass: BypassGrant | undefined;

export function setRuntimeBypass(grant: BypassGrant | undefined): void {
  runtimeBypass = grant;
}

export function runtimeBypassGrant(): BypassGrant | undefined {
  return grantActive(runtimeBypass) ? runtimeBypass : undefined;
}

export function grantActive(grant: BypassGrant | undefined, now = Date.now()): boolean {
  return Boolean(grant && (!grant.until || Date.parse(grant.until) > now));
}

export function bypassActive(workspace: Pick<Workspace, "bypassGrant">): boolean {
  return grantActive(workspace.bypassGrant) || runtimeBypassGrant() !== undefined;
}

// Agents can't turn bypass on or off, or change access while it is on, so what they see is what applies.
export function bypassUserOnly(workspace?: Pick<Workspace, "name" | "bypassGrant">): PolicyDeniedError {
  const own = workspace && grantActive(workspace.bypassGrant) ? workspace.bypassGrant : undefined;
  const grant = own ?? runtimeBypassGrant();
  const name = workspace?.name ?? "<workspace>";
  const until = grant?.until ? `until ${grant.until}` : own ? "until the user turns it off" : "until Vynodea stops";
  const message = own
    ? `Bypass is on for ${name} ${until}. Only the user can change it, with \`vynodea ws mode ${name} <mode>\` or the dashboard.`
    : grant
      ? `Bypass is on for every workspace ${until}. Only the user can change it, by restarting Vynodea without --bypass.`
      : `Only the user can turn on bypass, with \`vynodea ws mode ${name} bypass\` or the dashboard.`;
  return new PolicyDeniedError(message, "BYPASS_USER_ONLY");
}

export function effectiveMode(workspace: Pick<Workspace, "permissionMode" | "bypassGrant">): PermissionMode | "bypass" {
  return bypassActive(workspace) ? "bypass" : permissionMode(workspace);
}

// full-access and bypass: no OS sandbox on the machine, a relaxed container in Docker.
export function unsandboxed(workspace: Pick<Workspace, "permissionMode" | "bypassGrant">): boolean {
  const mode = effectiveMode(workspace);
  return mode === "full-access" || mode === "bypass";
}

// On the machine and in Docker alike, full-access and bypass always have the network.
export function networkOn(workspace: Pick<Workspace, "permissionMode" | "bypassGrant" | "networkPolicy">): boolean {
  return unsandboxed(workspace) || workspace.networkPolicy !== "offline";
}

export function assertNetworkOn(workspace: Pick<Workspace, "permissionMode" | "bypassGrant" | "networkPolicy">, what: string): void {
  if (!networkOn(workspace)) throw new PolicyDeniedError(`${what} needs the network, which is off for this workspace.`);
}

export function parseDuration(input: string): number {
  const match = /^(\d+)\s*(m|min|h|d)$/u.exec(input.trim());
  if (!match?.[1] || !match[2]) throw new PolicyDeniedError("Use a duration like 30m, 2h or 1d.");
  const unit = match[2] === "d" ? 86_400_000 : match[2] === "h" ? 3_600_000 : 60_000;
  return Number(match[1]) * unit;
}

export function approvalMode(workspace: Pick<Workspace, "approvalMode">): ApprovalMode {
  return workspace.approvalMode ?? "rules-only";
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

// Every part of a compound command needs its own allow; any deny or ask wins.
export function decideCommand(rules: PermissionRule[], command: string): RuleMatch | undefined {
  const execRules = rules.filter((rule) => rule.tool === "exec");
  let strongest: RuleMatch | undefined;
  let allowed: RuleMatch | undefined;
  let unmatched = false;
  for (const segment of splitCommand(command)) {
    const match = strongestMatch(execRules.filter((rule) => commandPattern(rule.pattern).test(segment)));
    const effective = match?.effect === "ask" && isBuildCleanup(segment) && askRuleIsRm(match.rule)
      ? { effect: "allow" as const, rule: "build output cleanup" }
      : match;
    if (!effective) unmatched = true;
    else if (effective.effect === "allow") allowed ??= effective;
    else if (!strongest || precedence[effective.effect] > precedence[strongest.effect]) strongest = effective;
  }
  return strongest ?? (unmatched ? undefined : allowed);
}

export function decidePath(
  rules: PermissionRule[],
  // secretDefaults is on for opened folders: managed workspaces already live inside the data folder.
  input: { path: string; access: "read" | "write"; folder: string; dataDir: string; secretDefaults: boolean; skipSecretDefaults?: boolean }
): RuleMatch | undefined {
  // Always on, bypass included: settings in the data folder must not be editable through file tools.
  if (input.access === "write" && isInside(input.path, input.dataDir) && !isInside(input.path, input.folder)) {
    return { effect: "deny", rule: "always: write($VYNODEA_HOME/**)" };
  }
  // A managed workspace lives inside the data folder; rules about the data folder aren't about it.
  const ownFolder = isInside(input.path, input.folder);
  const match = strongestMatch(
    rules.filter((rule) => rule.tool === input.access && !(ownFolder && namesDataHome(rule)) && pathPattern(rule.pattern, input.folder).test(input.path))
  );
  if (match) return match;
  if (input.access !== "read" || !input.secretDefaults) return undefined;
  if (isInside(input.path, input.dataDir)) return { effect: "deny", rule: "default: Vynodea data folder" };
  if (input.skipSecretDefaults) return undefined;
  const secret = SECRET_PATHS.find((pattern) => pathPattern(pattern, input.folder).test(input.path));
  if (secret && !ENV_TEMPLATE.test(input.path)) return { effect: "deny", rule: `default: read(${secret})` };
  return undefined;
}

export function namesDataHome(rule: Pick<PermissionRule, "pattern">): boolean {
  return rule.pattern.startsWith("$VYNODEA_HOME");
}

// Without an OS sandbox, path rules can only be checked against the command text. This catches
// plain references like `cat ~/.vynodea/x`, not a determined workaround. A segment run by a
// known reader is held to read rules only; anything else could also write.
export function commandNamesDeniedPath(
  rules: PermissionRule[],
  command: string,
  input: { folder: string; dataDir: string; own: string[] }
): RuleMatch | undefined {
  const denies = rules.filter((rule) => rule.effect === "deny" && rule.tool !== "exec" && !namesDataHome(rule));
  for (const segment of splitCommand(command)) {
    const reader = READERS.has(segment.split(" ")[0] ?? "");
    for (const { target, redirected } of pathTokens(segment)) {
      if (input.own.some((dir) => isInside(target, dir))) continue;
      const tools: RuleTool[] = reader && !redirected ? ["read"] : ["write", "read"];
      if (isInside(target, input.dataDir)) {
        return { effect: "deny", rule: `deny ${tools[0]}($VYNODEA_HOME/**)`, message: DATA_FOLDER_DENIED };
      }
      const forms = [target, realTarget(target)];
      for (const tool of tools) {
        const rule = denies.find((item) => item.tool === tool && forms.some((form) => pathPattern(item.pattern, input.folder).test(form)));
        if (rule) return { effect: "deny", rule: formatRule(rule) };
      }
    }
  }
  return undefined;
}

const READERS = new Set([
  "cat", "less", "more", "head", "tail", "ls", "grep", "egrep", "fgrep", "rg", "ag", "stat", "wc", "file",
  "diff", "cmp", "du", "tree", "readlink", "realpath", "test", "[", "cd", "echo", "printf", "jq", "bat",
  "strings", "xxd", "od", "hexdump", "md5", "md5sum", "shasum", "sha256sum"
]);

// Absolute and home-relative paths in a command segment, and whether output is redirected to them.
function pathTokens(segment: string): Array<{ target: string; redirected: boolean }> {
  const tokens: Array<{ target: string; redirected: boolean }> = [];
  const pattern = /(^|[\s"'=:(<>])((?:~|\$\{?HOME\}?|\$VYNODEA_HOME)(?=\/|$|[\s"';|&<>()])[^\s"'`;|&<>()]*|\/[^\s"'`;|&<>()]*)/g;
  for (const match of segment.matchAll(pattern)) {
    const raw = match[2] ?? "";
    const before = segment.slice(0, (match.index ?? 0) + (match[1] ?? "").length).trimEnd();
    const home = raw.replace(/^(\$\{HOME\}|\$HOME)(?=\/|$)/, "~");
    tokens.push({ target: path.resolve(expandHome(home === "~" ? "~/" : home)), redirected: before.endsWith(">") });
  }
  return tokens;
}

// Rules are compared with real paths, and the named file may not exist yet.
function realTarget(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return canonicalPrefix(target);
  }
}

// Seatbelt matches the same regexes against real paths, so path rules hold for commands too.
export function pathRuleRegex(pattern: string, folder: string): string {
  return pathPattern(pattern, folder).source;
}

// Like Claude Code, no unsandboxed runs as root, unless the root is a container's.
export function assertNotRoot(what: string): void {
  const root = process.getuid?.() === 0 || Boolean(process.env.SUDO_USER || process.env.SUDO_UID);
  if (!root || insideContainer()) return;
  throw new PolicyDeniedError(`${what} is off while Vynodea runs as root or under sudo. Run Vynodea as your normal user.`);
}

function insideContainer(): boolean {
  return fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv") || process.env.container !== undefined;
}

let dataHome = process.env.VYNODEA_HOME ?? path.join(os.homedir(), ".vynodea");

// Rules may name $VYNODEA_HOME; the controller sets it to its data folder.
export function setDataHome(dir: string): void {
  dataHome = dir;
}

export function expandHome(input: string): string {
  if (input === "$VYNODEA_HOME" || input.startsWith("$VYNODEA_HOME/")) return dataHome + input.slice("$VYNODEA_HOME".length);
  if (input === "~") return os.homedir();
  if (input.startsWith("~/")) return path.join(os.homedir(), input.slice(2));
  return input;
}

export function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

const KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "!", "{", "}", "time", "env", "command", "exec", "nohup"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

// Splits on ; & | && || and newlines, and also returns what runs inside $(...), backticks,
// subshells and `sh -c`. Quotes are removed, so a rule sees the words the shell runs.
export function splitCommand(command: string): string[] {
  const segments: string[] = [];
  let index = 0;

  const nested = (close: string, skip: number): string => {
    const start = index;
    index += skip;
    parse(close);
    return command.slice(start, index);
  };

  const doubleQuoted = (): string => {
    let out = "";
    index += 1;
    while (index < command.length && command[index] !== '"') {
      const char = command[index] ?? "";
      const next = command[index + 1] ?? "";
      if (char === "\\" && "$`\"\\\n".includes(next)) {
        if (next !== "\n") out += next;
        index += 2;
      } else if (char === "$" && next === "(") {
        out += nested(")", 2);
      } else if (char === "`") {
        out += nested("`", 1);
      } else {
        out += char;
        index += 1;
      }
    }
    index += 1;
    return out;
  };

  const finish = (words: string[]): void => {
    let start = 0;
    while (start < words.length && (KEYWORDS.has(words[start] ?? "") || /^[A-Za-z_]\w*=/.test(words[start] ?? ""))) start += 1;
    const argv = words.slice(start);
    if (!argv.length) return;
    segments.push(argv.join(" "));
    const flag = argv.findIndex((word) => /^-[a-z]*c$/.test(word));
    const script = argv[flag + 1];
    if (SHELLS.has(path.basename(argv[0] ?? "")) && flag > 0 && script !== undefined) segments.push(...splitCommand(script));
  };

  function parse(close?: string): void {
    let words: string[] = [];
    let word: string | undefined;
    const endWord = () => {
      if (word !== undefined) words.push(word);
      word = undefined;
    };
    const endSegment = () => {
      endWord();
      finish(words);
      words = [];
    };
    while (index < command.length) {
      const char = command[index] ?? "";
      const next = command[index + 1] ?? "";
      if (char === close) {
        index += 1;
        break;
      }
      if (char === "\\") {
        if (next !== "\n") word = (word ?? "") + next;
        index += 2;
      } else if (char === "'") {
        const end = command.indexOf("'", index + 1);
        const stop = end < 0 ? command.length : end;
        word = (word ?? "") + command.slice(index + 1, stop);
        index = stop + 1;
      } else if (char === '"') {
        word = (word ?? "") + doubleQuoted();
      } else if (char === "`") {
        word = (word ?? "") + nested("`", 1);
      } else if ((char === "$" || char === "<" || char === ">") && next === "(") {
        word = (word ?? "") + nested(")", 2);
      } else if (char === "(" || char === ")") {
        endSegment();
        index += 1;
        if (char === "(") parse(")");
      } else if (char === "#" && word === undefined) {
        const end = command.indexOf("\n", index);
        index = end < 0 ? command.length : end;
      } else if (char === "&" && next === ">") {
        endWord();
        const op = command.startsWith("&>>", index) ? "&>>" : "&>";
        words.push(op);
        index += op.length;
      } else if (char === "<" || char === ">") {
        // A file descriptor number belongs to the redirect, as in 2>&1.
        if (word !== undefined && /^\d+$/.test(word)) word = undefined;
        endWord();
        const op = /^(<<<|<<-?|<>|<&|<|>>|>&|>\||>)/.exec(command.slice(index))?.[0] ?? char;
        words.push(op);
        index += op.length;
      } else if (char === " " || char === "\t") {
        endWord();
        index += 1;
      } else if (";&|\n".includes(char)) {
        endSegment();
        index += 1;
      } else {
        word = (word ?? "") + char;
        index += 1;
      }
    }
    endSegment();
  }

  parse();
  return segments;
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


function escapeRegex(value: string): string {
  return value.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}
