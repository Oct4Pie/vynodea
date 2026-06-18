// SPDX-License-Identifier: Apache-2.0
import { Server, Plus, ExternalLink, Copy, Check, RefreshCw } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import type { AuthStatus, ConnectionBundle, LocalSetupRequest, PendingOAuthRequest, Summary } from "./shared";
import { cancelPendingOAuth, navigate } from "./shared";

interface HomePageProps {
  auth: AuthStatus;
  summary: Summary | null;
  summaryLoading: boolean;
  summaryError: string | null;
  selectedBundle: ConnectionBundle | null;
  localSetup: LocalSetupRequest;
  localConfigured: boolean;
  pendingOAuth: PendingOAuthRequest | null;
  isActionPending: (key: string) => boolean;
  onLoadSummary: () => void;
  onConfigureRuntime: (runtimeId: string) => void;
}

export function HomePage({
  auth,
  summary,
  summaryLoading,
  summaryError,
  selectedBundle,
  localSetup,
  localConfigured,
  pendingOAuth,
  isActionPending,
  onLoadSummary,
  onConfigureRuntime,
}: HomePageProps) {
  const runtimes = summary?.runtimes ?? [];
  const connectedCount = runtimes.filter((r) => r.status === "connected").length;

  return (
    <div className="space-y-6">
      {/* Pending OAuth */}
      {pendingOAuth && (
        <Card className="border-primary/30 bg-primary/5">
          <CardContent className="flex items-center justify-between p-4">
            <div>
              <p className="font-medium">Authorize {pendingOAuth.clientLabel}</p>
              <p className="text-sm text-muted-foreground">Complete the connection for this MCP client.</p>
            </div>
            <div className="flex gap-2">
              <Button size="sm" onClick={() => runtimes[0] && onConfigureRuntime(runtimes[0].id)} disabled={runtimes.length === 0}>
                Continue
              </Button>
              <Button size="sm" variant="ghost" onClick={() => cancelPendingOAuth(pendingOAuth)}>
                Dismiss
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* Local setup banner */}
      {localSetup && !localConfigured && runtimes.length > 0 && (
        <Card className="border-primary/30 bg-primary/5">
          <CardContent className="flex items-center justify-between p-4">
            <div>
              <p className="font-medium">Configure local CLI</p>
              <p className="text-sm text-muted-foreground">Connect your local machine to Vynodea Remote.</p>
            </div>
            <Button size="sm" onClick={() => onConfigureRuntime(runtimes[0].id)} disabled={isActionPending(`runtime:${runtimes[0].id}:configure`)}>
              {isActionPending(`runtime:${runtimes[0].id}:configure`) ? "Configuring..." : "Configure"}
            </Button>
          </CardContent>
        </Card>
      )}

      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-bold tracking-tight">
            Welcome{auth.user?.name ? `, ${auth.user.name}` : ""}
          </h2>
          <p className="text-sm text-muted-foreground">
            Manage your runtimes and connect AI agents.
          </p>
        </div>
        <Button variant="outline" size="sm" onClick={onLoadSummary} disabled={summaryLoading}>
          <RefreshCw className={`h-4 w-4 ${summaryLoading ? "animate-spin" : ""}`} />
          Refresh
        </Button>
      </div>

      {/* Error */}
      {summaryError && (
        <Card className="border-destructive/30 bg-destructive/5">
          <CardContent className="p-4 text-sm text-destructive">{summaryError}</CardContent>
        </Card>
      )}

      {/* Stats */}
      <div className="grid gap-4 sm:grid-cols-3">
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Total runtimes</CardDescription>
            <CardTitle className="text-3xl">{summaryLoading ? <Skeleton className="h-8 w-12" /> : runtimes.length}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Connected</CardDescription>
            <CardTitle className="text-3xl text-emerald-600">{summaryLoading ? <Skeleton className="h-8 w-12" /> : connectedCount}</CardTitle>
          </CardHeader>
        </Card>
        <Card>
          <CardHeader className="pb-2">
            <CardDescription>Limit</CardDescription>
            <CardTitle className="text-3xl">{summary?.maxRuntimesPerUser ?? 0}</CardTitle>
          </CardHeader>
        </Card>
      </div>

      {/* Runtimes */}
      <div>
        <div className="flex items-center justify-between mb-4">
          <h3 className="text-lg font-semibold">Your runtimes</h3>
          <Button size="sm" onClick={() => navigate({ page: "runtime-create" })}>
            <Plus className="h-4 w-4" />
            New runtime
          </Button>
        </div>

        {summaryLoading && runtimes.length === 0 ? (
          <div className="grid gap-3 sm:grid-cols-2">
            {[1, 2].map((i) => (
              <Card key={i}>
                <CardContent className="p-4 space-y-2">
                  <Skeleton className="h-4 w-24" />
                  <Skeleton className="h-3 w-40" />
                </CardContent>
              </Card>
            ))}
          </div>
        ) : runtimes.length === 0 ? (
          <Card>
            <CardContent className="flex flex-col items-center justify-center p-8 text-center">
              <Server className="h-8 w-8 text-muted-foreground mb-3" />
              <p className="font-medium">No runtimes yet</p>
              <p className="text-sm text-muted-foreground mb-4">Create your first runtime to get started.</p>
              <Button onClick={() => navigate({ page: "runtime-create" })}>
                <Plus className="h-4 w-4" />
                Create runtime
              </Button>
            </CardContent>
          </Card>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            {runtimes.map((runtime) => (
              <Card
                key={runtime.id}
                className="cursor-pointer hover:border-primary/30 transition-colors"
                onClick={() => navigate({ page: "runtime-detail", id: runtime.id })}
              >
                <CardContent className="p-4">
                  <div className="flex items-center justify-between mb-1">
                    <span className="font-medium">{runtime.slug}</span>
                    <Badge variant={runtime.status === "connected" ? "success" : runtime.status === "reserved" ? "warning" : "secondary"}>
                      {runtime.status}
                    </Badge>
                  </div>
                  {runtime.publicUrl && (
                    <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
                      <ExternalLink className="h-3 w-3" />
                      <span className="truncate">{new URL(runtime.publicUrl).hostname}</span>
                    </div>
                  )}
                  {runtime.targetUpdatedAt && (
                    <p className="mt-1 text-xs text-muted-foreground">
                      Last seen {new Date(runtime.targetUpdatedAt).toLocaleString()}
                    </p>
                  )}
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </div>

      {/* Selected bundle */}
      {selectedBundle && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Connection details</CardTitle>
            <CardDescription>Use these values to connect your MCP client.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <CopyField label="Public URL" value={selectedBundle.publicUrl} />
            <CopyField label="MCP URL" value={selectedBundle.mcpUrl} />
            <CopyField label="Connector token" value={selectedBundle.connectorToken} secret />
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function CopyField({ label, value, secret }: { label: string; value: string; secret?: boolean }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    await navigator.clipboard.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  return (
    <div className="flex items-center justify-between gap-2 rounded-md border px-3 py-2">
      <div className="min-w-0">
        <p className="text-xs font-medium text-muted-foreground">{label}</p>
        <p className="text-sm font-mono truncate">{secret ? "••••••••" : value}</p>
      </div>
      <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0" onClick={copy}>
        {copied ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
      </Button>
    </div>
  );
}
