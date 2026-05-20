export type DomChild = Node | string | null | undefined | false;

export function escapeHtml(text: unknown): string {
  const div = document.createElement("div");
  div.textContent = String(text ?? "");
  return div.innerHTML;
}

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing required dashboard element #${id}`);
  return node as T;
}

export function eventElement(event: Event): Element | null {
  return event.target instanceof Element ? event.target : null;
}

export function formString(formData: FormData, name: string): string {
  return String(formData.get(name) ?? "").trim();
}

export function stat(label: unknown, value: unknown, detailText: unknown): HTMLDivElement {
  const node = div("stat", []);
  node.innerHTML = `
    <span class="stat-label">${escapeHtml(label)}</span>
    <span class="stat-value">${escapeHtml(value)}</span>
    <span class="stat-detail">${escapeHtml(detailText)}</span>
  `;
  return node;
}

export function item(children: DomChild[]): HTMLDivElement {
  return div("item", children);
}

export function row(children: DomChild[]): HTMLDivElement {
  return div("row", children);
}

export function titleLine(text: unknown, badges: DomChild[] = []): HTMLDivElement {
  return div("title-line", [strong(text), ...badges.filter(Boolean)]);
}

export function detail(label: unknown, value: unknown): HTMLDivElement {
  return div("detail-row", [span("meta", label), code(String(value ?? ""))]);
}

export function badge(text: unknown, tone = ""): HTMLSpanElement {
  return span(`badge ${tone}`.trim(), text);
}

export function checkIcon(tone: string): HTMLSpanElement {
  const node = document.createElement("span");
  node.className = `check-icon ${tone}`;
  node.textContent = tone === "ok" ? "✓" : "○";
  return node;
}

export function actionButton(text: string, onClick: (event: MouseEvent) => void, tone = ""): HTMLButtonElement {
  const node = document.createElement("button");
  node.type = "button";
  node.className = tone ? `btn-${tone}` : "";
  node.textContent = text;
  node.addEventListener("click", (e) => onClick(e));
  return node;
}

export function linkButton(text: string, href?: string | null): HTMLElement {
  if (!href) return span("meta", text);
  const node = document.createElement("a");
  node.className = "button-link";
  node.href = href;
  node.target = "_blank";
  node.rel = "noreferrer";
  node.textContent = text;
  return node;
}

export function option(value: string, label: string): HTMLOptionElement {
  const node = document.createElement("option");
  node.value = value;
  node.textContent = label;
  return node;
}


export function emptyState(title: string, detailText?: string, action?: { label: string; href: string }): HTMLDivElement {
  const children: DomChild[] = [strong(title)];
  if (detailText) children.push(p("", detailText));
  if (action) {
    const link = document.createElement("a");
    link.className = "button-link";
    link.href = action.href;
    link.textContent = action.label;
    children.push(link);
  }
  return div("empty-state", children);
}

export function empty(text: string): HTMLParagraphElement {
  return p("empty", text);
}

export function strong(text: unknown): HTMLElement {
  const node = document.createElement("strong");
  node.textContent = String(text ?? "");
  return node;
}

export function meta(text: unknown): HTMLSpanElement {
  return span("meta", text);
}

export function code(text: unknown): HTMLElement {
  const node = document.createElement("code");
  node.textContent = String(text ?? "");
  return node;
}

export function div(className: string, children: DomChild[] = []): HTMLDivElement {
  const node = document.createElement("div");
  node.className = className;
  node.append(...children.filter((child): child is Node | string => Boolean(child)));
  return node;
}

export function span(className: string, text: unknown): HTMLSpanElement {
  const node = document.createElement("span");
  node.className = className;
  node.textContent = String(text ?? "");
  return node;
}

export function p(className: string, text: unknown): HTMLParagraphElement {
  const node = document.createElement("p");
  node.className = className;
  node.textContent = String(text ?? "");
  return node;
}
