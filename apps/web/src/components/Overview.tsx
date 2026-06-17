// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { Boxes, Copy, Check, Terminal, Globe, Cloud } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import type { RuntimeSummary, Workspace } from "@/lib/types";
import type { Screen } from "@/App";

interface OverviewProps {
  summary: RuntimeSummary | null;
  workspaces: Workspace[];
  loading: boolean;
  onNavigate: (screen: Screen, id?: string) => void;
}

export function Overview({ summary, workspaces, loading, onNavigate }: OverviewProps) {
  const connectedWorkspaces = workspaces.filter((w) => w.status === "running");
  const hasCloud = Boolean(summary?.cloud?.configured);

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-bold tracking-tight">Home</h2>
          <p className="text-sm text-muted-foreground">Your local Vynodea runtime overview.</p>
        </div>
        <div className="flex items-center gap-2">
          {hasCloud && (
            <Badge variant="success" className="gap-1">
              <Cloud className="h-3 w-3" /> Cloud connected
            </Badge>
          )}
          {!hasCloud && (
            <Badge variant="secondary">Local only</Badge>
          )}
        </div>
      </div>

      {/* Stats */}
      <div className="grid grid-cols-4 gap-4">
        <StatCard label="Workspaces" value={loading ? null : workspaces.length} />
        <StatCard label="Running" value={loading ? null : connectedWorkspaces.length} variant="success" />
        <StatCard label="Processes" value={loading ? null : summary?.processCount ?? null} />
        <StatCard label="Services" value={loading ? null : summary?.serviceCount ?? null} />
      </div>

      {/* Connection URLs */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Terminal className="h-4 w-4" />
            Agent setup
          </CardTitle>
          <CardDescription>Copy the connection URL for your MCP client.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {/* Local */}
          <div>
            <div className="flex items-center gap-2 mb-2">
              <span className="text-xs font-medium text-muted-foreground uppercase">Local</span>
            </div>
            <CopyField label="Local MCP URL" value={summary?.clientUrls?.mcpLocal ?? "—"} />
          </div>

          {/* Remote (if cloud) */}
          {summary?.clientUrls?.mcpRemote && (
            <>
              <Separator />
              <div>
                <div className="flex items-center gap-2 mb-2">
                  <Cloud className="h-3.5 w-3.5 text-muted-foreground" />
                  <span className="text-xs font-medium text-muted-foreground uppercase">Cloud</span>
                </div>
                <CopyField label="Remote MCP URL" value={summary.clientUrls.mcpRemote} />
              </div>
            </>
          )}

          {/* Cloud profile info */}
          {summary?.cloud && (
            <>
              <Separator />
              <div className="text-sm space-y-1">
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Profile</span>
                  <span className="font-medium">{summary.cloud.profileName}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-muted-foreground">Public URL</span>
                  <span className="font-mono text-xs truncate max-w-[200px]">{summary.cloud.publicUrl}</span>
                </div>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      <ClientSetupCards summary={summary} />

      {/* Quick links */}
      <div className="grid grid-cols-2 gap-4">
        <Card
          className="cursor-pointer hover:border-primary/50 transition-colors"
          onClick={() => onNavigate("workspaces")}
        >
          <CardContent className="flex items-center gap-4 p-4">
            <div className="rounded-lg bg-primary/10 p-2.5">
              <Boxes className="h-5 w-5 text-primary" />
            </div>
            <div>
              <p className="font-medium">Workspaces</p>
              <p className="text-sm text-muted-foreground">Create and manage project workspaces.</p>
            </div>
          </CardContent>
        </Card>
        <Card
          className="cursor-pointer hover:border-primary/50 transition-colors"
          onClick={() => onNavigate("github")}
        >
          <CardContent className="flex items-center gap-4 p-4">
            <div className="rounded-lg bg-primary/10 p-2.5">
              <Globe className="h-5 w-5 text-primary" />
            </div>
            <div>
              <p className="font-medium">GitHub</p>
              <p className="text-sm text-muted-foreground">Connect repositories and manage sources.</p>
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Recent Workspaces */}
      {workspaces.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Recent Workspaces</CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {workspaces.slice(0, 5).map((ws) => (
              <div
                key={ws.id}
                className="flex items-center justify-between rounded-md border px-3 py-2 cursor-pointer hover:bg-muted/50"
                onClick={() => onNavigate("workspace-detail", ws.id)}
              >
                <div className="flex items-center gap-3">
                  <Badge variant={ws.status === "running" ? "success" : ws.status === "error" ? "destructive" : "secondary"}>
                    {ws.status}
                  </Badge>
                  <span className="font-medium text-sm">{ws.name}</span>
                </div>
                <span className="text-xs text-muted-foreground">
                  {ws.lastUsedAt ? new Date(ws.lastUsedAt).toLocaleDateString() : ""}
                </span>
              </div>
            ))}
          </CardContent>
        </Card>
      )}
    </div>
  );
}

