// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { ArrowRight, Shield, Terminal, Globe, Lock, Zap } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Separator } from "@/components/ui/separator";
import { legalPagePaths } from "@vynodea/shared";
import { ForgotPasswordForm } from "./AccountEmailPages";
import { LegalLinks } from "./LegalPages";

function GithubIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="currentColor">
      <path d="M12 0c-6.626 0-12 5.373-12 12 0 5.302 3.438 9.8 8.207 11.387.599.111.793-.261.793-.577v-2.234c-3.338.726-4.033-1.416-4.033-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.107-.775.418-1.305.762-1.604-2.665-.305-5.467-1.334-5.467-5.931 0-1.311.469-2.381 1.236-3.221-.124-.303-.535-1.524.117-3.176 0 0 1.008-.322 3.301 1.23.957-.266 1.983-.399 3.003-.404 1.02.005 2.047.138 3.006.404 2.291-1.552 3.297-1.23 3.297-1.23.653 1.653.242 2.874.118 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.624-5.479 5.921.43.372.823 1.102.823 2.222v3.293c0 .319.192.694.801.576 4.765-1.589 8.199-6.086 8.199-11.386 0-6.627-5.373-12-12-12z" />
    </svg>
  );
}

interface LandingPageProps {
  onLogin: (email: string, password: string) => Promise<void>;
  onSignup: (email: string, password: string, name?: string) => Promise<void>;
  onGithubLogin?: () => void;
  githubEnabled?: boolean;
  passwordEnabled?: boolean;
  passwordResetEnabled?: boolean;
  error?: string | null;
}

