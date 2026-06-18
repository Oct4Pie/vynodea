// SPDX-License-Identifier: Apache-2.0
import type { ReactNode } from "react";
import type { AuthStatus, Route, RuntimeListItem } from "./shared";
import { Navigation, MobileNav } from "./Navigation";

interface LayoutProps {
  route: Route;
  auth: AuthStatus | null;
  runtimes: RuntimeListItem[];
  darkMode: boolean;
  onToggleDarkMode: () => void;
  onLogout: () => void;
  children: ReactNode;
}

export function Layout({ route, auth, runtimes, darkMode, onToggleDarkMode, onLogout, children }: LayoutProps) {
  return (
    <div className="app-layout">
      <aside className="sidebar">
        <div className="sidebar-brand">
          <span className="brand-mark" aria-hidden="true">V</span>
          <div className="sidebar-brand-text">
            <div className="eyebrow">Vynodea Remote</div>
            <span className="sidebar-title">Dashboard</span>
          </div>
        </div>
        <Navigation currentRoute={route} />
        <div className="sidebar-footer">
          {auth?.authenticated ? (
            <div className="sidebar-user">
              <span className="sidebar-user-name">{auth.user?.name ?? auth.user?.email}</span>
              <div className="sidebar-user-actions">
                <button
                  type="button"
                  className="theme-toggle"
                  onClick={onToggleDarkMode}
                  aria-label={darkMode ? "Switch to light mode" : "Switch to dark mode"}
                  title={darkMode ? "Light mode" : "Dark mode"}
                >
                  {darkMode ? "☀" : "🌙"}
                </button>
                <button type="button" className="btn-ghost btn-sm" onClick={onLogout}>
                  Logout
                </button>
              </div>
            </div>
          ) : null}
        </div>
      </aside>
      <div className="main-area">
        <Breadcrumbs route={route} runtimes={runtimes} />
        <main id="main-content" className="main-content">
          <div className="page-transition">
            {children}
          </div>
        </main>
      </div>
      <MobileNav currentRoute={route} />
    </div>
  );
}

function Breadcrumbs({ route, runtimes }: { route: Route; runtimes: RuntimeListItem[] }) {
  if (route.page === "home") return null;

  const crumbs: { label: string; hash?: string }[] = [{ label: "Home", hash: "#/" }];

  switch (route.page) {
    case "runtimes":
      crumbs.push({ label: "Runtimes" });
      break;
    case "runtime-create":
      crumbs.push({ label: "Runtimes", hash: "#/runtimes" });
      crumbs.push({ label: "Create" });
      break;
    case "runtime-detail":
      crumbs.push({ label: "Runtimes", hash: "#/runtimes" });
      crumbs.push({ label: runtimes.find((r) => r.id === route.id || r.slug === route.id)?.slug ?? route.id });
      break;
    case "github":
      crumbs.push({ label: "GitHub" });
      break;
    case "account":
      crumbs.push({ label: "Account" });
      break;
    case "settings":
      crumbs.push({ label: "Settings" });
      break;
  }

  return (
    <nav className="breadcrumbs" aria-label="Breadcrumb">
      <ol className="breadcrumb-list">
        {crumbs.map((crumb, i) => (
          <li key={i} className="breadcrumb-item">
            {i > 0 ? <span className="breadcrumb-sep" aria-hidden="true">/</span> : null}
            {crumb.hash && i < crumbs.length - 1 ? (
              <a href={crumb.hash} className="breadcrumb-link">{crumb.label}</a>
            ) : (
              <span className="breadcrumb-current" aria-current={i === crumbs.length - 1 ? "page" : undefined}>
                {crumb.label}
              </span>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}
