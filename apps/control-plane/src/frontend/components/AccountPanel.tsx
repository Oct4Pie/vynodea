// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { Mail, Monitor, Trash2, RefreshCw, Shield } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { friendlyErrorMessage, type OAuthClientInfo, type SessionInfo } from "./shared";

interface AccountPanelProps {
  sessions: SessionInfo[];
  oauthClients: OAuthClientInfo[];
  sessionsLoading: boolean;
  clientsLoading: boolean;
  onRevokeSession: (id: string) => void;
  onRevokeClient: (clientId: string) => void;
  onRefreshSessions: () => void;
  onRefreshClients: () => void;
  sessionsError: string | null;
  clientsError: string | null;
  emailUnverified?: boolean;
  onResendVerification?: () => Promise<void>;
}

export function AccountPanel({
  sessions,
  oauthClients,
  sessionsLoading,
  clientsLoading,
  onRevokeSession,
  onRevokeClient,
  onRefreshSessions,
  onRefreshClients,
  sessionsError,
  clientsError,
  emailUnverified,
  onResendVerification,
}: AccountPanelProps) {
  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold tracking-tight">Account</h2>
        <p className="text-sm text-muted-foreground">Manage your sessions and connected apps.</p>
      </div>

      {emailUnverified && onResendVerification && <UnverifiedEmailBanner onResend={onResendVerification} />}

      <div className="grid gap-6 lg:grid-cols-2">
        {/* Sessions */}
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <div>
                <CardTitle>Sessions</CardTitle>
                <CardDescription>Active login sessions.</CardDescription>
              </div>
              <Button variant="ghost" size="icon" onClick={onRefreshSessions} disabled={sessionsLoading}>
                <RefreshCw className={`h-4 w-4 ${sessionsLoading ? "animate-spin" : ""}`} />
              </Button>
            </div>
          </CardHeader>
          <CardContent>
            {sessionsError && <p className="text-sm text-destructive mb-3">{sessionsError}</p>}
            {sessionsLoading && sessions.length === 0 ? (
              <div className="space-y-2">
                {[1, 2].map((i) => <Skeleton key={i} className="h-12 w-full" />)}
              </div>
            ) : sessions.length === 0 ? (
              <p className="text-sm text-muted-foreground">No active sessions.</p>
            ) : (
              <div className="space-y-2">
                {sessions.map((session) => (
                  <div key={session.id} className="flex items-center justify-between rounded-md border p-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <Monitor className="h-4 w-4 shrink-0 text-muted-foreground" />
                      <div className="min-w-0">
                        <p className="text-sm font-medium truncate">Session {session.id.slice(0, 8)}</p>
                        <p className="text-xs text-muted-foreground">
                          Last seen {new Date(session.lastSeenAt).toLocaleString()}
                        </p>
                      </div>
                    </div>
                    {!session.current && (
                      <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0" onClick={() => onRevokeSession(session.id)}>
                        <Trash2 className="h-3.5 w-3.5 text-destructive" />
                      </Button>
                    )}
                    {session.current && <Badge variant="secondary">Current</Badge>}
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        {/* OAuth clients */}
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <div>
                <CardTitle>Connected apps</CardTitle>
                <CardDescription>Apps with access to your account.</CardDescription>
              </div>
              <Button variant="ghost" size="icon" onClick={onRefreshClients} disabled={clientsLoading}>
                <RefreshCw className={`h-4 w-4 ${clientsLoading ? "animate-spin" : ""}`} />
              </Button>
            </div>
          </CardHeader>
          <CardContent>
            {clientsError && <p className="text-sm text-destructive mb-3">{clientsError}</p>}
            {clientsLoading && oauthClients.length === 0 ? (
              <div className="space-y-2">
                {[1, 2].map((i) => <Skeleton key={i} className="h-12 w-full" />)}
              </div>
            ) : oauthClients.length === 0 ? (
              <p className="text-sm text-muted-foreground">No connected apps.</p>
            ) : (
              <div className="space-y-2">
                {oauthClients.map((client) => (
                  <div key={client.clientId} className="flex items-center justify-between rounded-md border p-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <Shield className="h-4 w-4 shrink-0 text-muted-foreground" />
                      <div className="min-w-0">
                        <p className="text-sm font-medium truncate">{client.clientName || client.clientId}</p>
                        <p className="text-xs text-muted-foreground">
                          Connected {new Date(client.createdAt).toLocaleDateString()}
                        </p>
                      </div>
                    </div>
                    <Button variant="ghost" size="icon" className="h-7 w-7 shrink-0" onClick={() => onRevokeClient(client.clientId)}>
                      <Trash2 className="h-3.5 w-3.5 text-destructive" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function UnverifiedEmailBanner({ onResend }: { onResend: () => Promise<void> }) {
  const [state, setState] = useState<{ status: "idle" | "sending" | "sent" | "error"; message?: string }>({ status: "idle" });

  async function resend() {
    setState({ status: "sending" });
    try {
      await onResend();
      setState({ status: "sent" });
    } catch (e) {
      setState({ status: "error", message: friendlyErrorMessage(e, "verification email") });
    }
  }

  return (
    <div role="status" className="flex flex-col gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex items-start gap-3">
        <Mail className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
        <div className="text-sm">
          <p className="font-medium">Verify your email address</p>
          <p className="text-muted-foreground">
            {state.status === "sent"
              ? "Sent. Check your inbox for the link."
              : state.status === "error"
                ? state.message
                : "You need a verified email to create runtimes and connector tokens."}
          </p>
        </div>
      </div>
      <Button size="sm" variant="outline" onClick={() => void resend()} disabled={state.status === "sending"}>
        {state.status === "sending" ? "Sending..." : "Resend link"}
      </Button>
    </div>
  );
}
