// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input, Label } from "@/components/ui/input";
import { BackLink, Notice, PageHeader } from "./shared/Layout";
import { activeRuntimes, api, friendlyErrorMessage, readResponse, useDebounce, type Summary } from "./shared";

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

interface RuntimeCreateProps {
  summary: Summary | null;
  emailUnverified: boolean;
  onCreate: (slug: string) => Promise<void>;
}

export function RuntimeCreate({ summary, emailUnverified, onCreate }: RuntimeCreateProps) {
  const [slug, setSlug] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const availability = useSlugAvailability(slug);

  const count = activeRuntimes(summary?.runtimes ?? []).length;
  const limit = summary?.maxRuntimesPerUser ?? 0;
  const capacity = summary?.remoteCapacity;
  const host = (summary?.routing.runtimeWildcard ?? "*-rt.vynodea.dev").replace("*", slug || "your-name");
  const validFormat = SLUG_PATTERN.test(slug);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      await onCreate(slug);
    } catch (e) {
      setError(friendlyErrorMessage(e, "runtime creation"));
      setSubmitting(false);
    }
  }

  let blocked: { title: string; body: string } | null = null;
  if (emailUnverified) blocked = { title: "Verify your email first", body: "We sent you a link when you signed up. Open it, then come back here. You can send a new link from Account." };
  else if (summary && count >= limit) blocked = { title: "You've used all your runtimes", body: `Your account has ${limit}. Delete one you no longer use to make room.` };
  else if (capacity?.available === false) blocked = { title: "Vynodea Remote is full right now", body: capacity.message };

  return (
    <div className="max-w-2xl">
      <PageHeader
        back={<BackLink href="#/">Runtimes</BackLink>}
        title="Create a runtime"
        description="Choose a name for the computer you'll connect. It becomes part of its public MCP URL."
      />

      {blocked ? (
        <Notice tone="warning" title={blocked.title}>
          {blocked.body}
        </Notice>
      ) : (
        <Card className="p-5 sm:p-6">
          <form onSubmit={submit} className="flex flex-col gap-6">
            <div className="flex flex-col gap-2">
              <Label htmlFor="slug">Name</Label>
              <Input
                id="slug"
                value={slug}
                onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "-"))}
                placeholder="ada-laptop"
                maxLength={63}
                autoFocus
                autoComplete="off"
                spellCheck={false}
                aria-invalid={availability === "taken" || undefined}
                aria-describedby="slug-help"
              />
              <p id="slug-help" className="text-sm text-muted-foreground">
                Lowercase letters, numbers and dashes. You can&apos;t rename it later.
              </p>
            </div>

            <div className="flex flex-col gap-2 rounded-lg border bg-code p-4">
              <span className="text-xs font-medium text-muted-foreground">MCP URL</span>
              <code className="font-mono text-sm break-all">
                https://{host}/mcp
              </code>
              {validFormat && availability !== "unknown" ? (
                <span className={availability === "taken" ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
                  {availabilityText[availability]}
                </span>
              ) : null}
            </div>

            {error ? <p className="text-sm text-destructive">{error}</p> : null}

            <div className="flex flex-col-reverse gap-2 sm:flex-row">
              <Button type="submit" size="lg" disabled={submitting || !validFormat || availability === "taken"}>
                {submitting ? "Creating..." : "Create runtime"}
              </Button>
              <Button variant="ghost" size="lg" asChild>
                <a href="#/">Cancel</a>
              </Button>
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}

type Availability = "checking" | "available" | "taken" | "unknown";

const availabilityText = { checking: "Checking...", available: "Available", taken: "Taken. Try another name." };

function useSlugAvailability(slug: string): Availability {
  const debounced = useDebounce(slug, 300);
  const [result, setResult] = useState<{ slug: string; value: Availability } | null>(null);

  useEffect(() => {
    if (!SLUG_PATTERN.test(debounced)) return;
    let cancelled = false;
    api.api.runtimes["check-slug"][":slug"]
      .$get({ param: { slug: debounced } })
      .then((response) => readResponse(response))
      .then((body) => {
        if (!cancelled) setResult({ slug: debounced, value: body.available ? "available" : "taken" });
      })
      .catch(() => {
        if (!cancelled) setResult({ slug: debounced, value: "unknown" });
      });
    return () => {
      cancelled = true;
    };
  }, [debounced]);

  return result?.slug === slug ? result.value : "checking";
}
