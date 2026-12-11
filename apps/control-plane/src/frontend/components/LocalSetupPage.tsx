// SPDX-License-Identifier: Apache-2.0
import { useEffect, useState, type FormEvent } from "react";
import { Laptop } from "lucide-react";
import { localSetupBodySchema, localSetupRoutes, type LocalSetupBody } from "@vynodea/shared";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input, Label } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { AuthShell } from "./AuthPages";
import { CodeBlock, Command } from "./shared/Copy";
import { Notice } from "./shared/Layout";
import { StatusPill } from "./shared/StatusPill";
import {
  activeRuntimes,
  api,
  friendlyErrorMessage,
  mcpUrlFor,
  pickLocalSetupRuntime,
  readResponse,
  runtimeState,
  setupCode,
  type LocalSetupRequest,
  type RuntimeListItem,
  type Summary,
} from "./shared";

type LinkState =
  | { status: "idle" | "linking" | "done" }
  | { status: "error"; message: string }
  | { status: "failed"; code: string; message: string }
  | { status: "code"; code: string; runtimeId: string; returned: boolean };

interface SavedCode {
  code: string;
  expiresAt: string;
  runtimeId: string;
}

// The code is kept for this tab, so coming back after a redirect that failed shows it again.
const codeKey = (nonce: string) => `vynodea.setup-code.${nonce}`;

function rememberedCode(nonce: string): SavedCode | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(codeKey(nonce)) ?? "null") as SavedCode | null;
    return saved?.runtimeId && saved.expiresAt > new Date().toISOString() ? saved : null;
  } catch {
    return null;
  }
}

function rememberCode(nonce: string, saved: SavedCode): void {
  try {
    sessionStorage.setItem(codeKey(nonce), JSON.stringify(saved));
  } catch {
    // Storage can be off. The code then just isn't shown again after coming back.
  }
}

interface LocalSetupPageProps {
  setup: NonNullable<LocalSetupRequest>;
  summary: Summary | null;
  emailUnverified: boolean;
  onCreate: (slug: string) => Promise<string>;
}

