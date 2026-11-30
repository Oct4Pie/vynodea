// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { ArrowLeft, ExternalLink, Copy, Check, Key, Trash2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import type { ConnectionBundle, LocalSetupRequest, RuntimeListItem } from "./shared";
import { navigate } from "./shared";

interface RuntimeDetailProps {
  runtimeId: string;
  runtimes: RuntimeListItem[];
  loading: boolean;
  selectedBundle: ConnectionBundle | null;
  localSetup: LocalSetupRequest;
  localConfigured: boolean;
  isActionPending: (key: string) => boolean;
  onLoadBundle: (id: string) => void;
  onConfigureRuntime: (id: string) => void;
  onRotateToken: (id: string) => void;
  onRevokeRuntime: (id: string) => void;
}

export function RuntimeDetail({
  runtimeId,
  runtimes,
  loading,
  selectedBundle,
  localSetup,
  localConfigured,
  isActionPending,
  onLoadBundle,
  onConfigureRuntime,
  onRotateToken,
  onRevokeRuntime,
}: RuntimeDetailProps) {
  const runtime = runtimes.find((r) => r.id === runtimeId);
  const bundle = selectedBundle?.runtimeId === runtimeId ? selectedBundle : null;

  if (loading && !runtime) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-32 w-full" />
      </div>
    );
  }

  if (!runtime) {
    return (
      <div className="space-y-4">
        <Button variant="ghost" size="sm" onClick={() => navigate({ page: "runtimes" })}>
          <ArrowLeft className="h-4 w-4" />
          Back
        </Button>
        <Card>
          <CardContent className="p-8 text-center">
            <p className="text-muted-foreground">Runtime not found.</p>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <Button variant="ghost" size="sm" onClick={() => navigate({ page: "runtimes" })} className="mb-2 -ml-2">
          <ArrowLeft className="h-4 w-4" />
          Back to runtimes
        </Button>
        <div className="flex items-center gap-3">
          <h2 className="text-2xl font-bold tracking-tight">{runtime.slug}</h2>
          <Badge variant={runtime.status === "connected" ? "success" : runtime.status === "reserved" ? "warning" : "secondary"}>
            {runtime.status}
          </Badge>
        </div>
        {runtime.publicUrl && (
          <a
            href={runtime.publicUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mt-1"
          >
            <ExternalLink className="h-3 w-3" />
            {runtime.publicUrl}
          </a>
        )}
      </div>

      {/* Info */}
      <div className="grid gap-4 sm:grid-cols-2">
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-sm">Created</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm">{new Date(runtime.createdAt).toLocaleString()}</p>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="pb-3">
            <CardTitle className="text-sm">Last seen</CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm">{runtime.targetUpdatedAt ? new Date(runtime.targetUpdatedAt).toLocaleString() : "Never"}</p>
          </CardContent>
        </Card>
      </div>

      {/* Connection bundle */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle>Connection bundle</CardTitle>
              <CardDescription>Use these values to connect your local machine.</CardDescription>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => onLoadBundle(runtimeId)}
              disabled={isActionPending(`bundle:load:${runtimeId}`)}
            >
              <RefreshCw className={`h-4 w-4 ${isActionPending(`bundle:load:${runtimeId}`) ? "animate-spin" : ""}`} />
              {bundle ? "Refresh" : "Load bundle"}
            </Button>
          </div>
        </CardHeader>
        <CardContent>
          {bundle ? (
            <div className="space-y-3">
              <CopyField label="Public URL" value={bundle.publicUrl} />
              <CopyField label="MCP URL" value={bundle.mcpUrl} />
              <CopyField label="Connector token" value={bundle.connectorToken} secret />
              <Separator />
              <div className="flex flex-wrap gap-2">
                {localSetup ? (
                  <Button size="sm" onClick={() => onConfigureRuntime(runtimeId)} disabled={localConfigured || isActionPending(`runtime:${runtimeId}:configure`)}>
                    {localConfigured ? "Local CLI configured" : isActionPending(`runtime:${runtimeId}:configure`) ? "Configuring..." : "Configure local CLI"}
                  </Button>
                ) : null}
                <Button size="sm" variant="outline" onClick={() => onRotateToken(runtimeId)} disabled={isActionPending(`runtime:${runtimeId}:rotate`)}>
                  <Key className="h-4 w-4" />
                  Rotate token
                </Button>
                <Button size="sm" variant="destructive" onClick={() => onRevokeRuntime(runtimeId)} disabled={isActionPending(`runtime:${runtimeId}:revoke`)}>
                  <Trash2 className="h-4 w-4" />
                  Revoke
                </Button>
              </div>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">Click Load bundle to view connection details.</p>
          )}
        </CardContent>
      </Card>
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
