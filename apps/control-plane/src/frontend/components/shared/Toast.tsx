// SPDX-License-Identifier: Apache-2.0
import type { ToastMessage } from "./types";

export function ToastContainer({ toasts }: { toasts: ToastMessage[] }) {
  return (
    <div className="toast-container" role="status" aria-live="polite" aria-atomic="false">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.type}`}>
          <span className="toast-icon" aria-hidden="true">
            {t.type === "success" ? "✓" : t.type === "error" ? "✗" : t.type === "warning" ? "⚠" : "ⓘ"}
          </span>
          <span>{t.message}</span>
        </div>
      ))}
    </div>
  );
}
