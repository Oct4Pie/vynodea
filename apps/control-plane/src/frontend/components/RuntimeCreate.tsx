// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { ArrowLeft, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { Summary } from "./shared";
import { navigate } from "./shared";

interface RuntimeCreateProps {
  summary: Summary | null;
  suggestedSlug: string;
  isCreating: boolean;
  onCreate: (slug: string, localService: string) => Promise<void>;
}

export function RuntimeCreate({ summary, suggestedSlug, isCreating, onCreate }: RuntimeCreateProps) {
  const [slug, setSlug] = useState(suggestedSlug);
  const [localService, setLocalService] = useState("http://127.0.0.1:3940");
  const [error, setError] = useState<string | null>(null);

  const runtimeCount = summary?.runtimes.length ?? 0;
  const runtimeLimit = summary?.maxRuntimesPerUser ?? 5;
  const userAtLimit = runtimeCount >= runtimeLimit;
  const remoteCapacity = summary?.remoteCapacity;
  const remoteAtLimit = remoteCapacity?.available === false;
  const atLimit = userAtLimit || remoteAtLimit;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await onCreate(slug, localService);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to create runtime.");
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <Button variant="ghost" size="sm" onClick={() => navigate({ page: "runtimes" })} className="mb-2 -ml-2">
          <ArrowLeft className="h-4 w-4" />
          Back to runtimes
        </Button>
        <h2 className="text-2xl font-bold tracking-tight">Create runtime</h2>
        <p className="text-sm text-muted-foreground">
          Reserve a public URL and connect your local MCP server.
        </p>
      </div>

      {atLimit ? (
        <Card className="border-destructive/30">
          <CardContent className="p-6 text-center">
            <p className="font-medium">{remoteAtLimit ? "Remote capacity reached" : "Runtime limit reached"}</p>
            <p className="text-sm text-muted-foreground mt-1">
              {remoteAtLimit
                ? remoteCapacity?.message ?? "Vynodea Remote is at capacity. Use your own tunnel provider for now."
                : `You have used all ${runtimeLimit} runtimes. Revoke one to create a new one.`}
            </p>
            <Button variant="outline" className="mt-4" onClick={() => navigate({ page: "runtimes" })}>
              View runtimes
            </Button>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>Runtime details</CardTitle>
            <CardDescription>
              Choose a unique slug for your runtime. This becomes part of your public URL.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="space-y-2">
                <label className="text-sm font-medium" htmlFor="slug">
                  Slug
                </label>
                <Input
                  id="slug"
                  value={slug}
                  onChange={(e) => setSlug(e.target.value)}
                  placeholder="my-runtime"
                  pattern="[a-z0-9][a-z0-9-]*[a-z0-9]"
                  required
                />
                <p className="text-xs text-muted-foreground">
                  Your URL will be <span className="font-mono">{slug || "..."}.vynodea.dev</span>
                </p>
              </div>

              <div className="space-y-2">
                <label className="text-sm font-medium" htmlFor="local-service">
                  Local MCP server URL
                </label>
                <Input
                  id="local-service"
                  value={localService}
                  onChange={(e) => setLocalService(e.target.value)}
                  placeholder="http://127.0.0.1:3940"
                />
                <p className="text-xs text-muted-foreground">
                  The URL where your local MCP server is running.
                </p>
              </div>

              {error && <p className="text-sm text-destructive">{error}</p>}

              <div className="flex gap-3 pt-2">
                <Button type="submit" disabled={isCreating || !slug}>
                  {isCreating ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      Creating...
                    </>
                  ) : (
                    "Create runtime"
                  )}
                </Button>
                <Button type="button" variant="ghost" onClick={() => navigate({ page: "runtimes" })}>
                  Cancel
                </Button>
              </div>
            </form>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
