import { Component, ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { hc } from "hono/client";
import type { ControlPlaneApi } from "../shared/api";

import { Layout } from "./components/Layout";
import { AuthForm } from "./components/AuthForm";
import { HomePage } from "./components/HomePage";
import { RuntimeList } from "./components/RuntimeList";
import { RuntimeDetail } from "./components/RuntimeDetail";
import { RuntimeCreate } from "./components/RuntimeCreate";
import { GitHubPanel } from "./components/GitHubPanel";
import { AccountPanel } from "./components/AccountPanel";
import { ToastContainer, ConfirmDialog } from "./components/shared";
import type {
  AuthStatus,
  ConfirmPrompt,
  ConnectionBundle,
  ConnectionState,
  GitHubStatus,
  LocalSetupRequest,
  OAuthClientInfo,
  PendingOAuthRequest,
  RuntimeRegistration,
  SessionInfo,
  Summary,
  ToastMessage,
} from "./components/shared";
import {
  authMethodsForStatus,
  errorMessage,
  getInitialTheme,
  isLoopbackSetupUrl,
  navigate,
  pendingOAuthFromReturnTo,
  pickLocalSetupRuntime,
  readResponse,
  redirectToReturnTo,
  safeReturnTo,
  safeRuntimeSlug,
} from "./components/shared";
import { useActionTracker, useOnlineStatus, useRouter, useToasts } from "./components/shared/hooks";

const api = hc<ControlPlaneApi>("/");

// ─── ErrorBoundary ───────────────────────────────────────────────────────────

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="error-boundary">
          <h1>Something went wrong</h1>
          <p>{this.state.error?.message ?? "An unexpected error occurred in the dashboard."}</p>
          <button type="button" className="btn-primary" onClick={() => this.setState({ hasError: false, error: null })}>
            Try again
          </button>
          <button type="button" className="btn-ghost" onClick={() => window.location.reload()}>
            Reload page
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

// ─── App (exported) ──────────────────────────────────────────────────────────

export function App() {
  return (
    <ErrorBoundary>
      <AppInner />
    </ErrorBoundary>
  );
}

// ─── AppInner ────────────────────────────────────────────────────────────────

function AppInner() {
  const route = useRouter();
  const isOnline = useOnlineStatus();
  const { toasts, addToast } = useToasts();
  const { isActionPending, runAction } = useActionTracker();

  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [githubStatus, setGithubStatus] = useState<GitHubStatus | null>(null);
  const [selectedBundle, setSelectedBundle] = useState<ConnectionBundle | null>(null);
  const [localConfigured, setLocalConfigured] = useState(false);
  const [confirmPrompt, setConfirmPrompt] = useState<ConfirmPrompt | null>(null);
  const [darkMode, setDarkMode] = useState(() => getInitialTheme());

  // Per-section loading/error states
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [githubLoading, setGithubLoading] = useState(false);
  const [githubError, setGithubError] = useState<string | null>(null);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [oauthClients, setOauthClients] = useState<OAuthClientInfo[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [clientsLoading, setClientsLoading] = useState(false);
  const [clientsError, setClientsError] = useState<string | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [initLoading, setInitLoading] = useState(true);

  const authMethods = authMethodsForStatus(auth);
  const runtimes = summary?.runtimes ?? [];
  const pendingOAuth = useMemo(() => pendingOAuthFromReturnTo(), []);
  const localSetupAttempted = useRef(false);

  const localSetup: LocalSetupRequest = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    const setupUrl = params.get("localSetup");
    const nonce = params.get("nonce");
    const profileName = params.get("profile") ?? "default";
    const runtimeSlug = params.get("runtime");
    return setupUrl && nonce && isLoopbackSetupUrl(setupUrl)
      ? { setupUrl, nonce, profileName, runtimeSlug: safeRuntimeSlug(runtimeSlug) }
      : null;
  }, []);

  const suggestedSlug = useMemo(() => {
    const suffix = Math.random().toString(36).slice(2, 8);
    return `user-${suffix}`;
  }, []);

  // ─── Dark mode ─────────────────────────────────────────────────────────────

  function toggleDarkMode() {
    const next = !darkMode;
    setDarkMode(next);
    document.documentElement.setAttribute("data-theme", next ? "dark" : "light");
    localStorage.setItem("vynodea-theme", next ? "dark" : "light");
  }

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", darkMode ? "dark" : "light");
  }, []);

  // ─── Data loading ──────────────────────────────────────────────────────────

  async function loadInitialState() {
    setInitLoading(true);
    setAuthError(null);
    try {
      const nextAuth = await readResponse<AuthStatus>(await api.api.auth.me.$get());
      setAuth(nextAuth);
      if (nextAuth.authenticated) {
        if (redirectToReturnTo()) return;
        await Promise.all([loadSummary(), loadGitHubStatus(), loadSessions(), loadOAuthClients()]);
      } else {
        setSummary(null);
        setGithubStatus(null);
      }
    } catch (e) {
      setAuthError(errorMessage(e));
    } finally {
      setInitLoading(false);
    }
  }

  async function loadSummary() {
    setSummaryLoading(true);
    setSummaryError(null);
    try {
      const next = await readResponse<Summary>(await api.api.summary.$get());
      setSummary(next);
      const localSetupRuntime = pickLocalSetupRuntime(next.runtimes, localSetup);
      if (localSetup && !localConfigured && !localSetupAttempted.current && localSetupRuntime) {
        localSetupAttempted.current = true;
        await configureRuntime(localSetupRuntime.id);
      }
    } catch (e) {
      setSummaryError(errorMessage(e));
    } finally {
      setSummaryLoading(false);
    }
  }

  async function loadGitHubStatus() {
    setGithubLoading(true);
    setGithubError(null);
    try {
      setGithubStatus(await readResponse<GitHubStatus>(await api.api.github.status.$get()));
    } catch (e) {
      setGithubError(errorMessage(e));
      setGithubStatus(null);
    } finally {
      setGithubLoading(false);
    }
  }

  async function loadSessions() {
    setSessionsLoading(true);
    setSessionsError(null);
    try {
      setSessions(await readResponse<SessionInfo[]>(await api.api.auth.sessions.$get()));
    } catch (e) {
      setSessionsError(errorMessage(e));
    } finally {
      setSessionsLoading(false);
    }
  }

  async function loadOAuthClients() {
    setClientsLoading(true);
    setClientsError(null);
    try {
      setOauthClients(await readResponse<OAuthClientInfo[]>(await api.api.oauth.clients.$get()));
    } catch (e) {
      setClientsError(errorMessage(e));
    } finally {
      setClientsLoading(false);
    }
  }

  async function refreshDashboard() {
    await Promise.all([loadSummary(), loadGitHubStatus(), loadSessions(), loadOAuthClients()]);
  }

  // ─── Initial load ──────────────────────────────────────────────────────────

  useEffect(() => {
    void loadInitialState();
  }, []);

  // ─── Polling with visibility API ──────────────────────────────────────────

  useEffect(() => {
    if (!auth?.authenticated) return;
    let timer: number | undefined;
    let consecutiveErrors = 0;

    function getInterval() {
      if (consecutiveErrors === 0) return 10_000;
      return Math.min(10_000 * Math.pow(2, consecutiveErrors), 120_000);
    }

    function scheduleNext() {
      timer = window.setTimeout(async () => {
        if (!document.hidden) {
          try {
            await loadSummary();
            consecutiveErrors = 0;
          } catch {
            consecutiveErrors++;
          }
        }
        scheduleNext();
      }, getInterval());
    }

    function handleVisibility() {
      if (!document.hidden) {
        consecutiveErrors = 0;
        void loadSummary();
      }
    }

    scheduleNext();
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [auth?.authenticated]);

  // ─── Runtime actions ───────────────────────────────────────────────────────

  async function createRuntime(slug: string, localService: string) {
    await runAction("runtime:create", async () => {
      setSummaryError(null);
      try {
        const runtime = await readResponse<RuntimeRegistration>(
          await api.api.runtimes.$post({ json: { slug, localService: localService || undefined } })
        );
        if (localSetup) {
          localSetupAttempted.current = true;
          await loadSummary();
          await configureRuntime(runtime.id);
          return;
        }
        await loadSummary();
        // Automatically show connection bundle after creation
        const bundle = await loadBundle(runtime.id);
        if (bundle) {
          setSelectedBundle(bundle);
          // Navigate to the runtime detail page to show the bundle
          navigate({ page: "runtime-detail", id: runtime.id });
        }
        addToast(`Runtime ${runtime.slug} reserved.`, "success");
      } catch (e) {
        setSummaryError(errorMessage(e));
        addToast("Provisioning failed.", "error");
      }
    });
  }

  async function loadBundle(runtimeId: string): Promise<ConnectionBundle | undefined> {
    return runAction(`bundle:load:${runtimeId}`, async () => {
      try {
        const bundle = await readResponse<ConnectionBundle>(
          await api.api.runtimes[":id"]["connection-bundle"].$get({ param: { id: runtimeId } })
        );
        setSelectedBundle(bundle);
        return bundle;
      } catch (e) {
        addToast("Failed to load bundle.", "error");
        throw e;
      }
    });
  }

  async function rotateConnectorToken(runtimeId: string) {
    setConfirmPrompt({
      title: "Rotate connection token?",
      message: "Existing setup commands and configured machines for this runtime will stop working until reconfigured.",
      confirmLabel: "Rotate token",
      tone: "danger",
      onConfirm: () => void rotateConnectorTokenConfirmed(runtimeId),
    });
  }

  async function rotateConnectorTokenConfirmed(runtimeId: string) {
    setConfirmPrompt(null);
    await runAction(`runtime:${runtimeId}:rotate-token`, async () => {
      try {
        const bundle = await readResponse<ConnectionBundle>(
          await api.api.runtimes[":id"]["rotate-connector-token"].$post({ param: { id: runtimeId } })
        );
        setSelectedBundle(bundle);
        await refreshDashboard();
        addToast("Connector token rotated.", "success");
      } catch (e) {
        addToast("Token rotation failed.", "error");
      }
    });
  }

  async function revokeRuntime(runtimeId: string) {
    const runtime = runtimes.find((r) => r.id === runtimeId);
    setConfirmPrompt({
      title: "Revoke runtime?",
      message: `This will permanently revoke "${runtime?.slug ?? runtimeId}". The public URL will stop working and cannot be reclaimed.`,
      confirmLabel: "Revoke runtime",
      tone: "danger",
      onConfirm: () => void revokeRuntimeConfirmed(runtimeId),
    });
  }

  async function revokeRuntimeConfirmed(runtimeId: string) {
    setConfirmPrompt(null);
    await runAction(`runtime:${runtimeId}:revoke`, async () => {
      try {
        await readResponse(await api.api.runtimes[":id"].revoke.$post({ param: { id: runtimeId } }));
        if (selectedBundle?.runtimeId === runtimeId) {
          setSelectedBundle(null);
        }
        await refreshDashboard();
        navigate({ page: "runtimes" });
        addToast("Runtime revoked.", "success");
      } catch (e) {
        addToast("Revoke failed.", "error");
      }
    });
  }

  async function syncGitHubInstallation(installationId: string) {
    await runAction(`github:sync:${installationId}`, async () => {
      try {
        await readResponse(
          await api.api.github.installations[":installationId"].sync.$post({ param: { installationId } })
        );
        await loadGitHubStatus();
        addToast("Repositories synced.", "success");
      } catch (e) {
        addToast("Sync failed.", "error");
      }
    });
  }

  // ─── Session/OAuth actions ─────────────────────────────────────────────────

  async function revokeSession(sessionId: string) {
    await runAction(`session:revoke:${sessionId}`, async () => {
      try {
        await readResponse(await api.api.auth.sessions[":id"].revoke.$post({ param: { id: sessionId } }));
        await loadSessions();
        addToast("Session revoked.", "success");
      } catch (e) {
        addToast("Failed to revoke session.", "error");
      }
    });
  }

  async function revokeOAuthClient(clientId: string) {
    await runAction(`oauth:revoke:${clientId}`, async () => {
      try {
        await readResponse(await api.api.oauth.clients[":clientId"].revoke.$post({ param: { clientId } }));
        await loadOAuthClients();
        addToast("App access revoked.", "success");
      } catch (e) {
        addToast("Failed to revoke app.", "error");
      }
    });
  }

  // ─── Auth actions ──────────────────────────────────────────────────────────

  async function mockLogin() {
    setAuthError(null);
    try {
      await readResponse(await api.api.auth["mock-login"].$post({ json: { name: "Local Dev User" } }));
      await loadInitialState();
      addToast("Logged in as dev user.", "success");
    } catch (e) {
      setAuthError(errorMessage(e));
      addToast("Mock login failed.", "error");
    }
  }

  async function logout() {
    setAuthError(null);
    try {
      await readResponse(await api.api.auth.logout.$post());
      setSelectedBundle(null);
      await loadInitialState();
      addToast("Logged out.", "info");
    } catch (e) {
      setAuthError(errorMessage(e));
    }
  }

  async function submitPasswordAuth(intent: "login" | "signup", email: string, password: string, name?: string) {
    setAuthError(null);
    try {
      const endpoint = intent === "signup" ? api.api.auth.signup : api.api.auth.login;
      await readResponse(
        await endpoint.$post({
          json: intent === "signup" ? { email, password, name } : { email, password },
        })
      );
      if (redirectToReturnTo()) return;
      await loadInitialState();
      addToast(intent === "signup" ? "Account created." : "Signed in.", "success");
    } catch (e) {
      setAuthError(errorMessage(e));
      addToast("Authentication failed.", "error");
    }
  }

  // ─── Local setup ───────────────────────────────────────────────────────────

  async function configureLocal(bundle: ConnectionBundle) {
    if (!localSetup) return;
    try {
      const response = await fetch(localSetup.setupUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          nonce: localSetup.nonce,
          profileName: localSetup.profileName,
          controlUrl: window.location.origin,
          publicUrl: bundle.publicUrl,
          mcpUrl: bundle.mcpUrl,
          registerUrl: window.location.origin,
          connectorToken: bundle.connectorToken,
        }),
      });
      if (!response.ok) throw new Error(`Local configure failed: ${await response.text()}`);
      setLocalConfigured(true);
      addToast("Local CLI configured.", "success");
    } catch (e) {
      addToast("Local configure failed.", "error");
    }
  }

  async function configureRuntime(runtimeId: string) {
    await runAction(`runtime:${runtimeId}:configure`, async () => {
      const bundle = await loadBundle(runtimeId);
      if (!bundle) return;
      await configureLocal(bundle);
    });
  }

  // ─── Render ────────────────────────────────────────────────────────────────

  // Loading state
  if (initLoading) {
    return (
      <div className="init-loading">
        <div className="init-loading-content">
          <span className="brand-mark" aria-hidden="true">V</span>
          <div className="skeleton" style={{ width: "12rem", height: "1rem", marginTop: "1rem" }} />
          <div className="skeleton" style={{ width: "8rem", height: "0.85rem", marginTop: "0.5rem" }} />
        </div>
      </div>
    );
  }

  // Not authenticated — show auth form
  if (!auth?.authenticated) {
    return (
      <>
        <ToastContainer toasts={toasts} />
        <AuthForm
          authMethods={authMethods}
          onSubmit={submitPasswordAuth}
          onMockLogin={mockLogin}
          error={authError}
        />
      </>
    );
  }

  // Authenticated — show dashboard with layout
  return (
    <>
      <a href="#main-content" className="skip-link">Skip to content</a>

      {!isOnline ? (
        <div className="offline-banner" role="alert">
          You appear to be offline. Some features may not work.
        </div>
      ) : null}

      <ToastContainer toasts={toasts} />

      {confirmPrompt ? (
        <ConfirmDialog prompt={confirmPrompt} onClose={() => setConfirmPrompt(null)} />
      ) : null}

      <Layout
        route={route}
        auth={auth}
        runtimes={runtimes}
        darkMode={darkMode}
        onToggleDarkMode={toggleDarkMode}
        onLogout={logout}
      >
        {renderPage()}
      </Layout>
    </>
  );

  function renderPage() {
    switch (route.page) {
      case "home":
        return (
          <HomePage
            auth={auth!}
            summary={summary}
            summaryLoading={summaryLoading}
            summaryError={summaryError}
            selectedBundle={selectedBundle}
            localSetup={localSetup}
            localConfigured={localConfigured}
            pendingOAuth={pendingOAuth}
            isActionPending={isActionPending}
            onLoadSummary={loadSummary}
            onConfigureRuntime={configureRuntime}
          />
        );
      case "runtimes":
        return (
          <RuntimeList
            summary={summary}
            runtimes={runtimes}
            loading={summaryLoading}
            localSetup={localSetup}
            localConfigured={localConfigured}
            isActionPending={isActionPending}
            onLoadBundle={(id) => loadBundle(id)}
            onConfigureRuntime={configureRuntime}
            onRotateToken={rotateConnectorToken}
            onRevokeRuntime={revokeRuntime}
          />
        );
      case "runtime-detail":
        return (
          <RuntimeDetail
            runtimeId={route.id}
            runtimes={runtimes}
            loading={summaryLoading}
            selectedBundle={selectedBundle}
            localSetup={localSetup}
            localConfigured={localConfigured}
            isActionPending={isActionPending}
            onLoadBundle={(id) => loadBundle(id)}
            onConfigureRuntime={configureRuntime}
            onRotateToken={rotateConnectorToken}
            onRevokeRuntime={revokeRuntime}
          />
        );
      case "runtime-create":
        return (
          <RuntimeCreate
            summary={summary}
            suggestedSlug={suggestedSlug}
            isCreating={isActionPending("runtime:create")}
            onCreate={createRuntime}
          />
        );
      case "github":
        return (
          <GitHubPanel
            githubStatus={githubStatus}
            loading={githubLoading}
            error={githubError}
            onRetry={loadGitHubStatus}
            onSync={syncGitHubInstallation}
            isSyncing={isActionPending(`github:sync:${githubStatus?.connections[0]?.installationId ?? ""}`)}
          />
        );
      case "account":
        return (
          <AccountPanel
            sessions={sessions}
            oauthClients={oauthClients}
            sessionsLoading={sessionsLoading}
            clientsLoading={clientsLoading}
            onRevokeSession={revokeSession}
            onRevokeClient={revokeOAuthClient}
            onRefreshSessions={loadSessions}
            onRefreshClients={loadOAuthClients}
            sessionsError={sessionsError}
            clientsError={clientsError}
          />
        );
      case "settings":
        return (
          <div className="settings-page">
            <div className="page-header">
              <h2>Settings</h2>
            </div>
            <div className="panel">
              <div className="panel-header">
                <h3>Appearance</h3>
              </div>
              <div className="settings-section">
                <label className="settings-row">
                  <span>Dark mode</span>
                  <button
                    type="button"
                    className="theme-toggle"
                    onClick={toggleDarkMode}
                    aria-label={darkMode ? "Switch to light mode" : "Switch to dark mode"}
                  >
                    {darkMode ? "☀ Light" : "🌙 Dark"}
                  </button>
                </label>
              </div>
            </div>
          </div>
        );
      default:
        return (
          <HomePage
            auth={auth!}
            summary={summary}
            summaryLoading={summaryLoading}
            summaryError={summaryError}
            selectedBundle={selectedBundle}
            localSetup={localSetup}
            localConfigured={localConfigured}
            pendingOAuth={pendingOAuth}
            isActionPending={isActionPending}
            onLoadSummary={loadSummary}
            onConfigureRuntime={configureRuntime}
          />
        );
    }
  }
}
