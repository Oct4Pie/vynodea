// SPDX-License-Identifier: Apache-2.0
import { useState, type ReactNode } from "react";
import { AppWindow, BookOpen, Boxes, Home, Menu, Monitor, Moon, ScrollText, Settings, ShieldCheck, Sun } from "lucide-react";
import { GithubIcon, Logo } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import type { ThemeChoice } from "@/components/shared/theme";
import { cn } from "@/lib/utils";
import type { Screen } from "@/App";

const REPO_URL = "https://github.com/Oct4Pie/vynodea";

const navItems: { screen: Screen; icon: ReactNode; label: string }[] = [
  { screen: "overview", icon: <Home />, label: "Home" },
  { screen: "approvals", icon: <ShieldCheck />, label: "Approvals" },
  { screen: "workspaces", icon: <Boxes />, label: "Workspaces" },
  { screen: "apps", icon: <AppWindow />, label: "Apps" },
  { screen: "github", icon: <GithubIcon />, label: "GitHub" },
  { screen: "audit", icon: <ScrollText />, label: "Activity" },
  { screen: "settings", icon: <Settings />, label: "Settings" },
];

interface LayoutProps {
  children: ReactNode;
  screen: Screen;
  theme: ThemeChoice;
  onThemeChange: (theme: ThemeChoice) => void;
  pendingApprovals: number;
  remoteConnected: boolean;
}

function activeScreen(screen: Screen): Screen {
  return screen === "workspace-detail" ? "workspaces" : screen;
}

export function Layout({ children, screen, theme, onThemeChange, pendingApprovals, remoteConnected }: LayoutProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const active = activeScreen(screen);

  const nav = (
    <nav aria-label="Main" className="flex flex-col gap-0.5">
      {navItems.map((item) => (
        <a
          key={item.screen}
          href={`#${item.screen}`}
          onClick={() => setMenuOpen(false)}
          aria-current={active === item.screen ? "page" : undefined}
          className={cn(
            "flex items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors [&_svg]:size-4 [&_svg]:shrink-0",
            active === item.screen ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
          )}
        >
          {item.icon}
          {item.label}
          {item.screen === "approvals" && pendingApprovals > 0 ? (
            <span className="ml-auto rounded-full bg-primary px-2 py-0.5 text-xs font-semibold text-primary-foreground" aria-label={`${pendingApprovals} waiting`}>
              {pendingApprovals}
            </span>
          ) : null}
        </a>
      ))}
    </nav>
  );

  const footer = (
    <div className="flex flex-col gap-3 border-t p-3">
      <div className="flex items-center gap-2 px-3 text-xs text-muted-foreground">
        <span className={cn("size-2 rounded-full", remoteConnected ? "bg-success" : "bg-muted-foreground/50")} />
        {remoteConnected ? "Linked to Vynodea Remote" : "Local only"}
      </div>
      <a
        href={REPO_URL}
        target="_blank"
        rel="noreferrer"
        className="flex items-center gap-3 rounded-lg px-3 py-2 text-sm text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
      >
        <BookOpen className="size-4" />
        Docs on GitHub
      </a>
      <ThemeSwitch value={theme} onChange={onThemeChange} />
    </div>
  );

  return (
    <div className="min-h-screen lg:grid lg:grid-cols-[240px_1fr]">
      <aside className="sticky top-0 hidden h-screen flex-col border-r lg:flex">
        <div className="flex h-16 items-center px-5">
          <a href="#overview" className="rounded-md">
            <Logo />
          </a>
        </div>
        <div className="flex-1 overflow-y-auto px-3 py-2">{nav}</div>
        {footer}
      </aside>

      <header className="sticky top-0 z-40 flex h-14 items-center justify-between border-b bg-background/90 px-4 backdrop-blur lg:hidden">
        <a href="#overview" className="rounded-md">
          <Logo />
        </a>
        <div className="flex items-center gap-1">
          {pendingApprovals > 0 ? (
            <a href="#approvals" className="rounded-full bg-primary px-2.5 py-1 text-xs font-semibold text-primary-foreground">
              {pendingApprovals} waiting
            </a>
          ) : null}
          <Button variant="ghost" size="icon" aria-label="Open menu" onClick={() => setMenuOpen(true)}>
            <Menu className="size-5" />
          </Button>
        </div>
      </header>

      <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
        <SheetContent side="left" className="flex w-72 flex-col gap-0 p-0">
          <SheetTitle className="sr-only">Menu</SheetTitle>
          <div className="flex h-14 items-center px-5">
            <Logo />
          </div>
          <div className="flex-1 px-3 py-2">{nav}</div>
          {footer}
        </SheetContent>
      </Sheet>

      <main className="mx-auto w-full max-w-5xl min-w-0 px-4 py-8 sm:px-8 sm:py-10">{children}</main>
    </div>
  );
}

const themes: { value: ThemeChoice; label: string; icon: ReactNode }[] = [
  { value: "system", label: "System theme", icon: <Monitor /> },
  { value: "light", label: "Light theme", icon: <Sun /> },
  { value: "dark", label: "Dark theme", icon: <Moon /> },
];

function ThemeSwitch({ value, onChange }: { value: ThemeChoice; onChange: (theme: ThemeChoice) => void }) {
  return (
    <div role="radiogroup" aria-label="Theme" className="mx-3 flex w-fit gap-0.5 rounded-lg border p-0.5">
      {themes.map((theme) => (
        <button
          key={theme.value}
          type="button"
          role="radio"
          aria-checked={value === theme.value}
          aria-label={theme.label}
          title={theme.label}
          onClick={() => onChange(theme.value)}
          className={cn(
            "flex size-7 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors [&_svg]:size-3.5",
            value === theme.value ? "bg-secondary text-foreground" : "hover:text-foreground"
          )}
        >
          {theme.icon}
        </button>
      ))}
    </div>
  );
}
