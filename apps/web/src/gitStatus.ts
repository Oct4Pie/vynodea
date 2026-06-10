// SPDX-License-Identifier: Apache-2.0
export interface GitStatusItem {
  label: string;
  status: string;
}

export interface GitStatusSection {
  title: string;
  items: GitStatusItem[];
}

export interface ParsedGitStatus {
  clean: boolean;
  sections: GitStatusSection[];
}

export function parseGitStatus(text: string): ParsedGitStatus {
  if (!text) return { clean: true, sections: [] };
  const trimmed = text.trim();
  if (trimmed.includes("nothing to commit") || trimmed.includes("working tree clean")) {
    return { clean: true, sections: [] };
  }
  const sections: GitStatusSection[] = [];
  const lines = text.split("\n");
  let current: GitStatusSection | null = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("On branch")) {
      sections.push({ title: "Branch", items: [{ label: line.replace("On branch ", ""), status: "ok" }] });
      continue;
    }
    const m = line.match(/^(modified|deleted|new file|renamed|added|unmerged|copied):\s+(.+)$/);
    if (m) {
      if (!current || current.title !== "Changes") {
        current = { title: "Changes", items: [] };
        sections.push(current);
      }
      current.items.push({ label: m[2] ?? "", status: m[1] ?? "modified" });
      continue;
    }
    const pm = line.match(/^([ MADRCU?]{2})\s+(.+)$/);
    if (pm) {
      if (!current || current.title !== "Changes") {
        current = { title: "Changes", items: [] };
        sections.push(current);
      }
      const codes = pm[1] ?? "";
      const file = (pm[2] ?? "").replace(/^"(.+)"$/, "$1");
      let kind = "modified";
      if (codes.includes("?")) kind = "untracked";
      else if (codes.includes("D")) kind = "deleted";
      else if (codes.includes("A")) kind = "added";
      else if (codes.includes("R")) kind = "renamed";
      current.items.push({ label: file, status: kind });
    }
  }
  return { clean: sections.length === 0, sections };
}
