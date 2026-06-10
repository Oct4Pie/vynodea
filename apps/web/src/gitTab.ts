// SPDX-License-Identifier: Apache-2.0
import { fetchJson } from "./api.js";
import { badge, detail, p } from "./dom.js";
import { friendlyErrorMessage, statusBadgeClass } from "./format.js";
import { parseGitStatus } from "./gitStatus.js";
import type { JsonRecord } from "./types.js";

export interface GitTabDeps {
  currentTab: string;
  refs: JsonRecord;
}

export async function renderGitTab(workspaceId: string, deps: GitTabDeps): Promise<void> {
  if (deps.currentTab !== "git") return;
  try {
    const [status, branch] = await Promise.all([
      fetchJson(`/admin/workspaces/${encodeURIComponent(workspaceId)}/git-status`),
      fetchJson(`/admin/workspaces/${encodeURIComponent(workspaceId)}/git-branch`)
    ]);
    renderGitStatus(String(status.status || ""), deps.refs.wsGitStatus);
    deps.refs.wsGitInfo.replaceChildren(
      detail("Current Branch", branch.current ?? "(detached)"),
      detail("Detached", branch.detached ? "yes" : "no"),
      detail("Total Branches", String(branch.branches?.length ?? 0))
    );
  } catch (error) {
    deps.refs.wsGitStatus.replaceChildren(p("empty", `Error loading git status: ${friendlyErrorMessage(error, "git status")}`));
    deps.refs.wsGitInfo.replaceChildren(detail("Error", friendlyErrorMessage(error, "git branch info")));
  }
}

function renderGitStatus(statusText: string, target: HTMLElement): void {
  const parsed = parseGitStatus(statusText);
  if (parsed.clean) {
    target.replaceChildren(p("empty", "Working tree clean — nothing to commit."));
    return;
  }

  const container = document.createElement("div");
  container.style.display = "flex";
  container.style.flexDirection = "column";
  container.style.gap = "12px";

  for (const section of parsed.sections) {
    const sec = document.createElement("div");
    const title = document.createElement("div");
    title.style.fontSize = "0.75rem";
    title.style.fontWeight = "600";
    title.style.textTransform = "uppercase";
    title.style.letterSpacing = "0.05em";
    title.style.color = "var(--text-tertiary)";
    title.textContent = section.title;
    sec.appendChild(title);

    const list = document.createElement("div");
    list.style.display = "flex";
    list.style.flexDirection = "column";
    list.style.gap = "4px";
    list.style.marginTop = "4px";

    for (const item of section.items) {
      const row = document.createElement("div");
      row.style.display = "flex";
      row.style.alignItems = "center";
      row.style.gap = "8px";
      row.appendChild(badge(item.status, statusBadgeClass(item.status)));
      const label = document.createElement("span");
      label.textContent = item.label;
      label.style.fontFamily = "var(--font-mono)";
      label.style.fontSize = "0.78rem";
      row.appendChild(label);
      list.appendChild(row);
    }

    sec.appendChild(list);
    container.appendChild(sec);
  }

  target.replaceChildren(container);
}
