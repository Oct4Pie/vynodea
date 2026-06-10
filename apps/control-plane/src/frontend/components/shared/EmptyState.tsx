// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from "react";

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon: string;
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <span className="empty-state-icon" aria-hidden="true">{icon}</span>
      <span className="empty-state-title">{title}</span>
      {description ? <span className="empty-state-desc">{description}</span> : null}
      {action ?? null}
    </div>
  );
}
