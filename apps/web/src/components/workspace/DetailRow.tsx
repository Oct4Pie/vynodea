// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from "react";

export function DetailRow({ label, value, mono, children }: { label: string; value?: string; mono?: boolean; children?: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-muted-foreground shrink-0">{label}</span>
      {children ?? <span className={`font-medium text-xs truncate ${mono ? "font-mono" : ""}`}>{value ?? "-"}</span>}
    </div>
  );
}
