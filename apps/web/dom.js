export function escapeHtml(text) {
    const div = document.createElement("div");
    div.textContent = String(text ?? "");
    return div.innerHTML;
}
export function byId(id) {
    const node = document.getElementById(id);
    if (!node)
        throw new Error(`Missing required dashboard element #${id}`);
    return node;
}
export function eventElement(event) {
    return event.target instanceof Element ? event.target : null;
}
export function formString(formData, name) {
    return String(formData.get(name) ?? "").trim();
}
export function stat(label, value, detailText) {
    const node = div("stat", []);
    node.innerHTML = `
    <span class="stat-label">${escapeHtml(label)}</span>
    <span class="stat-value">${escapeHtml(value)}</span>
    <span class="stat-detail">${escapeHtml(detailText)}</span>
  `;
    return node;
}
export function item(children) {
    return div("item", children);
}
export function row(children) {
    return div("row", children);
}
export function titleLine(text, badges = []) {
    return div("title-line", [strong(text), ...badges.filter(Boolean)]);
}
export function detail(label, value) {
    return div("detail-row", [span("meta", label), code(String(value ?? ""))]);
}
export function badge(text, tone = "") {
    return span(`badge ${tone}`.trim(), text);
}
export function checkIcon(tone) {
    const node = document.createElement("span");
    node.className = `check-icon ${tone}`;
    node.textContent = tone === "ok" ? "✓" : "○";
    return node;
}
export function actionButton(text, onClick, tone = "") {
    const node = document.createElement("button");
    node.type = "button";
    node.className = tone ? `btn-${tone}` : "";
    node.textContent = text;
    node.addEventListener("click", (e) => onClick(e));
    return node;
}
export function linkButton(text, href) {
    if (!href)
        return span("meta", text);
    const node = document.createElement("a");
    node.className = "button-link";
    node.href = href;
    node.target = "_blank";
    node.rel = "noreferrer";
    node.textContent = text;
    return node;
}
export function option(value, label) {
    const node = document.createElement("option");
    node.value = value;
    node.textContent = label;
    return node;
}
export function emptyState(title, detailText, action) {
    const children = [strong(title)];
    if (detailText)
        children.push(p("", detailText));
    if (action) {
        const link = document.createElement("a");
        link.className = "button-link";
        link.href = action.href;
        link.textContent = action.label;
        children.push(link);
    }
    return div("empty-state", children);
}
export function empty(text) {
    return p("empty", text);
}
export function strong(text) {
    const node = document.createElement("strong");
    node.textContent = String(text ?? "");
    return node;
}
export function meta(text) {
    return span("meta", text);
}
export function code(text) {
    const node = document.createElement("code");
    node.textContent = String(text ?? "");
    return node;
}
export function div(className, children = []) {
    const node = document.createElement("div");
    node.className = className;
    node.append(...children.filter((child) => Boolean(child)));
    return node;
}
export function span(className, text) {
    const node = document.createElement("span");
    node.className = className;
    node.textContent = String(text ?? "");
    return node;
}
export function p(className, text) {
    const node = document.createElement("p");
    node.className = className;
    node.textContent = String(text ?? "");
    return node;
}
//# sourceMappingURL=dom.js.map