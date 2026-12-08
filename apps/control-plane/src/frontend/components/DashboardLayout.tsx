// SPDX-License-Identifier: Apache-2.0
import { useState, type ReactNode } from "react";
import { BookOpen, LogOut, Menu, Monitor, Moon, Plug, Server, ShieldCheck, Sun, User } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";
import { GithubIcon, Logo, REPO_URL } from "./shared/Brand";
import type { ThemeChoice } from "./shared/theme";
import type { Route } from "./shared";
import { LegalLinks } from "./LegalPages";

type NavPage = "home" | "clients" | "github" | "account" | "admin";

const navItems: { page: NavPage; href: string; icon: ReactNode; label: string }[] = [
  { page: "home", href: "#/", icon: <Server />, label: "Runtimes" },
  { page: "clients", href: "#/clients", icon: <Plug />, label: "Connect a client" },
  { page: "github", href: "#/github", icon: <GithubIcon />, label: "GitHub" },
  { page: "account", href: "#/account", icon: <User />, label: "Account" },
];

const adminItem = { page: "admin" as const, href: "#/admin", icon: <ShieldCheck />, label: "Admin" };

function activePage(route: Route): NavPage | null {
  if (route.page === "runtime-detail" || route.page === "runtime-create") return "home";
  if (route.page === "home" || route.page === "clients" || route.page === "github" || route.page === "account" || route.page === "admin") return route.page;
  return null;
}

interface DashboardLayoutProps {
  children: ReactNode;
  route: Route;
  userName?: string;
  userEmail?: string;
  isAdmin?: boolean;
  banner?: ReactNode;
  theme: ThemeChoice;
  onThemeChange: (theme: ThemeChoice) => void;
  onLogout: () => void;
}

export function DashboardLayout({ children, route, userName, userEmail, isAdmin, banner, theme, onThemeChange, onLogout }: DashboardLayoutProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const items = isAdmin ? [...navItems, adminItem] : navItems;
  const active = activePage(route);

  const nav = (
    <nav aria-label="Main" className="flex flex-col gap-0.5">
      {items.map((item) => (
        <a
          key={item.page}
          href={item.href}
          onClick={() => setMenuOpen(false)}
          aria-current={active === item.page ? "page" : undefined}
          className={cn(
            "flex items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors [&_svg]:size-4 [&_svg]:shrink-0",
            active === item.page
              ? "bg-secondary font-medium text-foreground"
              : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
          )}
        >
          {item.icon}
          {item.label}
        </a>
      ))}
    </nav>
  );

  const userMenu = (
    <UserMenu userName={userName} userEmail={userEmail} theme={theme} onThemeChange={onThemeChange} onLogout={onLogout} />
  );

  return (
    <div className="min-h-screen lg:grid lg:grid-cols-[248px_1fr]">
      <aside className="sticky top-0 hidden h-screen flex-col border-r lg:flex">
        <div className="flex h-16 items-center px-5">
          <Logo />
        </div>
        <div className="flex-1 overflow-y-auto px-3 py-2">{nav}</div>
        <div className="flex flex-col gap-3 border-t p-3">
          <a
            href={REPO_URL}
            target="_blank"
            rel="noreferrer"
            className="flex items-center gap-3 rounded-lg px-3 py-2 text-sm text-muted-foreground hover:bg-secondary/60 hover:text-foreground"
          >
            <BookOpen className="size-4" />
            Docs on GitHub
          </a>
          {userMenu}
        </div>
      </aside>

      <header className="sticky top-0 z-40 flex h-14 items-center justify-between border-b bg-background/90 px-4 backdrop-blur lg:hidden">
        <Logo />
        <Button variant="ghost" size="icon" aria-label="Open menu" onClick={() => setMenuOpen(true)}>
          <Menu className="size-5" />
        </Button>
      </header>

      <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
        <SheetContent side="left" className="flex w-72 flex-col gap-0 p-0">
          <SheetTitle className="sr-only">Menu</SheetTitle>
          <div className="flex h-14 items-center px-5">
            <Logo />
          </div>
          <div className="flex-1 px-3 py-2">{nav}</div>
          <div className="border-t p-3">{userMenu}</div>
        </SheetContent>
      </Sheet>

      <div className="flex min-w-0 flex-col">
        <main className="mx-auto w-full max-w-5xl flex-1 px-4 py-8 sm:px-8 sm:py-10">
          {banner ? <div className="flex flex-col gap-3 pb-8">{banner}</div> : null}
          {children}
        </main>
        <footer className="mx-auto w-full max-w-5xl px-4 pb-8 text-xs text-muted-foreground sm:px-8">
          <LegalLinks />
        </footer>
      </div>
    </div>
  );
}

function UserMenu({
  userName,
  userEmail,
  theme,
  onThemeChange,
  onLogout,
}: {
  userName?: string;
  userEmail?: string;
  theme: ThemeChoice;
  onThemeChange: (theme: ThemeChoice) => void;
  onLogout: () => void;
}) {
  const initial = (userName || userEmail || "U").charAt(0).toUpperCase();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="flex w-full cursor-pointer items-center gap-3 rounded-lg px-2 py-2 text-left hover:bg-secondary/60">
          <Avatar className="size-8">
            <AvatarFallback className="bg-accent text-xs font-semibold text-accent-foreground">{initial}</AvatarFallback>
          </Avatar>
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-sm font-medium">{userName || "Your account"}</span>
            {userEmail ? <span className="truncate text-xs text-muted-foreground">{userEmail}</span> : null}
          </span>
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="top" align="start" className="w-60">
        <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Theme</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={theme} onValueChange={(value) => onThemeChange(value as ThemeChoice)}>
          <DropdownMenuRadioItem value="system">
            <Monitor className="size-4" /> System
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="light">
            <Sun className="size-4" /> Light
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="dark">
            <Moon className="size-4" /> Dark
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onLogout}>
          <LogOut className="size-4" />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
