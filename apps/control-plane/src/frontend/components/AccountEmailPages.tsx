// SPDX-License-Identifier: Apache-2.0
import { useEffect, useRef, useState, type FormEvent } from "react";
import { accountRoutes } from "@vynodea/shared";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { call, friendlyErrorMessage, takeRememberedReturnTo } from "./shared";
import { AuthShell } from "./AuthPages";

function leave() {
  window.location.assign(takeRememberedReturnTo() ?? window.location.pathname);
}

export function ResetPasswordPage({ token }: { token: string }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (password !== confirm) {
      setError("The passwords don't match.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await call(accountRoutes.passwordResetComplete, { body: { token, password } });
      setDone(true);
    } catch (err) {
      setError(friendlyErrorMessage(err, "password reset"));
    } finally {
      setSubmitting(false);
    }
  }

  if (done) {
    return (
      <AuthShell title="Password updated" description="You were signed out on every device. Sign in with the new password.">
        <Button size="lg" className="w-full" asChild>
          <a href={`${window.location.pathname}#/signin`}>Sign in</a>
        </Button>
      </AuthShell>
    );
  }

  return (
    <AuthShell title="Set a new password" description="Use at least 15 characters.">
      <form onSubmit={submit} className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <Label htmlFor="new-password">New password</Label>
          <Input id="new-password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={15} autoComplete="new-password" />
        </div>
        <div className="flex flex-col gap-2">
          <Label htmlFor="confirm-password">Repeat it</Label>
          <Input id="confirm-password" type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required autoComplete="new-password" />
        </div>
        {error ? <p className="text-sm text-destructive">{error}</p> : null}
        <Button type="submit" size="lg" className="w-full" disabled={submitting || !token}>
          {submitting ? "Saving..." : "Set password"}
        </Button>
      </form>
    </AuthShell>
  );
}

export function VerifyEmailPage({ token }: { token: string }) {
  const [state, setState] = useState<{ status: "pending" | "done" | "error"; message?: string }>({ status: "pending" });
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    call(accountRoutes.verifyEmail, { body: { token } })
      .then(() => setState({ status: "done" }))
      .catch((err: unknown) => setState({ status: "error", message: friendlyErrorMessage(err, "email verification") }));
  }, [token]);

  if (state.status === "pending") return <AuthShell title="Checking your link...">{null}</AuthShell>;
  if (state.status === "error") {
    return (
      <AuthShell title="This link didn't work" description={`${state.message ?? ""} Sign in and send a new link from Account.`}>
        <Button size="lg" className="w-full" onClick={leave}>
          Continue
        </Button>
      </AuthShell>
    );
  }
  return (
    <AuthShell title="Email verified" description="You can create runtimes now.">
      <Button size="lg" className="w-full" onClick={leave}>
        Continue
      </Button>
    </AuthShell>
  );
}
