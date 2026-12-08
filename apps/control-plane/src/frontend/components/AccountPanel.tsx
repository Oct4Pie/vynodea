// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Monitor, Moon, Sun } from "lucide-react";
import { accountRoutes } from "@vynodea/shared";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { ConfirmDialog } from "./shared/ConfirmDialog";
import { Notice, PageHeader, Section } from "./shared/Layout";
import type { ThemeChoice } from "./shared/theme";
import { api, call, friendlyErrorMessage, readResponse, relativeTime, type AuthStatus, type OAuthClientInfo, type SessionInfo } from "./shared";

interface AccountPanelProps {
  auth: AuthStatus;
  theme: ThemeChoice;
  onThemeChange: (theme: ThemeChoice) => void;
  onLogout: () => void;
}

export function AccountPanel({ auth, theme, onThemeChange, onLogout }: AccountPanelProps) {
  const user = auth.user;
  const unverified = auth.emailEnabled && user?.emailVerified === false;

  return (
    <div className="flex flex-col gap-10">
      <PageHeader title="Account" actions={<Button variant="outline" onClick={onLogout}>Sign out</Button>} />

      <Section title="Profile">
        <Card className="divide-y">
          <Row label="Email">
            <span className="flex flex-wrap items-center gap-2">
              {user?.email ?? "Signed in with GitHub"}
              {auth.emailEnabled && user?.email ? (
                <Badge variant={unverified ? "warning" : "success"}>{unverified ? "Not verified" : "Verified"}</Badge>
              ) : null}
            </span>
          </Row>
          {user?.name ? <Row label="Name">{user.name}</Row> : null}
        </Card>
        {unverified ? <ResendVerification /> : null}
      </Section>

      <Section title="Appearance">
        <ThemePicker value={theme} onChange={onThemeChange} />
      </Section>

      <ConnectedApps />
      <Sessions />
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1 px-5 py-4 text-sm sm:flex-row sm:items-center sm:gap-6 sm:px-6">
      <span className="text-muted-foreground sm:w-32">{label}</span>
      <span className="min-w-0 break-words">{children}</span>
    </div>
  );
}

export function ResendVerification() {
  const [state, setState] = useState<{ status: "idle" | "sending" | "sent" | "error"; message?: string }>({ status: "idle" });

  async function resend() {
    setState({ status: "sending" });
    try {
      await call(accountRoutes.resendVerification, {});
      setState({ status: "sent" });
    } catch (e) {
      setState({ status: "error", message: friendlyErrorMessage(e, "verification email") });
    }
  }

  return (
    <Notice
      tone={state.status === "error" ? "error" : "warning"}
      title={state.status === "sent" ? "Sent. Check your inbox." : "Verify your email to create runtimes"}
      action={
        state.status === "sent" ? null : (
          <Button size="sm" variant="outline" onClick={() => void resend()} disabled={state.status === "sending"}>
            {state.status === "sending" ? "Sending..." : "Send a new link"}
          </Button>
        )
      }
    >
      {state.status === "error" ? state.message : "We emailed you a link when you signed up. It may be in spam."}
    </Notice>
  );
}

const themes: { value: ThemeChoice; label: string; icon: ReactNode }[] = [
  { value: "system", label: "System", icon: <Monitor /> },
  { value: "light", label: "Light", icon: <Sun /> },
  { value: "dark", label: "Dark", icon: <Moon /> },
];

function ThemePicker({ value, onChange }: { value: ThemeChoice; onChange: (theme: ThemeChoice) => void }) {
  return (
    <div role="radiogroup" aria-label="Theme" className="grid max-w-md grid-cols-3 gap-2">
      {themes.map((theme) => (
        <button
          key={theme.value}
          type="button"
          role="radio"
          aria-checked={value === theme.value}
          onClick={() => onChange(theme.value)}
          className={cn(
            "flex cursor-pointer items-center justify-center gap-2 rounded-lg border bg-card px-3 py-2.5 text-sm font-medium transition-colors [&_svg]:size-4",
            value === theme.value ? "border-primary ring-3 ring-primary/15" : "text-muted-foreground hover:bg-secondary hover:text-foreground"
          )}
        >
          {theme.icon}
          {theme.label}
        </button>
      ))}
    </div>
  );
}

function useList<T>(load: () => Promise<T[]>) {
  const [items, setItems] = useState<T[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      setItems(await load());
      setError(null);
    } catch (e) {
      setError(friendlyErrorMessage(e));
    }
  }, [load]);
  useEffect(() => void reload(), [reload]);
  return { items, error, reload };
}

const loadClients = async () => readResponse(await api.api.oauth.clients.$get());
const loadSessions = async () => readResponse(await api.api.auth.sessions.$get());

function ConnectedApps() {
  const { items, error, reload } = useList<OAuthClientInfo>(loadClients);
  const [revoking, setRevoking] = useState<OAuthClientInfo | null>(null);

  return (
    <Section title="Connected apps" description="MCP clients you approved. Disconnecting one signs it out of all your runtimes.">
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Card className="divide-y">
        {items === null ? (
          <div className="p-5">
            <Skeleton className="h-4 w-48" />
          </div>
        ) : items.length === 0 ? (
          <p className="p-5 text-sm text-muted-foreground sm:px-6">No apps yet. They show up here after you approve one.</p>
        ) : (
          items.map((client) => (
            <div key={client.clientId} className="flex items-center justify-between gap-4 px-5 py-4 sm:px-6">
              <div className="flex min-w-0 flex-col">
                <span className="truncate text-sm font-medium">{client.clientName || client.clientId}</span>
                <span className="text-xs text-muted-foreground">Approved {relativeTime(client.createdAt)}</span>
              </div>
              <Button size="sm" variant="outline" onClick={() => setRevoking(client)}>
                Disconnect
              </Button>
            </div>
          ))
        )}
      </Card>
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => !open && setRevoking(null)}
        title={`Disconnect ${revoking?.clientName || "this app"}?`}
        description="It loses access to your runtimes. You can connect it again later."
        confirmLabel="Disconnect"
        destructive
        onConfirm={async () => {
          if (!revoking) return;
          await readResponse(await api.api.oauth.clients[":clientId"].revoke.$post({ param: { clientId: revoking.clientId } }));
          await reload();
        }}
      />
    </Section>
  );
}

function Sessions() {
  const { items, error, reload } = useList<SessionInfo>(loadSessions);

  async function revoke(id: string) {
    await readResponse(await api.api.auth.sessions[":id"].revoke.$post({ param: { id } }));
    await reload();
  }

  return (
    <Section title="Sessions" description="Browsers signed in to this account.">
      {error ? <Notice tone="error">{error}</Notice> : null}
      <Card className="divide-y">
        {items === null ? (
          <div className="p-5">
            <Skeleton className="h-4 w-48" />
          </div>
        ) : (
          items.map((session) => (
            <div key={session.id} className="flex items-center justify-between gap-4 px-5 py-4 sm:px-6">
              <div className="flex min-w-0 flex-col">
                <span className="text-sm font-medium">{session.current ? "This browser" : `Session ${session.id.slice(0, 8)}`}</span>
                <span className="text-xs text-muted-foreground">Active {relativeTime(session.lastSeenAt)}</span>
              </div>
              {session.current ? (
                <Badge variant="secondary">Current</Badge>
              ) : (
                <Button size="sm" variant="outline" onClick={() => void revoke(session.id)}>
                  Sign out
                </Button>
              )}
            </div>
          ))
        )}
      </Card>
    </Section>
  );
}
