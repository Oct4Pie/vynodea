// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { ArrowRight, Boxes, ShieldAlert } from "lucide-react";
import { relativeTime } from "@vynodea/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { CodeBlock, Command, CopyField } from "@/components/shared/Copy";
import { EmptyState, PageHeader, Section } from "@/components/shared/Page";
import type { RuntimeSummary, Workspace } from "@/lib/api";
import { cn } from "@/lib/utils";

interface OverviewProps {
  summary: RuntimeSummary | null;
  workspaces: Workspace[];
  loading: boolean;
}

export function Overview({ summary, workspaces, loading }: OverviewProps) {
  const running = workspaces.filter((w) => w.status === "running").length;
  const waiting = summary?.approvalCount ?? 0;

  return (
    <div className="flex flex-col gap-8">
      <PageHeader title="Home" description="The Vynodea runtime on this computer." />

      {summary ? <SafetyAlerts summary={summary} /> : null}

      {waiting > 0 ? <ApprovalsWaiting count={waiting} /> : null}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Workspaces" value={loading ? null : workspaces.length} />
        <Stat label="Running" value={loading ? null : running} />
        <Stat label="Processes" value={loading ? null : (summary?.processCount ?? null)} />
        <Stat label="Services" value={loading ? null : (summary?.serviceCount ?? null)} />
      </div>

      {summary ? <ConnectSection summary={summary} /> : <Skeleton className="h-48 w-full" />}

      <Section
        title="Recent workspaces"
        actions={
          workspaces.length > 0 ? (
            <a href="#workspaces" className="text-sm text-primary hover:underline">
              View all
            </a>
          ) : null
        }
      >
        {loading ? (
          <Skeleton className="h-24 w-full" />
        ) : workspaces.length === 0 ? (
          <EmptyState
            icon={<Boxes className="size-5" />}
            title="No workspaces yet"
            action={
              <Button asChild variant="outline">
                <a href="#workspaces">Create a workspace</a>
              </Button>
            }
          >
            Each project gets its own container. Agents can also create one when they start a task.
          </EmptyState>
        ) : (
          <Card className="divide-y overflow-hidden">
            {workspaces.slice(0, 5).map((ws) => (
              <a key={ws.id} href={`#workspace-detail/${ws.id}`} className="flex items-center gap-3 px-4 py-3 hover:bg-secondary/50 sm:px-5">
                <WorkspaceStatus status={ws.status} />
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{ws.name}</span>
                <span className="shrink-0 text-xs text-muted-foreground">{ws.lastUsedAt ? relativeTime(ws.lastUsedAt) : ""}</span>
              </a>
            ))}
          </Card>
        )}
      </Section>
    </div>
  );
}

function ApprovalsWaiting({ count }: { count: number }) {
  return (
    <a
      href="#approvals"
      className="flex items-center gap-4 rounded-xl border border-primary/30 bg-accent p-4 transition-colors hover:border-primary/60 sm:p-5"
    >
      <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground">
        <ShieldAlert className="size-5" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="font-medium">{count === 1 ? "An agent is waiting for your approval" : `${count} requests are waiting for your approval`}</p>
        <p className="text-sm text-muted-foreground">{count === 1 ? "It is paused" : "They are paused"} until you approve or deny.</p>
      </div>
      <span className="hidden items-center gap-1 text-sm font-medium text-primary sm:flex">
        Review <ArrowRight className="size-4" />
      </span>
    </a>
  );
}

function Stat({ label, value }: { label: string; value: number | null }) {
  return (
    <Card className="flex flex-col gap-1 p-4">
      <span className="text-sm text-muted-foreground">{label}</span>
      {value === null ? <Skeleton className="h-8 w-10" /> : <span className="text-2xl font-semibold tabular-nums">{value}</span>}
    </Card>
  );
}

function WorkspaceStatus({ status }: { status: Workspace["status"] }) {
  const variant = status === "running" ? "success" : status === "error" ? "destructive" : "secondary";
  const label = status === "created" ? "New" : status[0].toUpperCase() + status.slice(1);
  return (
    <Badge variant={variant} className="w-20 justify-center">
      {label}
    </Badge>
  );
}

function ConnectSection({ summary }: { summary: RuntimeSummary }) {
  const remote = summary.clientUrls.mcpRemote;
  return (
    <Section title="Connect an MCP client" description="Clients on this computer can use the local URL. Web clients like Claude.ai and ChatGPT need the remote one.">
      <Card className="flex flex-col gap-5 p-5 sm:p-6">
        <CopyField label="Local MCP URL" value={summary.clientUrls.mcpLocal} />
        {remote ? (
          <CopyField label="Remote MCP URL" value={remote} />
        ) : (
          <div className="flex flex-col gap-2">
            <span className="text-xs font-medium text-muted-foreground">Remote MCP URL</span>
            <p className="text-sm text-muted-foreground">Not set up. Run these to get a public HTTPS URL from vynodea.dev.</p>
            <Command command="vynodea remote login" />
            <Command command="vynodea remote connect" />
          </div>
        )}
        <ClientConfigs items={summary.clientSetup} />
      </Card>
    </Section>
  );
}

function ClientConfigs({ items }: { items: RuntimeSummary["clientSetup"] }) {
  const [selected, setSelected] = useState(0);
  const current = items[selected];
  if (!current) return null;
  return (
    <div className="flex flex-col gap-3 border-t pt-5">
      <span className="text-xs font-medium text-muted-foreground">Client config</span>
      <div role="tablist" aria-label="Client" className="flex flex-wrap gap-1">
        {items.map((item, index) => (
          <button
            key={item.title}
            type="button"
            role="tab"
            aria-selected={index === selected}
            onClick={() => setSelected(index)}
            className={cn(
              "cursor-pointer rounded-lg px-3 py-1.5 text-sm transition-colors",
              index === selected ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:text-foreground"
            )}
          >
            {item.title}
          </button>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">{current.mode}</p>
      <CodeBlock code={current.value} />
    </div>
  );
}

function SafetyAlerts({ summary }: { summary: RuntimeSummary }) {
  const { runtime, workspaces } = summary.bypass;
  const lines = [
    ...(runtime ? [`Every workspace${runtime.until ? ` until ${new Date(runtime.until).toLocaleString()}` : " until the runtime stops"}`] : []),
    ...workspaces.map((item) => `${item.name}${item.until ? ` until ${new Date(item.until).toLocaleString()}` : ""}`)
  ];
  if (!lines.length && summary.integrity.ok) return null;
  return (
    <div className="flex flex-col gap-3">
      {lines.length > 0 && (
        <div className="flex items-start gap-3 rounded-lg border border-destructive bg-destructive/10 p-4 text-sm text-destructive">
          <ShieldAlert className="mt-0.5 size-4 shrink-0" />
          <div>
            <p className="font-semibold">Bypass: no sandbox, no approvals</p>
            <ul className="mt-1 list-disc pl-4">
              {lines.map((line) => <li key={line}>{line}</li>)}
            </ul>
          </div>
        </div>
      )}
      {summary.integrity.problems.map((problem) => (
        <div key={problem} className="flex items-start gap-3 rounded-lg border border-destructive bg-destructive/10 p-4 text-sm text-destructive">
          <ShieldAlert className="mt-0.5 size-4 shrink-0" />
          <p>{problem}</p>
        </div>
      ))}
    </div>
  );
}
