// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { Shield } from "lucide-react";
import type { ApprovalPolicy, OnboardingState } from "@vynodea/shared";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { api, apiJson } from "@/lib/api";
import { ApprovalPolicyForm } from "./ApprovalPolicyForm";

type Step = "password" | "policy" | "review";

export function Onboarding({ state, onDone }: { state: OnboardingState; onDone: (next: OnboardingState) => void }) {
  const [step, setStep] = useState<Step>("password");
  const [currentPassword, setCurrentPassword] = useState("");
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [policy, setPolicy] = useState<ApprovalPolicy>(state.policy);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const passwordError = password.length > 0 && password.length < 8 ? "Use at least 8 characters." : repeat && repeat !== password ? "Passwords do not match." : "";
  const passwordReady = password.length >= 8 && password === repeat && (!state.passwordSet || currentPassword.length > 0);

  async function save() {
    setSaving(true);
    setError("");
    try {
      onDone(await apiJson(api.api.onboarding.$post({ json: { password, currentPassword: state.passwordSet ? currentPassword : undefined, policy } })));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStep("password");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mx-auto max-w-2xl px-4 py-10">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Shield className="h-5 w-5" />Set up approvals</CardTitle>
          <CardDescription>
            Agents connected to this runtime ask before risky actions. Choose a password for approving requests and decide which actions need approval.
          </CardDescription>
          <ol className="flex gap-4 pt-2 text-xs text-muted-foreground">
            {(["password", "policy", "review"] as const).map((item, index) => (
              <li key={item} className={item === step ? "font-medium text-foreground" : undefined}>{index + 1}. {item === "password" ? "Password" : item === "policy" ? "Rules" : "Review"}</li>
            ))}
          </ol>
        </CardHeader>
        <CardContent className="space-y-5">
          {error && <p role="alert" className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}

          {step === "password" && (
            <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); if (passwordReady) setStep("policy"); }}>
              {state.passwordSet && (
                <div className="space-y-1">
                  <label htmlFor="current" className="text-sm font-medium">Current approval password</label>
                  <Input id="current" type="password" autoComplete="current-password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} />
                </div>
              )}
              <div className="space-y-1">
                <label htmlFor="password" className="text-sm font-medium">Approval password</label>
                <Input id="password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
              </div>
              <div className="space-y-1">
                <label htmlFor="repeat" className="text-sm font-medium">Repeat password</label>
                <Input id="repeat" type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} />
              </div>
              {passwordError && <p className="text-xs text-destructive">{passwordError}</p>}
              <p className="text-xs text-muted-foreground">Agents never see this password unless you give it to them.</p>
              <div className="flex justify-end"><Button type="submit" disabled={!passwordReady}>Next</Button></div>
            </form>
          )}

          {step === "policy" && (
            <>
              <ApprovalPolicyForm value={policy} onChange={setPolicy} />
              <div className="flex justify-between">
                <Button variant="outline" onClick={() => setStep("password")}>Back</Button>
                <Button onClick={() => setStep("review")}>Next</Button>
              </div>
            </>
          )}

          {step === "review" && (
            <>
              <PolicySummary policy={policy} />
              <div className="flex justify-between">
                <Button variant="outline" onClick={() => setStep("policy")}>Back</Button>
                <Button onClick={() => void save()} disabled={saving}>{saving ? "Saving..." : "Save and continue"}</Button>
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export function PolicySummary({ policy }: { policy: ApprovalPolicy }) {
  const counts = Object.values(policy.categories).reduce<Record<string, number>>((acc, value) => ({ ...acc, [value]: (acc[value] ?? 0) + 1 }), {});
  return (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
      <dt className="text-muted-foreground">Approvals</dt><dd>{policy.enabled ? "On" : "Off"}</dd>
      <dt className="text-muted-foreground">Commands ask at</dt><dd className="capitalize">{policy.commandThreshold}</dd>
      <dt className="text-muted-foreground">Categories</dt><dd>{counts.ask ?? 0} ask, {counts.allow ?? 0} allow, {counts.block ?? 0} block</dd>
      <dt className="text-muted-foreground">Agents may approve</dt><dd>{policy.agentsMayRespond ? "Yes" : "No"}</dd>
      <dt className="text-muted-foreground">Approval lifetime</dt><dd>{policy.expiryMinutes} minutes</dd>
    </dl>
  );
}
