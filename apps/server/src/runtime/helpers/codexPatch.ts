import { PolicyDeniedError } from "@vynodea/shared";

// Codex and some other agents write patches as "*** Begin Patch" blocks instead of
// unified diffs. Hunks there have context lines but no line numbers.

type HunkLine = [" " | "-" | "+", string];
interface Hunk { anchor: string; lines: HunkLine[]; atEnd: boolean }

export type CodexChange =
  | { kind: "add"; path: string; content: string }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; moveTo?: string; hunks: Hunk[] };

export function isCodexPatch(patch: string): boolean {
  return patch.trimStart().startsWith("*** Begin Patch");
}

export function parseCodexPatch(patch: string): CodexChange[] {
  const changes: CodexChange[] = [];
  const lines = patch.trim().split(/\r?\n/);
  let i = 1;
  const header = (line: string, name: string): string | undefined => (line.startsWith(`*** ${name}: `) ? line.slice(name.length + 6).trim() : undefined);
  while (i < lines.length && lines[i] !== "*** End Patch") {
    const line = lines[i++];
    const added = header(line, "Add File");
    const deleted = header(line, "Delete File");
    const updated = header(line, "Update File");
    if (added !== undefined) {
      const body: string[] = [];
      while (i < lines.length && lines[i].startsWith("+")) body.push(lines[i++].slice(1));
      changes.push({ kind: "add", path: added, content: body.length ? `${body.join("\n")}\n` : "" });
    } else if (deleted !== undefined) {
      changes.push({ kind: "delete", path: deleted });
    } else if (updated !== undefined) {
      const moveTo = lines[i] === undefined ? undefined : header(lines[i], "Move to");
      if (moveTo !== undefined) i++;
      const hunks: Hunk[] = [];
      while (i < lines.length && !lines[i].startsWith("*** ")) {
        const next = lines[i++];
        if (next.startsWith("@@")) {
          hunks.push({ anchor: next.slice(2).trim(), lines: [], atEnd: false });
          continue;
        }
        if (!hunks.length) hunks.push({ anchor: "", lines: [], atEnd: false });
        const op = next[0] === "-" || next[0] === "+" ? next[0] : " ";
        hunks[hunks.length - 1].lines.push([op, next[0] === op ? next.slice(1) : next]);
      }
      if (lines[i] === "*** End of File") {
        if (hunks.length) hunks[hunks.length - 1].atEnd = true;
        i++;
      }
      changes.push({ kind: "update", path: updated, ...(moveTo ? { moveTo } : {}), hunks });
    } else if (line.trim()) {
      throw new PolicyDeniedError(`Unrecognized patch line: ${line.slice(0, 80)}`);
    }
  }
  if (!changes.length) throw new PolicyDeniedError("Patch must name at least one file with *** Add File, *** Update File or *** Delete File.");
  return changes;
}

export function applyHunks(content: string, hunks: Hunk[], filePath: string): string {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const endsWithEol = content === "" || content.endsWith(eol);
  const body = content.endsWith(eol) ? content.slice(0, -eol.length) : content;
  const lines = body === "" ? [] : body.split(eol);
  let cursor = 0;
  for (const hunk of hunks) {
    const before = hunk.lines.filter(([op]) => op !== "+").map(([, text]) => text);
    const after = hunk.lines.filter(([op]) => op !== "-").map(([, text]) => text);
    if (hunk.anchor) {
      const anchor = lines.findIndex((line, index) => index >= cursor && line.trim() === hunk.anchor);
      if (anchor !== -1) cursor = anchor + 1;
    }
    const at = before.length === 0 ? (hunk.atEnd || !hunk.anchor ? lines.length : cursor) : findLines(lines, before, cursor, hunk.atEnd);
    if (at === -1) throw new PolicyDeniedError(`These lines aren't in ${filePath}: ${before.slice(0, 3).join(" / ").slice(0, 160)}. Read the file again and retry.`);
    lines.splice(at, before.length, ...after);
    cursor = at + after.length;
  }
  return lines.join(eol) + (endsWithEol && lines.length ? eol : "");
}

function findLines(lines: string[], wanted: string[], from: number, atEnd: boolean): number {
  const same = [(a: string, b: string) => a === b, (a: string, b: string) => a.trimEnd() === b.trimEnd(), (a: string, b: string) => a.trim() === b.trim()];
  for (const equal of same) {
    const starts = atEnd ? [lines.length - wanted.length] : Array.from({ length: Math.max(0, lines.length - wanted.length + 1 - from) }, (_, k) => from + k);
    for (const start of starts) {
      if (start >= 0 && wanted.every((text, k) => equal(lines[start + k] ?? "", text))) return start;
    }
  }
  return -1;
}
