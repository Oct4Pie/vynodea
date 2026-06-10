// SPDX-License-Identifier: Apache-2.0
import { useEffect, useRef } from "react";
import type { ConfirmPrompt } from "./types";

export function ConfirmDialog({ prompt, onClose }: { prompt: ConfirmPrompt; onClose: () => void }) {
  const dialogRef = useRef<HTMLElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  // Auto-focus cancel button (safer default)
  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  // Escape key to close
  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
      // Focus trap
      if (e.key === "Tab" && dialogRef.current) {
        const focusable = dialogRef.current.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey) {
          if (document.activeElement === first) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  return (
    <div className="confirm-overlay" role="presentation" onClick={onClose}>
      <section
        ref={dialogRef}
        className="confirm-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-title"
        aria-describedby="confirm-message"
        onClick={(e) => e.stopPropagation()}
      >
        <h2 id="confirm-title">{prompt.title}</h2>
        <p id="confirm-message">{prompt.message}</p>
        <div className="confirm-actions">
          <button ref={cancelRef} type="button" onClick={onClose}>Cancel</button>
          <button
            type="button"
            className={prompt.tone === "danger" ? "btn-danger" : "btn-primary"}
            onClick={prompt.onConfirm}
          >
            {prompt.confirmLabel}
          </button>
        </div>
      </section>
    </div>
  );
}
