// SPDX-License-Identifier: Apache-2.0
import { useEffect, useRef, useState } from "react";
import { accountRoutes, callRoute } from "@vynodea/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { friendlyErrorMessage } from "./shared";

function leaveToDashboard() {
  window.location.assign(window.location.pathname);
}

function CenteredCard({ title, description, children }: { title: string; description?: string; children?: React.ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background p-4">
      <Card className="w-full max-w-md">
        <CardHeader>
          <CardTitle>{title}</CardTitle>
          {description && <CardDescription>{description}</CardDescription>}
        </CardHeader>
        <CardContent className="space-y-3">{children}</CardContent>
      </Card>
    </div>
  );
}

export function ResetPasswordPage({ token }: { token: string }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (password !== confirm) {
      setError("Passwords do not match.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await callRoute(window.location.origin, accountRoutes.passwordResetComplete, { body: { token, password } });
      setDone(true);
    } catch (err) {
      setError(friendlyErrorMessage(err, "password reset"));
    } finally {
      setSubmitting(false);
    }
  }

  if (done) {
    return (
      <CenteredCard title="Password updated" description="You have been signed out everywhere. Sign in with your new password.">
        <Button className="w-full" onClick={leaveToDashboard}>Sign in</Button>
      </CenteredCard>
    );
  }

  return (
    <CenteredCard title="Set a new password" description="Use at least 15 characters.">
      <form onSubmit={handleSubmit} className="space-y-3">
        <Input type="password" placeholder="New password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="new-password" />
        <Input type="password" placeholder="Confirm new password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required autoComplete="new-password" />
        {error && <p className="text-sm text-destructive">{error}</p>}
        <Button type="submit" className="w-full" disabled={submitting || !token}>
          {submitting ? "Saving..." : "Set password"}
        </Button>
      </form>
    </CenteredCard>
  );
}

export function VerifyEmailPage({ token }: { token: string }) {
  const [state, setState] = useState<{ status: "pending" | "done" | "error"; message?: string }>({ status: "pending" });
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    callRoute(window.location.origin, accountRoutes.verifyEmail, { body: { token } })
      .then(() => setState({ status: "done" }))
      .catch((err: unknown) => setState({ status: "error", message: friendlyErrorMessage(err, "email verification") }));
  }, [token]);

  if (state.status === "pending") return <CenteredCard title="Verifying your email..." />;
  return (
    <CenteredCard
      title={state.status === "done" ? "Email verified" : "Could not verify email"}
      description={state.status === "done" ? "You can now create runtimes." : `${state.message ?? ""} Sign in and resend the link from Account.`}
    >
      <Button className="w-full" onClick={leaveToDashboard}>Continue</Button>
    </CenteredCard>
  );
}

export function ForgotPasswordForm({ onBack }: { onBack: () => void }) {
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      await callRoute(window.location.origin, accountRoutes.passwordResetRequest, { body: { email } });
      setSent(true);
    } catch (err) {
      setError(friendlyErrorMessage(err, "password reset"));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-3">
      {sent ? (
        <p className="text-sm text-muted-foreground">If an account exists for {email}, we sent a reset link. It expires in 30 minutes.</p>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-3">
          <Input type="email" placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
          {error && <p className="text-sm text-destructive">{error}</p>}
          <Button type="submit" className="w-full" size="lg" disabled={submitting}>
            {submitting ? "Please wait..." : "Send reset link"}
          </Button>
        </form>
      )}
      <p className="text-center text-sm text-muted-foreground">
        <button type="button" className="text-primary underline-offset-4 hover:underline" onClick={onBack}>
          Back to sign in
        </button>
      </p>
    </div>
  );
}