export function LandingPage({ onLogin, onSignup, onGithubLogin, githubEnabled, passwordEnabled, passwordResetEnabled, error }: LandingPageProps) {
  const [mode, setMode] = useState<"login" | "signup" | "forgot">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    try {
      if (mode === "login") {
        await onLogin(email, password);
      } else {
        await onSignup(email, password, name || undefined);
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen bg-background">
      <header className="sticky top-0 z-50 border-b bg-background/80 backdrop-blur-sm">
        <div className="mx-auto flex h-14 max-w-5xl items-center justify-between px-4">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-primary text-primary-foreground font-bold text-sm">V</div>
            <span className="font-semibold text-lg tracking-tight">Vynodea</span>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" asChild>
              <a href="https://github.com/Oct4Pie/vynodea" target="_blank" rel="noreferrer">
                <GithubIcon className="h-4 w-4" />
              </a>
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setMode("login")}>
              Sign in
            </Button>
            <Button size="sm" onClick={() => {
              setMode("signup");
              document.getElementById("auth-section")?.scrollIntoView({ behavior: "smooth" });
            }}>
              Get started
            </Button>
          </div>
        </div>
      </header>

      <section className="mx-auto max-w-5xl px-4 pt-20 pb-16">
        <div className="flex flex-col items-center text-center">
          <Badge variant="secondary" className="mb-4">
            Open source &middot; Self-hostable
          </Badge>
          <h1 className="text-4xl font-bold tracking-tight sm:text-5xl lg:text-6xl">
            Safe workspace runtime
            <br />
            <span className="text-primary">for AI development</span>
          </h1>
          <p className="mt-4 max-w-2xl text-lg text-muted-foreground">
            Give your AI agents an isolated sandbox to edit files, run commands, and manage Git workflows
            &mdash; with policy enforcement, approvals, and full audit trails.
          </p>
          <div className="mt-8 flex flex-col gap-3 sm:flex-row">
            <Button size="lg" onClick={() => {
              setMode("signup");
              document.getElementById("auth-section")?.scrollIntoView({ behavior: "smooth" });
            }}>
              Create account <ArrowRight className="h-4 w-4" />
            </Button>
            <Button size="lg" variant="outline" asChild>
              <a href="https://github.com/Oct4Pie/vynodea#quick-start" target="_blank" rel="noreferrer">
                <Terminal className="h-4 w-4" />
                Quick start
              </a>
            </Button>
          </div>
        </div>
      </section>

      <section className="border-t bg-muted/30">
        <div className="mx-auto max-w-5xl px-4 py-16">
          <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
            <FeatureCard
              icon={<Shield className="h-5 w-5" />}
              title="Isolated workspaces"
              description="Each project runs in a Docker-backed sandbox with network policies, read-only rootfs, and dropped capabilities."
            />
            <FeatureCard
              icon={<Lock className="h-5 w-5" />}
              title="Policy & approvals"
              description="High-risk actions require approval. Set risk thresholds and review sensitive operations before they run."
            />
            <FeatureCard
              icon={<Terminal className="h-5 w-5" />}
              title="MCP protocol"
              description="Standard Model Context Protocol tools for files, commands, Git, and GitHub. Works with Claude, Cursor, and more."
            />
            <FeatureCard
              icon={<Globe className="h-5 w-5" />}
              title="Remote access"
              description="Expose local runtimes through a stable hosted URL. Use your own tunnel provider when you want full control."
            />
            <FeatureCard
              icon={<GithubIcon className="h-5 w-5" />}
              title="GitHub integration"
              description="Import repos, draft PRs, and manage branches. Short-lived tokens, no stored credentials."
            />
            <FeatureCard
              icon={<Zap className="h-5 w-5" />}
              title="Full audit trail"
              description="Every action is logged with tool, arguments, outcome, and risk level. Searchable and filterable."
            />
          </div>
        </div>
      </section>

      <section className="mx-auto max-w-5xl px-4 py-16">
        <h2 className="text-center text-2xl font-bold tracking-tight">How it works</h2>
        <p className="mt-2 text-center text-muted-foreground">Three steps to a safe AI workspace.</p>
        <div className="mt-10 grid gap-8 sm:grid-cols-3">
          <StepCard
            step="1"
            title="Create a runtime"
            description="Reserve a slug and get a public URL. Connect your local machine or use Vynodea Remote."
          />
          <StepCard
            step="2"
            title="Connect your agent"
            description="Point Claude, Cursor, or any MCP client to your runtime URL. Copy the config from the dashboard."
          />
          <StepCard
            step="3"
            title="Work safely"
            description="Your agent operates in an isolated workspace with policy enforcement and full audit logging."
          />
        </div>
      </section>

      <section id="auth-section" className="border-t bg-muted/30">
        <div className="mx-auto max-w-5xl px-4 py-16">
          <div className="mx-auto max-w-md">
            <h2 className="text-center text-2xl font-bold tracking-tight">
              {mode === "login" ? "Welcome back" : mode === "forgot" ? "Reset your password" : "Create your account"}
            </h2>
            <p className="mt-1 text-center text-sm text-muted-foreground">
              {mode === "login" ? "Sign in to manage your runtimes." : mode === "forgot" ? "We will email you a reset link." : "Get started with Vynodea in seconds."}
            </p>

            {mode === "forgot" && (
              <div className="mt-6">
                <ForgotPasswordForm onBack={() => setMode("login")} />
              </div>
            )}

            {mode !== "forgot" && githubEnabled && (
              <Button className="mt-6 w-full" variant="outline" size="lg" onClick={onGithubLogin}>
                <GithubIcon className="h-4 w-4" />
                Continue with GitHub
              </Button>
            )}

            {mode !== "forgot" && githubEnabled && passwordEnabled && (
              <div className="relative my-6">
                <Separator />
                <span className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 bg-muted/30 px-2 text-xs text-muted-foreground">
                  or
                </span>
              </div>
            )}

            {mode !== "forgot" && passwordEnabled && (
              <form onSubmit={handleSubmit} className="space-y-3">
                {mode === "signup" && (
                  <Input
                    placeholder="Name (optional)"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    autoComplete="name"
                  />
                )}
                <Input
                  type="email"
                  placeholder="Email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                  autoComplete="email"
                />
                <Input
                  type="password"
                  placeholder="Password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  autoComplete={mode === "login" ? "current-password" : "new-password"}
                />
                {error && <p className="text-sm text-destructive">{error}</p>}
                <Button type="submit" className="w-full" size="lg" disabled={submitting}>
                  {submitting ? "Please wait..." : mode === "login" ? "Sign in" : "Create account"}
                </Button>
                {mode === "signup" && (
                  <p className="text-center text-xs text-muted-foreground">
                    By creating an account you agree to the{" "}
                    <a href={legalPagePaths.terms} className="underline underline-offset-4 hover:text-foreground">Terms of use</a> and{" "}
                    <a href={legalPagePaths.acceptableUse} className="underline underline-offset-4 hover:text-foreground">Acceptable use policy</a>.
                  </p>
                )}
                {mode === "login" && passwordResetEnabled && (
                  <p className="text-center text-sm">
                    <button type="button" className="text-muted-foreground underline-offset-4 hover:underline" onClick={() => setMode("forgot")}>
                      Forgot password?
                    </button>
                  </p>
                )}
              </form>
            )}

            {mode !== "forgot" && (
            <p className="mt-4 text-center text-sm text-muted-foreground">
              {mode === "login" ? (
                <>
                  Don&apos;t have an account?{" "}
                  <button type="button" className="text-primary underline-offset-4 hover:underline" onClick={() => setMode("signup")}>
                    Sign up
                  </button>
                </>
              ) : (
                <>
                  Already have an account?{" "}
                  <button type="button" className="text-primary underline-offset-4 hover:underline" onClick={() => setMode("login")}>
                    Sign in
                  </button>
                </>
              )}
            </p>
            )}
          </div>
        </div>
      </section>

      <footer className="border-t">
        <div className="mx-auto flex h-14 max-w-5xl items-center justify-between px-4 text-xs text-muted-foreground">
          <span>&copy; {new Date().getFullYear()} Vynodea</span>
          <div className="flex items-center gap-4">
            <a href="https://github.com/Oct4Pie/vynodea" className="hover:text-foreground" target="_blank" rel="noreferrer">GitHub</a>
            <a href="https://github.com/Oct4Pie/vynodea/blob/main/LICENSE" className="hover:text-foreground" target="_blank" rel="noreferrer">Apache-2.0</a>
            <LegalLinks />
          </div>
        </div>
      </footer>
    </div>
  );
}

function FeatureCard({ icon, title, description }: { icon: React.ReactNode; title: string; description: string }) {
  return (
    <Card>
      <CardHeader>
        <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10 text-primary">
          {icon}
        </div>
        <CardTitle className="text-base">{title}</CardTitle>
      </CardHeader>
      <CardContent>
        <CardDescription>{description}</CardDescription>
      </CardContent>
    </Card>
  );
}

function StepCard({ step, title, description }: { step: string; title: string; description: string }) {
  return (
    <div className="flex flex-col items-center text-center">
      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-primary text-primary-foreground font-bold">
        {step}
      </div>
      <h3 className="mt-4 font-semibold">{title}</h3>
      <p className="mt-1 text-sm text-muted-foreground">{description}</p>
    </div>
  );
}
