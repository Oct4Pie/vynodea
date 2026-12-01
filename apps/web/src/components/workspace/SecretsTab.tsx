// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useState } from "react";
import { KeyRound, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { api, apiJson } from "@/lib/api";
import type { Workspace, WorkspaceSecret } from "@/lib/api";

const secretNamePattern = /^[A-Z_][A-Z0-9_]{0,63}$/;

export function SecretsTab({ workspace }: { workspace: Workspace }) {
  const { toast, toastError } = useToast();
  const [secrets, setSecrets] = useState<WorkspaceSecret[]>([]);
  const [loading, setLoading] = useState(true);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const workspaceId = workspace.id;
  const setupNames = workspace.setupSecretNames ?? [];

  const load = useCallback(async () => {
    try {
      setSecrets(await apiJson(api.api.workspaces[":id"].secrets.$get({ param: { id: workspaceId } })));
    } catch (e) {
      toastError(e, "secrets");
    } finally {
      setLoading(false);
    }
  }, [workspaceId, toastError]);

  useEffect(() => { void load(); }, [load]);

  const nameValid = secretNamePattern.test(name);

  async function save() {
    if (!nameValid || !value) return;
    setSaving(true);
    try {
      const saved = await apiJson(api.api.workspaces[":id"].secrets.$post({ param: { id: workspaceId }, json: { name, value } }));
      setName("");
      setValue("");
      toast(`Saved ${saved.name}`, "success");
      await load();
    } catch (e) {
      toastError(e, "saving secret");
    } finally {
      setSaving(false);
    }
  }

  async function remove(secretName: string) {
    try {
      await apiJson(api.api.workspaces[":id"].secrets[":name"].$delete({ param: { id: workspaceId, name: secretName } }));
      toast(`Deleted ${secretName}`, "success");
      await load();
    } catch (e) {
      toastError(e, "deleting secret");
    }
  }

  return (
    <div className="grid grid-cols-1 lg:grid-cols-[1fr_320px] gap-4">
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm flex items-center gap-2">
            <KeyRound className="h-3.5 w-3.5" />
            Secrets
          </CardTitle>
          <CardDescription>Values are write-only and never shown again.</CardDescription>
        </CardHeader>
        <CardContent>
          {loading ? <Skeleton className="h-20 w-full" /> : secrets.length === 0 ? (
            <p className="text-sm text-muted-foreground py-6 text-center">No secrets.</p>
          ) : (
            <div className="space-y-1">
              {secrets.map((secret) => (
                <div key={secret.name} className="flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-sm">
                  <div className="flex items-center gap-2 min-w-0 flex-wrap">
                    <span className="font-mono font-medium break-all">{secret.name}</span>
                    {setupNames.includes(secret.name) && <Badge variant="secondary" className="text-[10px]">setup</Badge>}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="hidden sm:inline text-xs text-muted-foreground">{new Date(secret.updatedAt).toLocaleString()}</span>
                    <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive" aria-label={`Delete ${secret.name}`} onClick={() => setPendingDelete(secret.name)}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">Set secret</CardTitle>
          <CardDescription>Saving an existing name replaces its value.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          <Input
            placeholder="NAME"
            aria-label="Secret name"
            value={name}
            onChange={(e) => setName(e.target.value.toUpperCase())}
            className="font-mono text-sm"
            autoComplete="off"
          />
          {name && !nameValid && <p className="text-xs text-destructive">Use A-Z, 0-9 and _, starting with a letter or _.</p>}
          <Input
            type="password"
            placeholder="Value"
            aria-label="Secret value"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") void save(); }}
            className="text-sm"
            autoComplete="new-password"
          />
          <Button size="sm" className="w-full" onClick={() => { void save(); }} disabled={saving || !nameValid || !value}>
            {saving ? "Saving..." : "Save secret"}
          </Button>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => { if (!open) setPendingDelete(null); }}
        title={`Delete ${pendingDelete ?? ""}?`}
        description="Commands and setup scripts that use this secret will stop receiving it."
        confirmLabel="Delete"
        onConfirm={async () => { if (pendingDelete) await remove(pendingDelete); }}
      />
    </div>
  );
}
