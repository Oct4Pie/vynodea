// SPDX-License-Identifier: Apache-2.0
import { useCallback, useEffect, useState } from "react";
import { Layout } from "./components/Layout";
import { Overview } from "./components/Overview";
import { Workspaces } from "./components/Workspaces";
import { WorkspaceDetail } from "./components/WorkspaceDetail";
import { GitHub } from "./components/GitHub";
import { Audit } from "./components/Audit";
import { Settings } from "./components/Settings";
import { Approvals } from "./components/approvals/Approvals";
import { Onboarding } from "./components/approvals/Onboarding";
import { SignIn } from "./components/SignIn";
import type { OnboardingState } from "@vynodea/shared";
import { useToast } from "./components/ui/toast";
import { ApiError, api, apiJson } from "./lib/api";
import type { RuntimeSummary, Workspace } from "./lib/api";

export type Screen = "overview" | "workspaces" | "workspace-detail" | "approvals" | "github" | "audit" | "settings";

function screenFromHash(value: string | undefined): Screen | null {
  switch (value) {
    case "overview":
    case "workspaces":
    case "workspace-detail":
    case "approvals":
    case "github":
    case "audit":
    case "settings":
      return value;
    default:
      return null;
  }
}

export function App() {
  const [screen, setScreen] = useState<Screen>("overview");
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [summary, setSummary] = useState<RuntimeSummary | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [loading, setLoading] = useState(true);
  const [signedOut, setSignedOut] = useState(false);
  const [onboarding, setOnboarding] = useState<OnboardingState | null>(null);
  const [darkMode, setDarkMode] = useState(() => localStorage.getItem("vynodea-theme") === "dark");

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", darkMode ? "dark" : "light");
    localStorage.setItem("vynodea-theme", darkMode ? "dark" : "light");
  }, [darkMode]);

  const { toastError } = useToast();

  useEffect(() => {
    const onUnauthorized = () => setSignedOut(true);
    window.addEventListener("vynodea:unauthorized", onUnauthorized);
    return () => window.removeEventListener("vynodea:unauthorized", onUnauthorized);
  }, []);

  useEffect(() => {
    apiJson(api.api.onboarding.$get()).then(setOnboarding).catch((e: unknown) => {
      if (!(e instanceof ApiError && e.status === 401)) toastError(e, "onboarding");
    });
  }, [toastError]);

  const loadData = useCallback(async () => {
    try {
      const [s, w] = await Promise.all([
        apiJson(api.api.status.$get()),
        apiJson(api.api.workspaces.$get()),
      ]);
      setSummary(s);
      setWorkspaces(w);
    } catch (e) {
      if (!(e instanceof ApiError && e.status === 401)) toastError(e, "dashboard");
    } finally {
      setLoading(false);
    }
  }, [toastError]);

  useEffect(() => {
    void loadData();
    const interval = setInterval(() => void loadData(), 15_000);
    return () => clearInterval(interval);
  }, [loadData]);

  useEffect(() => {
    function onHash() {
      const hash = window.location.hash.slice(1) || "overview";
      const parts = hash.split("/");
      const s = screenFromHash(parts[0]);
      if (s) {
        setScreen(s);
        setWorkspaceId(parts[1] || null);
      }
    }
    onHash();
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  function navigate(s: Screen, id?: string) {
    window.location.hash = id ? `${s}/${id}` : s;
  }

  if (signedOut) return <SignIn />;
  if (onboarding && !onboarding.completed) return <Onboarding state={onboarding} onDone={setOnboarding} />;

  return (
    <Layout
      screen={screen}
      onNavigate={navigate}
      darkMode={darkMode}
      onToggleDarkMode={() => setDarkMode((v) => !v)}
      pendingApprovals={summary?.approvalCount ?? 0}
    >
      {renderScreen()}
    </Layout>
  );

  function renderScreen() {
    switch (screen) {
      case "overview":
        return <Overview summary={summary} workspaces={workspaces} loading={loading} onNavigate={navigate} />;
      case "workspaces":
        return <Workspaces workspaces={workspaces} loading={loading} onRefresh={loadData} onNavigate={navigate} />;
      case "workspace-detail":
        return <WorkspaceDetail workspaceId={workspaceId} workspaces={workspaces} onRefresh={loadData} onNavigate={navigate} toastError={toastError} />;
      case "approvals":
        return <Approvals workspaces={workspaces} onChanged={loadData} />;
      case "github":
        return <GitHub />;
      case "audit":
        return <Audit />;
      case "settings":
        return <Settings initialTab={workspaceId} darkMode={darkMode} onToggleDarkMode={() => setDarkMode((v) => !v)} />;
      default:
        return <Overview summary={summary} workspaces={workspaces} loading={loading} onNavigate={navigate} />;
    }
  }
}
