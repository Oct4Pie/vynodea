// SPDX-License-Identifier: Apache-2.0
import { Component, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { accountRoutes, callRoute, localSetupBodySchema, localSetupRoutes, type LocalSetupBody } from "@vynodea/shared";
import { api } from "./components/shared/api";

import { LandingPage } from "./components/LandingPage";
import { DashboardLayout, type Page } from "./components/DashboardLayout";
import { HomePage } from "./components/HomePage";
import { RuntimeList } from "./components/RuntimeList";
import { RuntimeDetail } from "./components/RuntimeDetail";
import { RuntimeCreate } from "./components/RuntimeCreate";
import { GitHubPanel } from "./components/GitHubPanel";
import { AccountPanel } from "./components/AccountPanel";
import { ResetPasswordPage, VerifyEmailPage } from "./components/AccountEmailPages";
import { Skeleton } from "@/components/ui/skeleton";

import type {
  AuthStatus,
  ConnectionBundle,
  GitHubStatus,
  LocalSetupRequest,
  OAuthClientInfo,
  SessionInfo,
  Summary,
} from "./components/shared";
import {
  authMethodsForStatus,
  friendlyErrorMessage,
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
import { useActionTracker, useRouter } from "./components/shared/hooks";

// ─── Error Boundary ─────────────────────────────────────────────────────────

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

class ErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, error: null };
  static getDerivedStateFromError(error: Error) { return { hasError: true, error }; }
  render() {
    if (this.state.hasError) {
      return (
        <div className="flex min-h-screen items-center justify-center p-8">
          <div className="max-w-md text-center space-y-4">
            <h1 className="text-2xl font-bold">Something went wrong</h1>
            <p className="text-muted-foreground">{this.state.error?.message ?? "An unexpected error occurred."}</p>
            <button type="button" className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground" onClick={() => this.setState({ hasError: false, error: null })}>
              Try again
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

// ─── App ────────────────────────────────────────────────────────────────────

export function App() {
  return (
    <ErrorBoundary>
      <AppInner />
    </ErrorBoundary>
  );
}

function AppInner() {
  const route = useRouter();
  const darkMode = useDarkMode();
  const { isActionPending, runAction: runPending } = useActionTracker();

  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [githubStatus, setGithubStatus] = useState<GitHubStatus | null>(null);
  const [selectedBundle, setSelectedBundle] = useState<ConnectionBundle | null>(null);
  const [localConfigured, setLocalConfigured] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [initLoading, setInitLoading] = useState(true);

  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [oauthClients, setOauthClients] = useState<OAuthClientInfo[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [clientsLoading, setClientsLoading] = useState(false);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [clientsError, setClientsError] = useState<string | null>(null);
  const [githubLoading, setGithubLoading] = useState(false);
  const [githubError, setGithubError] = useState<string | null>(null);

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

  const [suggestedSlug] = useState(() => `user-${Math.random().toString(36).slice(2, 8)}`);

  // ─── Data loading ──────────────────────────────────────────────────────

  const loadAuth = useCallback(async () => {
    return readResponse(await api.api.auth.me.$get());
  }, []);

  const loadBundle = useCallback(async (runtimeId: string) => {
    return runPending(`bundle:load:${runtimeId}`, async () => {
      try {
        const bundle = await readResponse(
          await api.api.runtimes[":id"]["connection-bundle"].$get({ param: { id: runtimeId } })
        );
        setSelectedBundle(bundle);
        return bundle;
      } catch (e) {
        setSummaryError(friendlyErrorMessage(e, "connection bundle"));
        return undefined;
      }
    });
  }, [runPending]);

  const configureRuntime = useCallback(async (runtimeId: string) => {
    if (!localSetup) return;
    await runPending(`runtime:${runtimeId}:configure`, async () => {
      setSummaryError(null);
      try {
        const bundle = await loadBundle(runtimeId);
        if (!bundle) throw new Error("Could not load the connection bundle for this runtime.");
        const payload: LocalSetupBody = {
          nonce: localSetup.nonce,
          profileName: localSetup.profileName,
          controlUrl: window.location.origin,
          registerUrl: window.location.origin,
          runtimeId: bundle.runtimeId,
          slug: bundle.slug,
          publicUrl: bundle.publicUrl,
          mcpUrl: bundle.mcpUrl,
          connectorToken: bundle.connectorToken,
        };
        const response = await fetch(localSetup.setupUrl, {
          method: localSetupRoutes.configure.method,
          headers: { "content-type": "application/json" },
          body: JSON.stringify(localSetupBodySchema.parse(payload)),
        });
        if (!response.ok) throw new Error(`Configure failed: ${await response.text()}`);
        setLocalConfigured(true);
      } catch (e) {
        setSummaryError(friendlyErrorMessage(e, "local setup"));
      }
    });
  }, [loadBundle, localSetup, runPending]);

  const loadSummary = useCallback(async () => {
    setSummaryLoading(true);
    setSummaryError(null);
    try {
      const next = await readResponse(await api.api.summary.$get());
      setSummary(next);
      const localRuntime = pickLocalSetupRuntime(next.runtimes, localSetup);
      if (localSetup && !localConfigured && !localSetupAttempted.current && localRuntime) {
        localSetupAttempted.current = true;
        await configureRuntime(localRuntime.id);
      }
    } catch (e) {
      setSummaryError(friendlyErrorMessage(e, "runtime summary"));
    } finally {
      setSummaryLoading(false);
    }
  }, [configureRuntime, localConfigured, localSetup]);

  const loadGitHub = useCallback(async () => {
    setGithubLoading(true);
    setGithubError(null);
    try {
      setGithubStatus(await readResponse(await api.api.github.status.$get()));
    } catch (e) {
      setGithubError(friendlyErrorMessage(e, "GitHub status"));
    } finally {
      setGithubLoading(false);
    }
  }, []);

  const loadSessions = useCallback(async () => {
    setSessionsLoading(true);
    try {
      setSessions(await readResponse(await api.api.auth.sessions.$get()));
    } catch (e) { setSessionsError(friendlyErrorMessage(e, "sessions")); } finally { setSessionsLoading(false); }
  }, []);

  const loadOAuthClients = useCallback(async () => {
    setClientsLoading(true);
    try {
      setOauthClients(await readResponse(await api.api.oauth.clients.$get()));
    } catch (e) { setClientsError(friendlyErrorMessage(e, "OAuth clients")); } finally { setClientsLoading(false); }
  }, []);

  const refreshAll = useCallback(async () => {
    await Promise.all([loadSummary(), loadGitHub(), loadSessions(), loadOAuthClients()]);
  }, [loadGitHub, loadOAuthClients, loadSessions, loadSummary]);

  // ─── Initial load ──────────────────────────────────────────────────────

  useEffect(() => {
    void (async () => {
      setInitLoading(true);
      try {
        const nextAuth = await loadAuth();
        setAuth(nextAuth);
        if (nextAuth.authenticated) {
          if (redirectToReturnTo()) return;
          await Promise.all([loadSummary(), loadGitHub(), loadSessions(), loadOAuthClients()]);
        }
      } catch (e) {
        setAuthError(friendlyErrorMessage(e, "initialization"));
      } finally {
        setInitLoading(false);
      }
    })();
  }, [loadAuth, loadGitHub, loadOAuthClients, loadSessions, loadSummary]);

  // ─── Polling ───────────────────────────────────────────────────────────

  useEffect(() => {
    if (!auth?.authenticated) return;
    let timer: number | undefined;
    let errors = 0;
    function schedule() {
      timer = window.setTimeout(async () => {
        if (!document.hidden) {
          try { await loadSummary(); errors = 0; } catch { errors++; }
        }
        schedule();
      }, Math.min(10_000 * Math.pow(2, errors), 120_000));
    }
    function onVis() { if (!document.hidden) { errors = 0; void loadSummary(); } }
    schedule();
    document.addEventListener("visibilitychange", onVis);
    return () => { if (timer) clearTimeout(timer); document.removeEventListener("visibilitychange", onVis); };
  }, [auth?.authenticated, loadSummary]);

  // ─── Auth actions ──────────────────────────────────────────────────────

  async function handleLogin(email: string, password: string) {
    setAuthError(null);
    try {
      await readResponse(await api.api.auth.login.$post({ json: { email, password } }));
      if (redirectToReturnTo()) return;
      const nextAuth = await loadAuth();
      setAuth(nextAuth);
      if (nextAuth.authenticated) await refreshAll();
    } catch (e) { setAuthError(friendlyErrorMessage(e, "sign-in")); throw e; }
  }

  async function handleSignup(email: string, password: string, name?: string) {
    setAuthError(null);
    try {
      await readResponse(await api.api.auth.signup.$post({ json: { email, password, name } }));
      if (redirectToReturnTo()) return;
      const nextAuth = await loadAuth();
      setAuth(nextAuth);
      if (nextAuth.authenticated) await refreshAll();
    } catch (e) { setAuthError(friendlyErrorMessage(e, "sign-up")); throw e; }
  }

  async function handleLogout() {
    try { await readResponse(await api.api.auth.logout.$post()); } catch {}
    setAuth(null);
    setSelectedBundle(null);
    setSummary(null);
    setGithubStatus(null);
  }

  // ─── Runtime actions ───────────────────────────────────────────────────

  async function createRuntime(slug: string, localService: string) {
    await runPending("runtime:create", async () => {
      setSummaryError(null);
      try {
        const runtime = await readResponse(
          await api.api.runtimes.$post({ json: { slug, localService: localService || undefined } })
        );
        if (localSetup) {
          localSetupAttempted.current = true;
          await loadSummary();
          await configureRuntime(runtime.id);
          return;
        }
        await loadSummary();
        const bundle = await loadBundle(runtime.id);
        if (bundle) navigate({ page: "runtime-detail", id: runtime.id });
      } catch (e) {
        setSummaryError(friendlyErrorMessage(e, "runtime creation"));
        throw e;
      }
    });
  }

  async function rotateConnectorToken(runtimeId: string) {
    await runPending(`runtime:${runtimeId}:rotate`, async () => {
      const bundle = await readResponse(
        await api.api.runtimes[":id"]["rotate-connector-token"].$post({ param: { id: runtimeId } })
      );
      setSelectedBundle(bundle);
      await refreshAll();
    });
  }

  async function revokeRuntime(runtimeId: string) {
    await runPending(`runtime:${runtimeId}:revoke`, async () => {
      await readResponse(await api.api.runtimes[":id"].revoke.$post({ param: { id: runtimeId } }));
      if (selectedBundle?.runtimeId === runtimeId) setSelectedBundle(null);
      await refreshAll();
      navigate({ page: "runtimes" });
    });
  }

  async function syncGitHub(installationId: string) {
    await runPending(`github:sync:${installationId}`, async () => {
      await readResponse(await api.api.github.installations[":installationId"].sync.$post({ param: { installationId } }));
      await loadGitHub();
    });
  }

  async function revokeSession(id: string) {
    await readResponse(await api.api.auth.sessions[":id"].revoke.$post({ param: { id } }));
    await loadSessions();
  }

  async function resendVerification() {
    await callRoute(window.location.origin, accountRoutes.resendVerification, {});
  }

  async function revokeOAuthClient(clientId: string) {
    await readResponse(await api.api.oauth.clients[":clientId"].revoke.$post({ param: { clientId } }));
    await loadOAuthClients();
  }

  // ─── Navigation helper ─────────────────────────────────────────────────

  function handleNavigate(page: Page, id?: string) {
    switch (page) {
      case "runtime-detail":
        if (id) navigate({ page, id });
        break;
      case "home":
      case "runtimes":
      case "runtime-create":
      case "github":
      case "account":
      case "settings":
        navigate({ page });
        break;
    }
  }

  // ─── Render ────────────────────────────────────────────────────────────

  if (route.page === "reset-password") return <ResetPasswordPage token={route.token} />;
  if (route.page === "verify-email") return <VerifyEmailPage token={route.token} />;

  if (initLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-primary text-primary-foreground font-bold text-lg">V</div>
          <Skeleton className="h-3 w-32" />
        </div>
      </div>
    );
  }

  if (!auth?.authenticated) {
    return (
      <LandingPage
        onLogin={handleLogin}
        onSignup={handleSignup}
        onGithubLogin={authMethods.github ? startGithubLogin : undefined}
        githubEnabled={authMethods.github}
        passwordEnabled={authMethods.password}
        passwordResetEnabled={authMethods.password && auth?.emailEnabled}
        error={authError}
      />
    );
  }

  return (
    <DashboardLayout
      currentPage={route.page}
      onNavigate={handleNavigate}
      userName={auth.user?.name}
      userEmail={auth.user?.email}
      darkMode={darkMode.value}
      onToggleDarkMode={darkMode.toggle}
      onLogout={handleLogout}
    >
      {renderPage(auth)}
    </DashboardLayout>
  );

  function renderPage(user: AuthStatus) {
    switch (route.page) {
      case "home":
        return (
          <HomePage
            auth={user}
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
            onLoadBundle={loadBundle}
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
            onLoadBundle={loadBundle}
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
            onRetry={loadGitHub}
            onSync={syncGitHub}
            isSyncing={(id) => isActionPending(`github:sync:${id}`)}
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
            emailUnverified={user.emailEnabled && user.user?.emailVerified === false}
            onResendVerification={resendVerification}
          />
        );
      case "settings":
        return <SettingsPage darkMode={darkMode.value} onToggleDarkMode={darkMode.toggle} />;
      default:
        return null;
    }
  }
}

// ─── Settings page ──────────────────────────────────────────────────────────

function SettingsPage({ darkMode, onToggleDarkMode }: { darkMode: boolean; onToggleDarkMode: () => void }) {
  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-2xl font-bold tracking-tight">Settings</h2>
        <p className="text-sm text-muted-foreground">Manage your dashboard preferences.</p>
      </div>
      <div className="rounded-xl border bg-card p-6">
        <h3 className="font-semibold">Appearance</h3>
        <p className="mt-1 text-sm text-muted-foreground">Toggle between light and dark mode.</p>
        <button
          type="button"
          onClick={onToggleDarkMode}
          className="mt-4 inline-flex items-center gap-2 rounded-md border px-3 py-2 text-sm font-medium hover:bg-accent transition-colors"
        >
          {darkMode ? "☀ Switch to light" : "🌙 Switch to dark"}
        </button>
      </div>
    </div>
  );
}

function startGithubLogin() {
  const target = new URL(api.api.auth.github.start.$path(), window.location.origin);
  target.searchParams.set("returnTo", safeReturnTo() ?? `${window.location.pathname}${window.location.search}`);
  window.location.assign(target.href);
}

// ─── Dark mode hook ─────────────────────────────────────────────────────────

function useDarkMode() {
  const [value, setValue] = useState(() => getInitialTheme());

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", value ? "dark" : "light");
  }, [value]);

  const toggle = useCallback(() => {
    setValue((v) => {
      const next = !v;
      localStorage.setItem("vynodea-theme", next ? "dark" : "light");
      return next;
    });
  }, []);

  return { value, toggle };
}