export function LocalSetupPage({ setup, summary, emailUnverified, onCreate }: LocalSetupPageProps) {
  const runtimes = activeRuntimes(summary?.runtimes ?? []);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [state, setState] = useState<LinkState>({ status: "idle" });
  const [creating, setCreating] = useState(false);
  const selected = runtimes.find((r) => r.id === selectedId) ?? pickLocalSetupRuntime(runtimes, setup) ?? runtimes[0];
  const port = new URL(setup.setupUrl).port;
  // CLIs before 0.2.5 wait on /configure for the details themselves.
  const legacy = new URL(setup.setupUrl).pathname === localSetupRoutes.configure.path;

  useEffect(() => {
    if (legacy) return;
    const saved = rememberedCode(setup.nonce);
    if (!saved) return;
    setSelectedId(saved.runtimeId);
    setState({ status: "code", code: saved.code, runtimeId: saved.runtimeId, returned: true });
  }, [legacy, setup.nonce]);

  function choose(id: string) {
    setSelectedId(id);
    // A code shown for one runtime must not stay on screen next to another.
    setState({ status: "idle" });
  }

  // forRedirect: bound to the waiting CLI's challenge, so only that CLI can use it.
  async function newCode(runtime: RuntimeListItem, forRedirect: boolean): Promise<string | null> {
    try {
      const body = forRedirect && setup.challenge ? { challenge: setup.challenge } : {};
      const created = await readResponse(await api.api.runtimes[":id"]["setup-code"].$post({ param: { id: runtime.id }, json: body }));
      rememberCode(setup.nonce, { ...created, runtimeId: runtime.id });
      return created.code;
    } catch (e) {
      setState({ status: "error", message: friendlyErrorMessage(e, "setup code") });
      return null;
    }
  }

  // Hands the code to the CLI by opening its loopback page, the way OAuth hands a code to a
  // native app. A page load doesn't need Chrome's local network permission; a fetch would.
  async function redirect(runtime: RuntimeListItem) {
    setState({ status: "linking" });
    const code = await newCode(runtime, true);
    if (!code) return;
    const target = new URL(setup.setupUrl);
    target.searchParams.set("code", code);
    target.searchParams.set("state", setup.nonce);
    window.location.assign(target.href);
  }

  async function showCode(runtime: RuntimeListItem) {
    setState({ status: "linking" });
    const code = await newCode(runtime, false);
    if (code) setState({ status: "code", code, runtimeId: runtime.id, returned: false });
  }

  async function link(runtime: RuntimeListItem) {
    if (!legacy) return redirect(runtime);
    setState({ status: "linking" });
    let payload: LocalSetupBody;
    try {
      const bundle = await readResponse(await api.api.runtimes[":id"]["connection-bundle"].$get({ param: { id: runtime.id } }));
      payload = localSetupBodySchema.parse({
        nonce: setup.nonce,
        profileName: setup.profileName,
        controlUrl: window.location.origin,
        registerUrl: window.location.origin,
        runtimeId: bundle.runtimeId,
        slug: bundle.slug,
        publicUrl: bundle.publicUrl,
        mcpUrl: bundle.mcpUrl,
        connectorToken: bundle.connectorToken,
      });
    } catch (e) {
      setState({ status: "error", message: friendlyErrorMessage(e, "connection bundle") });
      return;
    }
    try {
      const response = await fetch(setup.setupUrl, {
        method: localSetupRoutes.configure.method,
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(60_000),
      });
      if (!response.ok) throw new Error(await response.text());
      setState({ status: "done" });
    } catch (e) {
      setState({ status: "failed", code: setupCode(payload), message: e instanceof TypeError ? "" : friendlyErrorMessage(e) });
    }
  }

  if (state.status === "done" && selected) {
    return (
      <AuthShell wide title="This computer is linked" description={`It now uses ${selected.slug}. One step left, in your terminal.`}>
        <div className="flex flex-col gap-4">
          <Command command="vynodea remote connect" />
          <p className="text-sm text-muted-foreground">Leave it running. Then add {mcpUrlFor(selected)} to your MCP client.</p>
          <Button size="lg" className="w-full" asChild>
            <a href={`/#/runtimes/${selected.id}`}>Open the runtime page</a>
          </Button>
        </div>
      </AuthShell>
    );
  }

  return (
    <AuthShell wide title="Link this computer" description="The Vynodea CLI on this computer is waiting. Choose the runtime it should use.">
      <div className="flex flex-col gap-5">
        {emailUnverified ? (
          <Notice tone="warning" title="Verify your email first">
            Open the link we sent you, then reload this page.
          </Notice>
        ) : runtimes.length === 0 || creating ? (
          summary ? (
            <CreateForm
              onCreate={onCreate}
              onCreated={(id) => {
                choose(id);
                setCreating(false);
              }}
            />
          ) : null
        ) : (
          <>
            <fieldset className="flex min-w-0 flex-col gap-2">
              <legend className="sr-only">Runtime</legend>
              {runtimes.map((runtime) => (
                <label
                  key={runtime.id}
                  className={cn(
                    "flex cursor-pointer items-center gap-3 rounded-lg border bg-card p-3 transition-colors",
                    runtime.id === selected?.id ? "border-primary ring-3 ring-primary/15" : "hover:bg-secondary/50"
                  )}
                >
                  <input
                    type="radio"
                    name="runtime"
                    className="accent-primary"
                    checked={runtime.id === selected?.id}
                    onChange={() => choose(runtime.id)}
                  />
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="text-sm font-medium">{runtime.slug}</span>
                    <span className="truncate font-mono text-xs text-muted-foreground">{mcpUrlFor(runtime)}</span>
                  </span>
                  <StatusPill state={runtimeState(runtime)} short className="text-xs" />
                </label>
              ))}
            </fieldset>

            {state.status === "error" ? <Notice tone="error">{state.message}</Notice> : null}

            {state.status === "failed" ? (
              <Fallback code={state.code} message={state.message} />
            ) : state.status === "code" && state.runtimeId === selected?.id ? (
              <PasteCode code={state.code} slug={selected.slug} returned={state.returned} />
            ) : legacy ? (
              <p className="flex gap-2.5 rounded-lg bg-secondary p-3 text-sm text-muted-foreground">
                <Laptop className="mt-0.5 size-4 shrink-0" />
                <span>
                  Your browser will pass the runtime details to the CLI at 127.0.0.1:{port}. Chrome may ask to let this site access apps on
                  your device. Choose <b className="font-medium text-foreground">Allow</b>.
                </span>
              </p>
            ) : (
              <p className="flex gap-2.5 rounded-lg bg-secondary p-3 text-sm text-muted-foreground">
                <Laptop className="mt-0.5 size-4 shrink-0" />
                <span>Your browser will open the CLI&apos;s page at 127.0.0.1:{port} to finish.</span>
              </p>
            )}

            <Button size="lg" className="w-full" disabled={!selected || state.status === "linking"} onClick={() => selected && void link(selected)}>
              {state.status === "linking" ? "Linking..." : state.status === "failed" ? "Try again" : `Link to ${selected?.slug ?? "runtime"}`}
            </Button>
            {!legacy && !(state.status === "code" && state.runtimeId === selected?.id && !state.returned) ? (
              <button
                type="button"
                className="cursor-pointer text-sm text-muted-foreground hover:text-foreground hover:underline"
                disabled={!selected || state.status === "linking"}
                onClick={() => selected && void showCode(selected)}
              >
                Use a code instead
              </button>
            ) : null}
            <button type="button" className="cursor-pointer text-sm text-muted-foreground hover:text-foreground hover:underline" onClick={() => setCreating(true)}>
              Use a new runtime instead
            </button>
          </>
        )}
      </div>
    </AuthShell>
  );
}

