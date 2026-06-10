// SPDX-License-Identifier: Apache-2.0
import type { OAuthClientInfo, SessionInfo } from "./shared";
import { EmptyState, SectionError, SkeletonList } from "./shared";
import { relativeTime } from "./shared";
import { useLiveTime } from "./shared";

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
}: AccountPanelProps) {
  useLiveTime(30_000);

  return (
    <div className="account-page">
      <div className="page-header">
        <h2>Account &amp; Security</h2>
      </div>

      <div className="account-grid">
        <div className="panel">
          <div className="panel-header">
            <h3>Active Sessions</h3>
            <span className="badge">{sessions.length}</span>
          </div>
          {sessionsError ? <SectionError message={sessionsError} onRetry={onRefreshSessions} /> : null}
          {sessionsLoading && !sessions.length ? (
            <SkeletonList count={2} />
          ) : sessions.length ? (
            <div className="list">
              {sessions.map((session) => (
                <article className="item" key={session.id}>
                  <div className="row">
                    <strong>{session.current ? "This session" : "Session"}</strong>
                    {session.current ? (
                      <span className="badge badge-ok"><span className="status-icon" aria-hidden="true">●</span> current</span>
                    ) : (
                      <button type="button" className="btn-sm btn-danger" onClick={() => onRevokeSession(session.id)}>
                        Revoke
                      </button>
                    )}
                  </div>
                  <span className="meta">
                    Created {relativeTime(session.createdAt)} · Last active {relativeTime(session.lastSeenAt)}
                  </span>
                </article>
              ))}
            </div>
          ) : (
            <EmptyState icon="🔒" title="No active sessions" description="Sign in to create a session." />
          )}
        </div>

        <div className="panel">
          <div className="panel-header">
            <h3>Connected Apps (OAuth)</h3>
            <span className="badge">{oauthClients.length}</span>
          </div>
          {clientsError ? <SectionError message={clientsError} onRetry={onRefreshClients} /> : null}
          {clientsLoading && !oauthClients.length ? (
            <SkeletonList count={2} />
          ) : oauthClients.length ? (
            <div className="list">
              {oauthClients.map((client) => (
                <article className="item" key={client.clientId}>
                  <div className="row">
                    <strong>{client.clientName || client.clientId}</strong>
                    <button type="button" className="btn-sm btn-danger" onClick={() => onRevokeClient(client.clientId)}>
                      Revoke access
                    </button>
                  </div>
                  <span className="meta">Connected {relativeTime(client.createdAt)}</span>
                </article>
              ))}
            </div>
          ) : (
            <EmptyState icon="🔑" title="No connected apps" description="MCP clients that authenticate via OAuth will appear here." />
          )}
        </div>
      </div>
    </div>
  );
}
