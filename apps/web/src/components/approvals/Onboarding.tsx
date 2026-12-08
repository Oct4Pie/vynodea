// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { Check } from "lucide-react";
import type { ApprovalPolicy, OnboardingState } from "@vynodea/shared";
import { Button } from "@/components/ui/button";
import { Input, Label } from "@/components/ui/input";
import { FocusedPage } from "@/components/shared/Page";
import { cn } from "@/lib/utils";
import { api, apiJson } from "@/lib/api";
import { ApprovalPolicyForm } from "./ApprovalPolicyForm";

type Step = "password" | "policy" | "review";

export function Onboarding({ state, onDone }: { state: OnboardingState; onDone: (next: OnboardingState) => void }) {
  const [step, setStep] = useState<Step>("password");
  const [currentPassword, setCurrentPassword] = useState("");
  const [usePassword, setUsePassword] = useState(state.passwordSet);
  const [password, setPassword] = useState("");
  const [repeat, setRepeat] = useState("");
  const [policy, setPolicy] = useState<ApprovalPolicy>(state.policy);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const passwordError = password.length > 0 && password.length < 8 ? "Use at least 8 characters." : repeat && repeat !== password ? "Passwords do not match." : "";
  const passwordReady = (!usePassword || (password.length >= 8 && password === repeat)) && (!state.passwordSet || currentPassword.length > 0);

  async function save() {
    setSaving(true);
    setError("");
    try {
      onDone(await apiJson(api.api.onboarding.$post({ json: { password: usePassword ? password : undefined, currentPassword: state.passwordSet ? currentPassword : undefined, policy } })));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStep("password");
    } finally {
      setSaving(false);
    }
  }

  return (
    <FocusedPage
      wide
      title="Set up approvals"
      description="Agents do most work without asking. Pick which actions wait for your OK. You can change this later in Settings."
    >
      <div className="flex flex-col gap-6 rounded-xl border bg-card p-5 sm:p-6">
        <Stepper current={step} />
        {error && <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/8 px-3 py-2 text-sm text-destructive">{error}</p>}

        {step === "password" && (
          <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); if (passwordReady) setStep("policy"); }}>
            {state.passwordSet && (
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="current">Current approval password</Label>
                <Input id="current" type="password" autoComplete="current-password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} />
              </div>
            )}
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5 size-4 accent-primary" checked={usePassword} onChange={(e) => setUsePassword(e.target.checked)} />
              <span>
                Use an approval password
                <span className="block text-xs text-muted-foreground">It protects approving requests, bypass and its lock, resealing rules, and changing approval settings. You can add one later in Settings.</span>
              </span>
            </label>
            {usePassword && (
              <>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="password">Approval password</Label>
                  <Input id="password" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="repeat">Repeat password</Label>
                  <Input id="repeat" type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} />
                </div>
                <p className={passwordError ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
                  {passwordError || "At least 8 characters. Agents never see it unless you give it to them."}
                </p>
              </>
            )}
            <div className="flex justify-end"><Button type="submit" disabled={!passwordReady}>Next</Button></div>
          </form>
        )}

        {step === "policy" && (
          <>
            <ApprovalPolicyForm value={policy} onChange={setPolicy} />
            <div className="flex justify-between border-t pt-5">
              <Button variant="outline" onClick={() => setStep("password")}>Back</Button>
              <Button onClick={() => setStep("review")}>Next</Button>
            </div>
          </>
        )}

        {step === "review" && (
          <>
            <PolicySummary policy={policy} />
            <p className="text-sm text-muted-foreground">You can change these later in Settings.</p>
            <div className="flex justify-between border-t pt-5">
              <Button variant="outline" onClick={() => setStep("policy")}>Back</Button>
              <Button onClick={() => void save()} disabled={saving}>{saving ? "Saving..." : "Save and continue"}</Button>
            </div>
          </>
        )}
      </div>
    </FocusedPage>
  );
}

const steps: { id: Step; label: string }[] = [
  { id: "password", label: "Password (optional)" },
  { id: "policy", label: "Rules" },
  { id: "review", label: "Review" },
];

function Stepper({ current }: { current: Step }) {
  const index = steps.findIndex((item) => item.id === current);
  return (
    <ol className="flex flex-wrap items-center gap-2 text-sm">
      {steps.map((item, i) => (
        <li key={item.id} className="flex items-center gap-2" aria-current={i === index ? "step" : undefined}>
          <span
            className={cn(
              "flex size-6 items-center justify-center rounded-full border text-xs font-medium",
              i < index && "border-primary bg-primary text-primary-foreground",
              i === index && "border-primary text-primary",
              i > index && "text-muted-foreground"
            )}
          >
            {i < index ? <Check className="size-3.5" /> : i + 1}
          </span>
          <span className={i === index ? "font-medium" : "text-muted-foreground"}>{item.label}</span>
          {i < steps.length - 1 ? <span className="h-px w-3 bg-border sm:mx-1 sm:w-10" aria-hidden="true" /> : null}
        </li>
      ))}
    </ol>
  );
}

export function PolicySummary({ policy }: { policy: ApprovalPolicy }) {
  const counts = Object.values(policy.categories).reduce<Record<string, number>>((acc, value) => ({ ...acc, [value]: (acc[value] ?? 0) + 1 }), {});
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-8 gap-y-2.5 rounded-lg border bg-code p-4 text-sm">
      <dt className="text-muted-foreground">Approvals</dt><dd>{policy.enabled ? "On" : "Off"}</dd>
      <dt className="text-muted-foreground">Categories</dt><dd>{counts.ask ?? 0} ask, {counts.allow ?? 0} allow, {counts.block ?? 0} block</dd>
      <dt className="text-muted-foreground">Agents may approve</dt><dd>{policy.agentsMayRespond ? "Yes" : "No"}</dd>
      <dt className="text-muted-foreground">Approval lifetime</dt><dd>{policy.expiryMinutes} minutes</dd>
    </dl>
  );
}
