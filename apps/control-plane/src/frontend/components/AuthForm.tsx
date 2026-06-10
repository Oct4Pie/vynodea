// SPDX-License-Identifier: Apache-2.0
import { FormEvent, useState } from "react";
import type { AuthStatus } from "./shared";
import { safeReturnTo } from "./shared";

interface AuthFormProps {
  authMethods: AuthStatus["authMethods"];
  onSubmit: (intent: "login" | "signup", email: string, password: string, name?: string) => void;
  onMockLogin: () => void;
  error: string | null;
}

export function AuthForm({ authMethods, onSubmit, onMockLogin, error }: AuthFormProps) {
  const [authIntent, setAuthIntent] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [emailTouched, setEmailTouched] = useState(false);
  const [passwordTouched, setPasswordTouched] = useState(false);

  const emailValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  const passwordLongEnough = password.length >= 15;
  const hasUppercase = /[A-Z]/.test(password);
  const hasNumber = /\d/.test(password);
  const hasSpecial = /[^a-zA-Z0-9]/.test(password);

  const passwordStrength = [passwordLongEnough, hasUppercase, hasNumber, hasSpecial].filter(Boolean).length;

  const formValid = emailValid && passwordLongEnough && (authIntent === "login" || true);

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!formValid) return;
    onSubmit(authIntent, email, password, authIntent === "signup" ? name || undefined : undefined);
  }

  return (
    <div className="auth-page">
      <div className="auth-container">
        <div className="auth-header">
          <span className="brand-mark" aria-hidden="true">V</span>
          <h2>Sign in to Vynodea</h2>
          <p>Choose how you want to sign in.</p>
        </div>
        <div className="provision-form">
          {authMethods.password ? (
            <form className="provision-form" onSubmit={handleSubmit} noValidate>
              <label>
                Email
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.currentTarget.value)}
                  onBlur={() => setEmailTouched(true)}
                  autoComplete="email"
                  required
                  className={emailTouched && email && !emailValid ? "input-error" : ""}
                  aria-invalid={emailTouched && email ? !emailValid : undefined}
                  aria-describedby="email-error"
                />
                {emailTouched && email && !emailValid ? (
                  <span id="email-error" className="field-error">Enter a valid email address</span>
                ) : null}
              </label>
              {authIntent === "signup" ? (
                <label>
                  Name
                  <input
                    value={name}
                    onChange={(e) => setName(e.currentTarget.value)}
                    autoComplete="name"
                    placeholder="Your name"
                  />
                </label>
              ) : null}
              <label>
                Password
                <input
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.currentTarget.value)}
                  onBlur={() => setPasswordTouched(true)}
                  minLength={15}
                  autoComplete={authIntent === "signup" ? "new-password" : "current-password"}
                  required
                  className={passwordTouched && password && !passwordLongEnough ? "input-error" : ""}
                  aria-invalid={passwordTouched && password ? !passwordLongEnough : undefined}
                  aria-describedby="password-feedback"
                />
                {authIntent === "signup" ? (
                  <div id="password-feedback">
                    <div className="password-strength-bar">
                      <div
                        className={`password-strength-fill strength-${passwordStrength}`}
                        style={{ width: `${(passwordStrength / 4) * 100}%` }}
                      />
                    </div>
                    <div className="password-requirements">
                      <span className={`password-req${passwordLongEnough ? " met" : ""}`}>
                        {passwordLongEnough ? "✓" : "○"} At least 15 characters
                      </span>
                      <span className={`password-req${hasUppercase ? " met" : ""}`}>
                        {hasUppercase ? "✓" : "○"} One uppercase letter
                      </span>
                      <span className={`password-req${hasNumber ? " met" : ""}`}>
                        {hasNumber ? "✓" : "○"} One number
                      </span>
                      <span className={`password-req${hasSpecial ? " met" : ""}`}>
                        {hasSpecial ? "✓" : "○"} One special character
                      </span>
                    </div>
                  </div>
                ) : null}
                {passwordTouched && password && !passwordLongEnough && authIntent === "login" ? (
                  <span className="field-error">Password must be at least 15 characters</span>
                ) : null}
              </label>
              {error ? <p className="error-text" role="alert">{error}</p> : null}
              <button type="submit" className="btn-primary" disabled={!formValid}>
                {authIntent === "signup" ? "Create account" : "Sign in"}
              </button>
              <button
                type="button"
                className="btn-ghost"
                onClick={() => setAuthIntent(authIntent === "signup" ? "login" : "signup")}
              >
                {authIntent === "signup" ? "I already have an account" : "Create an account"}
              </button>
            </form>
          ) : null}
          {authMethods.github ? (
            <a
              className="button-link btn-primary"
              href={`/api/auth/github/start?returnTo=${encodeURIComponent(safeReturnTo() ?? `${window.location.pathname}${window.location.search}`)}`}
            >
              Continue with GitHub
            </a>
          ) : null}
          {authMethods.mock ? (
            <button type="button" onClick={onMockLogin}>Mock Login</button>
          ) : null}
        </div>
      </div>
    </div>
  );
}
