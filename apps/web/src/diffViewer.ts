// SPDX-License-Identifier: Apache-2.0
import { badge } from "./dom.js";
import { friendlyErrorMessage } from "./format.js";

interface DiffFile {
  path: string;
  oldPath: string;
  lines: string[];
  added: number;
  removed: number;
  mode: string;
  visible: boolean;
}

export interface DiffViewerDeps {
  target: HTMLElement;
  workspaceId: string | null | undefined;
  copyText: (value: string) => Promise<void>;
  fetchText: (url: string) => Promise<string>;
  toast: (message: string, type?: string) => void;
}

export function renderWorkspaceDiff(text: string, deps: DiffViewerDeps): void {
  if (!text.trim()) {
    const p = document.createElement("p");
    p.className = "empty";
    p.textContent = "No changes in this workspace.";
    deps.target.replaceChildren(p);
    return;
  }
  const files = parseGitDiffFiles(text);
  deps.target.replaceChildren(...files.map((file) => diffFileCard(file, deps)));
}

function parseGitDiffFiles(text: string): DiffFile[] {
  const files: DiffFile[] = [];
  const lines = text.split("\n");
  let current: DiffFile | null = null;
  for (const raw of lines) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const header = line.match(/^diff --git a\/(.+) b\/(.+)$/);
    if (header) {
      if (current) files.push(current);
      current = { path: header[2] ?? "", oldPath: header[1] ?? "", lines: [line], added: 0, removed: 0, mode: "modified", visible: false };
      continue;
    }
    if (!current) continue;
    current.lines.push(line);
    if (line.startsWith("+") && !line.startsWith("+++ ")) current.added += 1;
    if (line.startsWith("-") && !line.startsWith("--- ")) current.removed += 1;
    if (line.startsWith("new file mode")) current.mode = "added";
    if (line.startsWith("deleted file mode")) current.mode = "deleted";
    if (line.startsWith("rename from")) current.mode = "renamed";
  }
  if (current) files.push(current);
  return files;
}

function diffFileCard(file: DiffFile, deps: DiffViewerDeps): HTMLDivElement {
  const container = document.createElement("div");
  container.className = "diff-file";
  const totalLines = file.lines.length;
  const totalChars = file.lines.reduce((sum, line) => sum + line.length + 1, 0);
  const isLarge = totalLines > 10 || totalChars > 2000 || file.path.endsWith(".map");
  const header = document.createElement("div");
  header.className = "diff-file-header";
  const statusClass = file.mode === "added" ? "ok" : file.mode === "deleted" ? "danger" : "warn";
  const filePathDiv = document.createElement("div");
  filePathDiv.className = "diff-file-path";
  filePathDiv.textContent = file.path;

  const diffStatsSpan = document.createElement("span");
  diffStatsSpan.className = "diff-stats";
  diffStatsSpan.textContent = `+${file.added} -${file.removed}`;

  const diffMenuBtn = document.createElement("button");
  diffMenuBtn.type = "button";
  diffMenuBtn.className = "diff-menu-btn";
  diffMenuBtn.title = "Copy options";
  diffMenuBtn.textContent = "⋮";

  const metaDiv = document.createElement("div");
  metaDiv.className = "diff-file-meta";
  metaDiv.append(badge(file.mode, statusClass), diffStatsSpan, diffMenuBtn);

  header.replaceChildren(filePathDiv, metaDiv);
  const body = document.createElement("div");
  body.className = `diff-file-body${isLarge && !file.visible ? " collapsed" : ""}`;
  const renderContent = () => renderDiffContent(body, file, isLarge, totalLines, totalChars, renderContent);
  header.querySelector(".diff-menu-btn")?.addEventListener("click", (event) => {
    event.stopPropagation();
    showDiffFileMenu(event.currentTarget as HTMLElement, file, deps);
  });
  header.addEventListener("click", () => {
    if (isLarge && !file.visible) {
      file.visible = true;
      renderContent();
    } else {
      body.classList.toggle("collapsed");
    }
  });
  container.appendChild(header);
  container.appendChild(body);
  renderContent();
  return container;
}

function renderDiffContent(body: HTMLElement, file: DiffFile, isLarge: boolean, totalLines: number, totalChars: number, renderContent: () => void): void {
  if (isLarge && !file.visible) {
    const sizeLabel = totalChars > 2000 ? `${totalLines} lines / ${Math.ceil(totalChars / 1024)} KB` : `${totalLines} lines`;
    const placeholder = document.createElement("div");
    placeholder.className = "diff-file-placeholder";

    const labelDiv = document.createElement("div");
    const strongEl = document.createElement("strong");
    strongEl.textContent = sizeLabel;
    labelDiv.appendChild(strongEl);

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-primary";
    btn.textContent = "Show diff";
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      file.visible = true;
      renderContent();
    });

    placeholder.append(labelDiv, btn);
    body.replaceChildren(placeholder);
    return;
  }
  const pre = document.createElement("pre");
  pre.textContent = file.lines.join("\n");
  body.replaceChildren(pre);
}

function showDiffFileMenu(trigger: HTMLElement, file: DiffFile, deps: DiffViewerDeps): void {
  const existing = document.querySelector(".diff-file-menu");
  existing?.remove();
  const menu = document.createElement("div");
  menu.className = "diff-file-menu";
  const items = [
    { label: "Copy patch", action: () => deps.copyText(file.lines.join("\n")).then(() => deps.toast("Patch copied", "success")) },
    { label: "Copy git apply", action: () => deps.copyText(file.lines.join("\n")).then(() => deps.toast("Git apply copied", "success")) }
  ];
  if (file.mode !== "deleted" && deps.workspaceId) {
    items.push({
      label: "Copy file",
      action: () =>
        deps.fetchText(`/admin/workspaces/${encodeURIComponent(deps.workspaceId ?? "")}/files/${encodeURIComponent(file.path)}`)
          .then((text) => deps.copyText(text))
          .then(() => deps.toast("File copied", "success"))
          .catch((error) => deps.toast(friendlyErrorMessage(error, "copying file"), "error"))
    });
  }
  menu.replaceChildren(
    ...items.map((item) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = item.label;
      button.addEventListener("click", () => {
        menu.remove();
        void item.action();
      });
      return button;
    })
  );
  const rect = trigger.getBoundingClientRect();
  menu.style.top = `${rect.bottom + 4}px`;
  menu.style.right = `${document.body.clientWidth - rect.right}px`;
  document.body.appendChild(menu);
  const close = (event: MouseEvent) => {
    if (!menu.contains(event.target as Node)) {
      menu.remove();
      document.removeEventListener("click", close);
    }
  };
  setTimeout(() => document.addEventListener("click", close), 0);
}
