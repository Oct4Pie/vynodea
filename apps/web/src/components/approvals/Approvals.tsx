// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronRight, KeyRound, ShieldCheck, X } from "lucide-react";
import { APPROVAL_ACTIONS, approvalCategoryLabels, describeApproval, relativeTime } from "@vynodea/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/components/ui/toast";
import { EmptyState, PageHeader } from "@/components/shared/Page";
import { api, apiJson, type Approval, type Workspace } from "@/lib/api";
import { usePasswordSet } from "@/hooks/use-password-set";
import { cn } from "@/lib/utils";

type View = "pending" | "history";

export function Approvals({ workspaces, onChanged }: { workspaces: Workspace[]; onChanged: () => void }) {
  const [items, setItems] = useState<Approval[] | null>(null);
  const [view, setView] = useState<View>("pending");
  const [password, setPassword] = useState("");
  const [passwordMissing, setPasswordMissing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const passwordSet = usePasswordSet();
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

  async function respond(item: Approval, decision: "approve" | "deny", allowRoot?: boolean) {
    if (passwordSet && !password) {
      setPasswordMissing(true);
      passwordRef.current?.focus();
      return;
    }
    setBusy(item.id);
    try {
      const route = api.api.approvals[":id"][decision];
      await apiJson(route.$post({ param: { id: item.id }, json: { password: password || undefined, allowRoot } }));
      toast(decision === "approve" ? "Approved. The agent can retry it once." : "Denied.", decision === "approve" ? "success" : "info");
      await load();
      onChanged();
    } catch (e) {
      toastError(e, "approval");
    } finally {
      setBusy(null);
    }
  }

  const all = (items ?? []).slice().reverse();
  const pending = all.filter((item) => item.status === "pending");
  const history = all.filter((item) => item.status !== "pending");
  const workspaceName = (id?: string) => workspaces.find((item) => item.id === id)?.name ?? id;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Approvals"
        description="Agents stop here before actions your rules gate. Approving lets the agent retry that exact request once."
      />

      <div role="tablist" aria-label="Approvals" className="flex gap-1 border-b">
        <Tab active={view === "pending"} onClick={() => setView("pending")}>
          Waiting{pending.length > 0 ? <span className="ml-2 rounded-full bg-primary px-1.5 text-xs text-primary-foreground">{pending.length}</span> : null}
        </Tab>
        <Tab active={view === "history"} onClick={() => setView("history")}>
          History
        </Tab>
      </div>

      {items === null ? (
        <Skeleton className="h-40 w-full" />
      ) : view === "pending" ? (
        <div className="flex flex-col gap-4">
          {passwordSet && <PasswordField
            inputRef={passwordRef}
            value={password}
            missing={passwordMissing && !password}
            onChange={(value) => {
              setPassword(value);
              setPasswordMissing(false);
            }}
          />}
          {pending.length === 0 ? (
            <EmptyState icon={<ShieldCheck className="size-5" />} title="Nothing waiting for approval.">
              When an agent asks to do something your rules gate, it shows up here. This page checks every few seconds.
            </EmptyState>
          ) : (
            pending.map((item) => (
              <PendingCard
                key={item.id}
                item={item}
                workspace={workspaceName(item.workspaceId)}
                busy={busy === item.id}
                onApprove={(allowRoot) => void respond(item, "approve", allowRoot)}
                onDeny={() => void respond(item, "deny")}
              />
            ))
          )}
        </div>
      ) : history.length === 0 ? (
        <EmptyState icon={<ShieldCheck className="size-5" />} title="No approval requests yet." />
      ) : (
        <Card className="divide-y overflow-hidden">
          {history.map((item) => (
            <HistoryRow key={item.id} item={item} workspace={workspaceName(item.workspaceId)} />
          ))}
        </Card>
      )}
    </div>
  );
}

function Tab({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        "-mb-px flex cursor-pointer items-center border-b-2 px-3 py-2 text-sm transition-colors",
        active ? "border-primary font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"
      )}
    >
      {children}
    </button>
  );
}

function PasswordField({
  inputRef,
  value,
  missing,
  onChange,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>;
  value: string;
  missing: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-xl border bg-card p-4 sm:flex-row sm:items-center sm:gap-4">
      <div className="flex min-w-0 flex-1 items-start gap-3">
        <KeyRound className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <div className="text-sm">
          <p className="font-medium">Approval password</p>
          <p className={missing ? "text-destructive" : "text-muted-foreground"}>
            {missing ? "Enter it to approve or deny." : "Needed to approve or deny. Kept in this tab only."}
          </p>
        </div>
      </div>
      <Input
        ref={inputRef}
        type="password"
        aria-label="Approval password"
        aria-invalid={missing || undefined}
        autoComplete="current-password"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="sm:w-64"
      />
    </div>
  );
}

const riskLabels: Record<Approval["risk"], string> = { medium: "Medium risk", high: "High risk", blocked: "Blocked pattern" };

