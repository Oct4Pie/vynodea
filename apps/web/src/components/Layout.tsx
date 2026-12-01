// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import {
  Home,
  Boxes,
  ShieldCheck,
  ScrollText,
  Settings,
  Moon,
  Sun,
  Menu,
} from "lucide-react";
import { GithubIcon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import type { Screen } from "@/App";

interface LayoutProps {
  children: React.ReactNode;
  screen: Screen;
  onNavigate: (screen: Screen, id?: string) => void;
  darkMode: boolean;
  onToggleDarkMode: () => void;
  pendingApprovals: number;
}

const navItems: { screen: Screen; icon: React.ReactNode; label: string }[] = [
  { screen: "overview", icon: <Home className="h-4 w-4" />, label: "Home" },
  { screen: "workspaces", icon: <Boxes className="h-4 w-4" />, label: "Workspaces" },
  { screen: "approvals", icon: <ShieldCheck className="h-4 w-4" />, label: "Approvals" },
  { screen: "github", icon: <GithubIcon className="h-4 w-4" />, label: "GitHub" },
  { screen: "audit", icon: <ScrollText className="h-4 w-4" />, label: "Activity" },
  { screen: "settings", icon: <Settings className="h-4 w-4" />, label: "Settings" },
];

export function Layout({ children, screen, onNavigate, darkMode, onToggleDarkMode, pendingApprovals }: LayoutProps) {
  const [sidebarOpen, setSidebarOpen] = useState(false);

  return (
    <TooltipProvider>
      <div className="flex h-screen overflow-hidden bg-background">
        {/* Desktop sidebar */}
        <aside className="hidden w-56 shrink-0 border-r bg-sidebar lg:flex lg:flex-col">
          <div className="flex h-14 items-center gap-2.5 border-b px-4">
            <div className="flex h-7 w-7 items-center justify-center rounded-md bg-primary text-primary-foreground text-xs font-bold">
              V
            </div>
            <div>
              <div className="text-sm font-semibold leading-none">Vynodea</div>
              <div className="mt-0.5 text-[10px] font-medium uppercase tracking-wider text-primary">
                Local Runtime
              </div>
            </div>
          </div>

          <nav className="flex-1 space-y-0.5 p-3">
            {navItems.map((item) => (
              <Tooltip key={item.screen}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => onNavigate(item.screen)}
                    className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm font-medium transition-colors ${
                      screen === item.screen
                        ? "bg-sidebar-accent text-sidebar-accent-foreground"
                        : "text-sidebar-foreground/70 hover:bg-sidebar-accent/50 hover:text-sidebar-foreground"
                    }`}
                  >
                    {item.icon}
                    {item.label}
                    {item.screen === "approvals" && pendingApprovals > 0 && <span className="ml-auto rounded-full bg-destructive px-1.5 text-[10px] font-semibold text-destructive-foreground">{pendingApprovals}</span>}
                  </button>
                </TooltipTrigger>
                <TooltipContent side="right">{item.label}</TooltipContent>
              </Tooltip>
            ))}
          </nav>

          <div className="border-t p-3">
            <button
              type="button"
              onClick={onToggleDarkMode}
              className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm font-medium text-sidebar-foreground/70 hover:bg-sidebar-accent/50 hover:text-sidebar-foreground transition-colors"
            >
              {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
              {darkMode ? "Light mode" : "Dark mode"}
            </button>
          </div>
        </aside>

        {/* Mobile sidebar */}
        <Sheet open={sidebarOpen} onOpenChange={setSidebarOpen}>
          <SheetContent side="left" className="w-56 p-0">
            <SheetHeader className="border-b px-4 py-3">
              <SheetTitle className="flex items-center gap-2">
                <div className="flex h-7 w-7 items-center justify-center rounded-md bg-primary text-primary-foreground text-xs font-bold">
                  V
                </div>
                Vynodea
              </SheetTitle>
            </SheetHeader>
            <nav className="space-y-0.5 p-3">
              {navItems.map((item) => (
                <button
                  key={item.screen}
                  type="button"
                  onClick={() => {
                    onNavigate(item.screen);
                    setSidebarOpen(false);
                  }}
                  className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium transition-colors ${
                    screen === item.screen
                      ? "bg-sidebar-accent text-sidebar-accent-foreground"
                      : "text-sidebar-foreground/70 hover:bg-sidebar-accent/50 hover:text-sidebar-foreground"
                  }`}
                >
                  {item.icon}
                  {item.label}
                </button>
              ))}
            </nav>
          </SheetContent>
        </Sheet>

        {/* Main area */}
        <div className="flex flex-1 flex-col overflow-hidden">
          <header className="flex h-12 items-center gap-3 border-b px-4 lg:hidden">
            <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => setSidebarOpen(true)}>
              <Menu className="h-4 w-4" />
            </Button>
            <div className="flex items-center gap-2">
              <div className="flex h-6 w-6 items-center justify-center rounded bg-primary text-primary-foreground text-[10px] font-bold">
                V
              </div>
              <span className="text-sm font-semibold">Vynodea</span>
            </div>
          </header>

          <main className="flex-1 overflow-y-auto">
            <div className="mx-auto max-w-5xl p-4 lg:p-6">
              {children}
            </div>
          </main>
        </div>
      </div>
    </TooltipProvider>
  );
}
