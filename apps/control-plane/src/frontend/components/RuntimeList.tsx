// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from "react";
import { ChevronRight, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Notice, PageHeader } from "./shared/Layout";
import { StatusPill } from "./shared/StatusPill";
import { activeRuntimes, mcpUrlFor, relativeTime, runtimeState, useTick, type RuntimeListItem, type Summary } from "./shared";

interface RuntimeListProps {
  summary: Summary | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
}

export function RuntimeList({ summary, loading, error, onRetry }: RuntimeListProps) {
  useTick(10_000);
  const runtimes = activeRuntimes(summary?.runtimes ?? []);
  const limit = summary?.maxRuntimesPerUser ?? 0;
  const atLimit = summary ? runtimes.length >= limit : false;

  const newButton = atLimit ? (
    <Button disabled>
      <Plus /> New runtime
    </Button>
  ) : (
    <Button asChild>
      <a href="#/runtimes/new">
        <Plus /> New runtime
      </a>
    </Button>
  );

  return (
    <div>
      <PageHeader
        title="Runtimes"
        description="A runtime is a public MCP URL for one of your computers. Clients like Claude and ChatGPT use it to reach Vynodea on that machine."
        actions={runtimes.length > 0 ? newButton : undefined}
      />

      {error ? (
        <Notice
          tone="error"
          title="Couldn't load your runtimes"
          className="mb-6"
          action={
            <Button size="sm" variant="outline" onClick={onRetry}>
              Try again
            </Button>
          }
        >
          {error}
        </Notice>
      ) : null}

      {loading && !summary ? (
        <Card className="divide-y">
          {[0, 1].map((i) => (
            <div key={i} className="flex flex-col gap-2 p-5">
              <Skeleton className="h-4 w-32" />
              <Skeleton className="h-3 w-64" />
            </div>
          ))}
        </Card>
      ) : runtimes.length === 0 && summary ? (
        <GetStarted />
      ) : (
        <>
          <Card className="divide-y overflow-hidden">
            {runtimes.map((runtime) => (
              <RuntimeRow key={runtime.id} runtime={runtime} />
            ))}
          </Card>
          {summary ? (
            <p className="mt-3 text-sm text-muted-foreground">
              {runtimes.length} of {limit} runtimes used.{atLimit ? " Delete one to create another." : ""}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}

function RuntimeRow({ runtime }: { runtime: RuntimeListItem }) {
  const state = runtimeState(runtime);
  return (
    <a href={`#/runtimes/${runtime.id}`} className="group flex items-center gap-4 px-5 py-4 transition-colors hover:bg-secondary/50">
      <div className="flex min-w-0 flex-1 flex-col gap-1 sm:flex-row sm:items-center sm:gap-6">
        <div className="flex min-w-0 flex-col gap-0.5 sm:flex-1">
          <span className="font-medium">{runtime.slug}</span>
          <span className="truncate font-mono text-[13px] text-muted-foreground">{mcpUrlFor(runtime)}</span>
        </div>
        <div className="flex items-center gap-3 sm:w-64 sm:justify-end">
          <StatusPill state={state} short />
          {state !== "waiting" ? <span className="text-xs text-muted-foreground">{relativeTime(runtime.targetUpdatedAt)}</span> : null}
        </div>
      </div>
      <ChevronRight className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
    </a>
  );
}

function GetStarted() {
  return (
    <Card className="p-6 sm:p-8">
      <h2 className="text-lg font-semibold">Set up your first runtime</h2>
      <p className="mt-1 text-[15px] text-muted-foreground">It takes about five minutes. You&apos;ll need a terminal on the computer you want to use.</p>
      <ol className="mt-6 flex flex-col gap-5">
        <Step n={1} title="Create a runtime URL" current>
          Pick a name. It becomes part of the URL your clients use.
        </Step>
        <Step n={2} title="Link your computer">
          Install the CLI and run two commands. The runtime page shows them.
        </Step>
        <Step n={3} title="Add the URL to your client">
          Paste it into Claude, ChatGPT, Codex or another MCP client.
        </Step>
      </ol>
      <Button size="lg" className="mt-8" asChild>
        <a href="#/runtimes/new">
          <Plus /> Create a runtime
        </a>
      </Button>
    </Card>
  );
}

function Step({ n, title, current, children }: { n: number; title: string; current?: boolean; children: ReactNode }) {
  return (
    <li className="flex gap-4">
      <span
        className={
          current
            ? "flex size-7 shrink-0 items-center justify-center rounded-full bg-primary text-sm font-semibold text-primary-foreground"
            : "flex size-7 shrink-0 items-center justify-center rounded-full border text-sm font-semibold text-muted-foreground"
        }
      >
        {n}
      </span>
      <div className="flex flex-col gap-0.5 pt-0.5">
        <span className="font-medium">{title}</span>
        <span className="text-sm text-muted-foreground">{children}</span>
      </div>
    </li>
  );
}