function PendingCard({
  item,
  workspace,
  busy,
  onApprove,
  onDeny,
}: {
  item: Approval;
  workspace?: string;
  busy: boolean;
  onApprove: (allowRoot?: boolean) => void;
  onDeny: () => void;
}) {
  const [allowRoot, setAllowRoot] = useState(false);
  const isCommand = item.action === "exec.run" || item.action === "exec.start";
  const command = typeof item.request.cmd === "string" ? item.request.cmd : null;
  const folder = typeof item.request.path === "string" ? item.request.path : null;
  return (
    <Card className="flex flex-col gap-4 p-5 sm:p-6">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge variant={item.risk === "medium" ? "warning" : "destructive"}>{riskLabels[item.risk]}</Badge>
        <span>{approvalCategoryLabels[APPROVAL_ACTIONS[item.action]].label}</span>
        <span aria-hidden="true">·</span>
        <span>{relativeTime(item.createdAt)}</span>
        <span aria-hidden="true">·</span>
        <span>{expiresIn(item.expiresAt)}</span>
      </div>

      {isCommand && command ? (
        <div className="flex flex-col gap-2">
          <p className="text-sm font-medium">{item.action === "exec.start" ? "Start a process" : "Run a command"}</p>
          <pre className="overflow-x-auto rounded-lg border bg-code px-3 py-2.5 font-mono text-[13px] whitespace-pre-wrap break-all">
            <span className="text-muted-foreground select-none">$ </span>
            {command}
          </pre>
        </div>
      ) : (
        <p className="text-[15px] font-medium">{describeApproval(item)}</p>
      )}

      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1 text-sm">
        <dt className="text-muted-foreground">Workspace</dt>
        <dd className="min-w-0 truncate">{workspace ?? "None"}</dd>
        <dt className="text-muted-foreground">Asked by</dt>
        <dd className="min-w-0 truncate">{item.agentName ?? item.clientId}</dd>
        {folder && (
          <>
            <dt className="text-muted-foreground">Path</dt>
            <dd className="min-w-0 break-all font-mono text-xs">{folder}</dd>
          </>
        )}
        {item.rule && (
          <>
            <dt className="text-muted-foreground">Rule</dt>
            <dd className="min-w-0 break-all font-mono text-xs">{item.rule}</dd>
          </>
        )}
      </dl>

      {item.action === "workspace.openFolder" && folder && (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={allowRoot} onChange={(e) => setAllowRoot(e.target.checked)} />
          Also let agents open folders under {folder} without asking
        </label>
      )}

      <details className="group text-sm">
        <summary className="flex w-fit cursor-pointer list-none items-center gap-1 text-muted-foreground hover:text-foreground">
          <ChevronRight className="size-4 transition-transform group-open:rotate-90" />
          Full request
        </summary>
        <pre className="mt-2 max-h-60 overflow-auto rounded-lg border bg-code p-3 font-mono text-xs">{JSON.stringify(item.request, null, 2)}</pre>
      </details>

      <div className="flex flex-col-reverse gap-2 border-t pt-4 sm:flex-row sm:justify-end">
        <Button variant="outline" disabled={busy} onClick={onDeny}>
          <X />
          Deny
        </Button>
        <Button disabled={busy} onClick={() => onApprove(allowRoot)}>
          <Check />
          Approve
        </Button>
      </div>
    </Card>
  );
}

const statusVariants: Record<Approval["status"], "success" | "destructive" | "secondary" | "outline"> = {
  pending: "outline",
  approved: "success",
  used: "success",
  denied: "destructive",
  expired: "secondary",
};

const statusLabels: Record<Approval["status"], string> = {
  pending: "Waiting",
  approved: "Approved",
  used: "Approved, used",
  denied: "Denied",
  expired: "Expired",
};

function HistoryRow({ item, workspace }: { item: Approval; workspace?: string }) {
  return (
    <div className="flex flex-col gap-1.5 px-4 py-3 sm:flex-row sm:items-center sm:gap-4 sm:px-5">
      <Badge variant={statusVariants[item.status]} className="w-fit">
        {statusLabels[item.status]}
      </Badge>
      <p className="min-w-0 flex-1 truncate font-mono text-[13px]">{describeApproval(item)}</p>
      <p className="shrink-0 text-xs text-muted-foreground">
        {workspace ? `${workspace} · ` : ""}
        {relativeTime(item.resolvedAt ?? item.createdAt)}
      </p>
    </div>
  );
}

function expiresIn(iso: string): string {
  const minutes = Math.round((Date.parse(iso) - Date.now()) / 60_000);
  if (!Number.isFinite(minutes)) return "";
  if (minutes <= 0) return "expires now";
  if (minutes < 60) return `expires in ${minutes}m`;
  return `expires in ${Math.round(minutes / 60)}h`;
}
