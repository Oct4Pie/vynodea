// SPDX-License-Identifier: Apache-2.0
import { Server, Plus, ExternalLink, Trash2, Key, Settings } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { LocalSetupRequest, Summary, RuntimeListItem } from "./shared";
import { navigate } from "./shared";

interface RuntimeListProps {
  summary: Summary | null;
  runtimes: RuntimeListItem[];
  loading: boolean;
  localSetup: LocalSetupRequest;
  localConfigured: boolean;
  isActionPending: (key: string) => boolean;
  onLoadBundle: (id: string) => void;
  onConfigureRuntime: (id: string) => void;
  onRotateToken: (id: string) => void;
  onRevokeRuntime: (id: string) => void;
}

export function RuntimeList({
  summary,
  runtimes,
  loading,
  isActionPending,
  onLoadBundle,
  onRotateToken,
  onRevokeRuntime,
}: RuntimeListProps) {
  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-bold tracking-tight">Runtimes</h2>
          <p className="text-sm text-muted-foreground">
            Manage your remote runtime URLs.
          </p>
        </div>
        <Button onClick={() => navigate({ page: "runtime-create" })}>
          <Plus className="h-4 w-4" />
          New runtime
        </Button>
      </div>

      {/* Limit bar */}
      {summary && (
        <div className="text-sm text-muted-foreground">
          {runtimes.length} of {summary.maxRuntimesPerUser} runtimes used
        </div>
      )}

      {/* List */}
      {loading && runtimes.length === 0 ? (
        <div className="space-y-3">
          {[1, 2, 3].map((i) => (
            <Card key={i}>
              <CardContent className="p-4 space-y-2">
                <Skeleton className="h-4 w-24" />
                <Skeleton className="h-3 w-48" />
              </CardContent>
            </Card>
          ))}
        </div>
      ) : runtimes.length === 0 ? (
        <Card>
          <CardContent className="flex flex-col items-center justify-center p-12 text-center">
            <Server className="h-10 w-10 text-muted-foreground mb-4" />
            <p className="text-lg font-medium">No runtimes</p>
            <p className="text-sm text-muted-foreground mb-6">Create your first runtime to expose your local MCP server.</p>
            <Button onClick={() => navigate({ page: "runtime-create" })}>
              <Plus className="h-4 w-4" />
              Create runtime
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {runtimes.map((runtime) => (
            <Card
              key={runtime.id}
              className="cursor-pointer hover:border-primary/30 transition-colors"
            >
              <CardContent className="flex items-center justify-between p-4">
                <div
                  className="flex-1 min-w-0 cursor-pointer"
                  onClick={() => navigate({ page: "runtime-detail", id: runtime.id })}
                >
                  <div className="flex items-center gap-2 mb-1">
                    <span className="font-medium">{runtime.slug}</span>
                    <Badge variant={runtime.status === "connected" ? "success" : runtime.status === "reserved" ? "warning" : "secondary"}>
                      {runtime.status}
                    </Badge>
                  </div>
                  {runtime.publicUrl && (
                    <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
                      <ExternalLink className="h-3 w-3" />
                      <span className="truncate">{runtime.publicUrl}</span>
                    </div>
                  )}
                  <p className="text-xs text-muted-foreground mt-1">
                    Created {new Date(runtime.createdAt).toLocaleDateString()}
                    {runtime.targetUpdatedAt && ` · Last seen ${new Date(runtime.targetUpdatedAt).toLocaleString()}`}
                  </p>
                </div>

                <div className="flex items-center gap-2 ml-4">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={(e) => { e.stopPropagation(); onLoadBundle(runtime.id); }}
                  >
                    View bundle
                  </Button>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="icon" className="h-8 w-8" onClick={(e) => e.stopPropagation()}>
                        <Settings className="h-4 w-4" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      <DropdownMenuItem onClick={() => onRotateToken(runtime.id)} disabled={isActionPending(`runtime:${runtime.id}:rotate`)}>
                        <Key className="h-4 w-4" />
                        Rotate token
                      </DropdownMenuItem>
                      <DropdownMenuItem onClick={() => onRevokeRuntime(runtime.id)} disabled={isActionPending(`runtime:${runtime.id}:revoke`)} className="text-destructive">
                        <Trash2 className="h-4 w-4" />
                        Revoke runtime
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
