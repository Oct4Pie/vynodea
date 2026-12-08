// SPDX-License-Identifier: Apache-2.0
import { useState, type FormEvent, type ReactNode } from "react";
import { accountRoutes, legalPagePaths } from "@vynodea/shared";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { GithubIcon, LogoMark } from "./shared/Brand";
import { Notice } from "./shared/Layout";
import { call, cancelPendingOAuth, friendlyErrorMessage, type LocalSetupRequest, type PendingOAuthRequest } from "./shared";
import { LegalLinks } from "./LegalPages";

export function AuthShell({
  title,
  description,
  children,
  footer,
  wide,
}: {
  title: string;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  return (
    <div className="flex min-h-screen flex-col">
      <main className="flex flex-1 items-start justify-center px-4 pt-16 pb-10 sm:items-center sm:pt-10">
        <div className={wide ? "flex w-full max-w-md flex-col gap-8" : "flex w-full max-w-sm flex-col gap-8"}>
          <div className="flex flex-col items-center gap-5 text-center">
            <a href="/" aria-label="Vynodea home">
              <LogoMark className="size-10" />
            </a>
            <div className="flex flex-col gap-2">
              <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
              {description ? <p className="text-[15px] text-muted-foreground">{description}</p> : null}
            </div>
          </div>
          {children}
          {footer ? <div className="text-center text-sm text-muted-foreground">{footer}</div> : null}
        </div>
      </main>
      <footer className="flex justify-center pb-8 text-xs text-muted-foreground">
        <LegalLinks />
      </footer>
    </div>
  );
}

interface AuthFormProps {
  mode: "signin" | "signup";
  passwordEnabled: boolean;
  passwordResetEnabled: boolean;
  onGithubLogin?: () => void;
  onLogin: (email: string, password: string) => Promise<void>;
  onSignup: (email: string, password: string, name?: string) => Promise<void>;
  pendingOAuth: PendingOAuthRequest | null;
  localSetup: LocalSetupRequest;
}

// Keeps returnTo and local setup parameters when switching between sign in and sign up.
function authHref(page: "signin" | "signup" | "forgot") {
  return `${window.location.pathname}${window.location.search}#/${page}`;
}

function context(mode: "signin" | "signup", pendingOAuth: PendingOAuthRequest | null, localSetup: LocalSetupRequest) {
  if (pendingOAuth) {
    return {
      title: `Sign in to connect ${pendingOAuth.clientLabel}`,
      description: `${pendingOAuth.clientLabel} wants to use your Vynodea runtime. ${mode === "signin" ? "Sign in" : "Create an account"} to review the request.`,
    };
  }
  if (localSetup) {
    return {
      title: mode === "signin" ? "Sign in to link this computer" : "Create an account to link this computer",
      description: "The Vynodea CLI on this computer is waiting for you to finish here.",
    };
  }
  return mode === "signin"
    ? { title: "Sign in to Vynodea", description: "Manage your runtimes and connected apps." }
    : { title: "Create your account", description: "It's free. You'll link your computer next." };
}

export function AuthPage({ mode, passwordEnabled, passwordResetEnabled, onGithubLogin, onLogin, onSignup, pendingOAuth, localSetup }: AuthFormProps) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { title, description } = context(mode, pendingOAuth, localSetup);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      if (mode === "signin") await onLogin(email, password);
      else await onSignup(email, password, name.trim() || undefined);
    } catch (e) {
      setError(friendlyErrorMessage(e, mode === "signin" ? "sign-in" : "sign-up"));
    } finally {
      setSubmitting(false);
    }
  }

  const footer = (
    <div className="flex flex-col gap-3">
      {mode === "signin" ? (
        <p>
          New to Vynodea?{" "}
          <a href={authHref("signup")} className="font-medium text-primary hover:underline">
            Create an account
          </a>
        </p>
      ) : (
        <p>
          Already have an account?{" "}
          <a href={authHref("signin")} className="font-medium text-primary hover:underline">
            Sign in
          </a>
        </p>
      )}
      {pendingOAuth ? (
        <p>
          <button type="button" className="cursor-pointer hover:text-foreground hover:underline" onClick={() => cancelPendingOAuth(pendingOAuth)}>
            Cancel and go back to {pendingOAuth.clientLabel}
          </button>
        </p>
      ) : null}
    </div>
  );

  return (
    <AuthShell title={title} description={description} footer={footer}>
      <div className="flex flex-col gap-5">
        {onGithubLogin ? (
          <Button variant="outline" size="lg" className="w-full" onClick={onGithubLogin}>
            <GithubIcon className="size-4" />
            Continue with GitHub
          </Button>
        ) : null}
        {onGithubLogin && passwordEnabled ? (
          <div className="flex items-center gap-3 text-xs text-muted-foreground">
            <span className="h-px flex-1 bg-border" />
            or
            <span className="h-px flex-1 bg-border" />
          </div>
        ) : null}
        {passwordEnabled ? (
          <form onSubmit={submit} className="flex flex-col gap-4">
            {mode === "signup" ? (
              <div className="flex flex-col gap-2">
                <Label htmlFor="name">
                  Name <span className="font-normal text-muted-foreground">(optional)</span>
                </Label>
                <Input id="name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
              </div>
            ) : null}
            <div className="flex flex-col gap-2">
              <Label htmlFor="email">Email</Label>
              <Input id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" autoFocus />
            </div>
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <Label htmlFor="password">Password</Label>
                {mode === "signin" && passwordResetEnabled ? (
                  <a href={authHref("forgot")} className="text-sm text-muted-foreground hover:text-foreground hover:underline">
                    Forgot password?
                  </a>
                ) : null}
              </div>
              <Input
                id="password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                minLength={mode === "signup" ? 15 : undefined}
                autoComplete={mode === "signin" ? "current-password" : "new-password"}
                aria-describedby={mode === "signup" ? "password-hint" : undefined}
              />
              {mode === "signup" ? (
                <p id="password-hint" className="text-xs text-muted-foreground">
                  At least 15 characters.
                </p>
              ) : null}
            </div>
            {error ? <p className="text-sm text-destructive">{error}</p> : null}
            <Button type="submit" size="lg" className="w-full" disabled={submitting}>
              {submitting ? "Please wait..." : mode === "signin" ? "Sign in" : "Create account"}
            </Button>
            {mode === "signup" ? (
              <p className="text-xs leading-relaxed text-muted-foreground">
                By creating an account you agree to the{" "}
                <a href={legalPagePaths.terms} className="underline underline-offset-2 hover:text-foreground">
                  terms of use
                </a>{" "}
                and{" "}
                <a href={legalPagePaths.acceptableUse} className="underline underline-offset-2 hover:text-foreground">
                  acceptable use policy
                </a>
                .
              </p>
            ) : null}
          </form>
        ) : null}
        {!passwordEnabled && !onGithubLogin ? <Notice tone="warning">Sign-in is not enabled on this server.</Notice> : null}
      </div>
    </AuthShell>
  );
}

export function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      await call(accountRoutes.passwordResetRequest, { body: { email } });
      setSent(true);
    } catch (e) {
      setError(friendlyErrorMessage(e, "password reset"));
    } finally {
      setSubmitting(false);
    }
  }

  const footer = (
    <a href={authHref("signin")} className="font-medium text-primary hover:underline">
      Back to sign in
    </a>
  );

  if (sent) {
    return (
      <AuthShell title="Check your email" description={`If an account exists for ${email}, we sent a link to reset the password. It expires in 30 minutes.`} footer={footer}>
        {null}
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Reset your password" description="We'll email you a link to set a new one." footer={footer}>
      <form onSubmit={submit} className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <Label htmlFor="email">Email</Label>
          <Input id="email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" autoFocus />
        </div>
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
        <Button type="submit" size="lg" className="w-full" disabled={submitting}>
          {submitting ? "Sending..." : "Send reset link"}
        </Button>
      </form>
    </AuthShell>
  );
}
