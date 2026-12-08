// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useState } from "react";
import { Lock, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { useToast } from "@/components/ui/toast";
import { api, apiJson } from "@/lib/api";
import type { PermissionRule } from "@/lib/api";
import { usePasswordSet } from "@/hooks/use-password-set";

const effectOrder = { deny: 0, ask: 1, allow: 2 } as const;

export function PermissionSettings() {
  const { toast, toastError } = useToast();
  const [roots, setRoots] = useState<string[]>([]);
  const [rules, setRules] = useState<PermissionRule[]>([]);
  const [keepDefaults, setKeepDefaults] = useState(true);
  const [lock, setLock] = useState<{ by: string; at: string; reason?: string } | null>(null);
  const [newRoot, setNewRoot] = useState("");
  const [effect, setEffect] = useState<"allow" | "ask" | "deny">("ask");
  const [ruleText, setRuleText] = useState("");
  const [password, setPassword] = useState("");
  const passwordSet = usePasswordSet();
  const needsPassword = passwordSet && !password;

  const load = useCallback(async () => {
    const [r, rs, keep, l] = await Promise.all([
      apiJson(api.api.permissions.roots.$get()),
      apiJson(api.api.permissions.rules.$get()),
      apiJson(api.api.permissions["keep-default-denies"].$get()),
      apiJson(api.api.permissions["bypass-lock"].$get())
    ]);
    setRoots(r);
    setRules([...rs].sort((a, b) => effectOrder[a.effect] - effectOrder[b.effect]));
    setKeepDefaults(keep.keep);
    setLock(l.lock);
  }, []);

  useEffect(() => {
    void load().catch((e: unknown) => toastError(e, "permissions"));
  }, [load, toastError]);

  async function run(label: string, action: () => Promise<unknown>) {
    try {
      await action();
      await load();
      toast(label, "success");
    } catch (e) {
      toastError(e, label.toLowerCase());
    }
  }

  function addRule() {
    const match = /^(exec|read|write)\((.+)\)$/s.exec(ruleText.trim());
    if (!match?.[1] || !match[2]) {
      toastError(new Error("Write rules like exec(npm test*), read(~/.ssh/**) or write(**/.env*)."), "adding rule");
      return;
    }
    const tool = match[1] === "exec" ? "exec" : match[1] === "read" ? "read" : "write";
    void run("Rule added", () => apiJson(api.api.permissions.rules.$post({ json: { effect, tool, pattern: match[2].trim() } })).then(() => setRuleText("")));
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Allowed folders</CardTitle>
          <CardDescription>Agents can open folders under these without asking. Anything else needs your approval.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          {roots.length === 0 ? <p className="text-muted-foreground">None.</p> : (
            <ul className="divide-y rounded-md border">
              {roots.map((root) => (
                <li key={root} className="flex items-center justify-between gap-2 px-3 py-2">
                  <span className="font-mono text-xs break-all">{root}</span>
                  <Button size="sm" variant="ghost" aria-label={`Remove ${root}`} onClick={() => void run("Removed", () => apiJson(api.api.permissions.roots.remove.$post({ json: { path: root } })))}>
                    <Trash2 className="size-3.5" />
                  </Button>
                </li>
              ))}
            </ul>
          )}
          <div className="flex gap-2">
            <Input value={newRoot} onChange={(e) => setNewRoot(e.target.value)} placeholder="/Users/you/code" />
            <Button variant="outline" disabled={!newRoot.trim()} onClick={() => void run("Folder allowed", () => apiJson(api.api.permissions.roots.$post({ json: { path: newRoot.trim() } })).then(() => setNewRoot("")))}>Add</Button>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Rules</CardTitle>
          <CardDescription>deny beats ask, and ask beats allow. A command no rule matches runs. In bypass only deny rules apply.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <ul className="divide-y rounded-md border">
            {rules.map((rule) => (
              <li key={rule.id} className="flex items-center justify-between gap-2 px-3 py-2">
                <span className="flex items-center gap-2 min-w-0">
                  <Badge variant={rule.effect === "deny" ? "destructive" : rule.effect === "ask" ? "warning" : "success"}>{rule.effect}</Badge>
                  <span className="font-mono text-xs break-all">{rule.tool}({rule.pattern})</span>
                  {rule.workspaceId && <span className="text-muted-foreground text-xs">one workspace</span>}
                  {rule.builtIn && <span className="text-muted-foreground text-xs">built in</span>}
                </span>
                <Button size="sm" variant="ghost" aria-label="Remove rule" onClick={() => void run("Rule removed", () => apiJson(api.api.permissions.rules[":id"].$delete({ param: { id: rule.id } })))}>
                  <Trash2 className="size-3.5" />
                </Button>
              </li>
            ))}
          </ul>
          <div className="flex gap-2">
            <select className="rounded-md border bg-background px-2" value={effect} onChange={(e) => setEffect(e.target.value === "allow" ? "allow" : e.target.value === "deny" ? "deny" : "ask")}>
              <option value="deny">deny</option>
              <option value="ask">ask</option>
              <option value="allow">allow</option>
            </select>
            <Input value={ruleText} onChange={(e) => setRuleText(e.target.value)} placeholder="exec(npm test*)" />
            <Button variant="outline" disabled={!ruleText.trim()} onClick={addRule}>Add</Button>
          </div>
          <label className="flex items-center gap-2">
            <input type="checkbox" checked={keepDefaults} onChange={(e) => void run("Saved", () => apiJson(api.api.permissions["keep-default-denies"].$put({ json: { keep: e.target.checked } })))} />
            Keep the built-in deny rules in bypass
          </label>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2"><Lock className="size-4" /> Bypass lock</CardTitle>
          <CardDescription>While locked, nobody can turn on bypass from the CLI, the dashboard or vynodea start --bypass.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <p>{lock ? `Locked by ${lock.by}${lock.reason ? `. ${lock.reason}` : ""}` : "Not locked."}</p>
          <div className="flex gap-2">
            {passwordSet && <Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} placeholder="Approval password" />}
            {lock ? (
              <Button variant="outline" disabled={needsPassword} onClick={() => void run("Lock removed", () => apiJson(api.api.permissions["bypass-lock"].remove.$post({ json: { password: password || undefined } }))).then(() => setPassword(""))}>Unlock</Button>
            ) : (
              <Button variant="outline" disabled={needsPassword} onClick={() => void run("Bypass locked", () => apiJson(api.api.permissions["bypass-lock"].$post({ json: { password: password || undefined } }))).then(() => setPassword(""))}>Lock</Button>
            )}
            <Button variant="outline" disabled={needsPassword} onClick={() => void run("Settings signed again", () => apiJson(api.api.permissions.reseal.$post({ json: { password: password || undefined } }))).then(() => setPassword(""))}>
              Accept changed settings
            </Button>
          </div>
          <p className="text-muted-foreground">Use Accept changed settings only after a warning that settings changed outside Vynodea, once you have checked them.</p>
        </CardContent>
      </Card>
    </div>
  );
}
