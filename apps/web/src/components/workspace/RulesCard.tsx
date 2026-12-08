// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/components/ui/toast";
import { RuleForm, RuleRow, sortRules } from "@/components/PermissionSettings";
import { api, apiJson } from "@/lib/api";
import type { PermissionRule, Workspace } from "@/lib/api";

export function RulesCard({ ws }: { ws: Workspace }) {
  const { toast, toastError } = useToast();
  const [rules, setRules] = useState<PermissionRule[]>([]);

  const load = useCallback(async () => {
    setRules(sortRules(await apiJson(api.api.permissions.rules.$get())));
  }, []);

  useEffect(() => {
    void load().catch((e: unknown) => toastError(e, "rules"));
  }, [load, toastError]);

  async function run(label: string, action: () => Promise<unknown>): Promise<boolean> {
    try {
      await action();
      await load();
      toast(label, "success");
      return true;
    } catch (e) {
      toastError(e, label.toLowerCase());
      return false;
    }
  }

  const own = rules.filter((rule) => rule.workspaceId === ws.id);
  const shared = rules.filter((rule) => !rule.workspaceId);

  return (
    <Card className="sm:col-span-2">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm">Rules</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-muted-foreground">
          {"Rules here add to the rules for all workspaces. When several match, deny beats ask and ask beats allow, so an allow here can't override an ask or deny for all workspaces."}
        </p>
        {own.length === 0 ? <p className="text-muted-foreground">No rules for this workspace only.</p> : (
          <ul className="divide-y rounded-md border">
            {own.map((rule) => (
              <RuleRow key={rule.id} rule={rule} onRemove={() => void run("Rule removed", () => apiJson(api.api.permissions.rules[":id"].$delete({ param: { id: rule.id } })))} />
            ))}
          </ul>
        )}
        <RuleForm onAdd={(rule) => run("Rule added", () => apiJson(api.api.permissions.rules.$post({ json: { ...rule, workspaceId: ws.id } })))} />
        <details className="group">
          <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-muted-foreground hover:text-foreground">
            <ChevronRight className="size-4 transition-transform group-open:rotate-90" />
            Rules for all workspaces ({shared.length})
          </summary>
          <ul className="mt-2 divide-y rounded-md border">
            {shared.map((rule) => <RuleRow key={rule.id} rule={rule} />)}
          </ul>
          <p className="mt-2 text-muted-foreground">Change these in <a className="underline hover:text-foreground" href="#settings/permissions">Settings</a>.</p>
        </details>
      </CardContent>
    </Card>
  );
}
