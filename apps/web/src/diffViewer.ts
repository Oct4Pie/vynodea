import { badge, escapeHtml } from "./dom.js";
import { errorMessage } from "./format.js";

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
    deps.target.innerHTML = `<p class="empty">No changes in this workspace.</p>`;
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
  header.innerHTML = `
    <div class="diff-file-path">${escapeHtml(file.path)}</div>
    <div class="diff-file-meta">
      ${badge(file.mode, statusClass).outerHTML}
      <span class="diff-stats">+${file.added} -${file.removed}</span>
      <button type="button" class="diff-menu-btn" title="Copy options">⋮</button>
    </div>
  `;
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
    body.innerHTML = `
      <div class="diff-file-placeholder">
        <div><strong>${sizeLabel}</strong></div>
        <button type="button" class="btn-primary">Show diff</button>
      </div>
    `;
    body.querySelector("button")?.addEventListener("click", (event) => {
      event.stopPropagation();
      file.visible = true;
      renderContent();
    });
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
          .catch((error) => deps.toast(errorMessage(error), "error"))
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
