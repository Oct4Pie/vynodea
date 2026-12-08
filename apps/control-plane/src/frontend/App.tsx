// SPDX-License-Identifier: Apache-2.0
import { Component, useCallback, useEffect, useState, type ReactNode } from "react";
import { accountRoutes } from "@vynodea/shared";
import { Button } from "@/components/ui/button";
import { AccountPanel, ResendVerification } from "./components/AccountPanel";
import { ResetPasswordPage, VerifyEmailPage } from "./components/AccountEmailPages";
import { AdminPanel } from "./components/AdminPanel";
import { AuthPage, ForgotPasswordPage } from "./components/AuthPages";
import { ClientsPage } from "./components/ClientsPage";
import { DashboardLayout } from "./components/DashboardLayout";
import { GitHubPanel } from "./components/GitHubPanel";
import { LandingPage } from "./components/LandingPage";
import { LegalPageView, legalPageForPath } from "./components/LegalPages";
import { LocalSetupPage } from "./components/LocalSetupPage";
import { RuntimeCreate } from "./components/RuntimeCreate";
import { RuntimeDetail } from "./components/RuntimeDetail";
import { RuntimeList } from "./components/RuntimeList";
import { TermsNotice } from "./components/TermsNotice";
import { LogoMark } from "./components/shared/Brand";
import { EmptyState, Notice } from "./components/shared/Layout";
import { useSession } from "./components/shared/session";
import { useTheme } from "./components/shared/theme";
import {
  api,
  authMethodsForStatus,
  call,
  friendlyErrorMessage,
  navigate,
  pendingOAuthFromReturnTo,
  readLocalSetup,
  readResponse,
  redirectToReturnTo,
  rememberReturnTo,
  safeReturnTo,
  useInterval,
  useRouter,
  type AuthStatus,
  type Route,
  type Summary,
} from "./components/shared";

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="flex min-h-screen items-center justify-center p-8">
        <div className="flex max-w-md flex-col items-center gap-4 text-center">
          <h1 className="text-xl font-semibold">Something went wrong</h1>
          <p className="text-muted-foreground">{this.state.error.message}</p>
          <Button onClick={() => window.location.reload()}>Reload the page</Button>
        </div>
      </div>
    );
  }
}

export function App() {
  const legalPage = legalPageForPath(window.location.pathname);
  return <ErrorBoundary>{legalPage ? <LegalPageView page={legalPage} /> : <AppInner />}</ErrorBoundary>;
}

const signedInOnly = new Set<Route["page"]>(["runtime-detail", "runtime-create", "clients", "github", "account", "admin"]);

