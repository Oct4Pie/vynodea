// SPDX-License-Identifier: Apache-2.0
import { cn } from "@/lib/utils";
import type { RuntimeState } from "./types";

const styles: Record<RuntimeState, { label: string; dot: string; text: string }> = {
  connected: { label: "Connected", dot: "bg-success", text: "text-success" },
  waiting: { label: "Waiting for your machine", dot: "bg-warning", text: "text-warning" },
  offline: { label: "Offline", dot: "bg-muted-foreground", text: "text-muted-foreground" },
};

export function StatusPill({ state, short, className }: { state: RuntimeState; short?: boolean; className?: string }) {
  const style = styles[state];
  return (
    <span className={cn("inline-flex items-center gap-2 text-sm font-medium whitespace-nowrap", style.text, className)}>
      <span className="relative flex size-2">
        {state === "connected" ? <span className={cn("absolute inline-flex size-full animate-ping rounded-full opacity-50", style.dot)} /> : null}
        <span className={cn("relative inline-flex size-2 rounded-full", style.dot)} />
      </span>
      {short && state === "waiting" ? "Not connected" : style.label}
    </span>
  );
}
