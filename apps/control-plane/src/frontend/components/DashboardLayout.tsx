// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import {
  Home,
  Server,
  Plus,
  User,
  Settings,
  LogOut,
  Moon,
  Sun,
  Menu,
  ChevronRight,
  ShieldCheck,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { LegalLinks } from "./LegalPages";

export type Page = "home" | "runtimes" | "runtime-detail" | "runtime-create" | "github" | "account" | "settings" | "admin";

interface DashboardLayoutProps {
  children: React.ReactNode;
  currentPage: Page;
  onNavigate: (page: Page, id?: string) => void;
  userName?: string;
  userEmail?: string;
  isAdmin?: boolean;
  banner?: React.ReactNode;
  darkMode: boolean;
  onToggleDarkMode: () => void;
  onLogout: () => void;
}

function GithubIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor">
      <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z" />
    </svg>
  );
}

const navItems: { page: Page; icon: React.ReactNode; label: string }[] = [
  { page: "home", icon: <Home className="h-4 w-4" />, label: "Home" },
  { page: "runtimes", icon: <Server className="h-4 w-4" />, label: "Runtimes" },
  { page: "github", icon: <GithubIcon className="h-4 w-4" />, label: "GitHub" },
  { page: "account", icon: <User className="h-4 w-4" />, label: "Account" },
  { page: "settings", icon: <Settings className="h-4 w-4" />, label: "Settings" },
];

const adminNavItem = { page: "admin" as const, icon: <ShieldCheck className="h-4 w-4" />, label: "Admin" };

export function DashboardLayout({
  children,
  currentPage,
  onNavigate,
  userName,
  userEmail,
  isAdmin,
  banner,
  darkMode,
  onToggleDarkMode,
  onLogout,
}: DashboardLayoutProps) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const items = isAdmin ? [...navItems, adminNavItem] : navItems;

  const userInitial = (userName || userEmail || "U").charAt(0).toUpperCase();

  return (
    <TooltipProvider>
      <div className="flex h-screen overflow-hidden bg-background">
        <aside className="hidden w-56 shrink-0 border-r bg-sidebar lg:flex lg:flex-col">
          <div className="flex h-14 items-center gap-2.5 border-b px-4">
            <div className="flex h-7 w-7 items-center justify-center rounded-md bg-primary text-primary-foreground text-xs font-bold">
              V
            </div>
            <div>
              <div className="text-sm font-semibold leading-none">Vynodea</div>
              <div className="mt-0.5 text-[10px] font-medium uppercase tracking-wider text-primary">
                Runtime Dashboard
              </div>
            </div>
          </div>

          <nav className="flex-1 space-y-0.5 p-3">
            {items.map((item) => (
              <Tooltip key={item.page}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={() => onNavigate(item.page)}
                    className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm font-medium transition-colors ${
                      currentPage === item.page
                        ? "bg-sidebar-accent text-sidebar-accent-foreground"
                        : "text-sidebar-foreground/70 hover:bg-sidebar-accent/50 hover:text-sidebar-foreground"
                    }`}
                  >
                    {item.icon}
                    {item.label}
                  </button>
                </TooltipTrigger>
                <TooltipContent side="right">{item.label}</TooltipContent>
              </Tooltip>
            ))}

            <Separator className="my-2" />

            <Button
              variant="ghost"
              className="w-full justify-start gap-2.5 text-sm font-medium"
              onClick={() => onNavigate("runtime-create")}
            >
              <Plus className="h-4 w-4" />
              New runtime
            </Button>
          </nav>

          <div className="border-t p-3">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm hover:bg-sidebar-accent/50 transition-colors">
                  <Avatar className="h-7 w-7">
                    <AvatarFallback className="bg-primary/10 text-primary text-xs font-semibold">
                      {userInitial}
                    </AvatarFallback>
                  </Avatar>
                  <div className="flex-1 text-left truncate">
                    <div className="text-sm font-medium truncate">{userName || "User"}</div>
                    {userEmail && <div className="text-[11px] text-muted-foreground truncate">{userEmail}</div>}
                  </div>
                  <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="start" className="w-48">
                <DropdownMenuLabel>My account</DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => onNavigate("settings")}>
                  <Settings className="h-4 w-4" />
                  Settings
                </DropdownMenuItem>
                <DropdownMenuItem onClick={onToggleDarkMode}>
                  {darkMode ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
                  {darkMode ? "Light mode" : "Dark mode"}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={onLogout} className="text-destructive">
                  <LogOut className="h-4 w-4" />
                  Sign out
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </aside>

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
              {items.map((item) => (
                <button
                  key={item.page}
                  type="button"
                  onClick={() => {
                    onNavigate(item.page);
                    setSidebarOpen(false);
                  }}
                  className={`flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium transition-colors ${
                    currentPage === item.page
                      ? "bg-sidebar-accent text-sidebar-accent-foreground"
                      : "text-sidebar-foreground/70 hover:bg-sidebar-accent/50 hover:text-sidebar-foreground"
                  }`}
                >
                  {item.icon}
                  {item.label}
                </button>
              ))}
              <Separator className="my-2" />
              <button
                type="button"
                onClick={() => {
                  onNavigate("runtime-create");
                  setSidebarOpen(false);
                }}
                className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-sm font-medium text-sidebar-foreground/70 hover:bg-sidebar-accent/50 hover:text-sidebar-foreground"
              >
                <Plus className="h-4 w-4" />
                New runtime
              </button>
            </nav>
          </SheetContent>
        </Sheet>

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
            <div className="mx-auto max-w-4xl p-4 lg:p-6">
              {banner && <div className="pb-6">{banner}</div>}
              {children}
            </div>
            <footer className="mx-auto flex max-w-4xl justify-end px-4 pb-6 text-xs text-muted-foreground lg:px-6">
              <LegalLinks />
            </footer>
          </main>
        </div>
      </div>
    </TooltipProvider>
  );
}
