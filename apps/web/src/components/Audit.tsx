// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState } from "react";
import { PageHeader } from "@/components/shared/Page";
import { ScrollText, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { api, apiJson } from "@/lib/api";
import type { AuditEntry } from "@/lib/api";

export function Audit() {
  const [entries, setEntries] = useState<AuditEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [toolFilter, setToolFilter] = useState("");
  const [resultFilter, setResultFilter] = useState("");

  const load = async () => {
    setLoading(true);
    try {
      setEntries(await apiJson(api.api.audit.$get()));
    } catch {} finally { setLoading(false); }
  };

  useEffect(() => { void load(); }, []);

  const filtered = entries.filter((e) => {
    if (toolFilter && !e.tool.includes(toolFilter)) return false;
    if (resultFilter && e.result !== resultFilter) return false;
    return true;
  });

  return (
    <div className="space-y-6">
      <PageHeader
        title="Activity"
        description="Every tool call agents made on this runtime, newest first."
        actions={
          <Button variant="outline" size="sm" onClick={load} disabled={loading}>
            <RefreshCw className={loading ? "animate-spin" : undefined} />
            Refresh
          </Button>
        }
      />

      <div className="flex flex-col gap-3 sm:flex-row">
        <Input placeholder="Filter by tool..." value={toolFilter} onChange={(e) => setToolFilter(e.target.value)} className="max-w-xs" />
        <select
          value={resultFilter}
          onChange={(e) => setResultFilter(e.target.value)}
          className="h-10 rounded-lg border border-input bg-card px-3 text-sm"
        >
          <option value="">All results</option>
          <option value="success">Success</option>
          <option value="failed">Failed</option>
          <option value="timed_out">Timed out</option>
          <option value="error">Error</option>
          <option value="denied">Denied</option>
        </select>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ScrollText className="h-4 w-4" />
            Log entries
            <Badge variant="secondary">{filtered.length}</Badge>
          </CardTitle>
        </CardHeader>
        <CardContent>
          {loading ? (
            <div className="space-y-2">
              {[1, 2, 3, 4, 5].map((i) => <Skeleton key={i} className="h-10 w-full" />)}
            </div>
          ) : filtered.length === 0 ? (
            <p className="text-sm text-muted-foreground text-center py-6">No entries found.</p>
          ) : (
            <div className="space-y-1 max-h-[60vh] overflow-y-auto">
              {filtered.map((entry) => (
                <div key={`${entry.clientId}-${entry.timestamp}`} className="flex items-center justify-between rounded-md border px-3 py-2 text-sm">
                  <div className="flex items-center gap-3 min-w-0">
                    <Badge
                      variant={entry.result === "success" ? "success" : entry.result === "denied" || entry.result === "timed_out" ? "warning" : entry.result === "error" || entry.result === "failed" ? "destructive" : "secondary"}
                      className="shrink-0"
                    >
                      {entry.result}
                    </Badge>
                    <span className="font-mono font-medium">{entry.tool}</span>
                    {entry.bypass && <Badge variant="destructive" className="shrink-0">bypass</Badge>}
                    {!entry.bypass && entry.mode && <Badge variant="secondary" className="shrink-0">{entry.mode}</Badge>}
                    {entry.rule && <span className="font-mono text-xs text-muted-foreground truncate">{entry.rule}</span>}
                    {entry.error && <span className="text-xs text-destructive truncate">{entry.error}</span>}
                  </div>
                  <span className="text-xs text-muted-foreground shrink-0 ml-4">
                    {new Date(entry.timestamp).toLocaleTimeString()}
                  </span>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
