// SPDX-License-Identifier: Apache-2.0
import { lockKey } from "@vynodea/shared";
import { escapeHtml } from "./dom.js";
import type { ButtonLike, LoadingTarget } from "./types.js";

export interface OutputRefs {
  outputSubtitle: HTMLElement;
  output: HTMLElement;
}

export interface StatusRef {
  status: HTMLElement;
}

export async function copyText(value: string): Promise<void> {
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

export function setOutput(refs: OutputRefs, subtitle: unknown, content: unknown): void {
  refs.outputSubtitle.textContent = String(subtitle ?? "");
  refs.output.textContent = String(content ?? "");
}

export function setStatus(refs: StatusRef, text: unknown): void {
  refs.status.textContent = String(text ?? "");
}

export function toast(message: string, type = "info"): void {
  const container = document.getElementById("toast-container");
  if (!container) return;
  const node = document.createElement("div");
  node.className = `toast toast-${type}`;
  const icon = type === "success" ? "✓" : type === "error" ? "✗" : type === "warning" ? "⚠" : "ℹ";

  const iconSpan = document.createElement("span");
  iconSpan.className = "toast-icon";
  iconSpan.textContent = icon;

  const msgSpan = document.createElement("span");
  msgSpan.textContent = message;

  node.append(iconSpan, msgSpan);
  container.appendChild(node);
  const duration = type === "error" ? 6000 : 3200;
  setTimeout(() => {
    node.classList.add("toast-out");
    node.addEventListener("animationend", () => node.remove());
  }, duration);
}


export interface ConfirmOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "danger" | "primary";
}

export function confirmAction(options: ConfirmOptions): Promise<boolean> {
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

    const focusableElements = [cancel, confirm];

    function close(result: boolean): void {
      document.removeEventListener("keydown", onKeyDown);
      overlay.remove();
      previousActive?.focus();
      resolve(result);
    }

    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        close(false);
        return;
      }
      if (event.key === "Tab") {
        event.preventDefault();
        const currentIndex = focusableElements.indexOf(document.activeElement as HTMLButtonElement);
        if (event.shiftKey) {
          const prevIndex = currentIndex <= 0 ? focusableElements.length - 1 : currentIndex - 1;
          focusableElements[prevIndex].focus();
        } else {
          const nextIndex = currentIndex >= focusableElements.length - 1 ? 0 : currentIndex + 1;
          focusableElements[nextIndex].focus();
        }
      }
    }

    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) close(false);
    });
    cancel.addEventListener("click", () => close(false));
    confirm.addEventListener("click", () => close(true));
    document.addEventListener("keydown", onKeyDown);
    document.body.append(overlay);
    cancel.focus();
  });
}

export async function withLoading(
  pendingActions: Set<string>,
  target: LoadingTarget,
  asyncFn: () => Promise<unknown>,
  actionKey?: string
): Promise<unknown> {
  const button = target instanceof HTMLElement ? target as ButtonLike : null;
  const effectiveActionKey = actionKey || button?.dataset?.actionLockKey;
  if (!button) {
    if (effectiveActionKey && pendingActions.has(effectiveActionKey)) return;
    if (effectiveActionKey) pendingActions.add(effectiveActionKey);
    try {
      return await asyncFn();
    } finally {
      if (effectiveActionKey) pendingActions.delete(effectiveActionKey);
    }
  }
  if (effectiveActionKey && pendingActions.has(effectiveActionKey)) return;
  if (effectiveActionKey) pendingActions.add(effectiveActionKey);
  const isButton = button.tagName === "BUTTON";
  const original = isButton ? button.textContent : null;
  const wasDisabled = button.disabled;
  button.disabled = true;
  if (isButton) button.textContent = "Working...";
  try {
    return await asyncFn();
  } finally {
    button.disabled = wasDisabled;
    if (isButton && original !== null) button.textContent = original;
    if (effectiveActionKey) pendingActions.delete(effectiveActionKey);
  }
}
/**
 * Build a colon-delimited action lock key using the shared utility.
 *
 * Convention: `domain:entity:action:...ids`
 *   e.g. `"workspace:create:myProject"`
 *        `"runtime:abc123:configure"`
 *
 * Legacy dash-separated action names ("workspace-create") are
 * auto-converted to the colon convention ("workspace:create").
 *
 * @see lockKey in @vynodea/shared for the canonical implementation.
 */
export function actionLockKey(action: string, ...parts: unknown[]): string {
  return lockKey(action.replaceAll("-", ":"), ...parts);
}
