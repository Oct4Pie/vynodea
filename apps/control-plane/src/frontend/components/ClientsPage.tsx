// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { Plug, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { ClientSetup } from "./ClientSetup";
import { EmptyState, PageHeader } from "./shared/Layout";
import { StatusPill } from "./shared/StatusPill";
import { activeRuntimes, mcpUrlFor, runtimeState, type Summary } from "./shared";

export function ClientsPage({ summary }: { summary: Summary | null }) {
  const runtimes = activeRuntimes(summary?.runtimes ?? []);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const runtime = runtimes.find((r) => r.id === selectedId) ?? runtimes[0];

  return (
    <div>
      <PageHeader
        title="Connect a client"
        description="Add your runtime URL to an MCP client. The client sends you to vynodea.dev once to sign in and approve access."
      />
      {!runtime ? (
        summary ? (
          <EmptyState
            icon={<Plug className="size-5" />}
            title="Create a runtime first"
            action={
              <Button asChild>
                <a href="#/runtimes/new">
                  <Plus /> Create a runtime
                </a>
              </Button>
            }
          >
            Clients connect to a runtime URL. Create one, link your computer, then come back here.
          </EmptyState>
        ) : null
      ) : (
        <div className="flex flex-col gap-6">
          {runtimes.length > 1 ? (
            <div className="flex flex-col gap-2">
              <span className="text-sm font-medium">Runtime</span>
              <div className="flex flex-wrap gap-2">
                {runtimes.map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => setSelectedId(r.id)}
                    aria-pressed={r.id === runtime.id}
                    className={cn(
                      "flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 text-sm transition-colors",
                      r.id === runtime.id ? "border-primary bg-accent" : "bg-card hover:bg-secondary"
                    )}
                  >
                    <span className="font-medium">{r.slug}</span>
                    <StatusPill state={runtimeState(r)} short className="text-xs" />
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          <Card className="p-5 sm:p-6">
            <ClientSetup mcpUrl={mcpUrlFor(runtime)} />
          </Card>
          {runtimeState(runtime) !== "connected" ? (
            <p className="text-sm text-muted-foreground">
              {runtime.slug} is not connected yet, so clients can&apos;t reach it.{" "}
              <a href={`#/runtimes/${runtime.id}`} className="text-primary hover:underline">
                Connect your computer
              </a>
            </p>
          ) : null}
        </div>
      )}
    </div>
  );
}
