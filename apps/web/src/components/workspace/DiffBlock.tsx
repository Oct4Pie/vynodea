// SPDX-License-Identifier: Apache-2.0
import type { GeneralConfig } from "@/lib/api";

type DiffDisplay = GeneralConfig["diffDisplay"];

interface DiffBlockProps {
  diff: string;
  display: DiffDisplay;
}

export function DiffBlock({ diff, display }: DiffBlockProps) {
  const visibleDiff = diff.substring(0, 50000) || "No changes.";
  if (display === "unified") {
    return (
      <pre className="text-xs font-mono bg-muted/30 rounded-md p-3 overflow-auto max-h-[60vh] whitespace-pre-wrap">
        {visibleDiff}
      </pre>
    );
  }

  const rows = splitDiffRows(visibleDiff);
  return (
    <div className="overflow-auto max-h-[60vh] rounded-md border bg-muted/20 text-xs font-mono">
      <div className="grid grid-cols-2 border-b bg-muted/50 text-[10px] uppercase text-muted-foreground">
        <div className="px-3 py-1.5 border-r">Before</div>
        <div className="px-3 py-1.5">After</div>
      </div>
      {rows.map((row, index) => (
        row.kind === "meta" ? (
          <div key={index} className="border-b bg-background/70 px-3 py-1 text-muted-foreground whitespace-pre-wrap">
            {row.text}
          </div>
        ) : (
          <div key={index} className="grid grid-cols-2 border-b last:border-b-0">
            <pre className={`min-h-6 whitespace-pre-wrap px-3 py-1 border-r ${row.kind === "remove" ? "bg-destructive/10 text-destructive" : ""}`}>{row.left}</pre>
            <pre className={`min-h-6 whitespace-pre-wrap px-3 py-1 ${row.kind === "add" ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" : ""}`}>{row.right}</pre>
          </div>
        )
      ))}
    </div>
  );
}

type SplitDiffRow =
  | { kind: "meta"; text: string }
  | { kind: "context" | "add" | "remove"; left: string; right: string };

function splitDiffRows(diff: string): SplitDiffRow[] {
  return diff.split("\n").map((line): SplitDiffRow => {
    if (line.startsWith("diff --git ") || line.startsWith("@@") || line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ")) {
      return { kind: "meta", text: line };
    }
    if (line.startsWith("-")) return { kind: "remove", left: line, right: "" };
    if (line.startsWith("+")) return { kind: "add", left: "", right: line };
    return { kind: "context", left: line, right: line };
  });
}
