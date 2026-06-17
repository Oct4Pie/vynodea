// SPDX-License-Identifier: Apache-2.0
import type { Route } from "./shared";
import { navigate } from "./shared";

interface NavItem {
  page: Route["page"];
  route: Route;
  label: string;
  icon: string;
  hash: string;
}

const navItems: NavItem[] = [
  { page: "home", route: { page: "home" }, label: "Home", icon: "⌂", hash: "#/" },
  { page: "runtimes", route: { page: "runtimes" }, label: "Runtimes", icon: "◈", hash: "#/runtimes" },
  { page: "github", route: { page: "github" }, label: "GitHub", icon: "⑂", hash: "#/github" },
  { page: "account", route: { page: "account" }, label: "Account", icon: "⊕", hash: "#/account" },
];

export function Navigation({ currentRoute }: { currentRoute: Route }) {
  function isActive(item: NavItem): boolean {
    if (item.page === "runtimes") {
      return currentRoute.page === "runtimes" ||
        currentRoute.page === "runtime-detail" ||
        currentRoute.page === "runtime-create";
    }
    return currentRoute.page === item.page;
  }

  return (
    <nav className="sidebar-nav" aria-label="Main navigation">
      <ul className="nav-list">
        {navItems.map((item) => (
          <li key={item.page}>
            <a
              href={item.hash}
              className={`nav-item${isActive(item) ? " nav-item-active" : ""}`}
              aria-current={isActive(item) ? "page" : undefined}
              onClick={(e) => {
                e.preventDefault();
                navigate(item.route);
              }}
            >
              <span className="nav-icon" aria-hidden="true">{item.icon}</span>
              <span className="nav-label">{item.label}</span>
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function MobileNav({ currentRoute }: { currentRoute: Route }) {
  function isActive(item: NavItem): boolean {
    if (item.page === "runtimes") {
      return currentRoute.page === "runtimes" ||
        currentRoute.page === "runtime-detail" ||
        currentRoute.page === "runtime-create";
    }
    return currentRoute.page === item.page;
  }

  return (
    <nav className="mobile-nav" aria-label="Main navigation">
      {navItems.map((item) => (
        <a
          key={item.page}
          href={item.hash}
          className={`mobile-nav-item${isActive(item) ? " mobile-nav-item-active" : ""}`}
          aria-current={isActive(item) ? "page" : undefined}
          onClick={(e) => {
            e.preventDefault();
            navigate(item.route);
          }}
        >
          <span className="nav-icon" aria-hidden="true">{item.icon}</span>
          <span className="mobile-nav-label">{item.label}</span>
        </a>
      ))}
    </nav>
  );
}
