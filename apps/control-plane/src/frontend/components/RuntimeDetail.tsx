// SPDX-License-Identifier: Apache-2.0
import { useState, type ReactNode } from "react";
import { Check, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { ClientSetup } from "./ClientSetup";
import { ConfirmDialog } from "./shared/ConfirmDialog";
import { Command, CopyField } from "./shared/Copy";
import { BackLink, EmptyState, PageHeader, Section } from "./shared/Layout";
import { StatusPill } from "./shared/StatusPill";
import { mcpUrlFor, relativeTime, runtimeState, useInterval, useTick, type RuntimeListItem, type RuntimeState } from "./shared";

interface RuntimeDetailProps {
  runtime: RuntimeListItem | undefined;
  loading: boolean;
  onRefresh: () => void;
  onRotateToken: (id: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}

export function RuntimeDetail({ runtime, loading, onRefresh, onRotateToken, onDelete }: RuntimeDetailProps) {
  useTick(5_000);
  useInterval(onRefresh, runtime ? 5_000 : null);

  if (!runtime) {
    if (loading) {
      return (
        <div className="flex flex-col gap-4">
          <Skeleton className="h-8 w-48" />
          <Skeleton className="h-48 w-full" />
        </div>
      );
    }
    return (
      <EmptyState
        title="Runtime not found"
        action={
          <Button variant="outline" asChild>
            <a href="#/">Back to runtimes</a>
          </Button>
        }
      >
        It may have been deleted.
      </EmptyState>
    );
  }

  const state = runtimeState(runtime);
  const mcpUrl = mcpUrlFor(runtime);
  const connected = state === "connected";

  return (
    <div className="flex flex-col gap-10">
      <div>
        <PageHeader back={<BackLink href="#/">Runtimes</BackLink>} title={runtime.slug} />
        <Card className="flex flex-col gap-5 p-5 sm:p-6">
          <div className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:justify-between">
            <StatusPill state={state} />
            <span className="text-sm text-muted-foreground">
              {state === "waiting" ? "Never connected" : `Last heartbeat ${relativeTime(runtime.targetUpdatedAt)}`}
            </span>
          </div>
          <CopyField label="MCP URL" value={mcpUrl} />
        </Card>
      </div>

      {connected ? (
        <details className="group rounded-xl border bg-card">
          <summary className="cursor-pointer list-none px-5 py-4 text-sm font-medium sm:px-6">
            <span className="text-muted-foreground group-open:hidden">Show setup steps</span>
            <span className="hidden text-muted-foreground group-open:inline">Hide setup steps</span>
          </summary>
          <div className="px-5 pb-6 sm:px-6">
            <SetupSteps runtime={runtime} state={state} />
          </div>
        </details>
      ) : (
        <Section
          title="Connect your computer"
          description="Run these on the computer you want your MCP clients to work on. This page updates when it connects."
        >
          <SetupSteps runtime={runtime} state={state} />
        </Section>
      )}

      <Section title="Add it to your MCP client" description="Each client signs in once through vynodea.dev. Pick yours for the exact steps.">
        <Card className="p-5 sm:p-6">
          <ClientSetup mcpUrl={mcpUrl} />
        </Card>
      </Section>

      <DangerZone runtime={runtime} onRotateToken={onRotateToken} onDelete={onDelete} />
    </div>
  );
}

function SetupSteps({ runtime, state }: { runtime: RuntimeListItem; state: RuntimeState }) {
  const connected = state === "connected";
  return (
    <ol className="flex flex-col">
      <Step n={1} title="Install the CLI" done={connected}>
        <p>Needs Node 22 or newer and Docker. Skip this if you already have it.</p>
        <Command command="npm install -g @vynodea/cli" />
      </Step>
      <Step n={2} title="Link this computer" done={connected}>
        <p>
          This opens vynodea.dev in your browser. Choose <b className="font-medium text-foreground">{runtime.slug}</b> when asked.
        </p>
        <Command command="vynodea remote login" />
      </Step>
      <Step n={3} title="Connect" done={connected} last>
        <p>Leave it running. It keeps this URL pointed at your computer.</p>
        <Command command="vynodea remote connect" />
        <ConnectionStatus state={state} lastSeen={runtime.targetUpdatedAt ?? undefined} />
      </Step>
    </ol>
  );
}

function Step({ n, title, done, last, children }: { n: number; title: string; done: boolean; last?: boolean; children: ReactNode }) {
  return (
    <li className="relative flex gap-4 pb-8 last:pb-0">
      {!last ? <span className="absolute top-8 bottom-0 left-[13px] w-px bg-border" aria-hidden="true" /> : null}
      <span
        className={cn(
          "relative flex size-7 shrink-0 items-center justify-center rounded-full border bg-card text-sm font-semibold",
          done ? "border-success bg-success text-background" : "text-muted-foreground"
        )}
      >
        {done ? <Check className="size-4" /> : n}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-2.5 pt-0.5 text-sm text-muted-foreground">
        <h3 className="text-[15px] font-medium text-foreground">{title}</h3>
        {children}
      </div>
    </li>
  );
}

function ConnectionStatus({ state, lastSeen }: { state: RuntimeState; lastSeen?: string }) {
  if (state === "connected") {
    return (
      <p className="flex items-center gap-2 text-success">
        <Check className="size-4" /> Connected. Last heartbeat {relativeTime(lastSeen)}.
      </p>
    );
  }
  return (
    <p className="flex items-center gap-2" aria-live="polite">
      <Loader2 className="size-4 animate-spin" />
      {state === "offline" ? `Waiting for your computer. It was last online ${relativeTime(lastSeen)}.` : "Waiting for your computer to connect..."}
    </p>
  );
}

function DangerZone({ runtime, onRotateToken, onDelete }: { runtime: RuntimeListItem; onRotateToken: (id: string) => Promise<void>; onDelete: (id: string) => Promise<void> }) {
  const [confirm, setConfirm] = useState<"rotate" | "delete" | null>(null);
  return (
    <Section title="Manage">
      <Card className="divide-y">
        <div className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
          <div className="flex flex-col gap-1">
            <p className="font-medium">Unlink computer</p>
            <p className="text-sm text-muted-foreground">Issues a new connector token. The linked computer stops connecting until you run vynodea remote login again.</p>
          </div>
          <Button variant="outline" onClick={() => setConfirm("rotate")}>
            Unlink
          </Button>
        </div>
        <div className="flex flex-col gap-3 p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6">
          <div className="flex flex-col gap-1">
            <p className="font-medium">Delete runtime</p>
            <p className="text-sm text-muted-foreground">The URL stops working and connected apps lose access. The name stays reserved for a while.</p>
          </div>
          <Button variant="outline" className="text-destructive hover:text-destructive" onClick={() => setConfirm("delete")}>
            Delete
          </Button>
        </div>
      </Card>
      <ConfirmDialog
        open={confirm === "rotate"}
        onOpenChange={(open) => setConfirm(open ? "rotate" : null)}
        title={`Unlink ${runtime.slug}?`}
        description="The computer linked to this runtime will disconnect. Run vynodea remote login on it again to reconnect."
        confirmLabel="Unlink"
        onConfirm={() => onRotateToken(runtime.id)}
      />
      <ConfirmDialog
        open={confirm === "delete"}
        onOpenChange={(open) => setConfirm(open ? "delete" : null)}
        title={`Delete ${runtime.slug}?`}
        description={`${mcpUrlFor(runtime)} will stop working and every app connected to it loses access. This can't be undone.`}
        confirmLabel="Delete runtime"
        destructive
        onConfirm={() => onDelete(runtime.id)}
      />
    </Section>
  );
}