function ClientSetupCards({ summary }: { summary: RuntimeSummary | null }) {
  const localMcp = summary?.clientUrls?.mcpLocal ?? "http://127.0.0.1:3939/mcp";
  const remoteMcp = summary?.clientUrls?.mcpRemote;
  const stdioConfig = JSON.stringify({ command: "vynodea", args: ["mcp", "--stdio"] }, null, 2);
  const cursorConfig = JSON.stringify({ mcpServers: { vynodea: { command: "vynodea", args: ["mcp", "--stdio"] } } }, null, 2);
  const chatGptSnippet = remoteMcp ?? "vynodea login --cloud\nvynodea start --cloud";
  const httpSnippet = remoteMcp ?? localMcp;
  const cards = [
    { title: "Claude", mode: "stdio", value: stdioConfig },
    { title: "ChatGPT", mode: remoteMcp ? "remote OAuth" : "cloud setup", value: chatGptSnippet },
    { title: "Cursor", mode: "stdio", value: cursorConfig },
    { title: "Gemini CLI", mode: "HTTP MCP", value: httpSnippet },
    { title: "stdio clients", mode: "command", value: "vynodea mcp --stdio" }
  ];

  return (
    <div className="space-y-3">
      <div>
        <h3 className="text-base font-semibold">Client setup</h3>
        <p className="text-sm text-muted-foreground">Copy a ready-to-use MCP entry for the client you are connecting.</p>
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-5 gap-3">
        {cards.map((card) => (
          <Card key={card.title}>
            <CardHeader className="p-4 pb-2">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <CardTitle className="text-sm">{card.title}</CardTitle>
                  <CardDescription className="text-xs">{card.mode}</CardDescription>
                </div>
                <CopyButton text={card.value} />
              </div>
            </CardHeader>
            <CardContent className="p-4 pt-0">
              <pre className="min-h-20 max-h-28 overflow-auto rounded-md bg-muted/50 p-2 text-[11px] font-mono whitespace-pre-wrap break-words">
                {card.value}
              </pre>
            </CardContent>
          </Card>
        ))}
      </div>
    </div>
  );
}

function StatCard({ label, value, variant = "default" }: { label: string; value: number | null; variant?: "default" | "success" }) {
  return (
    <Card>
      <CardContent className="p-4">
        <p className="text-sm text-muted-foreground">{label}</p>
        <p className={`text-2xl font-bold mt-1 ${variant === "success" ? "text-emerald-600 dark:text-emerald-400" : ""}`}>
          {value === null ? <Skeleton className="h-8 w-12 inline-block" /> : value}
        </p>
      </CardContent>
    </Card>
  );
}

function CopyField({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-center justify-between rounded-md bg-muted/50 px-3 py-2">
      <div className="min-w-0">
        <p className="text-xs text-muted-foreground">{label}</p>
        <p className="font-mono text-sm truncate">{value}</p>
      </div>
      <CopyButton text={value} className="ml-2" />
    </div>
  );
}

function CopyButton({ text, className = "" }: { text: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="ghost"
      size="icon"
      className={`h-7 w-7 shrink-0 ${className}`}
      title="Copy"
      onClick={() => {
        void navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      }}
    >
        {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
    </Button>
  );
}
