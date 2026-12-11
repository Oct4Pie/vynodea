// SPDX-License-Identifier: Apache-2.0
import { execa } from "execa";

export interface GitOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  reject?: boolean;
  stripFinalNewline?: boolean;
}

export interface GitResult {
  exitCode?: number;
  stdout: string;
  stderr: string;
  failed: boolean;
}

// Git runs on the host, outside the workspace sandbox, yet it reads the repository's own
// .git/config and hooks, which commands inside the sandbox can write. So hooks are off, and
// every setting from the repository's own config that names a program to run is blanked.
// Global and system config are the user's own and are left alone.
const NO_HOOKS = process.platform === "win32" ? "NUL" : "/dev/null";
const RUNS_A_PROGRAM =
  /\.(clean|smudge|process|textconv|command|cmd|program|helper|driver|sshcommand|askpass|editor|pager|hookspath|fsmonitor|external|gitproxy|packobjectshook|uploadpack|receivepack|difffilter)$/i;

export async function git(args: readonly string[], options: GitOptions = {}): Promise<GitResult> {
  return execa("git", [...(await safetyArgs(args, options)), ...args], options);
}

async function safetyArgs(args: readonly string[], options: GitOptions): Promise<string[]> {
  const listed = await execa("git", [...leadingOptions(args), "config", "--list", "--name-only", "--show-scope"], {
    cwd: options.cwd,
    env: options.env,
    reject: false
  });
  const blanked = new Set<string>();
  for (const line of String(listed.stdout).split("\n")) {
    const [scope, name] = line.split("\t");
    if (!name || (scope !== "local" && scope !== "worktree")) continue;
    if (RUNS_A_PROGRAM.test(name) || /^pager\./i.test(name)) blanked.add(name);
  }
  return [
    ...[...blanked].flatMap((name) => ["-c", `${name}=`]),
    "-c",
    `core.hooksPath=${NO_HOOKS}`,
    "-c",
    "core.fsmonitor=false",
    "-c",
    "protocol.ext.allow=never"
  ];
}

// Options before the subcommand, such as -C <dir> or --git-dir, pick the repository.
function leadingOptions(args: readonly string[]): string[] {
  const lead: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (!arg.startsWith("-")) break;
    lead.push(arg);
    const value = args[i + 1];
    if (["-C", "-c", "--git-dir", "--work-tree"].includes(arg) && value !== undefined) {
      lead.push(value);
      i += 1;
    }
  }
  return lead;
}
