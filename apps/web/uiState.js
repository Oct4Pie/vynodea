import { escapeHtml } from "./dom.js";
export async function copyText(value) {
    if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        return;
    }
    const node = document.createElement("textarea");
    node.value = value;
    node.style.position = "fixed";
    node.style.opacity = "0";
    document.body.append(node);
    node.select();
    document.execCommand("copy");
    node.remove();
}
export function setOutput(refs, subtitle, content) {
    refs.outputSubtitle.textContent = String(subtitle ?? "");
    refs.output.textContent = String(content ?? "");
}
export function setStatus(refs, text) {
    refs.status.textContent = String(text ?? "");
}
export function toast(message, type = "info") {
    const container = document.getElementById("toast-container");
    if (!container)
        return;
    const node = document.createElement("div");
    node.className = `toast toast-${type}`;
    const icon = type === "success" ? "&#10003;" : type === "error" ? "&#10007;" : type === "warning" ? "&#9888;" : "&#9432;";
    node.innerHTML = `<span class="toast-icon">${icon}</span><span>${escapeHtml(message)}</span>`;
    container.appendChild(node);
    const duration = type === "error" ? 6000 : 3200;
    setTimeout(() => {
        node.classList.add("toast-out");
        node.addEventListener("animationend", () => node.remove());
    }, duration);
}
export function confirmAction(options) {
    return new Promise((resolve) => {
        const previousActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const overlay = document.createElement("div");
        overlay.className = "confirm-overlay";
        overlay.setAttribute("role", "presentation");
        const dialog = document.createElement("section");
        dialog.className = "confirm-dialog";
        dialog.setAttribute("role", "dialog");
        dialog.setAttribute("aria-modal", "true");
        dialog.setAttribute("aria-labelledby", "confirm-dialog-title");
        dialog.setAttribute("aria-describedby", "confirm-dialog-message");
        const title = document.createElement("h2");
        title.id = "confirm-dialog-title";
        title.textContent = options.title;
        const message = document.createElement("p");
        message.id = "confirm-dialog-message";
        message.textContent = options.message;
        const actions = document.createElement("div");
        actions.className = "confirm-actions";
        const cancel = document.createElement("button");
        cancel.type = "button";
        cancel.textContent = options.cancelLabel ?? "Cancel";
        const confirm = document.createElement("button");
        confirm.type = "button";
        confirm.className = options.tone === "danger" ? "btn-danger" : "btn-primary";
        confirm.textContent = options.confirmLabel ?? "Confirm";
        actions.append(cancel, confirm);
        dialog.append(title, message, actions);
        overlay.append(dialog);
        function close(result) {
            document.removeEventListener("keydown", onKeyDown);
            overlay.remove();
            previousActive?.focus();
            resolve(result);
        }
        function onKeyDown(event) {
            if (event.key === "Escape")
                close(false);
        }
        overlay.addEventListener("click", (event) => {
            if (event.target === overlay)
                close(false);
        });
        cancel.addEventListener("click", () => close(false));
        confirm.addEventListener("click", () => close(true));
        document.addEventListener("keydown", onKeyDown);
        document.body.append(overlay);
        cancel.focus();
    });
}
export async function withLoading(pendingActions, target, asyncFn, actionKey) {
    const button = target instanceof HTMLElement ? target : null;
    const effectiveActionKey = actionKey || button?.dataset?.actionLockKey;
    if (!button) {
        if (effectiveActionKey && pendingActions.has(effectiveActionKey))
            return;
        if (effectiveActionKey)
            pendingActions.add(effectiveActionKey);
        try {
            return await asyncFn();
        }
        finally {
            if (effectiveActionKey)
                pendingActions.delete(effectiveActionKey);
        }
    }
    if (effectiveActionKey && pendingActions.has(effectiveActionKey))
        return;
    if (effectiveActionKey)
        pendingActions.add(effectiveActionKey);
    const isButton = button.tagName === "BUTTON";
    const original = isButton ? button.textContent : null;
    const wasDisabled = button.disabled;
    button.disabled = true;
    if (isButton)
        button.textContent = "Working...";
    try {
        return await asyncFn();
    }
    finally {
        button.disabled = wasDisabled;
        if (isButton && original !== null)
            button.textContent = original;
        if (effectiveActionKey)
            pendingActions.delete(effectiveActionKey);
    }
}
//# sourceMappingURL=uiState.js.map