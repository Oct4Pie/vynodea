// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useState } from "react";
import { Check, ShieldAlert, X } from "lucide-react";
import { approvalCategoryLabels, APPROVAL_ACTIONS } from "@vynodea/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { api, apiJson, type Approval, type Workspace } from "@/lib/api";

export function Approvals({ workspaces, onChanged }: { workspaces: Workspace[]; onChanged: () => void }) {
  const [items, setItems] = useState<Approval[] | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const { toast, toastError } = useToast();

  const load = useCallback(async () => {
    try {
      setItems(await apiJson(api.api.approvals.$get()));
    } catch (e) {
      toastError(e, "approvals");
    }
  }, [toastError]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 5_000);
    return () => clearInterval(timer);
  }, [load]);

  async function respond(id: string, decision: "approve" | "deny") {
    if (!password) {
      toast("Enter the approval password first.", "warning");
      return;
    }
    setBusy(id);
    try {
      const route = api.api.approvals[":id"][decision];
      const result = await apiJson(route.$post({ param: { id }, json: { password } }));
      toast(`${result.id} ${result.status}.`, decision === "approve" ? "success" : "info");
      await load();
      onChanged();
    } catch (e) {
      toastError(e, "approval");
    } finally {
      setBusy(null);
    }
  }

  const visible = (items ?? []).filter((item) => showAll || item.status === "pending").slice().reverse();
  const workspaceName = (id?: string) => workspaces.find((item) => item.id === id)?.name ?? id ?? "-";

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h2 className="text-xl font-semibold">Approvals</h2>
          <p className="text-sm text-muted-foreground">Agents wait here before gated actions. Approving lets the agent retry that exact request once.</p>
        </div>
        <div className="flex items-center gap-2">
          <Input type="password" aria-label="Approval password" placeholder="Approval password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} className="w-48" />
          <Button size="sm" variant="outline" onClick={() => setShowAll((v) => !v)}>{showAll ? "Pending only" : "Show all"}</Button>
        </div>
      </div>

      {items === null ? <Skeleton className="h-32 w-full" /> : visible.length === 0 ? (
        <Card><CardContent className="py-10 text-center text-sm text-muted-foreground">{showAll ? "No approval requests yet." : "Nothing waiting for approval."}</CardContent></Card>
      ) : visible.map((item) => (
        <Card key={item.id}>
          <CardHeader className="flex flex-row items-start justify-between gap-3 pb-2">
            <div className="min-w-0">
              <CardTitle className="flex items-center gap-2 text-base"><ShieldAlert className="h-4 w-4" />{approvalCategoryLabels[APPROVAL_ACTIONS[item.action]].label}</CardTitle>
              <p className="text-xs text-muted-foreground">{item.reason} · {workspaceName(item.workspaceId)} · {new Date(item.createdAt).toLocaleString()}</p>
            </div>
            <div className="flex shrink-0 gap-1">
              <Badge variant={item.risk === "high" || item.risk === "blocked" ? "destructive" : "secondary"}>{item.risk}</Badge>
              <Badge variant="outline">{item.status}</Badge>
            </div>
          </CardHeader>
          <CardContent className="space-y-3">
            <pre className="max-h-48 overflow-auto rounded-md bg-muted p-3 text-xs">{JSON.stringify(item.request, null, 2)}</pre>
            {item.status === "pending" && (
              <div className="flex justify-end gap-2">
                <Button size="sm" variant="outline" disabled={busy === item.id} onClick={() => void respond(item.id, "deny")}><X className="mr-1 h-4 w-4" />Deny</Button>
                <Button size="sm" disabled={busy === item.id} onClick={() => void respond(item.id, "approve")}><Check className="mr-1 h-4 w-4" />Approve</Button>
              </div>
            )}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