function AppInner() {
  const route = useRouter();
  const [theme, setTheme] = useTheme();
  const session = useSession();
  const auth = session.auth;
  const signedIn = Boolean(auth?.authenticated);
  const [localSetup] = useState(readLocalSetup);
  const [pendingOAuth] = useState(pendingOAuthFromReturnTo);

  const [summary, setSummary] = useState<Summary | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const loadSummary = useCallback(async () => {
    setSummaryLoading(true);
    try {
      setSummary(await readResponse(await api.api.summary.$get()));
      setSummaryError(null);
    } catch (e) {
      setSummaryError(friendlyErrorMessage(e, "runtimes"));
    } finally {
      setSummaryLoading(false);
    }
  }, []);

  const userId = auth?.authenticated ? auth.user?.id : undefined;
  useEffect(() => {
    setSummary(null);
    if (userId) void loadSummary();
  }, [userId, loadSummary]);

  useInterval(() => void loadSummary(), userId ? 15_000 : null);

  useEffect(() => {
    if (signedIn && (route.page === "signin" || route.page === "signup" || route.page === "forgot")) navigate({ page: "home" });
  }, [signedIn, route.page]);

  async function afterSignIn() {
    session.announce();
    if (redirectToReturnTo()) return;
    await session.refresh();
  }

  async function login(email: string, password: string) {
    await readResponse(await api.api.auth.login.$post({ json: { email, password } }));
    await afterSignIn();
  }

  async function signup(email: string, password: string, name?: string) {
    await readResponse(await api.api.auth.signup.$post({ json: { email, password, name } }));
    rememberReturnTo();
    await afterSignIn();
  }

  async function logout() {
    try {
      await readResponse(await api.api.auth.logout.$post());
    } catch {
      // Signed out on the server already, or offline; refresh below shows the real state.
    }
    session.signedOut();
    session.announce();
    navigate({ page: "home" });
    await session.refresh();
  }

  async function createRuntime(slug: string): Promise<string> {
    const runtime = await readResponse(await api.api.runtimes.$post({ json: { slug } }));
    await loadSummary();
    return runtime.id;
  }

  async function rotateToken(id: string) {
    await readResponse(await api.api.runtimes[":id"]["rotate-connector-token"].$post({ param: { id } }));
    await loadSummary();
  }

  async function deleteRuntime(id: string) {
    await readResponse(await api.api.runtimes[":id"].revoke.$post({ param: { id } }));
    navigate({ page: "home" });
    await loadSummary();
  }

  async function acceptTerms() {
    await call(accountRoutes.acceptTerms, {});
    await session.refresh();
  }

  if (route.page === "reset-password") return <ResetPasswordPage token={route.token} />;
  if (route.page === "verify-email") return <VerifyEmailPage token={route.token} />;

  if (session.loading) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <LogoMark className="size-10 animate-pulse" />
      </div>
    );
  }

  if (!auth) {
    return (
      <div className="flex min-h-screen items-center justify-center p-6">
        <div className="w-full max-w-md">
          <Notice
            tone="error"
            title="Can't reach vynodea.dev"
            action={
              <Button size="sm" variant="outline" onClick={() => void session.refresh()}>
                Try again
              </Button>
            }
          >
            {session.error ? friendlyErrorMessage(session.error) : "Check your connection."}
          </Notice>
        </div>
      </div>
    );
  }

  if (!signedIn) {
    const methods = authMethodsForStatus(auth);
    if (route.page === "forgot") return <ForgotPasswordPage />;
    const wantsSignIn =
      route.page === "signin" || route.page === "signup" || signedInOnly.has(route.page) || pendingOAuth || localSetup || session.signedOutElsewhere;
    if (!wantsSignIn) return <LandingPage />;
    return (
      <>
        {session.signedOutElsewhere ? (
          <div className="fixed inset-x-0 top-4 z-50 mx-auto w-fit max-w-[calc(100%-2rem)]">
            <Notice tone="info">You were signed out. Sign in again to continue.</Notice>
          </div>
        ) : null}
        <AuthPage
          mode={route.page === "signup" ? "signup" : "signin"}
          passwordEnabled={methods.password}
          passwordResetEnabled={Boolean(methods.password && auth.emailEnabled)}
          onGithubLogin={methods.github ? startGithubLogin : undefined}
          onLogin={login}
          onSignup={signup}
          pendingOAuth={pendingOAuth}
          localSetup={localSetup}
        />
      </>
    );
  }

  const user = auth.user;
  const emailUnverified = Boolean(auth.emailEnabled && user?.emailVerified === false);

  if (localSetup) {
    return <LocalSetupPage setup={localSetup} summary={summary} emailUnverified={emailUnverified} onCreate={createRuntime} />;
  }

  const termsPending = user?.termsAccepted === false;
  const showVerify = emailUnverified && route.page !== "account";
  const banner =
    termsPending || showVerify ? (
      <>
        {termsPending ? <TermsNotice onAccept={acceptTerms} /> : null}
        {showVerify ? <ResendVerification /> : null}
      </>
    ) : null;

  return (
    <DashboardLayout
      route={route}
      userName={user?.name}
      userEmail={user?.email}
      isAdmin={user?.admin}
      banner={banner}
      theme={theme}
      onThemeChange={setTheme}
      onLogout={() => void logout()}
    >
      {renderPage(auth)}
    </DashboardLayout>
  );

  function renderPage(current: AuthStatus) {
    switch (route.page) {
      case "runtime-detail":
        return (
          <RuntimeDetail
            runtime={summary?.runtimes.find((r) => r.id === route.id && r.status !== "revoked")}
            loading={!summary}
            onRefresh={() => void loadSummary()}
            onRotateToken={rotateToken}
            onDelete={deleteRuntime}
          />
        );
      case "runtime-create":
        return (
          <RuntimeCreate
            summary={summary}
            emailUnverified={emailUnverified}
            onCreate={async (slug) => navigate({ page: "runtime-detail", id: await createRuntime(slug) })}
          />
        );
      case "clients":
        return <ClientsPage summary={summary} />;
      case "github":
        return <GitHubPanel />;
      case "account":
        return <AccountPanel auth={current} theme={theme} onThemeChange={setTheme} onLogout={() => void logout()} />;
      case "admin":
        return user?.admin ? <AdminPanel currentUserId={user.id} /> : <EmptyState title="Page not found" />;
      default:
        return <RuntimeList summary={summary} loading={summaryLoading} error={summaryError} onRetry={() => void loadSummary()} />;
    }
  }
}

function startGithubLogin() {
  const target = new URL(api.api.auth.github.start.$path(), window.location.origin);
  target.searchParams.set("returnTo", safeReturnTo() ?? `${window.location.pathname}${window.location.search}`);
  window.location.assign(target.href);
}