function PasteCode({ code, slug, returned }: { code: string; slug: string; returned: boolean }) {
  return (
    <div className="flex flex-col gap-2 text-sm">
      <p className="font-medium">{returned ? "If your terminal didn't pick it up, paste this code" : "Paste this code into your terminal"}</p>
      {returned ? (
        <p className="text-muted-foreground">
          Paste it in the terminal where <code className="font-mono text-[13px]">vynodea remote login</code> opened this page, and press
          Enter. It works only there. For another computer, use a new code.
        </p>
      ) : (
        <p className="text-muted-foreground">
          Paste it where <code className="font-mono text-[13px]">vynodea remote login</code> is waiting, on this computer or another one,
          and press Enter. It links that computer to {slug}. It works once, for 10 minutes, and anyone with it can use it until then, so
          don&apos;t share it.
        </p>
      )}
      <CodeBlock code={code} />
    </div>
  );
}

// For CLIs before 0.2.5, whose pasted code carries the details themselves.
function Fallback({ code, message }: { code: string; message: string }) {
  return (
    <div className="flex flex-col gap-4">
      <Notice tone="warning" title="Couldn't reach the CLI on this computer">
        The browser may have blocked the request, or the CLI stopped waiting.{message ? ` ${message}` : ""}
      </Notice>
      <div className="flex flex-col gap-2 text-sm">
        <p className="font-medium">Paste this code into your terminal instead</p>
        <p className="text-muted-foreground">
          Go to the terminal where <code className="font-mono text-[13px]">vynodea remote login</code> is waiting, paste the code and press
          Enter. It contains a secret token, so don&apos;t share it.
        </p>
        <CodeBlock code={code} className="[&_pre]:break-all [&_pre]:whitespace-pre-wrap" />
      </div>
      <p className="text-sm text-muted-foreground">
        To let the browser do it next time, allow local network access for this site in the site settings next to the address bar, then try
        again.
      </p>
    </div>
  );
}

function CreateForm({ onCreate, onCreated }: { onCreate: (slug: string) => Promise<string>; onCreated: (id: string) => void }) {
  const [slug, setSlug] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onCreated(await onCreate(slug));
    } catch (e) {
      setError(friendlyErrorMessage(e, "runtime creation"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="p-5">
      <form onSubmit={submit} className="flex flex-col gap-4">
        <p className="text-sm text-muted-foreground">You don&apos;t have a runtime yet. Name one for this computer.</p>
        <div className="flex flex-col gap-2">
          <Label htmlFor="slug">Name</Label>
          <Input
            id="slug"
            value={slug}
            onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, "-"))}
            placeholder="ada-laptop"
            required
            minLength={3}
            maxLength={63}
            autoFocus
          />
        </div>
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
        <Button type="submit" disabled={busy || slug.length < 3}>
          {busy ? "Creating..." : "Create runtime"}
        </Button>
      </form>
    </Card>
  );
}
